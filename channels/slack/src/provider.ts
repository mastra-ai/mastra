import * as crypto from 'node:crypto';
import { coreFeatures } from '@mastra/core/features';
import type { Mastra } from '@mastra/core/mastra';
import {
  type ChannelProvider,
  type ChannelPlatformInfo,
  type ChannelInstallationInfo,
  type ChannelConnectResult,
  type ChannelAdapterConfig,
  AgentChannels,
  AgentControllerChannels,
  resolveWaitUntil,
} from '@mastra/core/channels';
import type { AgentController } from '@mastra/core/agent-controller';
import { EntityType, SpanType, getOrCreateSpan } from '@mastra/core/observability';
import type { AIBaseAttributes } from '@mastra/core/observability';
import type { ApiRoute, ContextWithMastra } from '@mastra/core/server';
import type { ChannelsStorage, ChannelInstallation, MastraCompositeStore } from '@mastra/core/storage';
import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';

import { SlackManifestClient, slackApiUrl } from './client';
import { verifySlackRequest, parseSlackFormBody, encrypt, decrypt } from './crypto';
import { buildManifest, DEFAULT_BOT_SCOPES } from './manifest';
import type { ApprovalCardStore } from './block-kit';
import { withNativeCards } from './native-cards';
import {
  SlackInstallationDataSchema,
  SlackPendingDataSchema,
  SlackConfigDataSchema,
  type SlackInstallation,
  type SlackPendingInstallation,
  type SlackConfigTokens,
  type SlackOwnerType,
  type StoredSlashCommand,
} from './schemas';
import type { SlackProviderConfig, SlashCommandConfig, SlackConnectOptions, SlackAdapterChannelConfig } from './types';

const PLATFORM = 'slack';

const NO_STORAGE_MESSAGE =
  '[Slack] No storage available. SlackProvider requires persistent storage, configure a storage backend on your Mastra instance. See https://mastra.ai/docs/storage';

/**
 * Which branch a config-drift check took. Recorded on the installation's
 * restore span so a slow initialization names its work in a trace.
 */
type DriftCheckOutcome =
  | 'skipped_agent_controller'
  | 'skipped_no_agent'
  | 'matched'
  | 'updated'
  | 'removed_stale'
  | 'failed';

/**
 * Remove trailing slashes from a base URL so callback paths like
 * `${baseUrl}/slack/oauth/callback` don't produce double slashes when the
 * configured value (e.g. MASTRA_BASE_URL) includes a trailing slash.
 */
export function stripTrailingSlash(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return end === url.length ? url : url.slice(0, end);
}

/**
 * Resolve the per-adapter config applied to the Slack entry in
 * `AgentChannels.adapters`. Top-level fields on `SlackProviderConfig` win;
 * the deprecated `adapterConfig` is merged in as a fallback for backwards
 * compatibility. Undefined values are filtered so they don't clobber the
 * fallback or preserved options.
 */
export function resolveSlackAdapterConfig(channelConfig: SlackProviderConfig): SlackAdapterChannelConfig {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- intentional read of deprecated alias for back-compat
  const {
    adapterConfig,
    cors,
    gateway,
    formatError,
    streaming: topLevelStreaming,
    textFormat,
    textDisplay,
    typingStatus,
    toolApprovers,
    toolDisplay: topLevelToolDisplay,
    generativeUI,
    replyMode,
    threadLink,
  } = channelConfig;
  const topLevel = {
    cors,
    gateway,
    formatError,
    streaming: topLevelStreaming,
    textFormat,
    textDisplay,
    typingStatus,
    toolApprovers,
    toolDisplay: topLevelToolDisplay,
    generativeUI,
    replyMode,
    threadLink,
  };
  const filteredTopLevel = Object.fromEntries(Object.entries(topLevel).filter(([, value]) => value !== undefined));
  const filteredAdapterConfig = Object.fromEntries(
    Object.entries(adapterConfig ?? {}).filter(([, value]) => value !== undefined),
  );
  // SlackProvider opinionated defaults — these render well in Slack's AI Assistant UI
  // but aren't appropriate for every platform, so they live here rather than in core.
  //   - `streaming: true`         — Slack supports native message streaming.
  //   - `toolDisplay: 'grouped'`  — tools collapse into a single "Thinking Steps" widget (streaming only).
  // Users can opt out of any of these by passing the field at the top level (or via `adapterConfig`).
  // Keep in sync with the `@default` JSDoc on `SlackAdapterChannelConfig` in ./types.ts.
  const merged = { ...filteredAdapterConfig, ...filteredTopLevel } as Partial<SlackAdapterChannelConfig>;
  const streaming = merged.streaming ?? true;
  // Reply mode keeps tool calls out of the thread. Otherwise `'grouped'`, which
  // requires streaming; fall back to `'cards'` when streaming is off.
  const toolDisplay = merged.toolDisplay ?? (merged.replyMode ? 'hidden' : streaming ? 'grouped' : 'cards');
  return {
    ...merged,
    streaming,
    toolDisplay,
  } as SlackAdapterChannelConfig;
}

/**
 * Create a hash of the agent config for change detection.
 * Uses the resolved app name (config.name ?? agentName) to detect renames.
 * Includes the default bot scope set so scope additions in a new @mastra/slack
 * version trigger a manifest drift update for existing apps.
 */
