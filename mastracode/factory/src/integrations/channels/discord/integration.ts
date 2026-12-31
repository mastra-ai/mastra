import { DiscordAdapter } from '@chat-adapter/discord';
import type { AgentChannels, ChannelAdapterStaticConfig, ChannelAdapterStreamingConfig } from '@mastra/core/channels';
import type { OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { ConsoleLogger } from 'chat';

import type { FactoryChannelsConfig, FactoryIntegration, IntegrationContext, IntegrationTools } from '../../base.js';
import { createAccountLinkingRoutes } from '../account-linking.js';
import {
  channelAgentTools,
  createPullRequestAnnouncer,
  FACTORY_REPLY_OPTIONS,
  factoryReplyInstructions,
} from '../agent-tools.js';
import { createChannelsConfig } from '../handlers.js';
import type { ChannelPlatform } from '../platform.js';
import { channelRunErrorCard } from '../run-error-card.js';
import { DISCORD_ACCOUNT_SCOPE, discordSignIn } from './sign-in.js';

/** How runs show in a Discord thread, and whether this process connects to Discord (`gateway`). */
export type DiscordAdapterOptions =
  Omit<ChannelAdapterStaticConfig, 'adapter'> | Omit<ChannelAdapterStreamingConfig, 'adapter'>;

/** Discord app credentials, read from env ONCE by the deploy entry. All three are required. */
export interface DiscordIntegrationConfig {
  applicationId?: string;
  botToken?: string;
  /** OAuth2 client secret, for signing people in with Discord. */
  clientSecret?: string;
  /**
   * Overrides for the Discord channel adapter entry.
   *
   * @example
   * ```ts
   * // `gateway` decides whether this process connects to Discord. With separate workers, the web
   * // server doesn't need to. Several processes may connect if they share a pub/sub with leases.
   * new DiscordIntegration({
   *   applicationId,
   *   botToken,
   *   clientSecret,
   *   adapterOptions: { gateway: process.env.MASTRA_WORKERS !== 'false' },
   * });
   * ```
   */
  adapterOptions?: DiscordAdapterOptions;
}

const DISCORD_REPLY_OPTIONS = {
  ...FACTORY_REPLY_OPTIONS,
  replyMode: {
    instructions: (options: { canReply: boolean }) => [
      ...factoryReplyInstructions(options),
      'Keep each reply under 1,700 characters: Discord cuts messages at 2,000.',
    ],
  },
  formatError: channelRunErrorCard,
};

const discordPlatform: ChannelPlatform = {
  id: 'discord',
  name: 'Discord',
  accountScope: () => DISCORD_ACCOUNT_SCOPE,
  typedText: message => message.text.replace(/<@[!&]?\d+>/g, ' ').trim(),
  muteReactions: { muted: '🔇', unmuted: '🔊' },
};

/** Messages and clicks arrive over the Gateway, so the webhook route refuses everything, even with the bot token. */
class GatewayDiscordAdapter extends DiscordAdapter {
  override async handleWebhook(): Promise<Response> {
    return new Response('Unauthorized', { status: 401 });
  }
}

/** Discord as a `FactoryIntegration`: threads and DMs start sessions, once their sender signed in with Discord. */
export class DiscordIntegration implements FactoryIntegration {
  readonly id = 'discord';
  /** The sign-in's signed `state` may come back to another replica than the one that signed it. */
  readonly requiresStableStateSigner = true;
  /** Posts pull requests the agent opens to the session's Discord thread. */
  readonly processors: { output: OutputProcessor[] };

  readonly #applicationId: string;
  readonly #botToken: string;
  readonly #clientSecret: string;
  readonly #adapterOptions: DiscordAdapterOptions;
  /** Bound in `initialize()`; the controller mounts after integrations are built. */
  #boundChannels: (() => AgentChannels | null | undefined) | undefined;
  readonly #channels = () => this.#boundChannels?.();

  constructor({ applicationId, botToken, clientSecret, adapterOptions }: DiscordIntegrationConfig) {
    if (!applicationId || !botToken || !clientSecret) {
      throw new Error("DiscordIntegration: 'applicationId', 'botToken' and 'clientSecret' are required.");
    }
    this.#applicationId = applicationId;
    this.#botToken = botToken;
    this.#clientSecret = clientSecret;
    this.#adapterOptions = { ...DISCORD_REPLY_OPTIONS, ...adapterOptions };
    this.processors = { output: [createPullRequestAnnouncer({ channels: this.#channels })] };
  }

  initialize({ channels }: { channels?: () => AgentChannels | null | undefined }): void {
    this.#boundChannels = channels;
  }

  async agentTools({ requestContext }: { requestContext: RequestContext }): Promise<IntegrationTools> {
    const tools = await channelAgentTools(requestContext, {
      platformId: this.id,
      channels: this.#channels,
      adapterOptions: this.#adapterOptions,
    });
    return { ...tools?.reply, ...tools?.attachFile };
  }

  channels(ctx: IntegrationContext): FactoryChannelsConfig {
    const adapter = new GatewayDiscordAdapter({
      applicationId: this.#applicationId,
      botToken: this.#botToken,
      // A typed "@<userName>" counts as a mention, and the default is "bot".
      userName: this.#applicationId,
      // The constructor requires one, but `handleWebhook` never gets to it.
      webhookVerifier: () => false,
      // Its `info` logs carry message text.
      logger: new ConsoleLogger('warn').child('discord'),
    });
    return createChannelsConfig(ctx, discordPlatform, { adapter, ...this.#adapterOptions });
  }

  routes(ctx: IntegrationContext): ApiRoute[] {
    return createAccountLinkingRoutes({
      platformId: this.id,
      auth: ctx.auth,
      accountLinks: ctx.storage.channelIdentity,
      tenantStateSigner: ctx.stateSigner,
      signIn: discordSignIn({
        applicationId: this.#applicationId,
        clientSecret: this.#clientSecret,
        redirectBaseUrl: ctx.baseUrl ?? '',
      }),
      projects: ctx.storage.projects,
    });
  }

  diagnostics(): Record<string, unknown> {
    return { configured: true };
  }
}
