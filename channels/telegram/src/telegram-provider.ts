import { timingSafeEqual } from 'node:crypto';
import { AgentChannels, resolveWaitUntil } from '@mastra/core/channels';
import type {
  ChannelAdapterConfig,
  ChannelConnectResult,
  ChannelInstallationInfo,
  ChannelPlatformInfo,
  ChannelProvider,
  StreamingConfig,
} from '@mastra/core/channels';
import { coreFeatures } from '@mastra/core/features';
import type { Agent } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import type { ApiRoute, ApiRouteHandler } from '@mastra/core/server';
import { InMemoryChannelsStorage } from '@mastra/core/storage';
import type { ChannelsStorage } from '@mastra/core/storage';
import { createTelegramAdapter } from '@chat-adapter/telegram';
import type { TelegramAdapter } from '@chat-adapter/telegram';
import { deleteWebhook, generateSecretToken, getMe, setMyCommands, setWebhook } from './telegram-client';
import { DEFAULT_COMMANDS, normalizeCommands } from './commands';
import { PLATFORM, TelegramInstallStore, toInstallationInfo } from './install-store';
import { BOTFATHER_DEEP_LINK, DEFAULT_ALLOWED_UPDATES, TELEGRAM_API_BASE_URL } from './types';
import type { TelegramConnectOptions, TelegramInstallation, TelegramMode, TelegramProviderConfig } from './types';

/**
 * Resolve the per-adapter streaming/typing config the provider applies to the
 * Telegram entry in `AgentChannels.adapters`. This is the wrapper's stream
 * binding: enabling `streaming` runs the adapter's post-and-edit
 * (`editMessageText`) chunking loop, and `typingStatus` keeps a `sendChatAction`
 * indicator alive — both default on.
 */
export function resolveTelegramAdapterConfig(config: Pick<TelegramProviderConfig, 'streaming' | 'typingStatus'>): {
  streaming: StreamingConfig;
  typingStatus: boolean;
} {
  return {
    streaming: config.streaming ?? true,
    typingStatus: config.typingStatus ?? true,
  };
}

/** Header Telegram echoes the per-bot secret on for every webhook POST. */
const SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/**
 * Telegram channel provider for Mastra — a {@link ChannelProvider} over
 * `@chat-adapter/telegram`. The adapter handles the Bot API transport (webhook
 * parse, send/edit, typing, rich messages); this provider adds the
 * install/lifecycle layer.
 *
 * Implemented:
 * - **`mastra-telegram-i2g.2`** — multi-token install store (one bot = one
 *   agent), `connect()`/`disconnect()`, `getMe` token ingestion.
 * - **`mastra-telegram-i2g.3`** — per-bot `setWebhook` lifecycle,
 *   `X-Telegram-Bot-Api-Secret-Token` verification, webhook⇄polling exclusion,
 *   and a mounted POST route that delegates to `AgentChannels.handleWebhookEvent`.
 *
 * Later: `setMyCommands` + streaming (`mastra-telegram-i2g.4`).
 *
 * @example
 * ```ts
 * const telegram = new TelegramProvider({ baseUrl: 'https://my-app.example.com' })
 * const mastra = new Mastra({ agents: { myAgent }, channels: { telegram } })
 * await telegram.connect('my-agent', { botToken: '123456:ABC-...' }) // → { type: 'immediate' }
 * ```
 */
export class TelegramProvider implements ChannelProvider {
  readonly id = PLATFORM;

  #config: TelegramProviderConfig;
  #mastra?: Mastra;
  #store?: TelegramInstallStore;
  /** Live adapters, keyed by installation id. */
  #adapters = new Map<string, TelegramAdapter>();
  /** Cached sync view of whether any active bot is registered (for {@link getInfo}). */
  #configured = false;
  #initPromise: Promise<void> | null = null;
  #connectingBotTokens = new Set<string>();

