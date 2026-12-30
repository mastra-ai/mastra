import { channelThreadLinkClaimed, ChannelSessionRejectedError, markNewChannelThread } from '@mastra/core/channels';
import type {
  ChannelAdapterConfig,
  ChannelHandler,
  ChannelHandlerContext,
  ChannelHandlers,
  SlashCommandChannelHandler,
} from '@mastra/core/channels';

import type { FactoryChannelsConfig, IntegrationContext } from '../base.js';

import { gateDispatch } from './gate.js';
import type { GatedSender } from './gate.js';
import type {
  ChannelPlatform,
  GatedMessage,
  GateThread,
  HandlerMessage,
  HandlerThread,
  StoredThread,
  ThreadProject,
} from './platform.js';
import {
  createChannelResourceIdResolver,
  createChannelSessionResolver,
  createChannelSessionStartHook,
  createChannelThreadIdResolver,
  findStoredThread,
  isDirectMessage,
  MAX_RETIRED_THREADS,
} from './sessions.js';
import type { StartedSessions } from './sessions.js';

/** Everything a platform's adapter needs to run gated Factory sessions, wired together. */
export function createChannelsConfig<P extends ThreadProject>(
  ctx: IntegrationContext,
  platform: ChannelPlatform<P>,
  adapter: FactoryChannelsConfig['adapters'][string],
): FactoryChannelsConfig {
  const startedSessions: StartedSessions = new WeakMap();
  return {
    adapters: { [platform.id]: adapter },
    handlers: createChannelHandlers(ctx, platform, adapter),
    // New linked+repo-backed threads belong to the Factory and are named after
    // the Factory session they start, which makes the controller session repo-backed.
    resolveResourceId: createChannelResourceIdResolver(ctx, platform, startedSessions),
    resolveThreadId: createChannelThreadIdResolver(startedSessions),
    resolveSession: createChannelSessionResolver(ctx, platform),
    // Those sessions are created by the channel machinery, not the web kickoff,
    // so this is where they pick up the factory's configuration.
    onSessionStart: createChannelSessionStartHook(ctx, platform),
  };
}

/** The adapter entry's settings that decide how a run shows in its thread. */
type ReplyDisplay = Pick<ChannelAdapterConfig, 'replyMode' | 'textDisplay' | 'typingStatus'>;

/**
 * The handlers are the only gate: core dispatches whatever reaches them, so every slot that can start
 * or resume a run goes through `gateDispatch` first.
 */
