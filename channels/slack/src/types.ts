import type {
  ChannelAdapterConfig,
  ChannelConfig,
  ChannelHandlers,
  StaticToolDisplay,
  StreamingConfig,
  ToolDisplay,
  WaitUntilFn,
  WaitUntilResolver,
} from '@mastra/core/channels';
import type { ChannelsStorage } from '@mastra/core/storage';
import type { SlackAdapterConfig } from '@chat-adapter/slack';
import type { SlackInstallation } from './schemas';

/**
 * Per-adapter overrides shared across both streaming and static branches
 * of {@link SlackAdapterChannelConfig}.
 */
interface SlackAdapterChannelConfigBase {
  /** CORS configuration for the Slack webhook route. */
  cors?: ChannelAdapterConfig['cors'];

  /** Slack gateway listener toggle. Currently a no-op for Slack (HTTP-only). */
  gateway?: ChannelAdapterConfig['gateway'];

  /** Override how errors are rendered in Slack messages. */
  formatError?: ChannelAdapterConfig['formatError'];

  /**
   * Dialect for the agent's final reply text. See `ChannelAdapterConfig['textFormat']`.
   * `'markdown'` (default) posts replies as markdown for native Slack rendering;
   * `'plain'` posts literal plain text (escape hatch for agents prompted to emit
   * Slack mrkdwn). Applies to the static driver and the streaming fallback;
   * native streaming is always markdown.
   */
  textFormat?: ChannelAdapterConfig['textFormat'];

  /**
   * Whether the agent's reply text is posted to Slack. See `ChannelAdapterConfig['textDisplay']`.
   * `'hidden'` keeps it out of the thread, so the agent's own messages reach it only through tools you give it.
   *
   * @default 'show'
   */
  textDisplay?: ChannelAdapterConfig['textDisplay'];

  /**
   * Control Slack typing indicators and Assistant-mode status text.
   *
   * - `true` — use built-in defaults: `"is typing…"` while generating text,
   *   `"is calling {toolName}…"` while a tool runs, `"is waiting for
   *   approval…"` while a tool is suspended. Slack auto-prepends the app
   *   name so the user sees `"<App Name> is typing…"`.
   * - `false` — never call `startTyping`. Useful when a live streaming
   *   widget (e.g. `toolDisplay: 'grouped'`) already conveys progress.
   * - `(chunk, ctx) => string | false | null | undefined | void` — set
   *   custom copy per chunk. Return a string to override the status,
   *   or `false`/`null`/`undefined` to leave it unchanged. Compose with
   *   `defaultTypingStatus` (exported from `@mastra/core/channels`) to
   *   fall back to defaults for chunks you don't handle.
   *
   * @default true
   */
  typingStatus?: ChannelAdapterConfig['typingStatus'];

  /** Who can approve or deny tool calls in a channel. Defaults to the requester; use `'anyone'` for shared channels. */
  toolApprovers?: ChannelAdapterConfig['toolApprovers'];

  /**
   * **Experimental.** Give the agent a `render_card` tool that posts
   * generative UI cards as native Block Kit. Needs `@json-render/chat`
   * installed. See `ChannelAdapterConfig['generativeUI']`.
   *
   * @default false
   */
  generativeUI?: boolean;

  /**
   * Reply through a `reply_in_thread` tool instead of posting reply text and
   * tool calls. See `ChannelAdapterConfig['replyMode']`.
   */
  replyMode?: ChannelAdapterConfig['replyMode'];

  /**
   * Link the first reply of a new thread to your web UI. See
   * `ChannelAdapterConfig['threadLink']`.
   */
  threadLink?: ChannelAdapterConfig['threadLink'];
}

/**
 * Slack adapter overrides with `streaming` enabled (the default). Allows any
 * `toolDisplay` mode, including the streaming-only `'timeline'` / `'grouped'`.
 */
export interface SlackAdapterStreamingConfig extends SlackAdapterChannelConfigBase {
  /**
   * Stream agent text deltas to Slack as the agent generates them.
   *
   * - `true` (default) — stream with default options.
   * - `{ updateIntervalMs }` — stream with a custom post-and-edit interval.
   *
   * @default true
   */
  streaming?: Exclude<StreamingConfig, false>;