  constructor(config: TelegramProviderConfig = {}) {
    // The peer range admits cores that accept dispatchAgent and ignore it, which would
    // silently run every thread on the default agent.
    if (config.dispatchAgent && !coreFeatures.has('channel-dispatch-agent')) {
      throw new Error('dispatchAgent requires a newer @mastra/core. Upgrade @mastra/core alongside @mastra/telegram.');
    }
    // The union type in TelegramCredentialsConfig makes this a compile-time
    // error, but callers coming in through @mastra/connect (or JS) pass
    // Record<string, unknown> — guard at runtime so silently preferring one
    // credential over the other can never happen.
    if ('tokenResolver' in config && config.tokenResolver && 'botToken' in config && config.botToken) {
      throw new Error(
        'TelegramProvider cannot be constructed with both `botToken` and `tokenResolver` — ' +
          'pick one credential mode (self-managed or delegated).',
      );
    }
    this.#config = config;
  }

  /**
   * Called by Mastra when this channel is registered.
   * @internal
   */
  __attach(mastra: Mastra): void {
    if (this.#mastra && this.#mastra !== mastra) {
      this.#initPromise = null;
      this.#store = undefined;
      // Polling reports to the superseded instance, and Telegram allows one reader per bot.
      void this.#disconnectAdapters();
      this.#configured = false;
    }
    this.#mastra = mastra;
  }

  /**
   * Per-bot webhook route. A single POST endpoint keyed by an opaque
   * `webhookId`; the per-bot secret is verified from the request header, never
   * carried in the URL. Auto-initializes on first hit (mirrors `@mastra/slack`).
   */
  getRoutes(): ApiRoute[] {
    const self = this;
    const withInit = (handler: ApiRouteHandler) => {
      return async ({ mastra }: { mastra: Mastra }): Promise<ApiRouteHandler> => {
        self.#mastra = mastra;
        await self.#autoInitialize();
        return handler.bind(self);
      };
    };
    return [
      {
        path: `/${PLATFORM}/events/:webhookId`,
        method: 'POST',
        requiresAuth: false,
        createHandler: withInit(this.#handleWebhook),
      },
    ];
  }

  /** Discovery metadata for the editor UI. */
  getInfo(): ChannelPlatformInfo {
    return {
      id: this.id,
      name: 'Telegram',
      isConfigured: this.isConfigured(),
      connectOptionsSchema: {
        type: 'object',
        properties: {
          botToken: {
            type: 'string',
            description:
              'BotFather bot token. Omit to use the provider default token. If neither is set, returns a BotFather deep link.',
          },
          name: {
            type: 'string',
            description: "Display name for the bot (defaults to the bot's @username).",
          },
        },
      },
    };
  }

  /**
   * Restore installations from storage: rebuild an adapter per active bot and
   * inject `AgentChannels` so the agent can receive events immediately.
   * Idempotent. Does not re-register webhooks (they persist server-side across
   * restarts); reconnect an agent if its `baseUrl` changed.
   */
  async initialize(): Promise<void> {
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = this.#doInitialize();
    try {
      await this.#initPromise;
    } catch (err) {
      this.#initPromise = null;
      throw err;
    }
  }

  async #doInitialize(): Promise<void> {
    const store = await this.#getStore();
    const active = (await store.list()).filter(i => i.status === 'active');
    this.#configured = active.length > 0;
    for (const installation of active) {
      try {
        const prepared = await this.#migrateInstallation(installation, store);
        if (!prepared) continue; // identity mismatch — do not activate the adapter
        await this.#activateInstallation(prepared);
      } catch (err) {
        console.error(`[Telegram] Failed to restore installation "${installation.id}":`, err);
      }
    }
  }

