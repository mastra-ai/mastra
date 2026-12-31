import {
  channelThreadLinkClaimed,
  ChannelSessionRejectedError,
  CONTINUE_RUN_MESSAGE,
  markNewChannelThread,
} from '@mastra/core/channels';
import type {
  ChannelAdapterConfig,
  ChannelHandler,
  ChannelHandlerContext,
  ChannelHandlers,
} from '@mastra/core/channels';

import type { FactoryChannelsConfig, IntegrationContext } from '../base.js';

import { gateDispatch } from './gate.js';
import type {
  ChannelPlatform,
  GatedMessage,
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
} from './sessions.js';
import type { StartedSessions } from './sessions.js';

/** Everything a platform's adapter needs to run gated Factory sessions, wired together. */
export function createChannelsConfig<P extends ThreadProject>(
  ctx: IntegrationContext,
  platform: ChannelPlatform<P>,
  adapter: FactoryChannelsConfig['adapters'][string],
  options?: ChannelHandlerOptions,
): FactoryChannelsConfig {
  const startedSessions: StartedSessions = new WeakMap();
  return {
    adapters: { [platform.id]: adapter },
    handlers: createChannelHandlers(ctx, platform, adapter, options),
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

/**
 * Builds the check for messages a subscribed thread skips: those that start with one of
 * `prefixes` as whole words, ignoring case. Throws on an empty entry.
 */
export function ignoredMessageCheck(prefixes: readonly string[] = ['aside']): (text: string) => boolean {
  const literals = prefixes.map(prefix => {
    const literal = prefix.normalize('NFC').trim();
    if (!literal) throw new Error("'ignorePrefixes' can't hold an empty entry: it would ignore every message.");
    return literal.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  });
  if (literals.length === 0) return () => false;
  // `\b` only knows ASCII letters. Marks count too: in many scripts they are vowels that continue the word.
  const pattern = new RegExp(`^(?:${literals.join('|')})(?![\\p{L}\\p{M}\\p{N}_])`, 'iu');
  return text => pattern.test(text.normalize('NFC'));
}

export interface ChannelHandlerOptions {
  /** Whether a message in a subscribed thread is skipped. Defaults to messages starting with `aside`. */
  isIgnoredMessage?: (text: string) => boolean;
}

/** The adapter entry's settings that decide how a run shows in its thread. */
type ReplyDisplay = Pick<ChannelAdapterConfig, 'replyMode' | 'textDisplay' | 'typingStatus'>;

/** Core dispatches whatever these handlers let through, so each one gates its sender first. */
export function createChannelHandlers<P extends ThreadProject>(
  integration: IntegrationContext,
  platform: ChannelPlatform<P>,
  adapter: ReplyDisplay,
  { isIgnoredMessage = ignoredMessageCheck() }: ChannelHandlerOptions = {},
): ChannelHandlers {
  const linksAccounts = Boolean(integration.storage.channelIdentity);
  const repliesCarryLink = repliesRecordLink(adapter);
  const showsTyping = adapter.typingStatus !== false;

  const projectForThread = async (threadId: string, message: HandlerMessage, ctx: ChannelHandlerContext) =>
    (await platform.projectForThread?.({
      accountScope: platform.accountScope(message.raw),
      threadId,
      requestContext: ctx.requestContext,
    })) ?? null;

  /**
   * Find the thread's project and gate the sender. Returns `null` when nothing may run: the
   * sender was turned away, or something failed and they were told.
   */
  const gateSender = async (
    thread: HandlerThread,
    message: HandlerMessage,
    ctx: ChannelHandlerContext,
    {
      findProject,
      ...options
    }: Omit<Parameters<typeof gateDispatch>[5], 'project'> & { findProject: () => Promise<P | null> },
  ) => {
    try {
      const project = await findProject();
      const sender = await gateDispatch(integration, platform, thread, message, ctx, { ...options, project });
      return sender && { ...sender, project };
    } catch (error) {
      await reportPreDispatchError(platform, thread, message, ctx, error);
      return null;
    }
  };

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
    findProject: () => Promise<P | null>,
  ) => {
    // Gate on the sender having linked their platform account to a Mastra tenant.
    // Unlinked → post the Connect card and stop; no session/run is
    // created (which would otherwise be tenant-less and fail credential
    // resolution).
    const sender = await gateSender(thread, message, ctx, { requireStoredThread: false, findProject });
    if (!sender) return;
    try {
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
      if (!(await prepareMessage({ thread, message, ctx, addressed: true, ...sender }))) return;
    } catch (error) {
      await reportPreDispatchError(platform, thread, message, ctx, error);
      return;
    }
    await defaultHandler(thread, message);
  };

  /** Whether someone who clicked an approval card may answer it. */
  const gateApprovalClick = async (
    thread: HandlerThread,
    click: HandlerMessage,
    ctx: ChannelHandlerContext,
  ): Promise<boolean> => {
    try {
      // A card posted at the top level of a conversation reports itself as the thread.
      const topLevel = thread.id.endsWith(`:${click.id}`);
      const threadId = topLevel ? thread.id.slice(0, -click.id.length) : thread.id;
      const { channelId, adapter } = thread;
      const storedThread = await findStoredThread(ctx.mastra, { id: threadId, channelId, adapter });
      // Nothing to resume, and no session to check the clicker against.
      if (!storedThread) return false;
      const sender = await gateSender(thread, click, ctx, {
        requireStoredThread: true,
        storedThread,
        addressed: false,
        retry: 'answer the request again',
        findProject: () => projectForThread(threadId, click, ctx),
      });
      return sender !== null;
    } catch (error) {
      await reportPreDispatchError(platform, thread, click, ctx, error);
      return false;
    }
  };

  return {
    onSubscribedMessage: async (thread, message, defaultHandler, ctx) => {
      // Discord answers in the channel itself when it can't open a thread, and the rest of that
      // channel isn't talking to the agent. A Slack thread never has its channel's id.
      if (!message.isMention && !thread.isDM && thread.id === thread.channelId) return;
      // Lets humans talk in a subscribed thread without the bot replying. Core sends a click on
      // an error card's Continue button as this exact mention, and that click must always run.
      const continueClick = message.isMention && message.text === CONTINUE_RUN_MESSAGE;
      if (!continueClick && isIgnoredMessage(message.text)) return;
      // Looked up once here for the mute check and the access gate below.
      const storedThread = await findStoredThread(ctx.mastra, thread);
      // A muted thread ignores everything that doesn't tag the bot, and the
      // skipped messages never reach the session.
      if (!message.isMention && storedThread?.metadata?.[MUTED_KEY] === 'true') return;
      // A subscribed follow-up from an unlinked sender must not run either
      // (e.g. the link was removed mid-conversation), and it must still
      // resolve a factory (e.g. the default was cleared or its factory
      // deleted mid-conversation). Mute and unmute pass the same gate, so only
      // someone allowed to prompt this session can change what it listens to.
      const sender = await gateSender(thread, message, ctx, {
        requireStoredThread: true,
        storedThread,
        addressed: thread.isDM || !!message.isMention,
        // A thread with a project of its own routes there on every message, not only the first.
        findProject: () => projectForThread(thread.id, message, ctx),
      });
      if (!sender) return;
      const command = message.isMention ? muteCommand(platform, message) : undefined;
      if (command && storedThread) {
        return setThreadMuted(platform, thread, storedThread, message, ctx, command === 'mute');
      }
      try {
        const addressed = !!message.isMention;
        if (!(await prepareMessage({ thread, message, ctx, addressed, storedThread, ...sender }))) return;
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
      const [thread, message, , ctx] = args;
      // `@bot mute` in a thread the bot never joined has nothing to mute, and
      // must not start a session about the word "mute".
      if (muteCommand(platform, message)) return;
      await startSession(args, () => projectForThread(thread.id, message, ctx));
    },
    onDirectMessage: (...args) => startSession(args, async () => null),
    // An answer to an approval card resumes the run, so whoever clicks passes the same gate as
    // whoever writes a message, and the run continues as them.
    onAction: async (event, defaultHandler, ctx) => {
      if (linksAccounts && event.thread && /^tool_(approve|deny):/.test(event.actionId)) {
        const click = { id: event.messageId, author: event.user, raw: event.raw } as HandlerMessage;
        if (!(await gateApprovalClick(event.thread as HandlerThread, click, ctx))) return;
      }
      await defaultHandler();
    },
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
  thread: HandlerThread,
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
