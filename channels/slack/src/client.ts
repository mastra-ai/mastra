import type { SlackAppManifest, SlackAppCredentials } from './types';

/**
 * URL for a Slack Web API method. Honors `SLACK_API_URL` the same way
 * `@chat-adapter/slack` does, so manifest, token and OAuth calls reach the
 * same host as message traffic (GovSlack, or a local Slack emulator).
 */
export function slackApiUrl(method: string): string {
  const base = process.env.SLACK_API_URL || 'https://slack.com/api/';
  return new URL(method, base.endsWith('/') ? base : `${base}/`).toString();
}
const SLACK_API_TIMEOUT_MS = 30_000;

/**
 * Self-managed credentials: the client rotates its own App Configuration
 * token pair via `tooling.tokens.rotate`. Mutually exclusive with
 * {@link SlackManifestClientDelegatedConfig}.
 */
export interface SlackManifestClientSelfManagedConfig {
  token?: string;
  refreshToken?: string;
  onTokenRotation?: (tokens: { token: string; refreshToken: string }) => Promise<void>;
  tokenResolver?: never;
}

/**
 * Delegated credentials: an external credential manager (e.g. the Mastra
 * platform) owns the refresh cycle. The client never calls
 * `tooling.tokens.rotate` itself — the resolver returns a currently-valid
 * access token before each manifest call. Direct credentials (`token`,
 * `refreshToken`) and `onTokenRotation` cannot be combined with a resolver.
 */
export interface SlackManifestClientDelegatedConfig {
  /** Resolve a fresh App Configuration access token on demand. */
  tokenResolver: () => Promise<string>;
  token?: never;
  refreshToken?: never;
  onTokenRotation?: never;
}

export type SlackManifestClientConfig = SlackManifestClientSelfManagedConfig | SlackManifestClientDelegatedConfig;

/**
 * Client for Slack's App Manifest API.
 * Handles programmatic app creation, deletion, and token rotation.
 */
export class SlackManifestClient {
  #token: string;
  #refreshToken: string;
  #onTokenRotation?: (tokens: { token: string; refreshToken: string }) => Promise<void>;
  #tokenResolver?: () => Promise<string>;
  #rotationPromise: Promise<void> | null = null;

  constructor(config: SlackManifestClientConfig) {
    this.#token = config.token ?? '';
    this.#refreshToken = config.refreshToken ?? '';
    this.#onTokenRotation = config.onTokenRotation;
    this.#tokenResolver = config.tokenResolver;
  }

  /**
   * Get current tokens (after potential rotation).
   */
  getTokens(): { token: string; refreshToken: string } {
    return {
      token: this.#token,
      refreshToken: this.#refreshToken,
    };
  }

  /**
   * Update tokens (e.g., from storage on startup).
   */
  setTokens(tokens: { token: string; refreshToken: string }): void {
    this.#token = tokens.token;
    this.#refreshToken = tokens.refreshToken;
  }

  /**
   * Rotate the configuration tokens.
   * Slack config access tokens expire after 12 hours; the refresh token is single-use
   * and each rotation returns a new access token + refresh token pair.
   *
   * Concurrent callers share the same in-flight rotation to avoid burning
   * single-use refresh tokens.
   *
   * When a `tokenResolver` is configured, no rotation happens here — the
   * resolver is asked for a fresh access token instead.
   */
  async rotateToken(): Promise<void> {
    if (this.#rotationPromise) return this.#rotationPromise;

    this.#rotationPromise = this.#doRotateToken().finally(() => {
      this.#rotationPromise = null;
    });

