/**
 * `SlackIntegration` — Slack as a `FactoryIntegration`.
 *
 * Slack contributes two things to a factory: the chat channels that carry
 * inbound messages into agent runs (`channels()`), and the browser-facing
 * account-link routes that bind a Slack sender to a Mastra tenant (`routes()`).
 * Both used to be assembled by hand in the deploy entry, which had to reach
 * into the prepared agent controller by string key, resolve storage domains
 * itself, mint its own state signer, and splice routes onto the factory's
 * assembled server config. Implementing the integration interface instead means
 * the factory does all of that the same way it already does for GitHub and
 * Linear, and the entry's job shrinks to reading Slack's env vars once.
 *
 * Slack ships as a factory built-in alongside GitHub and Linear (it originally
 * lived in `mastracode/web` to keep `@mastra/slack`/`chat` out of this package;
 * the team reversed that so `create-factory` consumers get Slack channels out
 * of the box). The integration interface remains open — third parties still add
 * capabilities by implementing `FactoryIntegration` from outside the package.
 */

import type { AgentChannels } from '@mastra/core/channels';
import type { OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import type { SlackAdapterChannelConfig } from '@mastra/slack';

import { factoryWorkItemUrl } from '../../../links.js';
import type { WorkItemsStorage } from '../../../storage/domains/work-items/base.js';
import { createAlertThreads } from '../../alerts/mention.js';
import type { FactoryChannelsConfig, FactoryIntegration, IntegrationContext, IntegrationTools } from '../../base.js';
import { createAccountLinkingRoutes } from '../account-linking.js';
import { channelAgentTools, createPullRequestAnnouncer, FACTORY_REPLY_OPTIONS } from '../agent-tools.js';
import { ignoredMessageCheck } from '../handlers.js';
import { configuredSourceControls } from '../sessions.js';
import { AlertConfinement } from './alert-confinement.js';
import { createSlackChatTools } from './chat-tools.js';
import { slackSignIn } from './sign-in.js';
import { createSlackChannelsConfig, replayTurnedAwayMention } from './slack.js';
import { DEFAULT_SLACK_TOOL_SETTINGS, slackToolSettingsSchema } from './tool-settings.js';
import type { SlackToolSettings } from './tool-settings.js';

/** Slack app credentials, read from env ONCE by the deploy entry. */
export interface SlackIntegrationConfig {
  /** Slack event transport. Defaults to webhook mode. */
  mode?: 'webhook' | 'socket';
  /** Verifies inbound Slack request signatures. Required in webhook mode. */
  signingSecret?: string;
  /** App-level token used to connect to Slack. Required in socket mode. */
  appToken?: string;
  /** Bot token used to post replies and ephemeral cards. */
  botToken?: string;
  /**
   * OAuth client credentials. Required for account linking: "Sign in with
   * Slack" (OIDC) is the only flow that writes a link, so without these the
   * settings surface reports `canConnect: false` and no sender can link.
   */
  clientId?: string;
  clientSecret?: string;
  /**
   * HTTPS origin Slack redirects back to. Slack requires HTTPS, so locally this
   * is the tunnel origin rather than the app's own public URL.
   */
  oidcRedirectBaseUrl?: string;
  /** SPA origin the post-connect redirect returns to. */
  uiOrigin?: string;
  /**
   * Overrides for the Slack channel adapter entry. Tool calls stay out of the
   * thread by default; `toolDisplay: 'grouped'` shows them in Slack's
   * "Thinking Steps" widget.
   *
   * @example
   * ```ts
   * new SlackIntegration({
   *   signingSecret,
   *   adapterOptions: {
   *     streaming: true,
   *     toolDisplay: 'grouped',
   *   },
   * });
   * ```
   */
  adapterOptions?: SlackAdapterChannelConfig;
  /**
   * What sessions started from Slack may do with the Slack tools. By default a
   * session can read and post only in its own channel, and can't send DMs.
   *
   * @example
   * ```ts
   * new SlackIntegration({
   *   signingSecret,
   *   // Any channel the app is in, and DMs to anyone in the workspace.
   *   tools: { channels: 'all', directMessages: 'anyone' },
   * });
   * ```
   */
  tools?: Partial<SlackToolSettings>;
  /**
   * Words that make the agent skip a message in a thread it follows, so people can talk there
   * without it replying. A message is skipped when it starts with one of them as whole words,
   * ignoring case. The list replaces the default `['aside']`; `[]` skips nothing.
   *
   * @example
   * ```ts
   * new SlackIntegration({
   *   signingSecret,
   *   ignorePrefixes: ['aside', 'off topic'],
   * });
   * ```
   */
  ignorePrefixes?: string[];
}

/**
 * Drops keys the caller set to `undefined` so spreading the overrides cannot
 * erase the Factory defaults they sit on top of.
 */
function adapterOverrides(options: SlackAdapterChannelConfig | undefined): SlackAdapterChannelConfig {
  return Object.fromEntries(
    Object.entries(options ?? {}).filter(([, value]) => value !== undefined),
  ) as SlackAdapterChannelConfig;
}

export class SlackIntegration implements FactoryIntegration {
  readonly id = 'slack';
  /**
   * The OIDC connect flow round-trips a signed `state` through Slack, so the
   * replica handling the callback must be able to verify a state a different
   * replica signed.
   */
  readonly requiresStableStateSigner = true;

  readonly #config: SlackIntegrationConfig;
  readonly #toolSettings: SlackToolSettings;
  readonly #adapterOptions: SlackAdapterChannelConfig;
  readonly #isIgnoredMessage: (text: string) => boolean;
  /** Posts pull requests the agent opens to the session's Slack thread. */
  readonly processors: { output: OutputProcessor[] };
  /** Bound in `initialize()`; the controller mounts after integrations are built. */
  #boundChannels: (() => AgentChannels | null | undefined) | undefined;
  readonly #channels = () => this.#boundChannels?.();
  /**
   * Whether `channels()` found a source-control owner on the context and wired
   * repo-backed sessions. Set at the channels() attach path, which runs once at
   * boot before diagnostics are served.
   */
  #repoBackedSessions = false;
  /** Set by `channels()`. */
  #workItems: WorkItemsStorage | undefined;
  readonly #alerts = new AlertConfinement(() => this.#workItems);

  constructor(config: SlackIntegrationConfig) {
    const mode = config.mode ?? 'webhook';
    if (mode === 'webhook' && !config.signingSecret) {
      throw new Error(
        "SlackIntegration: 'signingSecret' is required in webhook mode — Slack cannot verify inbound requests without it.",
      );
    }
    if (mode === 'socket' && !config.appToken) {
      throw new Error(
        "SlackIntegration: 'appToken' is required in socket mode — Slack cannot open a Socket Mode connection without it.",
      );
    }
    if (mode === 'socket' && !config.botToken) {
      throw new Error("SlackIntegration: 'botToken' is required in socket mode — Factory cannot reply without it.");
    }
    this.#config = config;
    // An explicit `undefined` means "use the default", not "unset it".
    const granted = Object.fromEntries(Object.entries(config.tools ?? {}).filter(([, value]) => value !== undefined));
    this.#toolSettings = slackToolSettingsSchema.parse({ ...DEFAULT_SLACK_TOOL_SETTINGS, ...granted });
    const overrides = adapterOverrides(config.adapterOptions);
    this.#adapterOptions = { ...FACTORY_REPLY_OPTIONS, ...overrides };
    this.#isIgnoredMessage = ignoredMessageCheck(config.ignorePrefixes);
    this.processors = {
      output: [
        createPullRequestAnnouncer({
          channels: this.#channels,
          announcedElsewhere: (requestContext, url) => this.#alerts.ownsAnnouncement(requestContext, url),
        }),
      ],
    };
  }

  initialize(args: { channels?: () => AgentChannels | null | undefined }): void {
    this.#boundChannels = args.channels;
  }

  /**
   * On runs whose session is linked to a Slack thread: the tools every channel
   * gives, and the Slack read, post, search, lookup and DM tools.
   *
   * A Mastra Alerts card's run reads untrusted alert content, so it gets none of these: it replies
   * in the alert's own thread only, with `reply_in_thread` and `alert_post_update`. Neither does a
   * session a human started in an alert's thread, whose first message carries the alert, on this
   * turn or any later one. A run whose card or thread can't be looked up gets none either.
   */
  async agentTools({ requestContext }: { requestContext: RequestContext }): Promise<IntegrationTools> {
    const tools = await channelAgentTools(requestContext, {
      platformId: this.id,
      channels: this.#channels,
      adapterOptions: this.#adapterOptions,
    });
    if (!tools) return {};
    if (await this.#alerts.confines(requestContext)) return tools.reply;
    const chat = this.#channels()?.sdk;
    const sessionThreadId = tools.threadId;
    return {
      ...tools.reply,
      ...tools.attachFile,
      ...(chat && sessionThreadId
        ? await createSlackChatTools({ chat, sessionThreadId, settings: this.#toolSettings })
        : {}),
    };
  }

  channels(ctx: IntegrationContext): FactoryChannelsConfig {
    const workItems = ctx.runtime?.workItems;
    this.#workItems = workItems;
    this.#repoBackedSessions = configuredSourceControls(ctx).length > 0;
    const mode = this.#config.mode ?? 'webhook';
    return createSlackChannelsConfig(ctx, {
      slack: {
        mode: this.#config.mode,
        ...(mode === 'webhook' ? { clientId: this.#config.clientId, clientSecret: this.#config.clientSecret } : {}),
        signingSecret: this.#config.signingSecret,
        appToken: this.#config.appToken,
        botToken: this.#config.botToken,
      },
      alertThreads:
        workItems &&
        createAlertThreads(workItems, {
          workItemUrl: card => factoryWorkItemUrl({ factoryProjectId: card.factoryProjectId, workItemId: card.id }),
        }),
      adapterOptions: this.#adapterOptions,
      isIgnoredMessage: this.#isIgnoredMessage,
    });
  }

  routes(ctx: IntegrationContext): ApiRoute[] {
    const { clientId, clientSecret, oidcRedirectBaseUrl, uiOrigin } = this.#config;
    return createAccountLinkingRoutes({
      platformId: this.id,
      auth: ctx.auth,
      accountLinks: ctx.storage.channelIdentity,
      tenantStateSigner: ctx.stateSigner,
      signIn:
        clientId && clientSecret && oidcRedirectBaseUrl
          ? { ...slackSignIn({ clientId, clientSecret }), redirectBaseUrl: oidcRedirectBaseUrl, uiOrigin }
          : undefined,
      projects: ctx.storage.projects,
      onAccountLinked: async (key, replay) => {
        const chat = this.#channels()?.sdk;
        if (!chat) return;
        await replayTurnedAwayMention({ chat, key, replay });
      },
    });
  }

  diagnostics(): Record<string, unknown> {
    const { clientId, clientSecret, botToken, oidcRedirectBaseUrl } = this.#config;
    return {
      configured: true,
      botTokenConfigured: Boolean(botToken),
      oidcConfigured: Boolean(clientId && clientSecret && oidcRedirectBaseUrl),
      repoBackedSessions: this.#repoBackedSessions,
    };
  }
}