export function createChannelHandlers<P extends ThreadProject>(
  integration: IntegrationContext,
  platform: ChannelPlatform<P>,
  adapter: ReplyDisplay,
): ChannelHandlers {
  const gated = Boolean(integration.storage.channelIdentity);
  const repliesCarryLink = repliesRecordLink(adapter);
  const showsTyping = adapter.typingStatus !== false;

  const projectForThread = async (threadId: string, message: HandlerMessage, ctx: ChannelHandlerContext) =>
    (await platform.projectForThread?.({
      accountScope: platform.accountScope(message.raw),
      threadId,
      requestContext: ctx.requestContext,
    })) ?? null;

  /** Show typing, then let the platform prepare the message. Returns whether to dispatch it. */
  const prepareMessage = async (gated: GatedMessage<P>): Promise<boolean> => {
    if (showsTyping) setTypingStatus(platform, gated.thread, EARLY_TYPING_STATUS);
    if (!platform.prepareMessage || (await platform.prepareMessage(gated))) return true;
    // No run follows to clear it.
    if (showsTyping) setTypingStatus(platform, gated.thread, '');
    return false;
  };

  /**
   * A mention or DM on a not-yet-subscribed thread starts a NEW session; once
   * subscribed, later events are follow-ups and don't re-announce.
   */
  const startSession = async (
    [thread, message, defaultHandler, ctx]: Parameters<ChannelHandler>,
    { lookUpProject }: { lookUpProject: boolean },
  ) => {
    // Gate on the sender having linked their platform account to a Mastra tenant.
    // Unlinked → post the Connect card and stop; no session/run is
    // created (which would otherwise be tenant-less and fail credential
    // resolution).
    try {
      const project = lookUpProject ? await projectForThread(thread.id, message, ctx) : null;
      const sender = await gateDispatch(integration, platform, thread, message, ctx, {
        requireStoredThread: false,
        project,
      });
      if (!sender) return;
      // A mention on a not-yet-subscribed thread is a NEW session. The default
      // handler auto-subscribes, so once subscribed this is a follow-up — the
      // thread already carries its link. Factory posts nothing of its own:
      // The session-link processor emits the `Open session ↗` link right
      // after the agent's first reply.
      // A subscribed DM lands here too: its first run may have failed before replying.
      if (
        !(await thread.isSubscribed()) ||
        (repliesCarryLink && linkUnclaimed(await findStoredThread(ctx.mastra, thread)))
      ) {
        markNewChannelThread(ctx.requestContext);
      }
      const { skipped } = ctx;
      if (!(await prepareMessage({ thread, message, skipped, ctx, addressed: true, project, ...sender }))) return;
    } catch (error) {
      await reportPreDispatchError(platform, thread, message, ctx, error);
      return;
    }
    await defaultHandler(thread, message);
  };

  /**
   * Gate a click or command, which start or resume a run without a message of their own. Returns
   * whether it may go on. An unlinked sender is prompted privately: nobody else saw what they did.
   */
  const gateInteraction = async (
    thread: GateThread,
    message: HandlerMessage,
    ctx: ChannelHandlerContext,
    options: {
      /** Whether it may open a conversation, or needs a stored one. */
      opensThread: boolean;
      retry: string;
    },
  ): Promise<boolean> => {
    const { opensThread, retry } = options;
    try {
      const storedThread = await findStoredThread(ctx.mastra, thread);
      // Nothing to resume, and no session to check the sender against.
      if (!storedThread && !opensThread) return false;
      const project = await projectForThread(thread.id, message, ctx);
      const sender = await gateDispatch(integration, platform, thread, message, ctx, {
        requireStoredThread: !opensThread,
        storedThread,
        retirable: opensThread ? MAX_RETIRED_THREADS : 0,
        addressed: false,
        retry,
        project,
      });
      return sender !== null;
    } catch (error) {
      await reportPreDispatchError(platform, thread, message, ctx, error);
      return false;
    }
  };

  return {
    onSubscribedMessage: async (thread, message, defaultHandler, ctx) => {
      // `aside` as its own leading word lets humans talk in a subscribed
      // thread without the bot replying. Word boundary so messages that
      // merely start with "aside..." (e.g. "asides can wait") still route.
      if (/^aside\b/i.test(message.text)) return;
      // Looked up once here for the mute check and the access gate below.
      const storedThread = await findStoredThread(ctx.mastra, thread);
      // A muted thread ignores everything that doesn't tag the bot, and the
      // skipped messages never reach the session.
      if (!message.isMention && storedThread?.metadata?.[MUTED_KEY] === 'true') return;
      const addressed = thread.isDM || !!message.isMention;
      let project: P | null;
      let sender: GatedSender | null;
      try {
        // A thread with a project of its own routes there on every message, not only the first.
        project = await projectForThread(thread.id, message, ctx);
        // A subscribed follow-up from an unlinked sender must not run either
        // (e.g. the link was removed mid-conversation), and it must still
        // resolve a factory (e.g. the default was cleared or its factory
        // deleted mid-conversation). Mute and unmute pass the same gate, so only
        // someone allowed to prompt this session can change what it listens to.
        sender = await gateDispatch(integration, platform, thread, message, ctx, {
          requireStoredThread: true,
          storedThread,
          addressed,
          project,
        });
      } catch (error) {
        await reportPreDispatchError(platform, thread, message, ctx, error);
        return;
      }
      if (!sender) return;
      const command = message.isMention ? muteCommand(platform, message) : undefined;
      if (command && storedThread) {
        return setThreadMuted(platform, thread, storedThread, message, ctx, command === 'mute');
      }
      try {
        const { skipped } = ctx;
        const gatedMessage = { thread, message, skipped, ctx, addressed, storedThread, project, ...sender };
        if (!(await prepareMessage(gatedMessage))) return;
      } catch (error) {
        await reportPreDispatchError(platform, thread, message, ctx, error);
        return;
      }
      // The thread is subscribed once its first run starts, even when that run fails before
      // replying (an expired sign-in). Until a reply carries the session link, mark each run as
      // new: the reply tool records the link on the session's thread, so only one reply has it.
      if (repliesCarryLink && linkUnclaimed(storedThread)) markNewChannelThread(ctx.requestContext);
      await defaultHandler(thread, message);
    },
    onMention: async (...args) => {
      // `@bot mute` in a thread the bot never joined has nothing to mute, and
      // must not start a session about the word "mute".
      if (muteCommand(platform, args[1])) return;
      await startSession(args, { lookUpProject: true });
    },
    onDirectMessage: (...args) => startSession(args, { lookUpProject: false }),
    // An answer to an approval card resumes the run, so whoever clicks passes the same gate as
    // whoever writes a message, and the run continues as them.
    onAction: async (event, defaultHandler, ctx) => {
      if (gated && event.thread && /^tool_(approve|deny):/.test(event.actionId)) {
        const thread = clickedThread(event.thread as HandlerThread, event.messageId);
        const click = { id: event.messageId, author: event.user, raw: event.raw } as HandlerMessage;
        const allowed = await gateInteraction(thread, click, ctx, {
          opensThread: false,
          retry: 'answer the request again',
        });
        if (!allowed) return;
      }
      await defaultHandler();
    },
    // Core runs a command without the message handlers above, and checks its sender only when it
    // opens a conversation, so without this gate anyone could command one a colleague started.
    onSlashCommand: async (event, defaultHandler, ctx) => {
      if (gated) {
        const thread = commandThread(event);
        const command = {
          id: event.triggerId ?? globalThis.crypto.randomUUID(),
          author: event.user,
          raw: event.raw,
        } as HandlerMessage;
        const allowed = await gateInteraction(thread, command, ctx, {
          opensThread: true,
          retry: 'run the command again',
        });
        if (!allowed) return;
      }
      await defaultHandler();
    },
  };
}