    return this.#rotationPromise;
  }

  async #doRotateToken(): Promise<void> {
    // Delegated mode: an external credential manager owns the refresh cycle.
    // Ask it for a fresh access token instead of rotating ourselves.
    if (this.#tokenResolver) {
      this.#token = await this.#tokenResolver();
      return;
    }

    if (!this.#refreshToken) {
      throw new Error(
        'SlackManifestClient has no refresh token or token resolver. ' +
          'Provide a refreshToken or a tokenResolver at construction.',
      );
    }

    const response = await fetch(slackApiUrl('tooling.tokens.rotate'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        refresh_token: this.#refreshToken,
      }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
      token?: string;
      refresh_token?: string;
    };

    if (!data.ok) {
      if (data.error === 'invalid_refresh_token') {
        throw new Error(
          'Slack refresh token is invalid. Get fresh tokens from https://api.slack.com/apps > "Your App Configuration Tokens". ' +
            'This can happen if storage was lost or the token was already used.',
        );
      }
      throw new Error(`Token rotation failed: ${data.error}`);
    }

    if (!data.token || !data.refresh_token) {
      throw new Error('Token rotation returned incomplete data');
    }

    this.#token = data.token;
    this.#refreshToken = data.refresh_token;

    if (this.#onTokenRotation) {
      await this.#onTokenRotation({
        token: this.#token,
        refreshToken: this.#refreshToken,
      });
    }
  }

  /**
   * Create a new Slack app from a manifest.
   */
  async createApp(manifest: SlackAppManifest): Promise<SlackAppCredentials> {
    // Ensure tokens are fresh
    await this.rotateToken();

    const response = await fetch(slackApiUrl('apps.manifest.create'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#token}`,
      },
      body: JSON.stringify({ manifest }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
      errors?: Array<{ message: string; pointer: string }>;
      response_metadata?: { messages?: string[] };
      app_id?: string;
      credentials?: {
        client_id: string;
        client_secret: string;
        signing_secret: string;
      };
      oauth_authorize_url?: string;
    };

    if (!data.ok) {
      // Slack may include detailed error info
      let errorDetails = data.error ?? 'unknown_error';
      if (data.errors?.length) {
        errorDetails += ': ' + data.errors.map(e => `${e.pointer}: ${e.message}`).join(', ');
      }
      if (data.response_metadata?.messages?.length) {
        errorDetails += ' - ' + data.response_metadata.messages.join(', ');
      }
      throw new Error(`App creation failed: ${errorDetails}`);
    }

    if (!data.app_id || !data.credentials || !data.oauth_authorize_url) {
      throw new Error('App creation returned incomplete data');
    }

    return {
      appId: data.app_id,
      clientId: data.credentials.client_id,
      clientSecret: data.credentials.client_secret,
      signingSecret: data.credentials.signing_secret,
      oauthAuthorizeUrl: data.oauth_authorize_url,
    };
  }

  /**
   * Delete a Slack app.
   */
  async deleteApp(appId: string): Promise<void> {
    await this.rotateToken();

    const response = await fetch(slackApiUrl('apps.manifest.delete'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#token}`,
      },
      body: JSON.stringify({ app_id: appId }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
    };

    if (!data.ok) {
      throw new Error(`App deletion failed: ${data.error}`);
    }
  }

  /**
   * Check whether a Slack app still exists.
   *
   * Uses the read-only `apps.manifest.export` endpoint as an existence probe.
   * Returns `false` when Slack reports the app is missing/inaccessible
   * (e.g. it was deleted from the Slack admin UI), `true` when it exports
   * successfully. Network/transport errors are re-thrown so callers can
   * distinguish "app is gone" from "couldn't reach Slack".
   */
  async appExists(appId: string): Promise<boolean> {
    await this.rotateToken();

    const response = await fetch(slackApiUrl('apps.manifest.export'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#token}`,
      },
      body: JSON.stringify({ app_id: appId }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
    };

    if (data.ok) return true;

    // Only a definitive "app is gone" answer counts as non-existence. Slack
    // returns `app_not_found` when the app was deleted and `invalid_app_id`
    // when the id is malformed. Any other error (rate limiting, auth, outage)
    // is transient — re-throw so callers don't tear down a valid installation
    // on a temporary failure.
    if (data.error === 'app_not_found' || data.error === 'invalid_app_id') {
      return false;
    }

    throw new Error(`Failed to check whether Slack app exists: ${data.error ?? 'unknown_error'}`);
  }

  /**
   * Export an existing Slack app's current manifest.
   */
  async exportManifest(appId: string): Promise<SlackAppManifest> {
    await this.rotateToken();

    const response = await fetch(`${SLACK_API_BASE}/apps.manifest.export`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#token}`,
      },
      body: JSON.stringify({ app_id: appId }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as { ok: boolean; error?: string; manifest?: SlackAppManifest };
    if (!data.ok || !data.manifest) {
      throw new Error(`App manifest export failed: ${data.error ?? 'missing_manifest'}`);
    }
    return data.manifest;
  }

  /**
   * Update an existing Slack app's manifest.
   */
  async updateApp(appId: string, manifest: SlackAppManifest): Promise<void> {
    await this.rotateToken();

    const response = await fetch(slackApiUrl('apps.manifest.update'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#token}`,
      },
      body: JSON.stringify({ app_id: appId, manifest }),
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
      errors?: Array<{ message: string; pointer: string }>;
    };

    if (!data.ok) {
      let errorDetails = data.error ?? 'unknown_error';
      if (data.errors?.length) {
        errorDetails += ': ' + data.errors.map(e => `${e.pointer}: ${e.message}`).join(', ');
      }
      throw new Error(`App manifest update failed: ${errorDetails}`);
    }
  }

  /**
   * Set the app icon via the apps.icon.set API.
   * A Slack rejection is logged and ignored unless `throwOnError` is set.
   * @see https://docs.slack.dev/reference/methods/apps.icon.set
   */
  async setAppIcon(appId: string, imageData: ArrayBuffer, { throwOnError = false } = {}): Promise<void> {
    await this.rotateToken();

    const formData = new FormData();
    formData.append('app_id', appId);
    formData.append('file', new Blob([imageData], { type: 'image/png' }), 'icon.png');

    const response = await fetch(slackApiUrl('apps.icon.set'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.#token}`,
      },
      body: formData,
      signal: AbortSignal.timeout(SLACK_API_TIMEOUT_MS),
    });

    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
    };

    if (!data.ok) {
      if (throwOnError) throw new Error(`App icon update failed: ${data.error ?? 'unknown_error'}`);
      console.warn(`[Slack] Failed to set app icon: ${data.error}`);
    }
  }
}