  /**
   * Bring a stored installation up to the provider's current credential mode.
   *
   * When {@link TelegramProviderConfig.tokenResolver} is configured but the
   * record was written under self-managed mode, the record still carries a
   * `botToken` and may be missing `botUserId`. Left as-is, the adapter would
   * keep using that stale token (bypassing rotation) and duplicate detection
   * would fall back to token comparison. Resolve the current token, verify it
   * points at the same bot, populate `botUserId` if missing, and drop the
   * persisted token so future rotations flow through the resolver.
   *
   * For a legacy record with no `botUserId`, the "same bot" check needs an
   * expected identity — so we `getMe` the stored `botToken` first and compare
   * that identity to the resolver's. A stored-token lookup failure leaves the
   * record untouched (we cannot prove it's still the same bot, and silently
   * assigning `me.id` would let a repointed resolver retarget the install and
   * orphan the old bot's webhook).
   *
   * A resolver failure — or an identity mismatch — is not fatal here: we log
   * and leave the record untouched, so the operator can investigate before
   * connect/disconnect on that installation.
   */
  async #migrateInstallation(
    installation: TelegramInstallation,
    store: TelegramInstallStore,
  ): Promise<TelegramInstallation | null> {
    if (!this.#config.tokenResolver) return installation;
    const needsMigration = installation.botToken !== undefined || installation.botUserId === undefined;
    const needsIdentityCheck = installation.botUserId !== undefined;
    if (!needsMigration && !needsIdentityCheck) return installation;
    try {
      const resolved = await this.#config.tokenResolver();
      if (!resolved) return installation;
      const me = await getMe(resolved, this.#apiBaseUrl());
      // Establish the expected bot identity. When the record already carries a
      // `botUserId`, that's the truth. When it's a legacy record with only a
      // stored `botToken`, ask Telegram what bot that token belongs to — a
      // failure here means we cannot prove the resolver still points at the
      // same bot, so we refuse to migrate and leave the record untouched.
      let expectedBotUserId = installation.botUserId;
      if (expectedBotUserId === undefined && installation.botToken) {
        try {
          const stored = await getMe(installation.botToken, this.#apiBaseUrl());
          expectedBotUserId = stored.id;
        } catch (err) {
          console.warn(
            `[Telegram] Could not verify stored bot identity for installation "${installation.id}" during delegated-mode migration; ` +
              'leaving the record untouched.',
            err,
          );
          return installation;
        }
      }
      if (expectedBotUserId !== undefined && expectedBotUserId !== me.id) {
        // The upstream credential now points at a different bot. Don't
        // silently retarget the existing installation — the operator has to
        // reconnect intentionally so the old bot's webhook isn't left live.
        // Returning null skips activation, so this installation's adapter is
        // never bound to the new bot's token.
        console.warn(
          `[Telegram] Delegated credential for installation "${installation.id}" now resolves to bot ${me.id} but was bot ${expectedBotUserId}. ` +
            'Disconnect and reconnect the agent to adopt the new bot.',
        );
        return null;
      }
      if (!needsMigration) return installation;
      const { botToken: _dropped, ...rest } = installation;
      const migrated: TelegramInstallation = { ...rest, botUserId: me.id };
      await store.save(migrated);
      return migrated;
    } catch (err) {
      console.warn(`[Telegram] Delegated-mode migration failed for installation "${installation.id}":`, err);
      return installation;
    }
  }

  /**
   * Update runtime provider settings. Pass `botToken` to change the default
   * bot token new {@link connect} calls fall back to when none is supplied
   * per-agent (matching {@link SlackProvider.configure}'s rotation pattern);
   * pass `apiBaseUrl`/`baseUrl` to point the adapter at a different host.
   * `null` clears the default `botToken` only — per-bot installs are managed
   * via {@link connect}/{@link disconnect}.
   */
  async configure(credentials: { apiBaseUrl?: string; baseUrl?: string; botToken?: string } | null): Promise<void> {
    if (this.#config.tokenResolver && credentials?.botToken !== undefined) {
      throw new Error(
        'TelegramProvider was constructed with a tokenResolver — bot tokens are managed externally. ' +
          'Remove the tokenResolver to manage credentials manually via configure().',
      );
    }
    if (credentials === null) {
      this.#config = { ...this.#config, botToken: undefined } as TelegramProviderConfig;
      return;
    }
    const apiBaseUrlChanged =
      credentials.apiBaseUrl !== undefined && credentials.apiBaseUrl !== this.#config.apiBaseUrl;
    // The guard above rejects a botToken when a tokenResolver is set, so this
    // merge cannot mix the two credential modes.
    this.#config = { ...this.#config, ...credentials } as TelegramProviderConfig;
    if (!apiBaseUrlChanged) return;

    // Live adapters captured the previous apiBaseUrl — tear them down and, if
    // installations were already restored, rebuild them against the new host.
    const wasInitialized = this.#initPromise !== null;
    await this.#disconnectAdapters();
    this.#initPromise = null;
    if (wasInitialized) await this.initialize();
  }

  /**
   * Connect an agent to a Telegram bot.
   *
   * - With `options.botToken` or a provider default token: validate via `getMe`,
   *   mint a per-bot webhook secret, persist the installation, register the
   *   transport (webhook or polling), and return `{ type: 'immediate' }`.
   * - Without either token: persist a pending installation and return
   *   `{ type: 'deep_link' }` pointing at BotFather.
   */
  async connect(agentId: string, options: TelegramConnectOptions = {}): Promise<ChannelConnectResult> {
    const store = await this.#getStore();
    const existing = await store.getByAgent(agentId);
    if (existing?.status === 'active') {
      throw new Error(`Agent "${agentId}" is already connected to Telegram. Disconnect first to reconnect.`);
    }

    // Delegated mode: the resolver is the single source of truth — a per-call
    // token would silently diverge from the externally managed credential.
    if (this.#config.tokenResolver && options.botToken !== undefined) {
      throw new Error(
        'TelegramProvider was constructed with a tokenResolver — bot tokens are managed externally ' +
          'and cannot be supplied per connect() call.',
      );
    }
    // Per-call token wins, falling back to the provider-config default so
    // callers can hold the bot token in `new TelegramProvider({ botToken })`
    // and not repeat it at every connect() site. In delegated mode the
    // resolver supplies the current externally managed token instead.
    let botToken: string | undefined;
    if (this.#config.tokenResolver) {
      const resolved = await this.#config.tokenResolver();
      if (!resolved) {
        // Delegated mode: an empty result means the platform has no credential
        // to hand us. Falling through to the pending/deep-link branch would
        // mask that as "no bot configured yet" — the operator needs to hear
        // the truth so they can (re)attach the credential upstream.
        throw new Error(
          'TelegramProvider tokenResolver returned an empty bot token. ' +
            'Attach a Telegram bot credential upstream before connecting an agent.',
        );
      }
      botToken = resolved;
    } else {
      botToken = options.botToken ?? this.#config.botToken;
    }
    if (!botToken) {
      const installationId = existing?.id ?? globalThis.crypto.randomUUID();
      await store.save({
        id: installationId,
        agentId,
        webhookId: existing?.webhookId ?? globalThis.crypto.randomUUID(),
        status: 'pending',
        installedAt: existing?.installedAt ?? new Date(),
      });
      return { type: 'deep_link', url: BOTFATHER_DEEP_LINK, installationId };
    }

    const baseUrl = this.#getBaseUrl();
    const mode = this.#resolveMode(baseUrl);
    if (mode === 'webhook' && !baseUrl) {
      throw new Error(
        'TelegramProvider needs a baseUrl to register a webhook. Set `baseUrl`, configure the Mastra server, or use `mode: "polling"`.',
      );
    }
    if (this.#connectingBotTokens.has(botToken)) {
      throw new Error('This Telegram bot is already being connected. Wait for that connection to finish.');
    }
    // Reserve before the storage lookup so concurrent calls cannot both register the bot.
    this.#connectingBotTokens.add(botToken);
    try {
      const me = await getMe(botToken, this.#apiBaseUrl());
      // Two agents on one bot would clobber each other's webhook, and two pollers get 409 from
      // getUpdates. Prefer botUserId (which we just fetched via getMe) whenever the existing
      // record has one — token comparison alone lets a rotated-and-repasted
      // token slip past when the same bot was previously connected with a
      // stale token still stored.
      const duplicate = (await store.list()).find(
        i =>
          i.status === 'active' &&
          i.agentId !== agentId &&
          (i.botUserId !== undefined ? i.botUserId === me.id : i.botToken === botToken),
      );
      if (duplicate) {
        throw new Error(
          `This Telegram bot is already connected to agent "${duplicate.agentId}". Disconnect it before connecting another agent.`,
        );
      }
      const installationId = existing?.id ?? globalThis.crypto.randomUUID();
      const webhookId = existing?.webhookId ?? globalThis.crypto.randomUUID();
      const webhookUrl = mode === 'webhook' ? `${baseUrl}/${PLATFORM}/events/${webhookId}` : undefined;
      const commands = normalizeCommands(options.commands ?? this.#config.commands ?? DEFAULT_COMMANDS);
      const installation: TelegramInstallation = {
        id: installationId,
        agentId,
        webhookId,
        status: 'active',
        // Delegated mode never persists the token — the resolver is the
        // single source of truth and re-supplies it per Bot API call.
        ...(this.#config.tokenResolver ? {} : { botToken }),
        botUserId: me.id,
        secretToken: generateSecretToken(),
        username: options.name ?? me.username ?? me.first_name,
        webhookUrl,
        commands: commands.length ? commands : undefined,
        installedAt: existing?.installedAt ?? new Date(),
      };

      // Register the transport before persisting so a Bot API failure surfaces to
      // the caller instead of leaving a half-connected install.
      await this.#registerTransport(installation, mode, botToken);
      await this.#registerCommands(installation, botToken);
      await store.save(installation);
      await this.#activateInstallation(installation);
      this.#configured = true;
      await this.#config.onInstall?.(installation);
      return { type: 'immediate', installationId };
    } finally {
      this.#connectingBotTokens.delete(botToken);
    }
  }

  /** Disconnect an agent from Telegram, removing its webhook and installation. */
  async disconnect(agentId: string): Promise<void> {
    const store = await this.#getStore();
    const existing = await store.getByAgent(agentId);
    if (!existing) {
      throw new Error(`No Telegram installation found for agent "${agentId}"`);
    }
    // Stop the polling loop (no-op in webhook mode) so it isn't orphaned.
    await this.#disconnectAdapters(existing.id);
    // Delegated installs don't persist the token — resolve the current one.
    // Best-effort either way: a resolver/API failure must not block removal.
    // In delegated mode we also verify the resolved token still belongs to the
    // bot we stored (via botUserId), so a mid-life credential swap that now
    // points at bot B can't cause us to delete bot B's webhook while trying to
    // disconnect bot A.
    try {
      let botToken: string | undefined;
      if (existing.botToken) {
        botToken = existing.botToken;
      } else if (this.#config.tokenResolver) {
        const resolved = await this.#config.tokenResolver();
        if (resolved && existing.botUserId !== undefined) {
          const me = await getMe(resolved, this.#apiBaseUrl());
          if (me.id !== existing.botUserId) {
            console.warn(
              `[Telegram] Skipping deleteWebhook for agent "${agentId}": resolver now points at bot ${me.id} but this installation was bot ${existing.botUserId}.`,
            );
          } else {
            botToken = resolved;
          }
        } else if (resolved) {
          botToken = resolved;
        }
      }
      if (botToken) await deleteWebhook(botToken, true, this.#apiBaseUrl());
    } catch (err) {
      console.warn(`[Telegram] Failed to delete webhook for agent "${agentId}":`, err);
    }
    await store.deleteByAgent(agentId);
    this.#configured = (await store.list()).some(i => i.status === 'active');
  }

  /** List installations (public info only — no tokens or secrets). */
  async listInstallations(): Promise<ChannelInstallationInfo[]> {
    const store = await this.#getStore();
    const installations = await store.list();
    return installations.map(toInstallationInfo);
  }

  /**
   * Get the full installation for an agent (includes the bot token / secret).
   * Returns `null` if the agent has no Telegram installation. Mirrors
   * `SlackProvider.getInstallation`.
   */
  async getInstallation(agentId: string): Promise<TelegramInstallation | null> {
    const store = await this.#getStore();
    return (await store.getByAgent(agentId)) ?? null;
  }

  /**
   * Whether the provider is ready to connect agents: either a bot is already
   * registered (#configured) or a credential source exists — a default
   * `botToken`, or a `tokenResolver` in delegated mode (@mastra/connect).
   * Without the credential-source half, a freshly attached platform credential
   * reports unconfigured and UIs hide the connect action entirely. Mirrors
   * `DiscordProvider.isConfigured` / `SlackProvider.isConfigured`.
   */
  isConfigured(): boolean {
    return this.#configured || Boolean(this.#config.tokenResolver ?? this.#config.botToken);
  }

  /**
   * Get the live `TelegramAdapter` for an installation id, if one is active.
   * Used for message formatting/posting. Mirrors `SlackProvider.getAdapter`.
   */
  getAdapter(installationId: string): TelegramAdapter | undefined {
    return this.#adapters.get(installationId);
  }

  // ===========================================================================
  // Webhook handling
  // ===========================================================================

  async #handleWebhook(c: {
    req: { param: (k: string) => string | undefined; header: (k: string) => string | undefined; raw: Request };
    json: (body: unknown, status?: number) => Response;
  }): Promise<Response> {
    const webhookId = c.req.param('webhookId');
    if (!webhookId) return c.json({ ok: false, error: 'Missing webhookId' }, 400);

    const store = await this.#getStore();
    const installation = await store.getByWebhookId(webhookId);
    if (!installation || installation.status !== 'active') {
      return c.json({ ok: false, error: 'Unknown webhook' }, 404);
    }

    // Verify the shared secret on every POST (constant-time), before any work.
    const provided = c.req.header(SECRET_HEADER);
    if (!secretMatches(provided, installation.secretToken)) {
      return c.json({ ok: false, error: 'Invalid secret token' }, 401);
    }

    const agent = this.#resolveAgent(installation.agentId);
    if (!agent || !this.#mastra) {
      // Verified but nothing to route to — ack so Telegram stops retrying.
      return c.json({ ok: true });
    }

    const adapter = this.#getOrCreateAdapter(installation);
    let channels = agent.getChannels();
    if (!channels || channels.adapters[PLATFORM] !== adapter) {
      channels = this.#createAgentChannels(agent, adapter);
      // Not awaited: `handleWebhookEvent` waits for it, and answers 503 when it takes too long.
      channels.initialize(this.#mastra).catch(err => console.error('[Telegram] Failed to initialize channels:', err));
    }

    const waitUntil = this.#config.waitUntil ?? resolveWaitUntil(c as never);
    try {
      return await channels.handleWebhookEvent(PLATFORM, c.req.raw, waitUntil ? { waitUntil } : undefined);
    } catch (err) {
      console.error('[Telegram] Error delegating to AgentChannels:', err);
      return c.json({ ok: true });
    }
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  #apiBaseUrl(): string {
    return this.#config.apiBaseUrl ?? TELEGRAM_API_BASE_URL;
  }

  #resolveMode(baseUrl: string | undefined): Exclude<TelegramMode, 'auto'> {
    const mode = this.#config.mode ?? 'auto';
    if (mode === 'auto') return baseUrl ? 'webhook' : 'polling';
    return mode;
  }

  /**
   * Register (or clear) the receive transport for a bot, enforcing the
   * exclusion. The token is passed explicitly — delegated-mode installations
   * do not persist one.
   */
  async #registerTransport(
    installation: TelegramInstallation,
    mode: Exclude<TelegramMode, 'auto'>,
    botToken: string,
  ): Promise<void> {
    if (mode === 'webhook' && installation.webhookUrl && installation.secretToken) {
      await setWebhook(
        botToken,
        {
          url: installation.webhookUrl,
          secretToken: installation.secretToken,
          allowedUpdates: this.#config.allowedUpdates ?? [...DEFAULT_ALLOWED_UPDATES],
          dropPendingUpdates: true,
        },
        this.#apiBaseUrl(),
      );
    } else {
      // Polling: clear any existing webhook so `getUpdates` can run (exclusion).
      await deleteWebhook(botToken, true, this.#apiBaseUrl());
    }
  }

  /** Publish the bot's command list (best-effort — a failure won't block connect). */
  async #registerCommands(installation: TelegramInstallation, botToken: string): Promise<void> {
    if (!installation.commands?.length) return;
    try {
      await setMyCommands(
        botToken,
        { commands: installation.commands, scope: this.#config.commandScope },
        this.#apiBaseUrl(),
      );
    } catch (err) {
      console.warn(`[Telegram] Failed to register commands for agent "${installation.agentId}":`, err);
    }
  }

  #getOrCreateAdapter(installation: TelegramInstallation): TelegramAdapter {
    const existing = this.#adapters.get(installation.id);
    if (existing) return existing;
    const adapter = createTelegramAdapter({
      // Delegated installs carry no token — hand the adapter the resolver,
      // which it invokes per Bot API request, so upstream token changes take
      // effect without rebuilding the adapter.
      botToken: installation.botToken ?? this.#config.tokenResolver,
      secretToken: installation.secretToken,
      userName: installation.username,
      apiBaseUrl: this.#apiBaseUrl(),
      mode: installation.webhookUrl ? 'webhook' : (this.#config.mode ?? 'auto'),
      ...(this.#config.logger !== undefined ? { logger: this.#config.logger } : {}),
      ...(this.#config.longPolling !== undefined ? { longPolling: this.#config.longPolling } : {}),
    });
    this.#adapters.set(installation.id, adapter);
    return adapter;
  }

  /** Rebuild the adapter and inject AgentChannels for an active installation. */
  async #activateInstallation(installation: TelegramInstallation): Promise<void> {
    const agent = this.#resolveAgent(installation.agentId);
    const adapter = this.#getOrCreateAdapter(installation);
    if (agent && this.#mastra) {
      const channels = this.#createAgentChannels(agent, adapter);
      await channels.initialize(this.#mastra);
    }
  }

  /** Drop the live adapter of one installation, or of all of them, and stop its polling. */
  async #disconnectAdapters(installationId?: string): Promise<void> {
    const mastra = this.#mastra;
    const ids = installationId === undefined ? [...this.#adapters.keys()] : [installationId];
    const adapters = ids.flatMap(id => this.#adapters.get(id) ?? []);
    for (const id of ids) this.#adapters.delete(id);
    await Promise.all(
      adapters.map(async adapter => {
        try {
          await mastra?.__disconnectChannelAdapter?.(adapter);
          // Older cores don't disconnect adapters. Does nothing when core already did.
          await adapter.stopPolling();
        } catch (err) {
          console.warn('[Telegram] Failed to stop polling:', err);
        }
      }),
    );
  }

  /**
   * Create AgentChannels for an agent with the Telegram adapter, preserving any
   * adapters/config the agent author already configured (mirrors `@mastra/slack`).
   */
  #createAgentChannels(agent: Agent, adapter: TelegramAdapter): AgentChannels {
    const existing = agent.getChannels();
    const existingConfig = existing?.channelConfig;
    const cfg = this.#config;
    // Adapter-level (per-Telegram-entry) overrides: streaming binding + webhook
    // route CORS + error formatting.
    const entry = {
      adapter,
      ...resolveTelegramAdapterConfig(cfg),
      // Telegram has no Block Kit; default tool rendering to plain text so
      // 'cards'/'grouped'/'timeline' don't degrade to fallback text unexpectedly.
      toolDisplay: cfg.toolDisplay ?? 'text',
      ...(cfg.cors !== undefined ? { cors: cfg.cors } : {}),
      ...(cfg.formatError !== undefined ? { formatError: cfg.formatError } : {}),
    } as ChannelAdapterConfig;
    // Channel-level options forwarded to AgentChannels for every connected agent.
    // Prefer this provider's config, falling back to anything the agent author
    // already set so we never clobber an explicit choice with `undefined`.
    const channels = new AgentChannels({
      ...existingConfig,
      adapters: { ...existingConfig?.adapters, [PLATFORM]: entry },
      userName: agent.name,
      handlers: cfg.handlers ?? existingConfig?.handlers,
      inlineMedia: cfg.inlineMedia ?? existingConfig?.inlineMedia,
      inlineLinks: cfg.inlineLinks ?? existingConfig?.inlineLinks,
      state: cfg.state ?? existingConfig?.state,
      threadContext: cfg.threadContext ?? existingConfig?.threadContext,
      chatOptions: cfg.chatOptions ?? existingConfig?.chatOptions,
      tools: cfg.tools ?? existingConfig?.tools,
      resolveResourceId: cfg.resolveResourceId ?? existingConfig?.resolveResourceId,
      dispatchAgent: cfg.dispatchAgent ?? existingConfig?.dispatchAgent,
      waitUntil: cfg.waitUntil ?? existingConfig?.waitUntil,
      resolveWaitUntil: cfg.resolveWaitUntil ?? existingConfig?.resolveWaitUntil,
    });
    agent.setChannels(channels);
    return channels;
  }

  async #autoInitialize(): Promise<void> {
    if (!this.#mastra) return;
    await this.initialize();
  }

  #resolveAgent(agentId: string): Agent | undefined {
    try {
      return this.#mastra?.getAgentById(agentId) as Agent | undefined;
    } catch {
      return undefined;
    }
  }

  async #getStore(): Promise<TelegramInstallStore> {
    if (this.#store) return this.#store;
    const encryptionKey = this.#config.encryptionKey ?? process.env.MASTRA_ENCRYPTION_KEY;
    this.#store = new TelegramInstallStore(await this.#resolveStorage(), encryptionKey);
    return this.#store;
  }

  async #resolveStorage(): Promise<ChannelsStorage> {
    if (this.#config.storage) return this.#config.storage;
    const mastraStore = this.#mastra?.getStorage();
    if (mastraStore) {
      try {
        await mastraStore.init();
        const channels = await mastraStore.getStore('channels');
        if (channels) return channels;
      } catch {
        // Fall through to the in-memory store below.
      }
    }
    // No persistent storage available — fall back to in-memory. Installations
    // won't survive a restart; pass `storage` or configure Mastra storage in prod.
    return new InMemoryChannelsStorage();
  }

  #getBaseUrl(): string | undefined {
    if (this.#config.baseUrl) return stripTrailingSlash(this.#config.baseUrl);
    const server = this.#mastra?.getServer();
    // MASTRA_SERVER_URL is the server's public URL (deployment platforms
    // inject it). It beats bind-address derivation — a deployed server binds
    // 0.0.0.0, which Telegram rejects for webhooks — but explicit
    // `server.studio*` overrides in user config still win.
    const hasPublicOverride =
      server?.studioHost != null || server?.studioPort != null || server?.studioProtocol != null;
    const envUrl = process.env.MASTRA_SERVER_URL?.trim();
    if (!hasPublicOverride && envUrl) return stripTrailingSlash(envUrl);
    if (!server) return undefined;
    const protocol = server.studioProtocol ?? 'http';
    const host = server.studioHost ?? server.host ?? 'localhost';
    const port = server.studioPort ?? server.port ?? (Number(process.env.PORT) || 4111);
    const includePort = !((protocol === 'https' && port === 443) || (protocol === 'http' && port === 80));
    return includePort ? `${protocol}://${host}:${port}` : `${protocol}://${host}`;
  }
}

/** Constant-time comparison of the webhook secret header. */
function secretMatches(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}