/**
 * The conversation a clicked card belongs to. A card posted at the top level of a conversation
 * reports itself as the thread, so it needs the conversation's id; replies still go to the card.
 */
function clickedThread(thread: HandlerThread, messageId: string): GateThread {
  const topLevel = thread.id.endsWith(`:${messageId}`);
  return {
    adapter: thread.adapter,
    id: topLevel ? thread.id.slice(0, -messageId.length) : thread.id,
    channelId: thread.channelId,
    isDM: thread.isDM,
    mentionUser: userId => thread.mentionUser(userId),
    post: thread.post.bind(thread) as GateThread['post'],
    postEphemeral: (user, message, options) => thread.postEphemeral(user, message, options),
  };
}

/** A command belongs to its channel, which core also uses as the command's thread. */
function commandThread({ adapter, channel }: Parameters<SlashCommandChannelHandler>[0]): GateThread {
  return {
    adapter,
    id: channel.id,
    channelId: channel.id,
    isDM: isDirectMessage({ adapter, id: channel.id, isDM: channel.isDM }),
    mentionUser: userId => channel.mentionUser(userId),
    post: channel.post.bind(channel) as GateThread['post'],
    postEphemeral: (user, message, options) => channel.postEphemeral(user, message, options),
  };
}

function preDispatchErrorDetails(error: unknown): { message: string; cause?: { message: string } } {
  const readMessage = (value: unknown) => {
    const message =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object' && 'message' in value
          ? value.message
          : undefined;
    return typeof message === 'string' && message.length > 0 ? message : undefined;
  };
  try {
    const message = readMessage(error) ?? 'Unknown error';
    const cause = error && typeof error === 'object' && 'cause' in error ? readMessage(error.cause) : undefined;
    return { message, ...(cause ? { cause: { message: cause } } : {}) };
  } catch {
    return { message: 'Error details unavailable' };
  }
}