export function hashConfig(
  opts: { description?: string; slashCommands?: SlackConnectOptions['slashCommands'] },
  baseUrl: string,
  resolvedAppName: string,
  resolvedDescription: string,
  scopes: readonly string[] = DEFAULT_BOT_SCOPES,
): string {
  const normalized = JSON.stringify({
    name: resolvedAppName,
    description: resolvedDescription,
    slashCommands: opts.slashCommands,
    baseUrl,
    scopes: [...scopes],
  });
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Resolve the channels storage domain from a Mastra-level store, creating the
 * tables if needed. Shared by the runtime path ({@link SlackProvider.initialize})
 * and the storage-only listing, which must not build the runtime.
 */
async function resolveChannelsStorage(storage: MastraCompositeStore): Promise<ChannelsStorage | undefined> {
  await storage.init();
  return (await storage.getStore('channels')) as ChannelsStorage | undefined;
}

/**
 * Slack channel integration for Mastra.
 *
 * Handles:
 * - Programmatic Slack app creation via manifest API
 * - OAuth flow for Slack workspace installations
 * - Webhook routing for events and slash commands
 * - Message handling via @chat-adapter/slack
 *
 * @example
 * ```ts
 * import { SlackProvider } from '@mastra/slack';
 *
 * // With credentials at construction
 * const slack = new SlackProvider({
 *   refreshToken: process.env.SLACK_APP_CONFIG_REFRESH_TOKEN,
 * });
 *
 * // Or configure later (e.g., credentials from UI or vault)
 * const slack = new SlackProvider();
 * await slack.configure({ refreshToken: 'xoxe-1-...' });
 *
 * const mastra = new Mastra({
 *   agents: { myAgent },
 *   channels: { slack },
 * });
 *
 * // Connect an agent to Slack (creates app, returns OAuth connect result)
 * const result = await slack.connect('my-agent', {
 *   name: 'My Bot',
 *   slashCommands: ['/ask', '/help'],
 * });
 * if (result.type === 'oauth') {
 *   // Redirect user to result.authorizationUrl
 * }
 * ```
 */
export class SlackProvider implements ChannelProvider {
  readonly id = 'slack';
  readonly #channelConfig: SlackProviderConfig;
  #storage!: ChannelsStorage;
  #storageResolved = false;
  #manifestClient?: SlackManifestClient;

  /** SlackAdapter instances keyed by installation ID */
  readonly #adapters = new Map<string, SlackAdapter>();

  #mastra?: Mastra;
  #baseUrl?: string;
  #initPromise: Promise<void> | null = null;

  constructor(config: SlackProviderConfig = {}) {
    // The peer range admits cores that accept dispatchAgent and ignore it, which would
    // silently run every thread on the default agent.
    if (config.dispatchAgent && !coreFeatures.has('channel-dispatch-agent')) {
      throw new Error('dispatchAgent requires a newer @mastra/core. Upgrade @mastra/core alongside @mastra/slack.');
    }
    this.#channelConfig = config;
    this.#baseUrl = config.baseUrl;

    if (config.tokenResolver) {
      // Delegated mode: an external credential manager owns the refresh
      // cycle. The manifest client asks the resolver for a fresh access
      // token before each call and never rotates tokens itself.
      this.#manifestClient = new SlackManifestClient({
        tokenResolver: config.tokenResolver,
      });
    } else if (config.refreshToken) {
      // If refresh token is provided at construction, initialize the manifest client immediately
      this.#initManifestClient(config.token ?? '', config.refreshToken);
    }
  }

  /**
   * Provide or clear Slack App Configuration credentials at runtime.
   *
   * Use this when credentials aren't available at construction time — for example,
   * when they're entered through the Editor UI or loaded from a vault.
   *
   * Pass `null` to clear credentials and delete stored tokens.
   *
   * @example
   * ```ts
   * const slack = new SlackProvider();
   * // Provide credentials (persists to storage immediately):
   * await slack.configure({ refreshToken: 'xoxe-1-...' });
   * // Clear credentials and stored tokens:
   * await slack.configure(null);
   * ```
   */
  async configure(credentials: { refreshToken: string; token?: string } | null): Promise<void> {
    if (this.#channelConfig.tokenResolver) {
      throw new Error(
        'SlackProvider was constructed with a tokenResolver — credentials are managed externally and cannot be configured manually.',
      );
    }
    if (credentials === null) {
      this.#manifestClient = undefined;
      return this.#deleteConfigTokens();
    }
    this.#initManifestClient(credentials.token ?? '', credentials.refreshToken);
    await this.#saveConfigTokens(
      this.#encryptConfigTokens({
        token: credentials.token ?? '',
        refreshToken: credentials.refreshToken,
        updatedAt: new Date(),
      }),
    );
  }

  /**
   * Create or replace the manifest client with new credentials.
   */
  #initManifestClient(token: string, refreshToken: string): void {
    this.#manifestClient = new SlackManifestClient({
      token,
      refreshToken,
      onTokenRotation: async tokens => {
        await this.#saveConfigTokens(
          this.#encryptConfigTokens({
            token: tokens.token,
            refreshToken: tokens.refreshToken,
            updatedAt: new Date(),
          }),
        );
      },
    });
  }

  /**
   * Normalize slash command config (string -> full config object).
   */
  #normalizeCommand(cmd: string | SlashCommandConfig): StoredSlashCommand {
    if (typeof cmd === 'string') {
      return {
        command: cmd,
        description: `Run ${cmd}`,
        prompt: '{{text}}',
      };
    }
    return {
      ...cmd,
      prompt: cmd.prompt ?? '{{text}}',
    };
  }

  /**
   * Normalize all slash commands in a config.
   */
  #normalizeCommands(commands?: (string | SlashCommandConfig)[]): StoredSlashCommand[] {
    return (commands ?? []).map(cmd => this.#normalizeCommand(cmd));
  }

  // ===========================================================================
  // Mastra Integration
  // ===========================================================================

  /**
   * Called by Mastra when this channel is registered.
   * @internal
   */
  __attach(mastra: Mastra): void {
    // If attaching to a different Mastra instance (e.g., hot reload), reset initialization
    // so we re-register adapters with the new AgentChannels instances
    if (this.#mastra && this.#mastra !== mastra) {
      this.#initPromise = null;
    }
    this.#mastra = mastra;
  }

  // ===========================================================================
  // Encryption Helpers
  // ===========================================================================

  /**
   * Get the encryption key from config or environment.
   */
  #getEncryptionKey(): string | undefined {
    return this.#channelConfig.encryptionKey ?? process.env.MASTRA_ENCRYPTION_KEY;
  }

  /**
   * Encrypt secrets in a pending installation before storage.
   */
  #encryptPendingInstallation(pending: SlackPendingInstallation): SlackPendingInstallation {
    const key = this.#getEncryptionKey();
    if (!key) return pending;

    return {
      ...pending,
      clientSecret: encrypt(pending.clientSecret, key),
      signingSecret: encrypt(pending.signingSecret, key),
    };
  }

  /**
   * Decrypt secrets from a pending installation after loading.
   */
  #decryptPendingInstallation(pending: SlackPendingInstallation): SlackPendingInstallation {
    const key = this.#getEncryptionKey();
    if (!key) return pending;

    return {
      ...pending,
      clientSecret: decrypt(pending.clientSecret, key),
      signingSecret: decrypt(pending.signingSecret, key),
    };
  }

  /**
   * Encrypt secrets in an installation before storage.
   */
  #encryptInstallation(installation: SlackInstallation): SlackInstallation {
    const key = this.#getEncryptionKey();
    if (!key) return installation;

    return {
      ...installation,
      clientSecret: encrypt(installation.clientSecret, key),
      signingSecret: encrypt(installation.signingSecret, key),
      botToken: encrypt(installation.botToken, key),
    };
  }

  /**
   * Decrypt secrets from an installation after loading.
   */
  #decryptInstallation(installation: SlackInstallation): SlackInstallation {
    const key = this.#getEncryptionKey();
    if (!key) return installation;

    return {
      ...installation,
      clientSecret: decrypt(installation.clientSecret, key),
      signingSecret: decrypt(installation.signingSecret, key),
      botToken: decrypt(installation.botToken, key),
    };
  }

  /**
   * Encrypt config tokens before storage.
   */
  #encryptConfigTokens(tokens: SlackConfigTokens): SlackConfigTokens {
    const key = this.#getEncryptionKey();
    if (!key) return tokens;

    return {
      ...tokens,
      token: tokens.token ? encrypt(tokens.token, key) : undefined,
      refreshToken: encrypt(tokens.refreshToken, key),
    };
  }

  /**
   * Decrypt config tokens after loading.
   */
  #decryptConfigTokens(tokens: SlackConfigTokens): SlackConfigTokens {
    const key = this.#getEncryptionKey();
    if (!key) return tokens;

    return {
      ...tokens,
      token: tokens.token ? decrypt(tokens.token, key) : undefined,
      refreshToken: decrypt(tokens.refreshToken, key),
    };
  }

  /**
   * Get storage, resolving to Mastra's channels storage if available.
   * This is called lazily to ensure we use persistent storage when Mastra is attached.
   */
  #storagePromise: Promise<ChannelsStorage> | null = null;

  async #getStorage(): Promise<ChannelsStorage> {
    // Already resolved
    if (this.#storageResolved) {
      return this.#storage;
    }

    // Deduplicate concurrent resolution attempts
    if (this.#storagePromise) {
      return this.#storagePromise;
    }

    this.#storagePromise = this.#resolveStorage();
    try {
      return await this.#storagePromise;
    } finally {
      this.#storagePromise = null;
    }
  }

  async #resolveStorage(): Promise<ChannelsStorage> {
    // Try to get Mastra's channels storage
    if (this.#mastra) {
      try {
        const store = this.#mastra.getStorage?.();
        if (store) {
          // Ensure storage is initialized (creates tables if needed)
          const channelsStorage = await resolveChannelsStorage(store);
          if (channelsStorage) {
            this.#storage = channelsStorage;
            this.#storageResolved = true;
            return this.#storage;
          }
        }
      } catch (err) {
        throw new Error(
          '[Slack] Failed to resolve Mastra storage. Ensure your Mastra instance has storage configured (e.g. LibSQLStore or PostgresStore). See https://mastra.ai/docs/storage',
          { cause: err },
        );
      }
    }

    throw new Error(NO_STORAGE_MESSAGE);
  }

  // ===========================================================================
  // Storage Helpers - Parse/serialize between ChannelInstallation and typed Slack data
  // ===========================================================================

  /**
   * Parse a ChannelInstallation record into a typed SlackInstallation.
   */
  #parseInstallation(record: ChannelInstallation): SlackInstallation {
    const data = SlackInstallationDataSchema.parse(record.data);
    return {
      id: record.id,
      agentId: record.agentId,
      webhookId: record.webhookId ?? '',
      configHash: record.configHash ?? '',
      installedAt: record.createdAt,
      ...data,
    };
  }

  /**
   * Parse a ChannelInstallation record (status='pending') into a typed SlackPendingInstallation.
   */
  #parsePendingInstallation(record: ChannelInstallation): SlackPendingInstallation {
    const data = SlackPendingDataSchema.parse(record.data);
    return {
      id: record.id,
      agentId: record.agentId,
      webhookId: record.webhookId ?? '',
      configHash: record.configHash ?? '',
      createdAt: record.createdAt,
      ...data,
    };
  }

  /**
   * Get an active installation for an agent.
   */
  async #getInstallation(agentId: string): Promise<SlackInstallation | null> {
    const storage = await this.#getStorage();
    const record = await storage.getInstallationByAgent(PLATFORM, agentId);
    if (!record || record.status !== 'active') return null;
    return this.#parseInstallation(record);
  }

  /**
   * Get an installation by webhook ID.
   */
  async #getInstallationByWebhookId(webhookId: string): Promise<SlackInstallation | null> {
    const storage = await this.#getStorage();
    const record = await storage.getInstallationByWebhookId(webhookId);
    if (!record || record.platform !== PLATFORM || record.status !== 'active') return null;
    return this.#parseInstallation(record);
  }

  /**
   * Save an active installation.
   */
  async #saveInstallation(installation: SlackInstallation): Promise<void> {
    const storage = await this.#getStorage();
    await storage.saveInstallation({
      id: installation.id,
      platform: PLATFORM,
      agentId: installation.agentId,
      status: 'active',
      webhookId: installation.webhookId,
      configHash: installation.configHash,
      data: {
        ownerType: installation.ownerType,
        appId: installation.appId,
        clientId: installation.clientId,
        clientSecret: installation.clientSecret,
        signingSecret: installation.signingSecret,
        teamId: installation.teamId,
        teamName: installation.teamName,
        botToken: installation.botToken,
        botUserId: installation.botUserId,
        name: installation.name,
        description: installation.description,
        slashCommands: installation.slashCommands,
        approvalCard: installation.approvalCard,
      },
      createdAt: installation.installedAt,
      updatedAt: new Date(),
    });
  }

  /**
   * List all active installations.
   */
  async #listInstallations(): Promise<SlackInstallation[]> {
    const storage = await this.#getStorage();
    const records = await storage.listInstallations(PLATFORM);
    return records.filter(r => r.status === 'active').map(r => this.#parseInstallation(r));
  }

  /**
   * Get a pending installation by ID (used for OAuth state lookup).
   */
  async #getPendingInstallationById(id: string): Promise<SlackPendingInstallation | null> {
    const storage = await this.#getStorage();
    const record = await storage.getInstallation(id);
    if (!record || record.status !== 'pending') return null;
    return this.#parsePendingInstallation(record);
  }

  /**
   * Save a pending installation.
   */
  async #savePendingInstallation(pending: SlackPendingInstallation): Promise<void> {
    const storage = await this.#getStorage();
    await storage.saveInstallation({
      id: pending.id,
      platform: PLATFORM,
      agentId: pending.agentId,
      status: 'pending',
      webhookId: pending.webhookId,
      configHash: pending.configHash,
      data: {
        ownerType: pending.ownerType,
        appId: pending.appId,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        signingSecret: pending.signingSecret,
        authorizationUrl: pending.authorizationUrl,
        name: pending.name,
        description: pending.description,
        slashCommands: pending.slashCommands,
        redirectUrl: pending.redirectUrl,
      },
      createdAt: pending.createdAt,
      updatedAt: new Date(),
    });
  }

  /**
   * Save config tokens.
   */
  async #saveConfigTokens(tokens: SlackConfigTokens): Promise<void> {
    const storage = await this.#getStorage();
    await storage.saveConfig({
      platform: PLATFORM,
      data: {
        token: tokens.token,
        refreshToken: tokens.refreshToken,
      },
      updatedAt: tokens.updatedAt,
    });
  }

  /**
   * Delete stored config tokens.
   */
  async #deleteConfigTokens(): Promise<void> {
    const storage = await this.#getStorage();
    await storage.deleteConfig(PLATFORM);
  }

  /**
   * Get config tokens.
   */
  async #getConfigTokens(): Promise<SlackConfigTokens | null> {
    const storage = await this.#getStorage();
    const config = await storage.getConfig(PLATFORM);
    if (!config) return null;
    const data = SlackConfigDataSchema.parse(config.data);
    return {
      ...data,
      updatedAt: config.updatedAt,
    };
  }

  /**
   * Delete an installation by ID.
   */
  async #deleteInstallation(id: string): Promise<void> {
    const storage = await this.#getStorage();
    await storage.deleteInstallation(id);
  }

  // ===========================================================================
  // Base URL
  // ===========================================================================

  /**
   * Get the base URL for webhook callbacks.
   * Prefers explicit config, then Mastra server public-URL overrides, then the
   * `MASTRA_SERVER_URL` env var, then derives from the server bind config.
   */
  #getBaseUrl(): string | undefined {
    // Explicit config takes precedence
    if (this.#baseUrl) {
      return stripTrailingSlash(this.#baseUrl);
    }

    const server = this.#mastra?.getServer();

    // MASTRA_SERVER_URL is the server's public URL (deployment platforms
    // inject it). It beats bind-address derivation — a deployed server binds
    // 0.0.0.0, which is never reachable for OAuth callbacks or webhooks — but
    // explicit `server.studio*` overrides in user config still win.
    const hasPublicOverride =
      server?.studioHost != null || server?.studioPort != null || server?.studioProtocol != null;
    const envUrl = process.env.MASTRA_SERVER_URL?.trim();
    if (!hasPublicOverride && envUrl) {
      return stripTrailingSlash(envUrl);
    }

    // Derive from Mastra server config + environment
    // process.env.PORT is set by the CLI with the actual resolved port
    // (e.g. 4112 if 4111 was taken), so it's more reliable than server config
    const protocol = server?.studioProtocol ?? 'http';
    const host = server?.studioHost ?? server?.host ?? process.env.MASTRA_HOST ?? 'localhost';
    const port = server?.studioPort ?? server?.port ?? (Number(process.env.PORT) || 4111);

    // Don't include port for standard ports
    const includePort = !((protocol === 'https' && port === 443) || (protocol === 'http' && port === 80));

    return includePort ? `${protocol}://${host}:${port}` : `${protocol}://${host}`;
  }

  /**
   * Set the base URL for webhook callbacks.
   * Only needed if not using Mastra server config.
   */
  setBaseUrl(baseUrl: string): void {
    this.#baseUrl = stripTrailingSlash(baseUrl);
  }

  /**
   * Restore active Slack installations from storage.
   *
   * For each active installation in the database, this creates a SlackAdapter
   * and injects AgentChannels into the corresponding Agent so it can receive
   * Slack events immediately on startup.
   *
   * Does NOT auto-provision new apps. Use `connect(agentId, options)` to
   * create a new Slack app for an agent.
   */
  async initialize(): Promise<void> {
    if (!this.#mastra) {
      throw new Error('SlackProvider not attached to Mastra. Call __attach() first.');
    }

    // Concurrent callers share the same in-flight initialization
    if (this.#initPromise) return this.#initPromise;

    this.#initPromise = this.#doInitialize();

    try {
      await this.#initPromise;
    } catch (err) {
      // Allow retry on failure
      this.#initPromise = null;
      throw err;
    }
  }

  async #doInitialize(): Promise<void> {
    // A cold initialization is the expensive path in a trace (adapter restore
    // plus a drift check per installation). The span is a no-op when the
    // attached Mastra has no observability instance configured.
    const span = getOrCreateSpan({
      type: SpanType.GENERIC,
      name: 'slack.initialize',
      attributes: { provider: PLATFORM } as AIBaseAttributes,
      mastra: this.#mastra,
    });

    try {
      // Load stored tokens if available (these are fresher than constructor
      // tokens). Skipped in delegated mode — the tokenResolver is the single
      // source of truth and stored tokens must not override it.
      const storedTokensEncrypted = this.#channelConfig.tokenResolver ? null : await this.#getConfigTokens();
      if (storedTokensEncrypted) {
        const storedTokens = this.#decryptConfigTokens(storedTokensEncrypted);
        console.log(`[Slack] Using stored config tokens (updated ${storedTokens.updatedAt.toISOString()})`);
        if (this.#manifestClient) {
          this.#manifestClient.setTokens({
            token: storedTokens.token ?? '',
            refreshToken: storedTokens.refreshToken,
          });
        } else {
          // No constructor credentials — bootstrap from storage
          this.#initManifestClient(storedTokens.token ?? '', storedTokens.refreshToken);
        }
      }

      // Restore all active installations from storage
      const baseUrl = this.#getBaseUrl();
      const allInstallations = await this.#listInstallations();
      for (const installationEncrypted of allInstallations) {
        const installationSpan = span?.createChildSpan({
          type: SpanType.GENERIC,
          name: 'slack.installation.restore',
          entityId: installationEncrypted.id,
          attributes: { provider: PLATFORM } as AIBaseAttributes,
        });

        try {
          const installation = this.#decryptInstallation(installationEncrypted);
          await this.#activateAdapter(installation);

          // Check if the agent config has changed since last connect
          const drift = baseUrl ? await this.#checkConfigDrift(installation, baseUrl) : 'not_checked';
          installationSpan?.end({ output: { drift } });

          console.log(
            `[Slack] ✓ App "${installation.name ?? installation.agentId}" (${installation.appId}) connected to workspace "${installation.teamName ?? installation.teamId}"`,
          );
        } catch (err) {
          installationSpan?.error({ error: err as Error, endSpan: true });
          console.error(`[Slack] Failed to restore installation "${installationEncrypted.id}":`, err);
        }
      }

      span?.end({ output: { installations: allInstallations.length } });
    } catch (err) {
      span?.error({ error: err as Error, endSpan: true });
      throw err;
    }
  }

  /**
   * Activate a SlackAdapter for an installation.
   * Creates and injects AgentChannels into the Agent if needed.
   */
  async #activateAdapter(installation: SlackInstallation): Promise<void> {
    const isController = installation.ownerType === 'agentController';
    const controller = isController ? this.#resolveAgentController(installation.agentId) : undefined;
    const agent = isController ? undefined : this.#resolveAgent(installation.agentId);

    // Resolve display name: override > agent name > owner id
    const displayName = installation.name || agent?.name || installation.agentId;

    const adapter = this.#createAdapter(installation, displayName);

    this.#adapters.set(installation.id, adapter);

    // Create/get channels and register the adapter. Controllers route inbound
    // messages into controller sessions via AgentControllerChannels; plain
    // agents route into the agent via AgentChannels.
    if (controller && this.#mastra) {
      const controllerChannels = this.#createAgentControllerChannels(controller, adapter);
      await controllerChannels.initialize(this.#mastra);
    } else if (agent && this.#mastra) {
      const agentChannels = this.#createAgentChannels(agent, adapter);
      await agentChannels.initialize(this.#mastra);
    }
  }

  /**
   * Check if the agent's config has drifted from the stored installation hash.
   * If it has, update the Slack app manifest to match the current agent state.
   */
  async #checkConfigDrift(installation: SlackInstallation, baseUrl: string): Promise<DriftCheckOutcome> {
    // Controller-owned installs don't derive manifest config from an agent yet;
    // skip drift checks for them.
    if (installation.ownerType === 'agentController') return 'skipped_agent_controller';
    const agent = this.#resolveAgent(installation.agentId);
    if (!agent) return 'skipped_no_agent';

    // Resolve current values: stored overrides (from connect()) > code-defined > defaults
    const resolvedAppName = installation.name ?? agent.name ?? installation.agentId;
    const resolvedDescription = installation.description || agent.getDescription() || 'AI assistant powered by Mastra';
    const currentHash = hashConfig(
      { slashCommands: installation.slashCommands },
      baseUrl,
      resolvedAppName,
      resolvedDescription,
    );

    if (currentHash === installation.configHash) return 'matched';

    console.log(`[Slack] Config drift detected for "${installation.agentId}" — updating manifest...`);

    try {
      const manifest = buildManifest({
        name: resolvedAppName,
        description: resolvedDescription,
        webhookUrl: `${baseUrl}/slack/events/${installation.webhookId}`,
        oauthRedirectUrl: `${baseUrl}/slack/oauth/callback`,
        commandsUrl: `${baseUrl}/slack/commands/${installation.webhookId}`,
        slashCommands: installation.slashCommands?.map(cmd => ({
          command: cmd.command,
          description: cmd.description ?? `Run ${cmd.command}`,
          usageHint: cmd.usageHint,
        })),
      });

      await this.#requireManifestClient().updateApp(installation.appId, manifest);

      // Persist the new hash (keep stored overrides unchanged)
      const updated: SlackInstallation = { ...installation, configHash: currentHash };
      await this.#saveInstallation(this.#encryptInstallation(updated));

      console.log(
        `[Slack] ✓ Manifest updated for app "${installation.name ?? installation.agentId}" (${installation.appId})`,
      );
      return 'updated';
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isAppGone = errMsg.includes('app_not_found') || errMsg.includes('no_permission');

      if (isAppGone) {
        console.warn(
          `[Slack] App ${installation.appId} for "${installation.agentId}" appears deleted from Slack — removing stale installation`,
        );
        // Clean up local state
        await this.#disconnectAdapter(installation.id);
        await this.#deleteInstallation(installation.id);
      } else {
        console.error(`[Slack] Failed to update manifest for "${installation.agentId}":`, err);
      }
      return isAppGone ? 'removed_stale' : 'failed';
    }
  }

  /**
   * The installation's saved approval card, read from storage on every approval
   * so a card saved on one server shows on all of them.
   */
  #approvalCardStore(installationId: string): ApprovalCardStore {
    const load = async () => {
      const record = await (await this.#getStorage()).getInstallation(installationId);
      return record?.status === 'active' && record.platform === PLATFORM ? this.#parseInstallation(record) : null;
    };
    return {
      get: async () => (await load())?.approvalCard,
      set: async approvalCard => {
        const installation = await load();
        if (!installation) throw new Error('This Slack app is no longer installed.');
        // Stored as it is: the record is already encrypted.
        await this.#saveInstallation({ ...installation, approvalCard });
      },
    };
  }

  /** Create the SlackAdapter for an installation with the provider's forwarded options. */
  #createAdapter(installation: SlackInstallation, userName: string): SlackAdapter {
    const adapter = createSlackAdapter({
      logger: this.#channelConfig.logger,
      botToken: installation.botToken,
      botUserId: installation.botUserId,
      signingSecret: installation.signingSecret,
      userName,
    });
    return withNativeCards(adapter, this.#channelConfig.nativeCards ?? true, this.#approvalCardStore(installation.id));
  }

  /** Drop an installation's adapter, also from the agent's channels, so later channels don't bring it back. */
  async #disconnectAdapter(installationId: string): Promise<void> {
    const adapter = this.#adapters.get(installationId);
    this.#adapters.delete(installationId);
    if (adapter) await this.#mastra?.__disconnectChannelAdapter?.(adapter);
  }

  /**
   * Extract the AgentChannels fields the provider forwards. `adapters` and
   * `userName` are applied separately by `#createAgentChannels`. Undefined
   * values are filtered out so the merge in `#createAgentChannels` does not
   * clobber options preserved from an existing `AgentChannels`.
   */
  #forwardedChannelOptions() {
    const {
      handlers,
      inlineMedia,
      inlineLinks,
      state,
      threadContext,
      tools,
      chatOptions,
      resolveResourceId,
      resolveThreadId,
    } = this.#channelConfig;
    const candidate = {
      handlers,
      inlineMedia,
      inlineLinks,
      state,
      threadContext,
      tools,
      chatOptions,
      resolveResourceId,
      resolveThreadId,
    };
    return Object.fromEntries(Object.entries(candidate).filter(([, value]) => value !== undefined));
  }

  /** See {@link resolveSlackAdapterConfig}. */
  #resolveSlackAdapterConfig(): SlackAdapterChannelConfig {
    return resolveSlackAdapterConfig(this.#channelConfig);
  }

  /**
   * Create AgentChannels for an agent with the Slack adapter.
   * SlackProvider owns the AgentChannels lifecycle for platform-managed agents.
   *
   * If the agent already has an `AgentChannels` (e.g. the author configured a
   * Discord adapter directly on `agent.channels`), we preserve its config and
   * adapters and merge Slack in alongside them. Core hands the open
   * connections over when the new instance initializes.
   */
  #createAgentChannels(agent: any, adapter: SlackAdapter): AgentChannels {
    const adapterConfig = this.#resolveSlackAdapterConfig();
    // The spread merges fields from a SlackAdapterChannelConfig union; TS can't
    // confirm which branch the runtime object satisfies, but the merge always
    // produces a valid ChannelAdapterConfig at runtime.
    const slackEntry = (Object.keys(adapterConfig).length > 0 ? { adapter, ...adapterConfig } : adapter) as
      | ChannelAdapterConfig
      | SlackAdapter;
    const existing = agent.getChannels() as AgentChannels | undefined;
    const existingConfig = existing?.channelConfig;
    const { dispatchAgent } = this.#channelConfig;
    const agentChannels = new AgentChannels({
      ...existingConfig,
      ...this.#forwardedChannelOptions(),
      ...(dispatchAgent ? { dispatchAgent } : {}),
      adapters: { ...existingConfig?.adapters, slack: slackEntry },
      userName: agent.name,
    });
    agent.setChannels(agentChannels);
    return agentChannels;
  }

  /**
   * Controller-parallel of {@link #createAgentChannels}: build a fresh
   * {@link AgentControllerChannels} that preserves any config the controller
   * already had (including other adapters) and layers this Slack adapter on,
   * then swap it onto the controller via `setChannels`. Mirrors the agent path
   * — a superset merge, not a mutation of the live instance.
   *
   * The swap discards the old instance's in-memory `autoApproveResourceIds`
   * tracking. That's fine: the set is refreshed on every inbound message, and
   * Slack renders approval buttons anyway so it stays empty here.
   */
  #createAgentControllerChannels(controller: AgentController<any>, adapter: SlackAdapter): AgentControllerChannels {
    const adapterConfig = this.#resolveSlackAdapterConfig();
    const slackEntry = (Object.keys(adapterConfig).length > 0 ? { adapter, ...adapterConfig } : adapter) as
      | ChannelAdapterConfig
      | SlackAdapter;
    const existing = controller.getChannels() as AgentControllerChannels | null;
    const existingConfig = existing?.channelConfig;
    const controllerChannels = new AgentControllerChannels({
      ...existingConfig,
      ...this.#forwardedChannelOptions(),
      adapters: { ...existingConfig?.adapters, slack: slackEntry },
      userName: controller.id,
    });
    controller.setChannels(controllerChannels);
    return controllerChannels;
  }

  /**
   * Resolve the live channels instance that should handle an incoming webhook
   * for this installation, branching on `ownerType`. Reuses an existing
   * instance when it already carries the current adapter (e.g. from startup
   * activation), otherwise builds a fresh one and initializes it. Returns null
   * when the owner (agent or controller) can't be resolved.
   */
  async #resolveChannelsForInstallation(
    installation: SlackInstallation,
    currentAdapter: SlackAdapter,
  ): Promise<AgentChannels | null> {
    if (!this.#mastra) {
      console.error('[Slack] Mastra not attached');
      return null;
    }

    if (installation.ownerType === 'agentController') {
      const controller = this.#resolveAgentController(installation.agentId);
      if (!controller) {
        console.error(`[Slack] Agent controller "${installation.agentId}" not found`);
        return null;
      }
      let channels = controller.getChannels();
      if (!channels || channels.adapters.slack !== currentAdapter) {
        channels = this.#createAgentControllerChannels(controller, currentAdapter);
        this.#startChannels(channels, this.#mastra);
      }
      return channels;
    }

    const agent = this.#resolveAgent(installation.agentId);
    if (!agent) {
      console.error(`[Slack] Agent "${installation.agentId}" not found`);
      return null;
    }
    let channels = agent.getChannels();
    if (!channels || channels.adapters.slack !== currentAdapter) {
      channels = this.#createAgentChannels(agent, currentAdapter);
      this.#startChannels(channels, this.#mastra);
    }
    return channels;
  }

  /** Not awaited: `handleWebhookEvent` waits for the start, and answers 503 when it takes too long. */
  #startChannels(channels: AgentChannels, mastra: Mastra): void {
    channels.initialize(mastra).catch(err => console.error('[Slack] Failed to initialize channels:', err));
  }

  /**
   * Auto-initialize on first route hit.
   * Delegates to initialize() which handles idempotency.
   */
  async #autoInitialize(): Promise<void> {
    if (!this.#mastra) return;
    await this.initialize();
  }

  /**
   * Get API routes for the Mastra server.
   * Add these to your Mastra config via `server.apiRoutes`.
   *
   * The mastra instance is automatically injected via createHandler.
   * On first request, auto-initializes any agents with slack configs.
   */
  getRoutes(): ApiRoute[] {
    const self = this;

    // Helper that sets mastra and runs auto-init once
    const withInit = (handler: (c: ContextWithMastra) => Promise<Response>) => {
      return async ({ mastra }: { mastra: Mastra }) => {
        self.#mastra = mastra;
        await self.#autoInitialize();
        return handler.bind(self);
      };
    };

    return [
      {
        path: '/slack/oauth/callback',
        method: 'GET',
        requiresAuth: false,
        createHandler: withInit(this.#handleOAuthCallback),
      },
      {
        path: '/slack/events/:webhookId',
        method: 'POST',
        requiresAuth: false,
        createHandler: withInit(this.#handleEvent),
      },
      {
        path: '/slack/commands/:webhookId',
        method: 'POST',
        requiresAuth: false,
        createHandler: withInit(this.#handleSlashCommand),
      },
      {
        path: '/slack/connect',
        method: 'POST',
        requiresAuth: true,
        createHandler: withInit(this.#handleConnectRequest),
      },
      {
        path: '/slack/disconnect',
        method: 'POST',
        requiresAuth: true,
        createHandler: withInit(this.#handleDisconnectRequest),
      },
      {
        path: '/slack/installations',
        method: 'GET',
        requiresAuth: true,
        createHandler: withInit(this.#handleListInstallations),
      },
    ];
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  /**
   * Connect an agent to Slack by creating a new Slack app.
   *
   * @returns OAuth connect result with authorization URL for user redirect
   */
  async connect(agentId: string, options?: SlackConnectOptions): Promise<ChannelConnectResult>;
  /**
   * Connect to Slack by creating a new Slack app for an arbitrary connection id
   * (no registered agent required — e.g. an AgentController or custom owner).
   * Since there is no agent to derive a display name from, `name` is required.
   *
   * @returns OAuth connect result with authorization URL for user redirect
   */
  async connect(options: SlackConnectOptions & { id: string; name: string }): Promise<ChannelConnectResult>;
  async connect(
    agentIdOrOptions: string | (SlackConnectOptions & { id: string; name: string }),
    maybeOptions?: SlackConnectOptions,
  ): Promise<ChannelConnectResult> {
    const isAgentIdForm = typeof agentIdOrOptions === 'string';
    const agentId = isAgentIdForm ? agentIdOrOptions : agentIdOrOptions.id;
    const options = isAgentIdForm ? maybeOptions : agentIdOrOptions;
    if (!isAgentIdForm && !agentIdOrOptions.name) {
      throw new Error('connect({ id, name }): "name" is required when connecting without an agent id');
    }

    const client = this.#requireManifestClient();

    const baseUrl = this.#getBaseUrl();
    if (!baseUrl) {
      throw new Error(
        'SlackProvider baseUrl not set. Configure studioHost/studioProtocol/studioPort in Mastra server config, or call setBaseUrl().',
      );
    }

    // In the agentId form, the agent must exist. In the options form the id may
    // belong to a registered agent or an AgentController — resolve which one so
    // the installation records who owns it.
    const agent = this.#resolveAgent(agentId);
    if (isAgentIdForm && !agent) {
      throw new Error(`Agent "${agentId}" not found`);
    }
    let ownerType: SlackOwnerType = 'agent';
    if (!isAgentIdForm && !agent) {
      const controller = this.#resolveAgentController(agentId);
      if (!controller) {
        throw new Error(`No agent or agent controller found with id "${agentId}"`);
      }
      ownerType = 'agentController';
    }

    // If there's already a pending installation, return its authorization URL
    // instead of creating a duplicate Slack app
    const storage = await this.#getStorage();
    const existingRecord = await storage.getInstallationByAgent(PLATFORM, agentId);
    if (existingRecord?.status === 'pending') {
      try {
        const pending = this.#parsePendingInstallation(existingRecord);
        const decrypted = this.#decryptPendingInstallation(pending);

        // The stored Slack app may have been deleted out-of-band (e.g. removed
        // from the Slack admin UI). Reusing its authorizationUrl would hand the
        // caller a dead link (`Invalid client_id`). Probe existence first and,
        // if the app is gone, drop the pending record and create a fresh app.
        let appStillExists = true;
        try {
          appStillExists = await client.appExists(decrypted.appId);
        } catch (err) {
          // Couldn't reach Slack — don't destroy a possibly-valid pending
          // record on a transient error; reuse it as before.
          console.warn(`[Slack] Could not verify existing app for "${agentId}", reusing pending installation:`, err);
        }

        if (!appStillExists) {
          console.warn(`[Slack] Stored app for "${agentId}" no longer exists on Slack, creating a fresh installation`);
          await storage.deleteInstallation(existingRecord.id);
        } else {
          // Update redirectUrl if the caller provided one (e.g., different browser tab)
          if (options?.redirectUrl && decrypted.redirectUrl !== options.redirectUrl) {
            await this.#savePendingInstallation(
              this.#encryptPendingInstallation({ ...decrypted, redirectUrl: options.redirectUrl }),
            );
          }
          console.log(`[Slack] Reusing existing pending installation for "${agentId}"`);
          return {
            type: 'oauth' as const,
            installationId: decrypted.id,
            authorizationUrl: decrypted.authorizationUrl,
          };
        }
      } catch {
        // Corrupt pending record — delete it and create a fresh one
        console.warn(`[Slack] Corrupt pending installation for "${agentId}", replacing it`);
        await storage.deleteInstallation(existingRecord.id);
      }
    }

    // If already connected, throw rather than creating a second app
    if (existingRecord?.status === 'active') {
      throw new Error(`Agent "${agentId}" is already connected to Slack. Disconnect first to reconnect.`);
    }

    const config = options ?? {};

    // Generate unique webhook ID for this installation
    const webhookId = globalThis.crypto.randomUUID();

    // Build manifest using the manifest builder (includes proper default scopes)
    const appName = config.name ?? agent?.name ?? agentId;
    const appDescription = config.description || agent?.getDescription() || 'AI assistant powered by Mastra';
    const normalizedCommands = this.#normalizeCommands(config.slashCommands);
    let manifest = buildManifest({
      name: appName,
      description: appDescription,
      webhookUrl: `${baseUrl}/slack/events/${webhookId}`,
      oauthRedirectUrl: `${baseUrl}/slack/oauth/callback`,
      commandsUrl: `${baseUrl}/slack/commands/${webhookId}`,
      slashCommands: normalizedCommands.map(cmd => ({
        command: cmd.command,
        description: cmd.description ?? `Run ${cmd.command}`,
        usageHint: cmd.usageHint,
      })),
    });

    // Apply user's manifest transform if provided
    if (config.manifest) {
      manifest = config.manifest(manifest);
    }

    // Create the app via Slack's manifest API
    const appCredentials = await client.createApp(manifest);

    // Set app icon if provided
    if (config.iconUrl) {
      try {
        await this.#uploadIcon(client, appCredentials.appId, config.iconUrl);
      } catch (error) {
        // Log but don't fail app creation if icon upload fails
        console.warn(`[Slack] Failed to set app icon for "${agentId}":`, error);
      }
    }

    // Generate installation ID
    const installationId = globalThis.crypto.randomUUID();

    // Build authorization URL using the scopes from the manifest
    const scopes = manifest.oauth_config?.scopes?.bot?.join(',') ?? '';
    const slackBaseUrl =
      appCredentials.oauthAuthorizeUrl ??
      `${new URL('../oauth/v2/authorize', slackApiUrl('')).toString()}?client_id=${appCredentials.clientId}&scope=${encodeURIComponent(scopes)}`;

    // Append our redirect_uri and state to the URL
    const authUrl = new URL(slackBaseUrl);
    authUrl.searchParams.set('redirect_uri', `${baseUrl}/slack/oauth/callback`);
    authUrl.searchParams.set('state', installationId);
    const authorizationUrl = authUrl.toString();

    // Store pending installation (includes auth URL for UI to fetch later)
    // Hash the same normalized slash commands that are stored, so #checkConfigDrift compares like with like.
    const configHash = hashConfig(
      { slashCommands: normalizedCommands.length ? normalizedCommands : undefined },
      baseUrl,
      appName,
      appDescription,
    );
    const pendingInstallation = this.#encryptPendingInstallation({
      id: installationId,
      agentId,
      ownerType,
      webhookId,
      appId: appCredentials.appId,
      clientId: appCredentials.clientId,
      clientSecret: appCredentials.clientSecret,
      signingSecret: appCredentials.signingSecret,
      authorizationUrl,
      name: config.name,
      description: config.description,
      slashCommands: normalizedCommands.length ? normalizedCommands : undefined,
      redirectUrl: config.redirectUrl,
      configHash,
      createdAt: new Date(),
    });
    await this.#savePendingInstallation(pendingInstallation);

    return {
      type: 'oauth' as const,
      installationId,
      authorizationUrl,
    };
  }

  /**
   * Disconnect an agent from Slack by deleting its app.
   */
  async disconnect(agentId: string): Promise<void> {
    const client = this.#requireManifestClient();

    const storage = await this.#getStorage();
    const allRecords = await storage.listInstallations(PLATFORM);
    const agentRecords = allRecords.filter(r => r.agentId === agentId);

    if (agentRecords.length === 0) {
      throw new Error(`No Slack installation found for agent "${agentId}"`);
    }

    for (const record of agentRecords) {
      if (record.status === 'active') {
        const installation = this.#decryptInstallation(this.#parseInstallation(record));

        // Delete the app from Slack
        try {
          await client.deleteApp(installation.appId);
        } catch (err) {
          console.warn(`[Slack] Failed to delete Slack app ${installation.appId}:`, err);
        }

        await this.#disconnectAdapter(installation.id);
      } else if (record.status === 'pending') {
        // A pending installation already minted a real Slack app via the
        // manifest API (OAuth was just never completed). Delete that app too,
        // otherwise it is orphaned in the Slack workspace.
        try {
          const pending = this.#decryptPendingInstallation(this.#parsePendingInstallation(record));
          await client.deleteApp(pending.appId);
        } catch (err) {
          console.warn(`[Slack] Failed to delete pending Slack app for "${agentId}":`, err);
        }
      }

      // Remove from storage (active, pending, or error)
      await this.#deleteInstallation(record.id);
    }
  }

  /**
   * Set the icon of the agent's Slack app, e.g. after the agent's avatar changes.
   * `iconUrl` must be an inline `data:image/png` or `data:image/jpeg` base64 URL;
   * Slack wants a square image between 512x512px and 2000x2000px.
   * Throws when the agent has no Slack app or Slack rejects the image.
   */
  async setIcon(agentId: string, iconUrl: string): Promise<void> {
    // Inline only, so a caller passing user-supplied avatars can't make the server fetch arbitrary URLs.
    if (!/^data:image\/(?:png|jpeg);base64,/.test(iconUrl)) {
      throw new Error('setIcon expects a data:image/png or data:image/jpeg base64 URL');
    }
    const client = this.#requireManifestClient();
    const storage = await this.#getStorage();
    const record = await storage.getInstallationByAgent(PLATFORM, agentId);
    // A pending installation's app already exists in Slack, so it takes the icon too.
    const appId =
      record?.status === 'active'
        ? this.#decryptInstallation(this.#parseInstallation(record)).appId
        : record?.status === 'pending'
          ? this.#decryptPendingInstallation(this.#parsePendingInstallation(record)).appId
          : undefined;
    if (!appId) {
      throw new Error(`No Slack installation found for agent "${agentId}"`);
    }
    await this.#uploadIcon(client, appId, iconUrl);
  }

  async #uploadIcon(client: SlackManifestClient, appId: string, iconUrl: string): Promise<void> {
    const iconResponse = await fetch(iconUrl, { signal: AbortSignal.timeout(30_000) });
    if (!iconResponse.ok) {
      throw new Error(`Icon fetch failed: ${iconResponse.status} ${iconResponse.statusText}`);
    }
    await client.setAppIcon(appId, await iconResponse.arrayBuffer(), { throwOnError: true });
  }

  /**
   * Get the Slack installation for an agent.
   */
  async getInstallation(agentId: string): Promise<SlackInstallation | null> {
    const installationEncrypted = await this.#getInstallation(agentId);
    return installationEncrypted ? this.#decryptInstallation(installationEncrypted) : null;
  }

  /**
   * Get the decrypted bot token of an agent's active Slack installation.
   *
   * Returns null when the agent has no active installation (none, pending, or
   * error). The token is a live credential: callers must never log it,
   * serialize it, or embed it in error messages.
   */
  async getAgentBotToken(agentId: string): Promise<string | null> {
    const installationEncrypted = await this.#getInstallation(agentId);
    if (!installationEncrypted) return null;
    return this.#decryptInstallation(installationEncrypted).botToken;
  }

  /**
   * List all Slack installations (public info only).
   * Includes both active and pending installations.
   *
   * Reaches storage through the attached Mastra, so it needs the provider
   * runtime. Prefer {@link listInstallationsFromStorage} for a read that must
   * not build or initialize the runtime.
   */
  async listInstallations(): Promise<ChannelInstallationInfo[]> {
    return this.#projectInstallations(await this.#getStorage());
  }

  /**
   * List all Slack installations (public info only) straight from the given
   * storage, without attaching to a Mastra or initializing this provider.
   *
   * A listing is a storage read plus a projection onto the public fields, so
   * it needs no adapters, agents or config-drift checks. Active rows are
   * decrypted to resolve their display name; tokens and decrypted
   * configuration never leave this method.
   */
  async listInstallationsFromStorage(storage: MastraCompositeStore): Promise<ChannelInstallationInfo[]> {
    const channelsStorage = await resolveChannelsStorage(storage);
    if (!channelsStorage) {
      throw new Error(NO_STORAGE_MESSAGE);
    }
    return this.#projectInstallations(channelsStorage);
  }

  /**
   * Project stored installation rows onto the public listing shape.
   * Shared by the runtime read and the storage-only read so both answer alike.
   */
  async #projectInstallations(storage: ChannelsStorage): Promise<ChannelInstallationInfo[]> {
    const records = await storage.listInstallations(PLATFORM);
    const results: ChannelInstallationInfo[] = [];

    for (const record of records) {
      if (record.status === 'active') {
        const decrypted = this.#decryptInstallation(this.#parseInstallation(record));
        results.push({
          id: decrypted.id,
          platform: PLATFORM,
          agentId: decrypted.agentId,
          status: 'active',
          displayName: decrypted.teamName ?? decrypted.teamId,
          installedAt: decrypted.installedAt,
        });
      } else if (record.status === 'pending') {
        results.push({
          id: record.id,
          platform: PLATFORM,
          agentId: record.agentId,
          status: 'pending',
          installedAt: record.createdAt,
        });
      }
    }

    return results;
  }

  /**
   * Discovery metadata for the editor UI.
   */
  getInfo(): ChannelPlatformInfo {
    return {
      id: PLATFORM,
      name: 'Slack',
      isConfigured: this.isConfigured(),
    };
  }

  /**
   * Check if the provider has credentials and can create/manage Slack apps.
   * Returns false if no refresh token has been provided via constructor, `configure()`, or storage.
   */
  isConfigured(): boolean {
    return !!this.#manifestClient;
  }

  /**
   * Get the manifest client, throwing if the provider isn't configured.
   */
  #requireManifestClient(): SlackManifestClient {
    if (!this.#manifestClient) {
      throw new Error(
        'SlackProvider is not configured. Provide a refreshToken via the constructor or call configure({ refreshToken }) first.\n' +
          'Get your tokens at: https://api.slack.com/apps > "Your App Configuration Tokens"',
      );
    }
    return this.#manifestClient;
  }

  /**
   * Get the SlackAdapter for an installation.
   * Used internally for message formatting and posting.
   */
  getAdapter(installationId: string): SlackAdapter | undefined {
    return this.#adapters.get(installationId);
  }

  // ===========================================================================
  // Route Handlers
  // ===========================================================================

  async #handleConnectRequest(c: ContextWithMastra): Promise<Response> {
    const body = await c.req.json();
    const { agentId, ...options } = body;

    if (!agentId) {
      return c.json({ error: 'agentId is required' }, 400);
    }

    try {
      const result = await this.connect(agentId, options);
      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to connect';
      return c.json({ error: message }, 500);
    }
  }

  async #handleDisconnectRequest(c: ContextWithMastra): Promise<Response> {
    const body = await c.req.json();
    const { agentId } = body;

    if (!agentId) {
      return c.json({ error: 'agentId is required' }, 400);
    }

    try {
      await this.disconnect(agentId);
      return c.json({ success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to disconnect';
      return c.json({ error: message }, 500);
    }
  }

  async #handleListInstallations(c: ContextWithMastra): Promise<Response> {
    const installations = await this.listInstallations();
    return c.json({ installations });
  }

  async #handleOAuthCallback(c: ContextWithMastra): Promise<Response> {
    const url = new URL(c.req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state'); // installationId
    const error = url.searchParams.get('error');

    if (!state) {
      return c.json({ error: 'Missing state parameter' }, 400);
    }

    const pendingEncrypted = await this.#getPendingInstallationById(state);
    if (!pendingEncrypted) {
      return c.json({ error: 'Invalid or expired installation state' }, 400);
    }

    // Decrypt secrets for use
    const pending = this.#decryptPendingInstallation(pendingEncrypted);

    if (error) {
      const errorUrl = pending.redirectUrl ?? this.#channelConfig.redirectPath ?? '/';
      const redirect = new URL(errorUrl, c.req.url);
      redirect.searchParams.set('channel_error', error);
      redirect.searchParams.set('platform', 'slack');
      return c.redirect(redirect.toString());
    }

    if (!code) {
      return c.json({ error: 'Missing code parameter' }, 400);
    }

    const baseUrl = this.#getBaseUrl();
    if (!baseUrl) {
      throw new Error('SlackProvider baseUrl not available during OAuth callback');
    }

    try {
      // Exchange code for tokens
      const tokenResponse = await fetch(slackApiUrl('oauth.v2.access'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: pending.clientId,
          client_secret: pending.clientSecret,
          code,
          redirect_uri: `${baseUrl}/slack/oauth/callback`,
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!tokenResponse.ok) {
        throw new Error(`Slack OAuth HTTP error: ${tokenResponse.status} ${tokenResponse.statusText}`);
      }

      const tokenData = (await tokenResponse.json()) as {
        ok: boolean;
        error?: string;
        access_token?: string;
        bot_user_id?: string;
        team?: { id: string; name: string };
      };

      if (!tokenData.ok) {
        throw new Error(`OAuth failed: ${tokenData.error}`);
      }

      if (!tokenData.access_token || !tokenData.bot_user_id || !tokenData.team?.id) {
        throw new Error('Slack OAuth response missing required fields (access_token, bot_user_id, or team)');
      }

      // Save completed installation (encrypted)
      const installation: SlackInstallation = {
        id: pending.id,
        agentId: pending.agentId,
        ownerType: pending.ownerType ?? 'agent',
        webhookId: pending.webhookId,
        appId: pending.appId,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        signingSecret: pending.signingSecret,
        botToken: tokenData.access_token,
        botUserId: tokenData.bot_user_id,
        teamId: tokenData.team.id,
        teamName: tokenData.team.name ?? '',
        name: pending.name,
        description: pending.description,
        slashCommands: pending.slashCommands,
        installedAt: new Date(),
        configHash: pending.configHash,
      };

      const encryptedInstallation = this.#encryptInstallation(installation);
      await this.#saveInstallation(encryptedInstallation);

      // Create SlackAdapter for this installation. The owner's name (agent
      // name) is only a display fallback; controllers use their id.
      let agent;
      try {
        agent = installation.ownerType === 'agent' ? this.#mastra?.getAgentById(pending.agentId) : undefined;
      } catch {
        // Ignore errors — agent may not exist
      }

      const displayName = installation.name || agent?.name || pending.agentId;
      const adapter = this.#createAdapter(installation, displayName);
      this.#adapters.set(installation.id, adapter);

      // Notify callback
      if (this.#channelConfig.onInstall) {
        await this.#channelConfig.onInstall(installation);
      }

      const teamName = tokenData.team?.name ?? '';
      console.log(
        `[Slack] ✓ App "${installation.name ?? installation.agentId}" (${installation.appId}) installed to workspace "${teamName || installation.teamId}"`,
      );

      // Redirect back to the page the user came from, or the configured redirect path
      const successUrl = pending.redirectUrl ?? this.#channelConfig.redirectPath ?? '/';
      const redirect = new URL(successUrl, c.req.url);
      redirect.searchParams.set('channel_connected', 'true');
      redirect.searchParams.set('platform', 'slack');
      redirect.searchParams.set('agent', pending.agentId);
      redirect.searchParams.set('team', teamName);
      return c.redirect(redirect.toString());
    } catch (error) {
      console.error('[Slack] OAuth callback error:', error);
      const message = error instanceof Error ? error.message : 'OAuth failed';
      const errorUrl = pending.redirectUrl ?? this.#channelConfig.redirectPath ?? '/';
      const redirect = new URL(errorUrl, c.req.url);
      redirect.searchParams.set('channel_error', message);
      redirect.searchParams.set('platform', 'slack');
      return c.redirect(redirect.toString());
    }
  }

  async #handleEvent(c: ContextWithMastra): Promise<Response> {
    const webhookId = c.req.param('webhookId');
    if (!webhookId) {
      return c.json({ error: 'Missing webhookId' }, 400);
    }

    const installationEncrypted = await this.#getInstallationByWebhookId(webhookId);
    if (!installationEncrypted) {
      return c.json({ error: 'Unknown webhook' }, 404);
    }
    const installation = this.#decryptInstallation(installationEncrypted);

    const rawBody = await c.req.text();

    // Verify signature
    const timestamp = c.req.header('x-slack-request-timestamp');
    const signature = c.req.header('x-slack-signature');

    if (!timestamp || !signature) {
      return c.json({ error: 'Missing signature headers' }, 401);
    }

    const isValid = verifySlackRequest({
      signingSecret: installation.signingSecret,
      timestamp,
      body: rawBody,
      signature,
    });

    if (!isValid) {
      return c.json({ error: 'Invalid signature' }, 401);
    }

    // Slack sends JSON for events and form-urlencoded for interactive payloads / slash
    // commands. Only the JSON event-callback path needs to be peeked here to handle the
    // url_verification challenge; everything else is forwarded as-is to the adapter's
    // handleWebhook, which sniffs content-type and routes interactivity, slash commands,
    // and events itself.
    const contentType = c.req.header('content-type') || '';
    if (contentType.includes('application/json')) {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Malformed JSON body' }, 400);
      }
      if (event.type === 'url_verification') {
        return c.json({ challenge: event.challenge });
      }
    }

    if (!this.#mastra) {
      console.error('[Slack] Mastra not attached');
      return c.json({ ok: true });
    }

    // Resolve the current adapter for this installation
    const displayName = installation.name || installation.agentId;
    const currentAdapter = this.#adapters.get(installation.id) ?? this.#createAdapter(installation, displayName);

    // Resolve the channels instance (agent or controller) for this installation.
    const agentChannels = await this.#resolveChannelsForInstallation(installation, currentAdapter);
    if (!agentChannels) {
      return c.json({ ok: true });
    }

    // Delegate event handling to the resolved channels
    // Reconstruct the request with the raw body we already read
    const delegateRequest = new Request(c.req.url, {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: rawBody,
    });

    // Resolve waitUntil for this request. Lookup order: bare fn from config (Vercel
    // users pass `waitUntil` from `@vercel/functions` here), user resolver, then the
    // core default (Cloudflare Workers + Netlify). Without waitUntil, the serverless
    // invocation freezes after returning 200 and kills the agent run mid-flight.
    const waitUntilFn =
      this.#channelConfig.waitUntil ?? this.#channelConfig.resolveWaitUntil?.(c) ?? resolveWaitUntil(c);

    try {
      return await agentChannels.handleWebhookEvent(
        'slack',
        delegateRequest,
        waitUntilFn ? { waitUntil: waitUntilFn } : undefined,
      );
    } catch (error) {
      console.error('[Slack] Error delegating to AgentChannels:', error);
      return c.json({ ok: true });
    }
  }

  async #handleSlashCommand(c: ContextWithMastra): Promise<Response> {
    const webhookId = c.req.param('webhookId');
    if (!webhookId) {
      return c.json({ error: 'Missing webhookId' }, 400);
    }

    const installationEncrypted = await this.#getInstallationByWebhookId(webhookId);
    if (!installationEncrypted) {
      return c.json({ error: 'Unknown webhook' }, 404);
    }
    const installation = this.#decryptInstallation(installationEncrypted);

    const rawBody = await c.req.text();

    const timestamp = c.req.header('x-slack-request-timestamp');
    const signature = c.req.header('x-slack-signature');

    if (!timestamp || !signature) {
      return c.json({ error: 'Missing signature headers' }, 401);
    }

    const isValid = verifySlackRequest({
      signingSecret: installation.signingSecret,
      timestamp,
      body: rawBody,
      signature,
    });

    if (!isValid) {
      return c.json({ error: 'Invalid signature' }, 401);
    }

    const params = parseSlackFormBody(rawBody);
    const command = params.command;

    // Read commands from the stored installation, not process memory: another worker
    // may have completed the install after this one started.
    const commandConfig = installation.slashCommands?.find(cmd => cmd.command === command);

    if (!commandConfig) {
      return c.json({ response_type: 'ephemeral', text: `Unknown command: ${command}` });
    }

    // Slash commands run a one-shot agent.generate(). Controller-owned
    // installations don't have that surface: controller sessions are keyed
    // per chat thread, and Slack slash-command payloads carry no thread_ts,
    // so a command can't be mapped to a specific thread's session. Route
    // controller traffic through @-mentions/messages instead. Session-scoped
    // command support (e.g. mode switching) is a follow-up.
    if (installation.ownerType === 'agentController') {
      return c.json({
        response_type: 'ephemeral',
        text: 'Slash commands are not supported for this app yet. Mention the bot in a thread to start a session.',
      });
    }

    const agent = this.#resolveAgent(installation.agentId);
    if (!agent) {
      return c.json({ response_type: 'ephemeral', text: 'Agent not available' });
    }

    const responseUrl = params.response_url ?? '';
    const userText = params.text ?? '';

    // Build prompt from template (replace {{text}} with user input)
    const prompt = (commandConfig.prompt ?? '{{text}}').replace(/\{\{text\}\}/g, userText);

    // Acknowledge immediately, then process async
    // Slack requires a response within 3 seconds
    const sendDelayedResponse = async (message: string) => {
      if (!responseUrl) return;
      await fetch(responseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response_type: 'in_channel', text: message }),
        signal: AbortSignal.timeout(30_000),
      });
    };

    // Process in background and keep the serverless invocation alive while it runs.
    const task = (async () => {
      try {
        const result = await agent.generate(prompt);
        const text = typeof result.text === 'string' ? result.text : JSON.stringify(result.text);
        await sendDelayedResponse(text);
      } catch (error) {
        console.error('[Slack] Command error:', error);
        const message = error instanceof Error ? error.message : 'Command failed';
        await sendDelayedResponse(`Error: ${message}`);
      }
    })();

    const slashWaitUntil =
      this.#channelConfig.waitUntil ?? this.#channelConfig.resolveWaitUntil?.(c) ?? resolveWaitUntil(c);
    slashWaitUntil?.(task);

    // Return immediate acknowledgment
    return c.json({ response_type: 'ephemeral', text: 'Processing...' });
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  #resolveAgent(agentId: string) {
    try {
      return this.#mastra?.getAgentById(agentId);
    } catch {
      // Agent not found - return undefined
      return undefined;
    }
  }

  #resolveAgentController(controllerId: string) {
    try {
      return this.#mastra?.getAgentControllerById(controllerId);
    } catch {
      // Controller not found - return undefined
      return undefined;
    }
  }
}
