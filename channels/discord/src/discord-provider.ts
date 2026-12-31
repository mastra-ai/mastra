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
import { createDiscordAdapter } from '@chat-adapter/discord';
import type { DiscordAdapter } from '@chat-adapter/discord';
import {
  buildInviteUrl,
  discordRequest,
  guildHealthCheck,
  listBotGuildIds,
  registerGlobalCommands,
  registerGuildCommands,
  validateApp,
} from './discord-client';
import type { DiscordApplication } from './discord-client';
import { DEFAULT_COMMANDS, hashCommands, normalizeCommands } from './commands';
import { runGatewayLoop } from './gateway-loop';
import { DiscordInstallStore, PLATFORM, toInstallationInfo } from './install-store';
import { SNAPSHOT_TTL_MS, hasReconcilableSnapshot, planReconcile } from './reconcile';
import { DEFAULT_INVITE_PERMISSIONS, DEFAULT_INVITE_SCOPES, DISCORD_API_BASE_URL } from './types';
import type { DiscordAppConfig, DiscordConnectOptions, DiscordInstallation, DiscordProviderConfig } from './types';

/**
 * Resolve the per-adapter config the provider applies to the Discord entry in
 * `AgentChannels.adapters`. Discord has native embeds + action-row buttons, so
 * `toolDisplay` defaults to `'cards'` (unlike Telegram's `'text'`); `streaming`
 * post-and-edits the interaction followup; `gateway` (default `true`) makes the
 * **provider** run the DM/mention Gateway reconnection loop. (The adapter entry
 * handed to `AgentChannels` always carries `gateway: false` — core's loop must
 * never start; see `#createAgentChannels`.)
 */
export function resolveDiscordAdapterConfig(
  config: Pick<DiscordProviderConfig, 'streaming' | 'typingStatus' | 'toolDisplay' | 'gateway'>,
): {
  streaming: StreamingConfig;
  typingStatus: boolean;
  toolDisplay: ChannelAdapterConfig['toolDisplay'];
  gateway: boolean;
} {
  return {
    streaming: config.streaming ?? true,
    typingStatus: config.typingStatus ?? true,
    toolDisplay: config.toolDisplay ?? 'cards',
    gateway: config.gateway ?? true,
  };
}

/**
 * Discord channel provider for Mastra — a {@link ChannelProvider} over
 * `@chat-adapter/discord`. The adapter handles the protocol (Ed25519 request
 * verification, PING/PONG, deferrals, embeds/buttons, the Gateway bridge,
 * post-and-edit streaming); this provider adds the lifecycle layer.
 *
 * **One app, many guilds.** Discord has no programmatic app creation, so a
 * single application's credentials (bot token / public key / application id) are
 * stored **once** and reused across every guild. "Installing" is a bot invite —
 * an OAuth2 authorize URL — not a token exchange, so `connect()` returns the
 * `oauth` variant. A guild is confirmed either eagerly (the bot is already a
 * member) or lazily off the first inbound interaction's authoritative `guild_id`
 * (see {@link activateGuild}).
 *
 * **Gateway is the provider's job.** The mounted interactions route only ever
 * receives HTTP Interactions (PING, slash commands, buttons). DMs / @mentions /
 * reactions arrive over the Gateway WebSocket, whose reconnection loop the
 * provider owns ({@link #startGatewayLoop} → `./gateway-loop`): one abortable
 * loop per installation, exponential backoff on failed connects, parked on a
 * revoked token. Core's `AgentChannels` loop is explicitly disabled
 * (`gateway: false` on the adapter entry) — it reconnects with no backoff and
 * cannot be stopped, which is how a failing IDENTIFY once tripped Discord's
 * 1000-connect abuse limit and got the bot token force-reset.
 *
 * Implemented (issues `mastra-discord-13x.2` + `.3`): the app-config +
 * guild-keyed install store, `connect()`/`disconnect()`, OAuth2 invite-URL
 * generation, the interactions route (raw-body delegation), and adapter/Gateway
 * wiring. Command registration lands in `mastra-discord-13x.4`.
 */
export class DiscordProvider implements ChannelProvider {
  readonly id = PLATFORM;

  #config: DiscordProviderConfig;
  #mastra?: Mastra;
  #store?: DiscordInstallStore;
  /** Live adapters, keyed by installation id (one per agent; all share the app's bot token). */
  #adapters = new Map<string, DiscordAdapter>();
  /**
   * Live Gateway reconnect loops, keyed by installation id. Aborting a
   * controller ends the loop and destroys its discord.js client. Exactly one
   * loop may exist per installation — {@link #startGatewayLoop} aborts any
   * predecessor, so credential rotations and adapter rebuilds can't leak loops
   * that keep IDENTIFYing with stale tokens (Discord force-resets the bot
   * token past ~1000 connects in a short window).
   */
  #gatewayLoops = new Map<string, AbortController>();
  /** Cached sync view of whether the app is configured (for {@link getInfo}). */
  #configured = false;
  #initPromise: Promise<void> | null = null;
  /**
   * Whether {@link #store} was built on the in-memory fallback rather than real
   * storage — i.e. it was resolved before a `Mastra` instance was available.
   */
  #storeIsFallback = false;
  /**
   * A fallback store dropped by {@link __attach}, held until the next store
   * access so its contents can be carried into the real storage. See
   * {@link #migrateFallback}.
   */
  #pendingMigration?: DiscordInstallStore;
  /**
   * The single in-flight store resolution. Concurrent callers share it rather
   * than each running {@link #resolveStore}, so the fallback migration can't be
   * raced: without this, a second caller reads the already-claimed
   * {@link #pendingMigration} as absent, skips the migration, and caches a store
   * over storage the first caller has not finished populating.
   */
  #storeResolution?: Promise<DiscordInstallStore | undefined>;
  /**
   * Bumped by every {@link __attach}. A resolution that started before an attach
   * was built against the previous storage target, so it must not cache its
   * result; it reports itself superseded and the caller resolves again.
   */
  #storeGeneration = 0;