async function reportPreDispatchError(
  platform: Pick<ChannelPlatform, 'id'>,
  thread: GateThread,
  message: HandlerMessage,
  ctx: ChannelHandlerContext,
  error: unknown,
): Promise<void> {
  try {
    if (error instanceof ChannelSessionRejectedError) return;
  } catch {
    // A thrown proxy can fail even the refusal check; still report the failure.
  }
  const correlation = {
    platform: thread.adapter.name,
    threadId: thread.id,
    messageId: message.id,
    authorId: message.author.userId,
  };
  const logger = typeof ctx.mastra?.getLogger === 'function' ? ctx.mastra.getLogger() : undefined;
  const logError = (line: string) => (logger ? logger.error(line) : console.error(line));
  logError(
    `[${platform.id}] Pre-dispatch failure ${JSON.stringify({ ...correlation, error: preDispatchErrorDetails(error) })}`,
  );
  try {
    // The message id is the lookup key for the diagnostic above.
    await thread.post(`Couldn’t start processing your message. Please try again.\n\`messageId: ${message.id}\``);
  } catch (deliveryError) {
    logError(
      `[${platform.id}] Failed to deliver pre-dispatch error reply ${JSON.stringify({ ...correlation, error: preDispatchErrorDetails(deliveryError) })}`,
    );
  }
}

/**
 * What the sender sees while nothing has been posted yet. Core's typing
 * wrapper only sets a status once the agent stream yields its first chunk,
 * and everything before that — credential priming, session rows, the
 * controller start hook, model time-to-first-token — is silent. Pin the same
 * status Factory's `typingStatus` uses for reasoning so the bot visibly
 * "picks up" as soon as the gate passes, and the stream's own status replaces
 * it without a visual change. Slack clears it on the first post; core's typing
 * wrapper clears it when a run's stream ends, even when that stream never
 * set a status of its own (e.g. a text-only run, since hidden reply text maps
 * to no status).
 */
const EARLY_TYPING_STATUS = 'is thinking...';

/** An empty status clears it. */
function setTypingStatus(platform: Pick<ChannelPlatform, 'id'>, thread: HandlerThread, status: string): void {
  // Best-effort like every other status call: a failed status must not
  // keep the run from starting.
  void thread.startTyping(status).catch(error => {
    const failed = status ? 'early typing status failed' : 'typing status clear failed';
    console.warn(`[${platform.id}] ${failed}`, { thread: thread.id, error });
  });
}

/** Thread metadata key; one Factory runs one chat app, so this is per bot. */
const MUTED_KEY = 'factory_muted';

/**
 * Only the reply tool records the posted link on the session's thread; with reply text shown,
 * the link rides on streamed text that keeps no record, so a follow-up would link every reply.
 */
function repliesRecordLink({ replyMode, textDisplay }: ReplyDisplay): boolean {
  return !!replyMode && textDisplay !== 'show';
}

/** Whether no reply has claimed the session link in this session's thread yet. */
function linkUnclaimed(storedThread: StoredThread | null): boolean {
  return !channelThreadLinkClaimed(storedThread?.metadata);
}

/** `mute` or `unmute` when that word is all the sender typed. */
function muteCommand(
  platform: Pick<ChannelPlatform, 'typedText'>,
  message: HandlerMessage,
): 'mute' | 'unmute' | undefined {
  const rest = platform
    .typedText(message)
    .replace(/[.!]+$/, '')
    .toLowerCase();
  return rest === 'mute' || rest === 'unmute' ? rest : undefined;
}

/**
 * Stored on the Mastra thread next to `channel_subscribed`, so a mute holds
 * across deploys and replicas. Callers run the sender's link and session
 * access gate first. A reaction confirms it without posting.
 */
async function setThreadMuted(
  platform: Pick<ChannelPlatform, 'id' | 'muteReactions'>,
  thread: HandlerThread,
  storedThread: StoredThread,
  message: HandlerMessage,
  ctx: ChannelHandlerContext,
  muted: boolean,
): Promise<void> {
  const store = await ctx.mastra?.getStorage()?.getStore('memory');
  if (!store) return;
  await store.patchThread({ id: storedThread.id, metadata: { ...storedThread.metadata, [MUTED_KEY]: String(muted) } });
  try {
    const { muteReactions } = platform;
    await thread.adapter.addReaction(thread.id, message.id, muted ? muteReactions.muted : muteReactions.unmuted);
  } catch (error) {
    console.warn(`[${platform.id}] mute reaction failed`, { thread: thread.id, error });
  }
}