  /**
   * How tool calls are rendered in Slack.
   *
   * - `'cards'` — per-tool "Running…" → "Result" Block Kit cards (the streaming
   *   session is closed/posted/reopened around each card).
   * - `'text'` — per-tool plain-text messages (no Block Kit).
   * - `'timeline'` — render tools as inline task entries beside the streaming text.
   * - `'grouped'` (default in Slack) — collapse all tools into a single
   *   "Thinking Steps" plan widget. Renders well in Slack's AI Assistant UI.
   * - `'hidden'` — execute tools silently; only the typing status indicates work.
   * - Function form ({@link ToolDisplay}): a `ToolDisplayFn` for full control.
   *
   * Approve/deny prompts (`requireApproval`) always render as a separate card.
   *
   * @default 'grouped'
   */
  toolDisplay?: ToolDisplay;
}

/**
 * Slack adapter overrides with `streaming: false`. Restricts `toolDisplay`
 * to modes that post discrete messages (no `StreamingPlan` available).
 */
export interface SlackAdapterStaticConfig extends SlackAdapterChannelConfigBase {
  /**
   * Disable Slack's native message streaming and buffer text until `step-finish`.
   * `'timeline'` and `'grouped'` modes require streaming, so they're not
   * available on this branch.
   */
  streaming: false;

  /**
   * How tool calls are rendered in Slack (static modes only).
   *
   * - `'cards'` (default) — per-tool "Running…" → "Result" Block Kit cards.
   * - `'text'` — per-tool plain-text messages (no Block Kit).
   * - `'hidden'` — execute tools silently; only the typing status indicates work.
   * - Function form ({@link ToolDisplay}): a `ToolDisplayFn` for full control.
   *
   * @default 'cards'
   */
  toolDisplay?: StaticToolDisplay;
}

/**
 * Per-adapter overrides applied to the Slack entry inside
 * `AgentChannels.adapters`. `streaming` discriminates which `toolDisplay`
 * modes are available — `'timeline'` / `'grouped'` need streaming on.
 */
export type SlackAdapterChannelConfig = SlackAdapterStreamingConfig | SlackAdapterStaticConfig;

// =============================================================================
// Global Configuration (Mastra-level)
// =============================================================================

/**
 * Slack provider fields that are independent of the `streaming` /
 * `toolDisplay` discrimination — shared by both branches of
 * {@link SlackProviderConfig}.
 */
interface SlackProviderConfigBase extends SlackAdapterChannelConfigBase {
  // ---------------------------------------------------------------------------
  // Forwarded AgentChannels-level options
  // ---------------------------------------------------------------------------

  /**
   * Override built-in event handlers (e.g. `onDirectMessage`, `onMention`).
   * Forwarded to `AgentChannels` for every agent connected via this provider.
   *
   * @example
   * ```ts
   * handlers: {
   *   onDirectMessage: async (thread, message, defaultHandler) => {
   *     console.log('DM:', message.text);
   *     await defaultHandler(thread, message);
   *   },
   * }
   * ```
   */
  handlers?: ChannelHandlers;

  /** Which media types to send inline to the model. See `ChannelConfig.inlineMedia`. */
  inlineMedia?: ChannelConfig['inlineMedia'];

  /** Promote URLs in message text to file parts. See `ChannelConfig.inlineLinks`. */
  inlineLinks?: ChannelConfig['inlineLinks'];

  /** State adapter for deduplication, locking, and subscriptions. */
  state?: ChannelConfig['state'];

  /** Fetch recent thread messages from Slack when the agent joins mid-conversation. */
  threadContext?: ChannelConfig['threadContext'];

  /** Whether to include channel tools (add_reaction, remove_reaction). */
  tools?: ChannelConfig['tools'];

  /** Additional options passed directly to the Chat SDK. */
  chatOptions?: ChannelConfig['chatOptions'];

  /**
   * Resolve the memory `resourceId` before a new Slack thread is created.
   * Same signature as {@link ChannelConfig.resolveResourceId}. Omitted, agents keep
   * `slack:<Slack user id>` and agent controllers keep `channel:<Slack thread id>`.
   * Use this to map the sender onto your app's user id.
   * Values a channel handler writes onto the request context before the default
   * handler runs are visible here. Existing threads keep their stored owner.
   */
  resolveResourceId?: ChannelConfig['resolveResourceId'];

  /**
   * Resolve the Mastra thread id before a new Slack thread is created.
   * Same signature as {@link ChannelConfig.resolveThreadId}. Runs after
   * `resolveResourceId`, so the resolved owner is on the context. The returned id
   * must be unique in the memory store; a collision falls back to a generated id.
   * Existing threads keep their stored id.
   */
  resolveThreadId?: ChannelConfig['resolveThreadId'];