  constructor(config: DiscordProviderConfig = {}) {
    // The peer range admits cores that accept dispatchAgent and ignore it, which would
    // silently run every thread on the default agent.
    if (config.dispatchAgent && !coreFeatures.has('channel-dispatch-agent')) {
      throw new Error('dispatchAgent requires a newer @mastra/core. Upgrade @mastra/core alongside @mastra/discord.');
    }
    this.#config = config;
    // The app is "configured" as soon as credentials are resolvable (config/env),
    // even before the first connect persists them. A bot token alone counts —
    // the rest is backfilled from `GET /applications/@me`.
    this.#configured = this.#hasSuppliedCredentials();
  }

  /**
   * Called by Mastra when this channel is registered.
   * @internal
   */
  __attach(mastra: Mastra): void {
    const isNewInstance = this.#mastra != null && this.#mastra !== mastra;
    // Any attach can change the storage target, so a resolution already in
    // flight is now stale — including the first attach, where the guard below
    // can't see it: #store is still undefined and #storeIsFallback still false
    // while that resolution runs, so it would sail past and pin the provider to
    // the in-memory fallback *after* real storage became reachable.
    this.#storeGeneration++;
    // Drop the cached store when it belongs to a superseded Mastra, and when a
    // public method (connect(), initialize(), …) ran before registration and
    // pinned the provider to the in-memory fallback — otherwise installs keep
    // going to memory and are lost on restart even though real storage is
    // configured. Whatever that fallback holds was written before real storage
    // was reachable, so hand it to the next store access to carry across rather
    // than discarding it: a pre-registration connect() would otherwise return an
    // installation that no longer exists by the time its route is hit.
    if (isNewInstance || this.#storeIsFallback) {
      if (this.#storeIsFallback) this.#pendingMigration = this.#store;
      this.#initPromise = null;
      this.#store = undefined;
      this.#storeIsFallback = false;
    }
    if (isNewInstance) {
      // Loops reference adapters and agents from the superseded instance.
      this.#stopAllGatewayLoops();
      this.#adapters.clear();
      // The store-derived half of #configured belongs to the old instance; only
      // credentials supplied via config/env survive a re-attach. Without this,
      // getInfo() can report a stale isConfigured before initialize() re-runs.
      this.#configured = this.#hasSuppliedCredentials();
    }
    this.#mastra = mastra;
  }

  /**
   * The interactions route: a single POST endpoint keyed by an opaque
   * `webhookId`. The handler passes the **RAW** request bytes straight to
   * `adapter.handleWebhook` — Ed25519 verification + PING/PONG live in the
   * adapter, and any middleware that parsed/re-serialized the body would break
   * every signature. `requiresAuth: false` (Discord authenticates via Ed25519,
   * not a bearer token). Auto-initializes on first hit (mirrors `@mastra/slack`).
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
      name: 'Discord',
      isConfigured: this.#configured,
      connectOptionsSchema: {
        type: 'object',
        properties: {
          guildId: {
            type: 'string',
            description:
              'Guild (server) to install into. If the bot is already a member, connect binds immediately; otherwise you receive an invite URL.',
          },
          name: {
            type: 'string',
            description: "Display name for the installation (defaults to the application's name).",
          },
          commands: {
            type: 'array',
            items: { type: 'string' },
            description: 'Slash command names to register for this agent.',
          },
        },
      },
    };
  }

  /**
   * Restore state from storage: mark the provider configured when an app config
   * or any active installation exists, and rebuild an adapter + `AgentChannels`
   * per active install so its Gateway loop (core-owned) starts. Idempotent.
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
    const hasApp = (await store.getAppConfig()) != null || this.#hasSuppliedCredentials();
    this.#configured = hasApp || active.length > 0;
    for (const installation of active) {
      try {
        await this.#activateInstallation(installation);
      } catch (err) {
        console.error(`[Discord] Failed to restore installation "${installation.id}":`, err);
      }
    }
  }

  /**
   * Provide or clear the app credentials at runtime. An object merges/overrides
   * `botToken` / `publicKey` / `applicationId` (persisted on the next `connect`);
   * `null` clears the stored app config. Supplying a **different bot token**
   * replaces the app config instead of merging: the token identifies the
   * Discord application, so any `publicKey`/`applicationId` from the previous
   * application must not survive the switch.
   */
  async configure(credentials: Partial<DiscordAppConfig> | null): Promise<void> {
    if (credentials === null) {
      const store = await this.#getStore();
      await store.deleteAppConfig();
      this.#config = { ...this.#config, app: undefined };
      this.#configured = false;
      // Live adapters still hold the app credentials that were just revoked,
      // and running Gateway loops would keep IDENTIFYing with them.
      this.#stopAllGatewayLoops();
      this.#adapters.clear();
      this.#initPromise = null;
      return;
    }
    const previous = this.#config.app;
    this.#config = { ...this.#config, app: { ...previous, ...credentials } };
    this.#configured = this.#hasSuppliedCredentials() || this.#configured;

    // An adapter captures botToken / publicKey / applicationId at construction,
    // so cached ones keep verifying Ed25519 against the *old* public key and
    // authenticating with the *old* bot token. Rebuild them when any changes.
    const changed = (['botToken', 'publicKey', 'applicationId'] as const).some(
      k => credentials[k] !== undefined && credentials[k] !== previous?.[k],
    );
    if (!changed) return;

    const store = await this.#getStore();
    const stored = await store.getAppConfig();

    // A different bot token means a *different Discord application*. Merging
    // would carry the previous application's publicKey/applicationId into the
    // new config, and its Ed25519 key would keep verifying inbound webhooks —
    // letting the old application's owner forge interactions against the new
    // one. Replace: keep only what this call supplied and drop the stored
    // config so #resolveAppConfig re-derives identity from the new token.
    const tokenSupersedes = (base: Partial<DiscordAppConfig> | null | undefined) =>
      credentials.botToken !== undefined && base?.botToken !== undefined && base.botToken !== credentials.botToken;
    if (tokenSupersedes(previous) || tokenSupersedes(stored)) {
      this.#config = { ...this.#config, app: { ...credentials } };
      await store.deleteAppConfig();
    } else if (stored) {
      // Persist the rotation. Every credential consumer — #resolveAppConfig,
      // #activateInstallation, #handleWebhook — reads the *stored* app config,
      // so updating only #config.app would leave adapters rebuilding from the
      // old credentials and Ed25519 still verifying against the superseded key.
      const merged = { ...stored, ...credentials };
      if (merged.botToken && merged.publicKey && merged.applicationId) {
        await store.saveAppConfig(merged);
      }
    }

    const wasInitialized = this.#initPromise !== null;
    // Stop loops BEFORE re-initializing: they are bound to adapters that hold
    // the superseded credentials, and a leaked loop would keep IDENTIFYing
    // with the old token until Discord's connect tripwire resets it.
    this.#stopAllGatewayLoops();
    this.#adapters.clear();
    this.#initPromise = null;
    if (wasInitialized) await this.initialize();
  }

  /**
   * Connect an agent to Discord.
   *
   * - Ensures the app config exists (stored, or supplied via provider config /
   *   `DISCORD_*` env and persisted once, after validation). Throws if none —
   *   Discord apps are created in the Developer Portal, not programmatically.
   * - Validates the bot token via `GET /applications/@me`.
   * - If `options.guildId` is given **and the bot is already in that guild**,
   *   binds immediately (`{ type: 'immediate' }`).
   * - Otherwise persists a pending install and returns the OAuth2 bot-invite URL
   *   (`{ type: 'oauth', authorizationUrl }`); the guild activates lazily on the
   *   first interaction.
   */
  async connect(agentId: string, options: DiscordConnectOptions = {}): Promise<ChannelConnectResult> {
    const store = await this.#getStore();
    const existing = await store.getByAgent(agentId);
    if (existing?.status === 'active') {
      throw new Error(
        `Agent "${agentId}" is already connected to Discord. Disconnect first to reconnect. ` +
          'To add another server, invite the bot with the existing URL — new guilds activate on first use.',
      );
    }

    const { app, persisted, identity: resolvedIdentity } = await this.#resolveAppConfig(store);
    // Validate the token before persisting supplied credentials — an invalid
    // token must leave no app config and no install behind. Skip the second
    // call when #resolveAppConfig already validated it while backfilling.
    const identity = resolvedIdentity ?? (await validateApp(app.botToken, this.#apiBaseUrl()));
    if (!persisted) await store.saveAppConfig(app);

    const installationId = existing?.id ?? globalThis.crypto.randomUUID();
    const webhookId = existing?.webhookId ?? globalThis.crypto.randomUUID();
    const displayName = options.name ?? identity.name;
    const installedAt = existing?.installedAt ?? new Date();
    const commands = normalizeCommands(options.commands ?? this.#config.commands ?? DEFAULT_COMMANDS);

    // Eager bind: the bot is already a member of the target guild. The save
    // runs inside the per-webhook chain with a fresh re-read — between the
    // read at the top of connect() and this point, a first interaction or a
    // reconcile can have activated the pending row, and an unserialized save
    // would clobber its confirmed guildIds.
    if (options.guildId && (await guildHealthCheck(app.botToken, options.guildId, this.#apiBaseUrl()))) {
      const guildId = options.guildId;
      return await this.#enqueueWebhookTask(webhookId, async () => {
        const fresh = existing ? await store.getByWebhookId(webhookId) : null;
        if (fresh?.status === 'active') {
          // Activated while we validated — the agent is connected; nothing to redo.
          return { type: 'immediate' as const, installationId: fresh.id };
        }
        const installation: DiscordInstallation = {
          id: installationId,
          agentId,
          webhookId,
          status: 'active',
          guildIds: [guildId],
          displayName,
          commands: commands.length ? commands : undefined,
          commandVersions: fresh?.commandVersions ?? existing?.commandVersions,
          installedAt,
        };
        await store.save(installation);
        await this.#registerCommands(app, installation, guildId);
        await this.#activateInstallation(installation);
        this.#configured = true;
        await this.#config.onInstall?.(installation);
        return { type: 'immediate' as const, installationId };
      });
    }

    // Invite flow: persist pending, hand back the OAuth2 bot-invite URL.
    // Snapshot the bot's current guild membership first so the install can be
    // reconciled once the operator finishes the invite in another tab (see
    // reconcileInstallation) — without it, activation waits for the first
    // inbound interaction. Best-effort: a failed listing (or a bot in more
    // guilds than we page) just falls back to lazy activation. The save runs
    // inside the per-webhook chain with a fresh re-read so a racing
    // first-interaction/reconcile activation can't be flipped back to pending.
    const outcome = await this.#enqueueWebhookTask(
      webhookId,
      async (): Promise<ChannelConnectResult | DiscordInstallation> => {
        const fresh = existing ? await store.getByWebhookId(webhookId) : null;
        if (fresh?.status === 'active') {
          // The previous invite completed while this connect was validating.
          return { type: 'immediate', installationId: fresh.id };
        }
        const base = fresh ?? existing;

        // A re-connect while pending keeps the ORIGINAL baseline — the
        // operator may have already completed the previous invite (the bot
        // joined between the two connect calls), and a fresh snapshot would
        // include that guild and hide it from the reconcile diff forever —
        // but only while it's trustworthy: same application, within the
        // claim window. An expired or foreign-app baseline is replaced.
        const now = new Date();
        const reusable =
          base?.guildSnapshot != null &&
          base.snapshotApplicationId === app.applicationId &&
          base.snapshotAt != null &&
          now.getTime() - base.snapshotAt.getTime() <= SNAPSHOT_TTL_MS;
        let guildSnapshot: string[] | undefined = reusable ? base!.guildSnapshot : undefined;
        if (!guildSnapshot) {
          try {
            guildSnapshot = (await listBotGuildIds(app.botToken, this.#apiBaseUrl())) ?? undefined;
          } catch (err) {
            console.warn('[Discord] Could not snapshot guild membership for pending install:', err);
          }
        }
        const pending: DiscordInstallation = {
          id: installationId,
          agentId,
          webhookId,
          status: 'pending',
          guildIds: base?.guildIds ?? [],
          displayName,
          commands: commands.length ? commands : undefined,
          commandVersions: base?.commandVersions,
          installedAt,
          guildSnapshot,
          // Stamp the flow even when the snapshot fetch failed: a live flow
          // without a baseline must poison reconcile attribution (any new
          // guild might be THIS invite landing) until the window expires.
          snapshotAt: now,
          snapshotApplicationId: app.applicationId,
          // Remember an explicit target so reconciliation never auto-activates
          // this install on some other guild the bot happens to join. A
          // re-connect without a target keeps the original intent.
          targetGuildId: options.guildId ?? base?.targetGuildId,
        };
        await store.save(pending);
        return pending;
      },
    );
    if ('type' in outcome) return outcome; // activated concurrently
    const pending = outcome;
    // Global commands don't need a guild — register once now (best-effort).
    // Guild commands wait for the first-seen guild (lazy activation).
    await this.#registerCommands(app, pending);
    this.#configured = true;
    const authorizationUrl = buildInviteUrl({
      applicationId: app.applicationId,
      permissions: options.permissions ?? this.#config.permissions ?? DEFAULT_INVITE_PERMISSIONS,
      scopes: DEFAULT_INVITE_SCOPES,
      // Preselect the requested guild so the authorized one matches the install.
      ...(options.guildId !== undefined ? { guildId: options.guildId } : {}),
    });
    return { type: 'oauth', authorizationUrl, installationId };
  }

  /**
   * Confirm a guild off an inbound interaction's authoritative `guild_id` and
   * mark the installation active (lazy activation). Called by the interactions
   * route on first use. Returns the updated installation, or `null` if the
   * `webhookId` is unknown.
   */
  async activateGuild(webhookId: string, guildId: string): Promise<DiscordInstallation | null> {
    return this.#enqueueWebhookTask(webhookId, () => this.#activateGuildNow(webhookId, guildId));
  }

  #activationChains = new Map<string, Promise<unknown>>();

  /**
   * Serialize every mutation of one webhook's installation row — activations,
   * pending-row saves, runtime bring-up, disconnects — so each task's read
   * happens *after* the previous task's save. Without the chain, two
   * concurrent first-interactions can lose a guildId (both read the same row,
   * second save overwrites the first) or fire onInstall twice; a connect's
   * pending save can clobber a row a racing interaction just activated; and a
   * disconnect can land mid-activation and be resurrected by its post-HTTP
   * persistence. The chain entry is dropped once the last queued task settles
   * so keys don't accumulate forever.
   */
  async #enqueueWebhookTask<T>(webhookId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.#activationChains.get(webhookId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.#activationChains.set(webhookId, next);
    try {
      return await next;
    } finally {
      // Only clear our own entry — a newer task may have replaced it.
      if (this.#activationChains.get(webhookId) === next) this.#activationChains.delete(webhookId);
    }
  }

  async #activateGuildNow(webhookId: string, guildId: string): Promise<DiscordInstallation | null> {
    const store = await this.#getStore();
    const installation = await store.getByWebhookId(webhookId);
    if (!installation) return null;

    const wasActive = installation.status === 'active';
    const known = installation.guildIds.includes(guildId);
    if (wasActive && known) return installation; // nothing to persist

    if (!known) installation.guildIds.push(guildId);
    installation.status = 'active';
    delete installation.guildSnapshot; // the reconcile baseline is spent once a guild is confirmed
    delete installation.snapshotAt;
    delete installation.snapshotApplicationId;
    delete installation.targetGuildId;
    await store.save(installation);
    // Register this newly-seen guild's commands (best-effort, hash-skipped).
    const app = await store.getAppConfig();
    if (app) await this.#registerCommands(app, installation, guildId);
    this.#configured = true;
    if (!wasActive) await this.#config.onInstall?.(installation);
    return installation;
  }

  /**
   * Disconnect an agent from Discord: abort its Gateway loop, remove its
   * installation row, and drop the adapter entry.
   */
  async disconnect(agentId: string): Promise<void> {
    const store = await this.#getStore();
    const existing = await store.getByAgent(agentId);
    if (!existing) {
      throw new Error(`No Discord installation found for agent "${agentId}"`);
    }
    // Serialize the delete behind any in-flight activation for this webhook.
    // An activation's post-HTTP persistence (the command-version save in
    // #registerCommands) would otherwise land AFTER the delete and resurrect
    // the disconnected row.
    await this.#enqueueWebhookTask(existing.webhookId, async () => {
      this.#stopGatewayLoop(existing.id);
      this.#adapters.delete(existing.id);
      await store.deleteByAgent(agentId);
    });
    this.#configured = (await store.getAppConfig()) != null || (await store.list()).some(i => i.status === 'active');
  }

  /**
   * List installations (public info only — no secrets). A pure read: pending
   * installs are confirmed through the write-authorized
   * {@link reconcileInstallation} path, never as a listing side effect.
   */
  async listInstallations(): Promise<ChannelInstallationInfo[]> {
    const store = await this.#getStore();
    const installations = await store.list();
    return installations.map(toInstallationInfo);
  }

  /**
   * Activate an agent's pending install if its invite has since been completed.
   *
   * The invite URL carries no `redirect_uri` (the app would have to allowlist
   * every operator origin), so nothing calls back when the operator authorizes
   * the bot — and a pending install has no adapter, so no interaction or
   * gateway event can reach it either. Instead, each pending install carries a
   * {@link DiscordInstallation.guildSnapshot} taken when the invite was issued;
   * this diffs it against the bot's current membership and activates the
   * install when exactly one new, uncontested guild has appeared (the full
   * claim rules live in {@link planReconcile}). The claim analysis spans every
   * install — other pending invites contest the diff — but only **this**
   * agent's install can activate: the caller holds write access for this agent
   * alone. Anything ambiguous stays pending and retries on the next call, with
   * the first interaction as the authoritative fallback. Best-effort: failures
   * log and resolve rather than throw.
   *
   * Called by the server's reconcile route (write-authorized); Studio invokes
   * it on window focus while a connect is in flight. Returns the (possibly
   * just-activated) installation's public info, or `null` when the agent has
   * no installation.
   *
   * Limitation: the bot-invite URL is per-app, not per-install, so when the
   * operator invites the bot to a new server *for an already-active install*
   * (as `connect()`'s already-connected error suggests) while an invite for
   * another agent is outstanding, nothing distinguishes the two intents — the
   * new guild can be attributed to the pending install. Reconciliation is only
   * reliable while a single invite flow is in progress.
   */
  async reconcileInstallation(agentId: string): Promise<ChannelInstallationInfo | null> {
    const store = await this.#getStore();
    const existing = await store.getByAgent(agentId);
    if (!existing) return null;
    if (existing.status === 'pending') {
      // Single-flight per agent: concurrent reconciles (e.g. rapid focus
      // events) share one pass instead of racing duplicate membership fetches.
      const inflight = this.#reconcileInflight.get(agentId);
      if (inflight) {
        await inflight;
      } else {
        const run = this.#reconcilePendingInstallation(store, agentId).finally(() => {
          this.#reconcileInflight.delete(agentId);
        });
        this.#reconcileInflight.set(agentId, run);
        await run;
      }
    }
    const fresh = await store.getByAgent(agentId);
    return fresh ? toInstallationInfo(fresh) : null;
  }

