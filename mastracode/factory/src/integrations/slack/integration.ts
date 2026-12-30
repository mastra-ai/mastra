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

import {
  ChannelToolAnnouncementProcessor,
  createChannelAttachFileTool,
  createChannelReplyTool,
  resolveChannelRenderContext,
} from '@mastra/core/channels';
import type { AgentChannels } from '@mastra/core/channels';
import type { OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import type { SlackAdapterChannelConfig } from '@mastra/slack';

import { factoryWorkItemUrl } from '../../links.js';
import type { Card, WorkItemsStorage } from '../../storage/domains/work-items/base.js';
import { ALERT_THREAD_CONTEXT_KEY, ALERT_THREAD_SETTING, createAlertThreads } from '../alerts/mention.js';
import { ALERT_INTEGRATION_ID } from '../alerts/rules.js';
import { alertThreadOwnsPullRequestAnnouncements } from '../alerts/slack-status.js';
import type { FactoryChannelsConfig, FactoryIntegration, IntegrationContext, IntegrationTools } from '../base.js';
import { parseCreatedPullRequest } from '../github/session-subscriptions.js';
import { factoryReplyInstructions, SESSION_LINK_LABEL } from './channel-reply-processor.js';
import { sessionLinkFromRequest } from './channel-session-link-processor.js';
import { createSlackChatTools } from './chat-tools.js';
import { createSlackConnectRoutes } from './connect-route.js';
import { slackThreadOf } from './slack-thread.js';
import type { SlackThreadDeps } from './slack-thread.js';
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
   * Overrides for the Slack channel adapter entry.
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

/**
 * Core's reply mode, under the caller's overrides. Tool calls stay out of the
 * thread: a Factory session runs hundreds of them, and a row per call (or a
 * card per call) buries the reply. Progress shows through the typing status
 * instead, which names the tool's current step; the session link carries the
 * full trace. `grouped` remains available via `adapterOptions` for callers
 * who want Slack's "Thinking Steps" widget.
 */
const FACTORY_REPLY_OPTIONS: Pick<SlackAdapterChannelConfig, 'replyMode' | 'threadLink'> = {
  replyMode: { instructions: factoryReplyInstructions },
  // A new session opens on a mention or a DM, which the agent answers, so the button can post before it does.
  threadLink: {
    label: SESSION_LINK_LABEL,
    placement: 'start',
    link: ({ requestContext }) => sessionLinkFromRequest(requestContext),
  },
};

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
  /** Posts pull requests the agent opens to the session's Slack thread. */
  readonly processors: { output: OutputProcessor[] };
  /** Bound in `initialize()`; the controller mounts after integrations are built. */
  #channels: SlackThreadDeps['channels'];
  readonly #deps: SlackThreadDeps = { channels: () => this.#channels?.() };
  /**
   * Whether `channels()` found a source-control owner on the context and wired
   * repo-backed sessions. Set at the channels() attach path, which runs once at
   * boot before diagnostics are served.
   */
  #repoBackedSessions = false;
  /** Set by `channels()`; reads the card a run serves when deciding what to announce. */
  #workItems: Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'listRunBindingsForSession' | 'get'> | undefined;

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
    const announcements = new ChannelToolAnnouncementProcessor({
      channels: this.#deps.channels,
      announce: ({ toolName, args, result }) => {
        const url = parseCreatedPullRequest({ toolName, input: args, output: result });
        return url ? `Pull request opened: ${url}` : undefined;
      },
    });
    this.processors = {
      output: [
        {
          id: announcements.id,
          processOutputStream: async args => {
            const { part, requestContext } = args;
            if (part.type !== 'tool-result' || !requestContext || part.payload.isError || part.payload.preliminary) {
              return part;
            }
            const url = parseCreatedPullRequest({
              toolName: part.payload.toolName,
              input: part.payload.args,
              output: part.payload.result,
            });
            if (url && (await this.#alertOwnsAnnouncements(requestContext, url))) return part;
            return announcements.processOutputStream(args);
          },
        },
      ],
    };
  }

  initialize(args: { channels?: () => AgentChannels | null | undefined }): void {
    this.#channels = args.channels;
  }

  /**
   * On runs whose session is linked to a Slack thread: `attach_file` and the
   * Slack read, post,
   * search, lookup and DM tools. The tools find the thread to post into when
   * they are called.
   *
   * A Mastra Alerts card's run reads untrusted alert content, so it gets none of these: it replies
   * in the alert's own thread only, with `reply_in_thread` and `alert_post_update`. Neither does a
   * session a human started in an alert's thread, whose first message carries the alert, on this
   * turn or any later one. A run whose card or thread can't be looked up gets none either.
   *
   * Every Slack run in reply mode, alert runs included, gets `reply_in_thread` here. Core's reply
   * mode would add it to each model step, but only on the server that ran the step; a tool call
   * that runs on another server rebuilds the tools from here and would not find it.
   */
  async agentTools({ requestContext }: { requestContext: RequestContext }): Promise<IntegrationTools> {
    const slackThread = await slackThreadOf(requestContext, this.#deps);
    if (!slackThread) return {};
    const reply = this.#replyTool(requestContext);
    try {
      if (await this.#inAlertThread(requestContext)) return reply;
      if (await this.#everServedAlert(requestContext)) return reply;
    } catch (error) {
      console.warn('[slack] Could not check whether this run works on an alert; leaving out Slack tools:', error);
      return reply;
    }
    const chat = this.#channels?.()?.sdk;
    const sessionThreadId = slackThread.threadId;
    return {
      ...reply,
      ...createChannelAttachFileTool(requestContext, this.#deps),
      ...(chat && sessionThreadId
        ? await createSlackChatTools({ chat, sessionThreadId, settings: this.#toolSettings })
        : {}),
    };
  }

  /** The reply tool core's reply mode would add, when reply mode hides reply text. */
  #replyTool(requestContext: RequestContext): IntegrationTools {
    const { replyMode, textDisplay, threadLink } = this.#adapterOptions;
    if (!replyMode || textDisplay === 'show') return {};
    return createChannelReplyTool(requestContext, {
      resolveRender: context => resolveChannelRenderContext(context, this.#deps.channels),
      link: typeof threadLink === 'function' ? { link: threadLink } : threadLink,
    }) as IntegrationTools;
  }

  /** The card the session's active run works on, or null when none is bound. Throws when a bound card is missing. */
  async #runCard(requestContext: RequestContext): Promise<Card | null> {
    const controller = requestContext.get('controller') as
      { threadId?: string; resourceId?: string; sessionId?: string } | undefined;
    const user = requestContext.get('user') as { organizationId?: string } | undefined;
    if (!this.#workItems || !controller?.threadId || !controller.resourceId || !controller.sessionId) return null;
    if (!user?.organizationId) return null;
    const binding = await this.#workItems.findActiveRunBindingByThread({
      orgId: user.organizationId,
      threadId: controller.threadId,
      resourceId: controller.resourceId,
      sessionId: controller.sessionId,
    });
    if (!binding) return null;
    const card = await this.#workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    if (!card) throw new Error(`Run is bound to card ${binding.workItemId}, which could not be found.`);
    return card;
  }

  /**
   * Whether this run's memory thread is an alert's Slack thread: the Slack handler marked this
   * message as one, or an earlier one did and it was kept on the thread. Marking keeps it there.
   */
  async #inAlertThread(requestContext: RequestContext): Promise<boolean> {
    const controller = requestContext.get('controller') as
      | {
          getThreadSetting?: (key: string) => Promise<unknown>;
          setThreadSetting?: (setting: { key: string; value: unknown }) => Promise<void>;
        }
      | undefined;
    const marked = requestContext.get(ALERT_THREAD_CONTEXT_KEY);
    if (marked === 'unknown') return true;
    if (marked === true) {
      // This turn is confined either way. A failed write is retried by the next Slack message,
      // which marks the thread before it dispatches (see `markAlertThread` in slack.ts).
      await controller?.setThreadSetting?.({ key: ALERT_THREAD_SETTING, value: 'true' }).catch((error: unknown) => {
        console.error('[slack] Could not keep this alert thread confined on later turns:', error);
      });
      return true;
    }
    return (await controller?.getThreadSetting?.(ALERT_THREAD_SETTING)) === 'true';
  }

  /**
   * Whether this session ever ran for a Mastra Alerts card, revoked bindings included, so a session
   * resumed after its alert run ended (a thread reply after terminal cleanup) stays confined.
   * Throws when a card the session was bound to is missing.
   */
  async #everServedAlert(requestContext: RequestContext): Promise<boolean> {
    const controller = requestContext.get('controller') as { sessionId?: string } | undefined;
    const user = requestContext.get('user') as { organizationId?: string } | undefined;
    if (!this.#workItems || !controller?.sessionId || !user?.organizationId) return false;
    const bindings = await this.#workItems.listRunBindingsForSession({
      orgId: user.organizationId,
      sessionId: controller.sessionId,
    });
    for (const workItemId of new Set(bindings.map(binding => binding.workItemId))) {
      const card = await this.#workItems.get({ orgId: user.organizationId, id: workItemId });
      if (!card) throw new Error(`Session was bound to card ${workItemId}, which could not be found.`);
      if (card.externalSource?.integrationId === ALERT_INTEGRATION_ID) return true;
    }
    return false;
  }

  /** A Mastra Alerts card's own Slack status carries its PR link; see `alertThreadOwnsPullRequestAnnouncements`. */
  async #alertOwnsAnnouncements(requestContext: RequestContext, pullRequestUrl: string): Promise<boolean> {
    try {
      return alertThreadOwnsPullRequestAnnouncements(await this.#runCard(requestContext), pullRequestUrl);
    } catch (error) {
      // A duplicate announcement beats a missing one.
      console.warn('[slack] Could not check whether an alert owns this thread:', error);
      return false;
    }
  }

  channels(ctx: IntegrationContext): FactoryChannelsConfig {
    this.#workItems = ctx.runtime?.workItems;
    // Repo-backed sessions select the source-control provider from the linked
    // repository on each Factory project.
    const sourceControls =
      ctx.storage.sourceControls ?? (ctx.storage.sourceControlOwner ? [ctx.storage.sourceControlOwner] : []);
    this.#repoBackedSessions = sourceControls.length > 0;
    const mode = this.#config.mode ?? 'webhook';
    return createSlackChannelsConfig({
      slack: {
        mode: this.#config.mode,
        ...(mode === 'webhook' ? { clientId: this.#config.clientId, clientSecret: this.#config.clientSecret } : {}),
        signingSecret: this.#config.signingSecret,
        appToken: this.#config.appToken,
        botToken: this.#config.botToken,
      },
      accountLinks: ctx.storage.channelIdentity,
      projects: ctx.storage.projects,
      sourceControls,
      modelDefaults: ctx.storage.modelDefaults,
      modelCredentials: ctx.storage.modelCredentials,
      voiceSettings: ctx.storage.voiceSettings,
      workItems: ctx.runtime?.workItems,
      ...(ctx.runtime?.workItems
        ? {
            alertThreads: createAlertThreads(ctx.runtime.workItems, {
              workItemUrl: card =>
                factoryWorkItemUrl({
                  factoryProjectId: card.factoryProjectId,
                  workItemId: card.id,
                }),
            }),
          }
        : {}),
      adapterOptions: this.#adapterOptions,
    });
  }

  routes(ctx: IntegrationContext): ApiRoute[] {
    const { clientId, clientSecret, oidcRedirectBaseUrl, uiOrigin } = this.#config;
    return createSlackConnectRoutes({
      auth: ctx.auth,
      accountLinks: ctx.storage.channelIdentity,
      tenantStateSigner: ctx.stateSigner,
      oidc:
        clientId && clientSecret && oidcRedirectBaseUrl
          ? { clientId, clientSecret, redirectBaseUrl: oidcRedirectBaseUrl, uiOrigin }
          : undefined,
      projects: ctx.storage.projects,
      onAccountLinked: async (key, replay) => {
        const chat = this.#channels?.()?.sdk;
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