  /**
   * Pick the agent that runs each Slack thread after it is mapped to a Mastra
   * thread. Same signature as {@link ChannelConfig.dispatchAgent}. Agents only;
   * agent controllers ignore it.
   */
  dispatchAgent?: ChannelConfig['dispatchAgent'];

  // ---------------------------------------------------------------------------
  // Slack-specific
  // ---------------------------------------------------------------------------

  /**
   * Logger forwarded to the underlying `SlackAdapter` for internal error
   * reporting. Defaults to the adapter's `ConsoleLogger`.
   */
  logger?: SlackAdapterConfig['logger'];

  /**
   * Post cards that fit as Slack's native `card` block: a bordered card with a
   * title, subtitle, body and up to three buttons, like tool approval cards
   * and cards from `render_card`. Other cards, and native cards Slack refuses,
   * are posted as header and section blocks. Button action ids and the
   * notification text are the same either way. Set `false` to post every card
   * as header and section blocks. An approval card saved with the
   * `setApprovalCard` tool from `createSlackBlockKitTools()` is used either way.
   *
   * @default true
   */
  nativeCards?: boolean;

  /**
   * Base URL for webhook callbacks.
   * Required when calling connect() to create apps.
   * Can also be set later via setBaseUrl() or auto-detected from server config.
   *
   * For local development, use a tunnel like cloudflared:
   * ```
   * baseUrl: 'https://abc123.trycloudflare.com'
   * ```
   */
  baseUrl?: string;

  /**
   * Custom storage for installations.
   * Defaults to using Mastra's ChannelsStorage from the global storage.
   * Throws if no persistent storage is available.
   */
  storage?: ChannelsStorage;

  /**
   * Path to redirect to after OAuth completion.
   * Defaults to "/" (homepage)
   */
  redirectPath?: string;

  /**
   * Called when a workspace successfully installs the app.
   */
  onInstall?: (installation: SlackInstallation) => Promise<void>;

  /**
   * Encryption key for sensitive data (clientSecret, signingSecret, botToken).
   * If not provided, secrets are stored in plaintext (not recommended for production).
   *
   * Use a 32+ character random string. Can be set via MASTRA_ENCRYPTION_KEY env var.
   */
  encryptionKey?: string;

  /**
   * Resolver that returns a `waitUntil` for the current Slack webhook request.
   *
   * Required on serverless runtimes where Hono can't bridge the platform's
   * `ExecutionContext` automatically (Vercel, AWS Lambda). Without `waitUntil`, the
   * runtime freezes the invocation as soon as the 200 ack returns, killing the
   * agent run mid-flight and leaving the user with no Slack reply.
   *
   * Pass the bare `waitUntil(promise)` function from your platform's SDK. If your
   * runtime requires the Hono `Context` to derive `waitUntil`, use
   * {@link resolveWaitUntil} instead.
   *
   * Cloudflare Workers and Netlify users typically don't need this — Mastra's
   * default helper already reads `c.executionCtx.waitUntil` and
   * `c.env.context.waitUntil`.
   *
   * @example
   * ```ts
   * import { waitUntil } from '@vercel/functions';
   * new SlackProvider({ waitUntil });
   * ```
   */
  waitUntil?: WaitUntilFn;

  /**
   * Resolve `waitUntil` from the request's Hono `Context`. Use this when the runtime
   * exposes `waitUntil` through the request and core's default doesn't cover it.
   *
   * For platforms whose `waitUntil` is a bare import (e.g. `@vercel/functions`),
   * pass it via {@link waitUntil} instead.
   *
   * Resolution order: {@link waitUntil} → {@link resolveWaitUntil} → core default.
   */
  resolveWaitUntil?: WaitUntilResolver;

  /**
   * Per-adapter overrides applied to the Slack adapter entry inside
   * `AgentChannels.adapters` — for example `toolDisplay`, `streaming`,
   * `formatError`.
   *
   * @deprecated Pass these fields at the top level of `SlackProviderConfig`
   * instead. Top-level fields win; values from `adapterConfig` are merged in
   * as a fallback for backwards compatibility.
   */
  adapterConfig?: SlackAdapterChannelConfig;
}

/**
 * Slack provider configuration with `streaming` enabled (the default).
 * Allows any `toolDisplay` mode.
 */
export interface SlackProviderStreamingConfig extends SlackProviderConfigBase {
  /**
   * Stream agent text deltas to Slack as the agent generates them.
   *
   * - `true` (default) — stream with default options.
   * - `{ updateIntervalMs }` — stream with a custom post-and-edit interval.
   *
   * @default true
   */
  streaming?: Exclude<StreamingConfig, false>;