  #reconcileInflight = new Map<string, Promise<void>>();

  async #reconcilePendingInstallation(store: DiscordInstallStore, agentId: string): Promise<void> {
    try {
      const app = await store.getAppConfig();
      if (!app) return;
      // Cheap pre-check: skip the membership fetch when this agent's install
      // can't reconcile anyway (no baseline, expired window, foreign app).
      const target = await store.getByAgent(agentId);
      if (!target || target.status !== 'pending') return;
      if (!hasReconcilableSnapshot(target, app.applicationId, new Date())) return;

      const current = await listBotGuildIds(app.botToken, this.#apiBaseUrl());
      if (!current) return; // membership unknown (too many guilds to page) — stay pending

      // Read the claimant inventory AFTER the slow membership fetch. A
      // connect() landing during the fetch must be counted — computed against
      // a pre-fetch list, its invite's guild would look uncontested and could
      // be attributed to this older pending install.
      const all = await store.list();
      const activation = planReconcile({
        installations: all,
        currentGuildIds: current,
        applicationId: app.applicationId,
        now: new Date(),
      }).find(a => a.agentId === agentId);
      if (!activation) return;

      // Activate the row AND bring the runtime up inside one chain step, so a
      // racing first interaction (whose webhook handler also builds the
      // adapter) serializes behind the whole bring-up instead of just the row
      // update — two unserialized bring-ups would start two gateway loops.
      await this.#enqueueWebhookTask(activation.webhookId, async () => {
        const activated = await this.#activateGuildNow(activation.webhookId, activation.guildId);
        if (!activated || this.#adapters.has(activated.id)) return; // runtime already up
        try {
          await this.#activateInstallation(activated);
        } catch (err) {
          // The guild IS confirmed (row saved active) but the runtime didn't
          // come up. Drop the half-built adapter so the first webhook hit —
          // or a provider restart — rebuilds it cleanly.
          this.#adapters.delete(activated.id);
          throw err;
        }
      });
    } catch (err) {
      console.warn(`[Discord] Pending-install reconcile for agent "${agentId}" failed (will retry):`, err);
    }
  }

  /** The full installation for an agent (no secrets live on it), or `null`. */
  async getInstallation(agentId: string): Promise<DiscordInstallation | null> {
    const store = await this.#getStore();
    return (await store.getByAgent(agentId)) ?? null;
  }

  /** Whether the Discord app is configured (credentials resolvable). */
  isConfigured(): boolean {
    return this.#configured;
  }

  /** The live `DiscordAdapter` for an installation id, if one is active. */
  getAdapter(installationId: string): DiscordAdapter | undefined {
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
    if (!webhookId) return c.json({ error: 'Missing webhookId' }, 400);

    const store = await this.#getStore();
    const installation = await store.getByWebhookId(webhookId);
    if (!installation) return c.json({ error: 'Unknown webhook' }, 404);

    const app = await store.getAppConfig();
    if (!app) return c.json({ error: 'Discord app is not configured' }, 503);

    const adapter = this.#getOrCreateAdapter(installation, app);
    const waitUntil = this.#config.waitUntil ?? resolveWaitUntil(c as never);

    // Clone the raw bytes FIRST so the adapter still sees an untouched request
    // (Ed25519 footgun). We only schedule guild activation off this clone
    // *after* the adapter has verified the signature — a 2xx response is the
    // adapter's proof of a valid Ed25519 signature; 401/4xx means forged and we
    // must not mutate storage, fire `onInstall`, or hit Discord's API.
    const activationBody = c.req.raw.clone();
    const scheduleActivation = (response: Response): Response => {
      if (response.ok) {
        const activation = this.#activateFromInteraction(webhookId, activationBody);
        if (waitUntil) waitUntil(activation);
        else void activation.catch(() => {});
      }
      return response;
    };

    const agent = this.#resolveAgent(installation.agentId);
    if (!agent || !this.#mastra) {
      // No agent wired (endpoint-verification PING, or the agent was removed).
      // Delegate straight to the adapter so Ed25519 + PING/PONG still work.
      try {
        return scheduleActivation(await adapter.handleWebhook(c.req.raw, waitUntil ? { waitUntil } : undefined));
      } catch (err) {
        console.error('[Discord] adapter.handleWebhook error:', err);
        return c.json({ error: 'Internal error' }, 500);
      }
    }

    let channels = agent.getChannels();
    if (!channels || channels.adapters[PLATFORM] !== adapter) {
      channels = this.#createAgentChannels(agent, adapter);
      await channels.initialize(this.#mastra);
      // The adapter was rebuilt (first hit after boot or a credential change),
      // so any running loop is bound to the stale adapter — replace it.
      this.#startGatewayLoop(installation, adapter, app);
    }

    try {
      return scheduleActivation(
        await channels.handleWebhookEvent(PLATFORM, c.req.raw, waitUntil ? { waitUntil } : undefined),
      );
    } catch (err) {
      console.error('[Discord] Error delegating to AgentChannels:', err);
      return c.json({ error: 'Internal error' }, 500);
    }
  }

  /** Extract the guild from an interaction body (a clone) and activate it. Best-effort. */
  async #activateFromInteraction(webhookId: string, request: Request): Promise<void> {
    try {
      const body = (await request.json()) as { guild_id?: string };
      // PING (type 1) and DMs have no guild_id — nothing to activate.
      if (body?.guild_id) await this.activateGuild(webhookId, body.guild_id);
    } catch {
      // Unreadable/non-JSON body, or no guild — skip.
    }
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  #apiBaseUrl(): string {
    return this.#config.apiBaseUrl ?? DISCORD_API_BASE_URL;
  }

  /**
   * Register an installation's slash commands (best-effort — a failure logs and
   * doesn't block connect). Skips the `PUT` when the command hash is unchanged
   * for the scope key, so re-activation of a known guild costs no API call
   * (200 creates/day/guild). `guildId` is required for guild scope; global scope
   * ignores it and registers once under the `'global'` key.
   */
  async #registerCommands(app: DiscordAppConfig, installation: DiscordInstallation, guildId?: string): Promise<void> {
    const commands = installation.commands ?? [];
    if (!commands.length) return;
    const scope = this.#config.commandScope ?? 'guild';
    const key = scope === 'global' ? 'global' : guildId;
    if (!key) return; // guild scope with no guild yet — defer to lazy activation

    const hash = hashCommands(commands);
    const versions = installation.commandVersions ?? {};
    if (versions[key] === hash) return; // unchanged — skip (rate-limit aware)

    try {
      if (scope === 'global') {
        await registerGlobalCommands(app.botToken, app.applicationId, commands, this.#apiBaseUrl());
      } else {
        await registerGuildCommands(app.botToken, app.applicationId, guildId!, commands, this.#apiBaseUrl());
      }
      installation.commandVersions = { ...versions, [key]: hash };
      const store = await this.#getStore();
      // The PUT above is a long await — the installation may have been
      // disconnected meanwhile. Persist the version onto the LIVE row only;
      // saving the closed-over object would resurrect a deleted installation.
      const fresh = await store.getByWebhookId(installation.webhookId);
      if (!fresh) return;
      fresh.commandVersions = { ...fresh.commandVersions, [key]: hash };
      await store.save(fresh);
    } catch (err) {
      console.warn(`[Discord] command registration failed (${scope}${guildId ? `, guild ${guildId}` : ''}):`, err);
    }
  }

  /** Build (once) the adapter for an installation from the shared app config. */
  #getOrCreateAdapter(installation: DiscordInstallation, app: DiscordAppConfig): DiscordAdapter {
    const existing = this.#adapters.get(installation.id);
    if (existing) return existing;
    const adapter = createDiscordAdapter({
      botToken: app.botToken,
      publicKey: app.publicKey,
      applicationId: app.applicationId,
      apiUrl: this.#apiBaseUrl(),
      userName: installation.displayName,
      ...(this.#config.mentionRoleIds !== undefined ? { mentionRoleIds: this.#config.mentionRoleIds } : {}),
      ...(this.#config.interactionFlags !== undefined ? { interactionFlags: this.#config.interactionFlags } : {}),
      ...(this.#config.logger !== undefined ? { logger: this.#config.logger } : {}),
    });
    this.#adapters.set(installation.id, adapter);
    return adapter;
  }

  /** Rebuild the adapter and inject AgentChannels for an active installation. */
  async #activateInstallation(installation: DiscordInstallation): Promise<void> {
    const store = await this.#getStore();
    const app = await store.getAppConfig();
    if (!app) return;
    const agent = this.#resolveAgent(installation.agentId);
    const adapter = this.#getOrCreateAdapter(installation, app);
    if (agent && this.#mastra) {
      const channels = this.#createAgentChannels(agent, adapter);
      await channels.initialize(this.#mastra);
      this.#startGatewayLoop(installation, adapter, app);
    }
  }

  /**
   * Start (or restart) the Gateway reconnect loop for an installation. Any
   * previous loop for the same installation is aborted first, so adapter
   * rebuilds and credential rotations replace the loop instead of stacking
   * another one. No-op when the provider is configured `gateway: false`.
   *
   * The loop itself lives in {@link runGatewayLoop}; see that module for why
   * the provider owns this instead of core's `AgentChannels` loop.
   */
  #startGatewayLoop(installation: DiscordInstallation, adapter: DiscordAdapter, app: DiscordAppConfig): void {
    if (!resolveDiscordAdapterConfig(this.#config).gateway) return;
    this.#stopGatewayLoop(installation.id);
    const controller = new AbortController();
    this.#gatewayLoops.set(installation.id, controller);
    const apiBaseUrl = this.#apiBaseUrl();
    void runGatewayLoop(
      {
        startSession: (options, durationMs, signal) => adapter.startGatewayListener(options, durationMs, signal),
        checkToken: async () => {
          try {
            const response = await discordRequest(app.botToken, 'GET', '/applications/@me', apiBaseUrl);
            return response.status === 401 ? 'invalid' : response.ok ? 'valid' : 'unreachable';
          } catch {
            return 'unreachable';
          }
        },
        log: (level, message) => {
          const line = `[Discord] [gateway:${installation.agentId}] ${message}`;
          if (level === 'error') console.error(line);
          else if (level === 'warn') console.warn(line);
          else console.info(line);
        },
      },
      controller.signal,
    ).finally(() => {
      // A parked loop (revoked token) removes itself; a replaced loop's entry
      // already points at its successor's controller and must stay.
      if (this.#gatewayLoops.get(installation.id) === controller) {
        this.#gatewayLoops.delete(installation.id);
      }
    });
  }

  /** Abort an installation's Gateway loop (ends the session, destroys the client). */
  #stopGatewayLoop(installationId: string): void {
    const controller = this.#gatewayLoops.get(installationId);
    if (!controller) return;
    this.#gatewayLoops.delete(installationId);
    controller.abort();
  }

  /** Abort every Gateway loop — credential revocation or Mastra re-attach. */
  #stopAllGatewayLoops(): void {
    for (const installationId of [...this.#gatewayLoops.keys()]) {
      this.#stopGatewayLoop(installationId);
    }
  }

  /**
   * Create AgentChannels for an agent with the Discord adapter, preserving any
   * adapters/config the agent author already configured (mirrors `@mastra/slack`
   * / `@mastra/telegram`). The entry always carries `gateway: false`: core's
   * built-in gateway loop reconnects with no backoff and no abort handle, so
   * the provider owns the Gateway lifecycle instead ({@link #startGatewayLoop},
   * gated on the provider-level `gateway` config).
   */
  #createAgentChannels(agent: Agent, adapter: DiscordAdapter): AgentChannels {
    const existing = agent.getChannels();
    const existingConfig = existing?.channelConfig;
    const cfg = this.#config;
    const entry = {
      adapter,
      ...resolveDiscordAdapterConfig(cfg),
      // Never let core's AgentChannels start its own loop — see docstring.
      gateway: false,
      ...(cfg.cors !== undefined ? { cors: cfg.cors } : {}),
      ...(cfg.formatError !== undefined ? { formatError: cfg.formatError } : {}),
    } as ChannelAdapterConfig;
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

  /**
   * App credentials from provider config or `DISCORD_*` env.
   *
   * A config-supplied bot token defines the application identity, so
   * `publicKey` / `applicationId` never fall back to the environment in that
   * case — stale `DISCORD_PUBLIC_KEY` / `DISCORD_APPLICATION_ID` from a
   * *different* application would otherwise complete the config and keep that
   * application's Ed25519 key trusted for webhook verification (bypassing the
   * `GET /applications/@me` backfill). Env fallback for those fields applies
   * only when the bot token itself comes from the environment.
   */
  #suppliedPartialAppConfig(): Partial<DiscordAppConfig> {
    const a = this.#config.app ?? {};
    if (a.botToken != null) {
      return { botToken: a.botToken, publicKey: a.publicKey, applicationId: a.applicationId };
    }
    return {
      botToken: process.env.DISCORD_BOT_TOKEN,
      publicKey: a.publicKey ?? process.env.DISCORD_PUBLIC_KEY,
      applicationId: a.applicationId ?? process.env.DISCORD_APPLICATION_ID,
    };
  }

  /** App credentials from provider config or `DISCORD_*` env, or `null` if incomplete. */
  #suppliedAppConfig(): DiscordAppConfig | null {
    const { botToken, publicKey, applicationId } = this.#suppliedPartialAppConfig();
    if (botToken && publicKey && applicationId) return { botToken, publicKey, applicationId };
    return null;
  }

  /**
   * Whether credentials are resolvable without storage. A bot token alone is
   * enough: `applicationId` and `publicKey` are backfilled from
   * `GET /applications/@me` by {@link #resolveAppConfig}.
   */
  #hasSuppliedCredentials(): boolean {
    return this.#suppliedPartialAppConfig().botToken != null;
  }

  /**
   * Resolve the app config: prefer the stored one, else the supplied credentials
   * (config / `DISCORD_*` env). A supplied `botToken` without `publicKey` /
   * `applicationId` is completed from `GET /applications/@me` — the application
   * object carries both the id and the Ed25519 `verify_key`. `persisted` says
   * whether it's already in storage, so the caller can persist supplied
   * credentials **once**, after validation. `identity` is set when the token was
   * already validated against `/applications/@me` here, so callers can skip a
   * second validation call. Throws if no credentials are available.
   */
  async #resolveAppConfig(
    store: DiscordInstallStore,
  ): Promise<{ app: DiscordAppConfig; persisted: boolean; identity?: DiscordApplication }> {
    const stored = await store.getAppConfig();
    if (stored) return { app: stored, persisted: true };
    const supplied = this.#suppliedAppConfig();
    if (supplied) return { app: supplied, persisted: false };
    const partial = this.#suppliedPartialAppConfig();
    if (partial.botToken) {
      const identity = await validateApp(partial.botToken, this.#apiBaseUrl());
      const publicKey = partial.publicKey ?? identity.verify_key;
      if (!publicKey) {
        throw new Error('Discord /applications/@me returned no verify_key; provide publicKey explicitly.');
      }
      return {
        app: { botToken: partial.botToken, publicKey, applicationId: partial.applicationId ?? identity.id },
        persisted: false,
        identity,
      };
    }
    throw new Error(
      'Discord app is not configured. Provide at least a botToken via the provider `app` option, ' +
        'the DISCORD_BOT_TOKEN env var, or configure() — publicKey and applicationId are resolved from Discord ' +
        'automatically when omitted. Discord applications are created in the Developer Portal, not programmatically.',
    );
  }

  /**
   * The single entry point to the store. Every caller either gets the cached
   * store or joins the one in-flight resolution — nobody resolves in parallel,
   * so a caller that arrives mid-migration waits for it to finish instead of
   * building a second store over storage that isn't populated yet.
   */
  async #getStore(): Promise<DiscordInstallStore> {
    // Loop rather than await once: an `__attach` landing mid-resolution
    // supersedes it, and we then resolve again against the new storage target.
    for (;;) {
      if (this.#store) return this.#store;
      // Created synchronously, so two callers can't both start a resolution.
      const inFlight = (this.#storeResolution ??= this.#resolveStore(this.#storeGeneration));
      let resolved: DiscordInstallStore | undefined;
      try {
        resolved = await inFlight;
      } finally {
        // Only retract our own attempt: a superseding attempt may have replaced
        // it already, and clearing that would strand a later caller's promise.
        if (this.#storeResolution === inFlight) this.#storeResolution = undefined;
      }
      if (resolved) return resolved;
    }
  }

  /**
   * One resolution attempt, run under {@link #getStore}'s in-flight guard — so
   * the {@link #pendingMigration} claim below cannot be double-taken, and the
   * migration completes before any caller sees the store.
   *
   * Returns `undefined` when `__attach` superseded this attempt while it ran:
   * the storage target changed underneath it, so caching would pin the provider
   * to a store built for the previous one.
   */
  async #resolveStore(generation: number): Promise<DiscordInstallStore | undefined> {
    const encryptionKey = this.#config.encryptionKey ?? process.env.MASTRA_ENCRYPTION_KEY;
    const { storage, isFallback } = await this.#resolveStorage();
    // Superseded before anything was claimed — nothing to hand back.
    if (generation !== this.#storeGeneration) return undefined;
    const pending = this.#pendingMigration;
    this.#pendingMigration = undefined;
    // Storage is still unavailable, so a new fallback would be an empty one —
    // keep the store we already have instead of dropping its contents.
    if (pending && isFallback) {
      this.#storeIsFallback = true;
      this.#store = pending;
      return pending;
    }
    const store = new DiscordInstallStore(storage, encryptionKey);
    if (pending) await this.#migrateFallback(pending, store);
    if (generation !== this.#storeGeneration) {
      // Superseded while migrating. Re-queue the fallback so the next attempt
      // carries it into the new target too — #migrateFallback keeps whatever is
      // already persisted, so replaying it is harmless.
      if (pending && !this.#pendingMigration) this.#pendingMigration = pending;
      return undefined;
    }
    this.#storeIsFallback = isFallback;
    this.#store = store;
    return store;
  }

  /**
   * Copy what a pre-registration store wrote into the real storage that has
   * since become available. Anything already persisted wins — the real store is
   * the durable record, and a stale in-memory row must not overwrite it. Both
   * stores share an encryption key, so this round-trips through plaintext.
   *
   * Best-effort: a failure here must not take down `__attach`'s caller or the
   * request that triggered the resolution. The provider still works against the
   * real storage; only the pre-registration writes are missing, which is the
   * behaviour before this migration existed.
   */
  async #migrateFallback(from: DiscordInstallStore, to: DiscordInstallStore): Promise<void> {
    try {
      const app = await from.getAppConfig();
      if (app && !(await to.getAppConfig())) await to.saveAppConfig(app);
      for (const install of await from.list()) {
        if (await to.getByAgent(install.agentId)) continue;
        await to.save(install);
      }
    } catch (error) {
      console.warn(
        '[Discord] Failed to carry pre-registration installations into Mastra storage; ' +
          'connect() again to re-create them.',
        error,
      );
    }
  }

  /**
   * Resolve the backing storage, reporting whether it is the in-memory fallback
   * so {@link __attach} can re-resolve a store that was built before Mastra was
   * available, carrying its contents across.
   */
  async #resolveStorage(): Promise<{ storage: ChannelsStorage; isFallback: boolean }> {
    if (this.#config.storage) return { storage: this.#config.storage, isFallback: false };
    const mastraStore = this.#mastra?.getStorage();
    if (mastraStore) {
      try {
        await mastraStore.init();
        const channels = await mastraStore.getStore('channels');
        if (channels) return { storage: channels, isFallback: false };
      } catch {
        // Fall through to the in-memory store below.
      }
    }
    // No persistent storage available — fall back to in-memory. Installs won't
    // survive a restart; pass `storage` or configure Mastra storage in prod.
    return { storage: new InMemoryChannelsStorage(), isFallback: true };
  }
}
