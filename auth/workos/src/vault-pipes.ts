/**
 * WorkOS Pipes as a Mastra Vault credential source.
 *
 * Users connect third-party accounts (GitHub, Slack, Google, ...) through
 * WorkOS Pipes; the vault fetches a fresh access token from WorkOS for each
 * request so the token never reaches the agent, tool or sandbox.
 *
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { CredentialSource, CredentialSourceRequest, ResolvedCredential } from '@internal/auth/vault';
import { WorkOS } from '@workos-inc/node';

export interface WorkOSPipesSourceOptions {
  /** Source id referenced by grants. Defaults to `workos-pipes`. */
  id?: string;
  apiKey?: string;
  clientId?: string;
  /** Pre-built client; takes precedence over `apiKey`/`clientId`. */
  workos?: WorkOS;
}

/** Thrown when the user has not connected the integration or must re-authorize it. */
export class WorkOSPipesConnectionError extends Error {
  constructor(
    readonly provider: string,
    readonly reason: 'needs_reauthorization' | 'not_installed',
  ) {
    super(`WorkOS Pipes connection for "${provider}" is unavailable: ${reason}`);
    this.name = 'WorkOSPipesConnectionError';
  }
}

/**
 * Grant params:
 * - `provider` (required): Pipes integration slug, e.g. `github`.
 * - `connectionOwner`: `user` (default) or `organization` for an org-shared connection.
 * - `connectedAccountId`: pick one connection when the user has several.
 *
 * Pipes is keyed by WorkOS user id, so the session's `user.id` must be a WorkOS user id.
 */
export class WorkOSPipesSource implements CredentialSource {
  readonly id: string;
  #workos: WorkOS;

  constructor(opts: WorkOSPipesSourceOptions = {}) {
    this.id = opts.id ?? 'workos-pipes';
    const apiKey = opts.apiKey ?? process.env.WORKOS_API_KEY;
    const clientId = opts.clientId ?? process.env.WORKOS_CLIENT_ID;
    if (!opts.workos && !apiKey) throw new Error('WorkOSPipesSource requires a WorkOS API key or client');
    this.#workos = opts.workos ?? new WorkOS(apiKey, { clientId });
  }

  github() {
    return {
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'source' as const, source: this.id, params: { provider: 'github' } },
    };
  }

  githubGit() {
    return { ...this.github(), label: 'GitHub Git', hosts: ['github.com'] };
  }

  async resolve({ grant, session, request }: CredentialSourceRequest): Promise<ResolvedCredential> {
    const params = grant.credential.type === 'source' ? grant.credential.params : {};
    const provider = params.provider;
    if (typeof provider !== 'string') throw new Error(`Grant ${grant.id} is missing the "provider" param`);
    if (!session.user) throw new Error('WorkOS Pipes requires a session user');
    const connectionOwner = params.connectionOwner === 'organization' ? 'organization' : 'user';

    const res = await this.#workos.pipes.getAccessToken({
      provider,
      userId: session.user.id,
      organizationId: connectionOwner === 'organization' ? session.orgId : undefined,
      connectionOwner,
      connectedAccountId: typeof params.connectedAccountId === 'string' ? params.connectedAccountId : undefined,
    });
    if (!res.active) throw new WorkOSPipesConnectionError(provider, res.error);

    return {
      headers: {
        authorization:
          provider === 'github' && request.url.hostname === 'github.com'
            ? `Basic ${btoa(`x-access-token:${res.accessToken.accessToken}`)}`
            : `Bearer ${res.accessToken.accessToken}`,
      },
      expiresAt: res.accessToken.expiresAt ? new Date(res.accessToken.expiresAt) : undefined,
    };
  }
}