  /**
   * How tool calls are rendered in Slack. See {@link SlackAdapterStreamingConfig#toolDisplay}.
   *
   * @default 'grouped'
   */
  toolDisplay?: ToolDisplay;
}

/**
 * Slack provider configuration with `streaming: false`. Restricts
 * `toolDisplay` to modes that post discrete messages.
 */
export interface SlackProviderStaticConfig extends SlackProviderConfigBase {
  /**
   * Disable Slack's native message streaming and buffer text until `step-finish`.
   * `'timeline'` and `'grouped'` modes require streaming, so they're not
   * available on this branch.
   */
  streaming: false;

  /**
   * How tool calls are rendered in Slack (static modes only). See
   * {@link SlackAdapterStaticConfig#toolDisplay}.
   *
   * @default 'cards'
   */
  toolDisplay?: StaticToolDisplay;
}

/**
 * Self-managed credentials: the provider rotates its own App Configuration
 * token pair via `tooling.tokens.rotate` and persists it to storage.
 * Mutually exclusive with {@link SlackDelegatedCredentialsConfig}.
 */
export interface SlackSelfManagedCredentialsConfig {
  /**
   * Slack App Configuration access token for programmatic app creation.
   * Generate at: https://api.slack.com/apps > "Your App Configuration Tokens"
   *
   * Optional — will rotate to get a fresh token on startup using `refreshToken`.
   */
  token?: string;

  /**
   * Slack App Configuration refresh token.
   * Used for automatic token rotation. Single-use; each rotation returns a new pair.
   *
   * Can be provided here or later via `configure({ refreshToken })`.
   * If omitted, the provider starts unconfigured and cannot create apps until
   * `configure()` is called or tokens are loaded from storage.
   */
  refreshToken?: string;

  tokenResolver?: never;
}

/**
 * Delegated credentials: an external credential manager (e.g. the Mastra
 * platform) owns the token refresh cycle. The provider never calls
 * `tooling.tokens.rotate` itself — before each manifest API call it asks the
 * resolver for a currently-valid access token.
 *
 * The resolver is the single source of truth: direct credentials (`token`,
 * `refreshToken`) cannot be combined with it, `configure()` throws, and
 * stored config tokens are ignored.
 */
export interface SlackDelegatedCredentialsConfig {
  /** Resolve a fresh App Configuration access token on demand. */
  tokenResolver: () => Promise<string>;
  token?: never;
  refreshToken?: never;
}

/**
 * How the provider obtains App Configuration credentials: either directly
 * (`token` / `refreshToken`, self-rotated) or via a `tokenResolver`
 * (externally managed) — never both.
 */
export type SlackCredentialsConfig = SlackSelfManagedCredentialsConfig | SlackDelegatedCredentialsConfig;

/**
 * Configuration for SlackProvider at the Mastra level.
 *
 * Combines Slack-specific fields (credentials, baseUrl, OAuth callbacks),
 * Slack-adapter overrides (`toolDisplay`, `streaming`, `typingStatus`, …), and a
 * curated subset of `AgentChannels` options forwarded to every connected agent
 * (`handlers`, `inlineMedia`, `inlineLinks`, …).
 *
 * `streaming` discriminates which `toolDisplay` modes are available —
 * `'timeline'` / `'grouped'` need streaming on. Credentials are either direct
 * (`token` / `refreshToken`) or delegated (`tokenResolver`), never both — see
 * {@link SlackCredentialsConfig}.
 */
export type SlackProviderConfig = (SlackProviderStreamingConfig | SlackProviderStaticConfig) & SlackCredentialsConfig;

// =============================================================================
// Agent Configuration (serializable)
// =============================================================================

/**
 * Options for connecting an agent to Slack via `slack.connect(agentId, options)`.
 * This is serializable and can be stored in the database for stored agents.
 */
export interface SlackConnectOptions {
  /**
   * Display name for the Slack bot.
   * Defaults to agent name, then agent ID.
   */
  name?: string;

  /**
   * Bot description shown in Slack.
   * Defaults to "{name} - Powered by Mastra".
   */
  description?: string;

  /**
   * URL to an image for the app icon.
   * Should be a square PNG/JPG, minimum 512x512px.
   * The image will be automatically downloaded and uploaded to Slack.
   *
   * @example
   * iconUrl: 'https://example.com/my-bot-avatar.png'
   */
  iconUrl?: string;

