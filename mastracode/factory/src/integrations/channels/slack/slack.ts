import { createSlackAdapter } from '@mastra/slack';
import type { SlackAdapterChannelConfig } from '@mastra/slack';
import type { Chat } from 'chat';

import type { ChannelAccountLinkKey } from '../../../storage/domains/channel-identity/base.js';
import type { AlertThreadCard, AlertThreads } from '../../alerts/mention.js';
import type { FactoryChannelsConfig, IntegrationContext } from '../../base.js';
import type { ReplayRef } from '../gate.js';
import { createChannelsConfig } from '../handlers.js';
import type { ChannelHandlerOptions } from '../handlers.js';
import type { ChannelPlatform } from '../platform.js';
import { channelRunErrorCard } from '../run-error-card.js';
import { findAlertThreadCard, markAlertThread, noteAlertMention } from './alert-confinement.js';
import { rawTeamId, typedText } from './raw-message.js';
import { transcribeBatch } from './voice-clips.js';

const SLACK_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Slack as the shared channel code sees it, with alert threads and voice clips as its hooks.
 * `alertThreads` finds the Mastra Alerts card a Slack thread belongs to, so a mention in an alert's
 * thread is noted on that card and its session starts in the card's Factory project, told about the
 * card.
 */
export function slackPlatform(
  { storage }: IntegrationContext,
  alertThreads: AlertThreads | undefined,
): ChannelPlatform<AlertThreadCard> {
  return {
    id: 'slack',
    name: 'Slack',
    accountScope: rawTeamId,
    typedText,
    muteReactions: { muted: 'mute', unmuted: 'loud_sound' },
    projectForThread: async ({ accountScope, threadId, requestContext }) =>
      alertThreads ? findAlertThreadCard(alertThreads, { teamId: accountScope, threadId, requestContext }) : null,
    prepareMessage: async gated => {
      const { project: alertCard, storedThread, ctx } = gated;
      // Kept on the session before it runs, so a later web prompt stays confined.
      if (alertCard && storedThread) await markAlertThread(storedThread, ctx);
      if (!(await transcribeBatch(gated, storage))) return false;
      // A message that tags the bot is a mention on the alert's timeline, on follow-ups too.
      if (alertThreads && alertCard && gated.addressed) await noteAlertMention(alertThreads, alertCard, gated);
      return true;
    },
  };
}

/** Slack app credentials, passed in explicitly rather than read from env here. */
interface SlackCredentials {
  mode?: 'webhook' | 'socket';
  clientId?: string;
  clientSecret?: string;
  signingSecret?: string;
  appToken?: string;
  botToken?: string;
}

/** Turned-away messages older than this are not run on connect. */
export const REPLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Run the message a Connect card turned away, now that its sender connected.
 * The message is re-read from Slack, and runs only when its author is the
 * account that just connected and it is recent, so the unsigned reference in
 * the card's link can't run anyone else's message. Deduplication is off:
 * the SDK already saw this message id when it first arrived.
 */
export async function replayTurnedAwayMention({
  chat,
  key,
  replay,
}: {
  chat: Chat;
  key: ChannelAccountLinkKey;
  replay: ReplayRef;
}): Promise<boolean> {
  const adapter = chat.getAdapter(key.platform);
  const message = adapter?.fetchMessage ? await adapter.fetchMessage(replay.threadId, replay.messageId) : null;
  if (!adapter || !message) return false;
  if (message.author.userId !== key.externalUserId) return false;
  const teamId = rawTeamId(message.raw);
  if (teamId && teamId !== key.externalTeamId) return false;
  if (Date.now() - message.metadata.dateSent.getTime() > REPLAY_MAX_AGE_MS) return false;
  await chat.processMessage(adapter, replay.threadId, message, { deduplicate: false });
  return true;
}

export function createSlackChannelsConfig(
  ctx: IntegrationContext,
  {
    slack,
    alertThreads,
    adapterOptions,
    isIgnoredMessage,
  }: {
    slack: SlackCredentials;
    alertThreads?: AlertThreads;
    /** Overrides applied to the Slack channel adapter entry. */
    adapterOptions?: SlackAdapterChannelConfig;
  } & ChannelHandlerOptions,
): FactoryChannelsConfig {
  // Per HTTP attempt, not per call: the WebClient's own retry policy still
  // waits out a 429. Without it a dead socket hangs a post forever.
  const adapter = createSlackAdapter({ ...slack, webClientOptions: { timeout: SLACK_REQUEST_TIMEOUT_MS } });
  const formatError: SlackAdapterChannelConfig['formatError'] = adapterOptions?.formatError ?? channelRunErrorCard;
  return createChannelsConfig(
    ctx,
    slackPlatform(ctx, alertThreads),
    adapterOptions?.streaming === false
      ? { adapter, ...adapterOptions, formatError }
      : { adapter, ...adapterOptions, formatError, streaming: adapterOptions?.streaming ?? true },
    { isIgnoredMessage },
  );
}