  /**
   * Slash commands this agent supports.
   *
   * Simple form - command triggers agent.generate() with the input text:
   * ```ts
   * slashCommands: ['/ask']
   * ```
   *
   * With custom prompt template:
   * ```ts
   * slashCommands: [
   *   {
   *     command: '/summarize',
   *     description: 'Summarize a URL',
   *     prompt: 'Fetch and summarize: {{text}}'
   *   }
   * ]
   * ```
   *
   * Use {{text}} as placeholder for user input.
   */
  slashCommands?: (string | SlashCommandConfig)[];

  /**
   * Customize the Slack app manifest before it's sent to the Manifest API.
   *
   * Receives the default manifest (built from name, description, slashCommands,
   * and internal URLs) and returns the final manifest to use.
   *
   * Use this for any advanced Slack configuration: custom scopes, events,
   * interactivity settings, etc.
   *
   * @example
   * // Add extra scopes
   * manifest: (m) => ({
   *   ...m,
   *   oauth_config: {
   *     ...m.oauth_config,
   *     scopes: { bot: [...(m.oauth_config?.scopes?.bot ?? []), 'files:write'] }
   *   }
   * })
   *
   * @example
   * // Subscribe to additional events
   * manifest: (m) => ({
   *   ...m,
   *   settings: {
   *     ...m.settings,
   *     event_subscriptions: {
   *       ...m.settings?.event_subscriptions,
   *       bot_events: [...(m.settings?.event_subscriptions?.bot_events ?? []), 'reaction_added']
   *     }
   *   }
   * })
   */
  manifest?: (defaults: SlackAppManifest) => SlackAppManifest;

  /**
   * URL to redirect to after successful OAuth completion.
   * Typically set by the Studio UI to return to the agent page.
   * Defaults to `SlackProviderConfig.redirectPath` or `/`.
   */
  redirectUrl?: string;
}

/**
 * Slash command configuration (fully serializable).
 *
 * A slash command is essentially a prompt template that gets filled with user input
 * and sent to the agent. Like Claude Code's slash commands.
 */
export interface SlashCommandConfig {
  /** Command name including slash (e.g., "/ask") */
  command: string;

  /** Short description shown in Slack's command picker */
  description?: string;

  /** Usage hint shown in Slack (e.g., "[question]") */
  usageHint?: string;

  /**
   * Prompt template sent to the agent.
   * Use {{text}} as placeholder for user input.
   *
   * Defaults to "{{text}}" (just passes input directly).
   *
   * @example
   * prompt: 'Summarize the following URL: {{text}}'
   * prompt: 'Write {{text}} in TypeScript'
   */
  prompt?: string;
}

// =============================================================================
// Messages
// =============================================================================

export interface SlackMessage {
  text?: string;
  blocks?: SlackBlock[];
  response_type?: 'in_channel' | 'ephemeral';
  replace_original?: boolean;
  delete_original?: boolean;
}

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

// =============================================================================
// Manifest API Types
// =============================================================================

/**
 * Slack App Manifest for programmatic app creation.
 * @see https://api.slack.com/reference/manifests
 */
export interface SlackAppManifest {
  display_information: {
    name: string;
    description?: string;
    background_color?: string;
    long_description?: string;
  };
  features?: {
    app_home?: {
      home_tab_enabled?: boolean;
      messages_tab_enabled?: boolean;
      messages_tab_read_only_enabled?: boolean;
    };
    bot_user?: {
      display_name: string;
      always_online?: boolean;
    };
    slash_commands?: Array<{
      command: string;
      description: string;
      url: string;
      usage_hint?: string;
    }>;
    assistant_view?: {
      assistant_description: string;
      suggested_prompts?: Array<{
        title: string;
        message: string;
      }>;
    };
  };
  oauth_config?: {
    redirect_urls?: string[];
    scopes?: {
      bot?: string[];
      user?: string[];
    };
  };
  settings?: {
    event_subscriptions?: {
      request_url?: string;
      bot_events?: string[];
      user_events?: string[];
    };
    interactivity?: {
      is_enabled?: boolean;
      request_url?: string;
      message_menu_options_url?: string;
    };
    org_deploy_enabled?: boolean;
    socket_mode_enabled?: boolean;
    token_rotation_enabled?: boolean;
  };
}

/**
 * Credentials returned when creating a Slack app via manifest API.
 */
export interface SlackAppCredentials {
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  oauthAuthorizeUrl?: string;
}

// =============================================================================
// Internal Types
// =============================================================================
