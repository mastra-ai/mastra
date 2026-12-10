import type { MastraDBMessage, MessageList } from '../agent/message-list';
import type { AgentControllerRequestContext } from '../agent-controller/types';
import { parseMemoryRequestContext } from '../memory/types';
import type { ProcessInputStepArgs, Processor } from '../processors';
import type { RequestContext } from '../request-context';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { RunFenceConflictError } from '../storage/run-fencing';
import { REPLY_CLOCK_KEY, REPLY_TOOL_NAME } from './reply-tool';
import type { ReplyClock } from './reply-tool';

const ID = 'channel-reply-reminder';

/** How long a run may work without posting before it is nudged. */
export const REPLY_REMINDER_AFTER_MS = 5 * 60_000;

interface ReminderState {
  /**
   * When the current silence started: run start, last post, or last nudge. This process's
   * own clock, kept in step with the shared one so a fallback starts from its last value.
   */
  quietSince?: number;
  seenCalls?: string[];
  /** The run's memory thread, `null` when it has none. */
  thread?: { id: string; resourceId?: string } | null;
  /** When storage last had no row for the thread. */
  missingSince?: number;
  /** The shared clock as this process last read or wrote it, or moved on by a nudge storage missed. */
  clock?: ReplyClock;
  /** When this process last took a step for the run against the shared clock. */
  lastStep?: number;
  loggedFallback?: boolean;
}

export interface ChannelReplyReminderOptions {
  afterMs?: number;
  now?: () => number;
  /** Where the run's memory thread keeps the clock every process of the run shares. */
  memoryStore?: () => Promise<MemoryStorage | undefined>;
}

/**
 * With reply text hidden, a long job can run silently for an hour while the
 * person who asked has no idea whether anything is happening. Once a run has
 * gone `afterMs` without calling `reply_in_thread`, this sends the agent one
 * signal suggesting a status update, then restarts the clock. Ignoring it is
 * how the agent stays quiet. A signal joins the end of the transcript, so the
 * cached prompt prefix is untouched. Only runs that have the reply tool are
 * touched.
 *
 * The clock lives in the run's memory thread metadata, next to the reply claims,
 * so every process that takes a step for the run (evented runs on several
 * servers) shares it, and a reply restarts it even after observational memory
 * moved the call out of the response bucket. Without a memory thread each
 * process keeps its own clock.
 */
export class ChannelReplyReminderProcessor implements Processor {
  readonly id = ID;
  readonly #afterMs: number;
  readonly #now: () => number;
  readonly #memoryStore?: () => Promise<MemoryStorage | undefined>;

  constructor({ afterMs = REPLY_REMINDER_AFTER_MS, now = Date.now, memoryStore }: ChannelReplyReminderOptions = {}) {
    this.#afterMs = afterMs;
    this.#now = now;
    this.#memoryStore = memoryStore;
  }

  async processInputStep(args: ProcessInputStepArgs) {
    const { messageList, tools, state, sendSignal, runId, requestContext } = args;
    if (!tools || !(REPLY_TOOL_NAME in tools) || !sendSignal) return undefined;
    const reminder = state as ReminderState;
    const now = this.#now();
    const fallback = (reason: string, error?: unknown) => {
      // A storage error is logged every time; a run that can't share a clock at all, once.
      if (error !== undefined || !reminder.loggedFallback) {
        if (error === undefined) reminder.loggedFallback = true;
        args.agent
          ?.getMastraInstance()
          ?.getLogger()
          ?.debug(`[channels] reply reminder keeps a clock on this process only: ${reason}`, { runId, error });
      }
      return this.#local(reminder, messageList, now, sendSignal);
    };

    let memoryStore: MemoryStorage | undefined;
    try {
      memoryStore = runId ? await this.#memoryStore?.() : undefined;
    } catch (error) {
      return fallback('no memory store', error);
    }
    if (!runId || !memoryStore) return fallback(runId ? 'no memory store' : 'no run id');
    // Once per process: its first step has no cached clock, so it reads storage anyway.
    if (reminder.thread === undefined) reminder.thread = runThread(messageList, requestContext) ?? null;
    const thread = reminder.thread;
    if (!thread) return fallback('no memory thread');
    // A read replica can lag behind a thread that was just created, so a missing row is
    // looked up again, but only once an interval: the agent's memory may be on another storage.
    if (reminder.missingSince !== undefined && now - reminder.missingSince < this.#afterMs) {
      return fallback('no memory thread row');
    }

    let nudge: number | 'no-thread' | undefined;
    try {
      nudge = await this.#shared({ reminder, messageList, now, runId, memoryStore, thread });
    } catch (error) {
      // A fenced-out worker no longer owns the run.
      if (error instanceof RunFenceConflictError) throw error;
      return fallback('memory store failed', error);
    }
    if (nudge === 'no-thread') {
      reminder.missingSince = now;
      return fallback('no memory thread row');
    }
    reminder.missingSince = undefined;
    if (nudge !== undefined) await sendSignal(reminderSignal(nudge));
    return undefined;
  }

  /**
   * One step against the shared clock. Resolves the minutes of silence to report
   * when this step won the nudge, `no-thread` when the thread row is missing.
   */
  async #shared({
    reminder,
    messageList,
    now,
    runId,
    memoryStore,
    thread,
  }: {
    reminder: ReminderState;
    messageList: MessageList;
    now: number;
    runId: string;
    memoryStore: MemoryStorage;
    thread: { id: string; resourceId?: string };
  }): Promise<number | 'no-thread' | undefined> {
    const lastStep = reminder.lastStep;
    // A reply tool the agent registered itself doesn't write the clock. A process's
    // first step for the run only records what it sees: those calls were made before.
    const calls = replyCalls(messageList.get.response.db());
    const seen = new Set(reminder.seenCalls ?? []);
    const posted = lastStep !== undefined && calls.some(id => !seen.has(id));

    // This step's calls and the clock it ends with are recorded only once its storage work
    // succeeded. On any early return or error the fallback still has to see this step's calls.
    const done = (clock: ReplyClock | undefined, nudge?: number) => {
      reminder.clock = clock;
      reminder.lastStep = now;
      reminder.seenCalls = calls;
      if (clock?.runId === runId) reminder.quietSince = clock.quietSince;
      return nudge;
    };

    let clock = reminder.clock;
    if (posted || clock?.runId !== runId || now - clock.quietSince >= this.#afterMs) {
      const row = await memoryStore.getThreadById({ threadId: thread.id, resourceId: thread.resourceId });
      if (!row) return 'no-thread';
      clock = readClock(row.metadata);
    }
    const update = (write: (latest: ReplyClock | undefined) => boolean) =>
      memoryStore.updateThreadMetadata({
        id: thread.id,
        resourceId: thread.resourceId,
        update: latest => {
          const ours = write(readClock(latest.metadata));
          return ours ? { [REPLY_CLOCK_KEY]: { runId, quietSince: now } satisfies ReplyClock } : undefined;
        },
      });

    if (clock?.runId !== runId) {
      // Run start, or a clock left by an earlier run on this thread.
      const updated = await update(latest => latest?.runId !== runId);
      if (!updated) return 'no-thread';
      return done(readClock(updated.metadata));
    }
    // Unless the reply tool already restarted the clock after this process's previous step.
    if (posted && clock.quietSince <= lastStep!) {
      const updated = await update(latest => latest?.runId !== runId || latest.quietSince <= lastStep!);
      if (!updated) return 'no-thread';
      clock = readClock(updated.metadata) ?? clock;
    }
    const silentFor = now - clock.quietSince;
    if (silentFor < this.#afterMs) return done(clock);

    // Only the process whose write moves the clock on sends the nudge. Assigned on every call:
    // LibSQL runs `update` again when it retries the transaction.
    let won = false;
    const read = clock;
    const updated = await update(latest => (won = latest?.runId === runId && latest.quietSince === read.quietSince));
    if (!updated) return 'no-thread';
    return done(readClock(updated.metadata), won ? Math.floor(silentFor / 60_000) : undefined);
  }

  /** The clock of this process alone, for steps that can't reach the shared one. */
  async #local(
    reminder: ReminderState,
    messageList: MessageList,
    now: number,
    sendSignal: NonNullable<ProcessInputStepArgs['sendSignal']>,
  ) {
    reminder.quietSince ??= now;

    const seen = new Set(reminder.seenCalls ?? []);
    const calls = replyCalls(messageList.get.response.db());
    if (calls.some(id => !seen.has(id))) {
      reminder.quietSince = now;
      // The shared path won't count this reply again, and storage never heard of it.
      if (reminder.clock) reminder.clock = { ...reminder.clock, quietSince: now };
    }
    reminder.seenCalls = calls;

    const silentFor = now - reminder.quietSince;
    if (silentFor < this.#afterMs) return undefined;
    await sendSignal(reminderSignal(Math.floor(silentFor / 60_000)));
    reminder.quietSince = now;
    // Storage never saw this nudge and still holds the older clock. Count from here on this
    // process, so its next step that reaches storage doesn't send a second one.
    if (reminder.clock) reminder.clock = { ...reminder.clock, quietSince: now };
    return undefined;
  }
}

function reminderSignal(minutes: number) {
  return {
    type: 'reactive' as const,
    contents: `It has been ${minutes} minute${minutes === 1 ? '' : 's'} since you last posted in this thread. If the people there would want to know where things stand, post a short status with \`${REPLY_TOOL_NAME}\`. Otherwise keep working.`,
  };
}

/**
 * The run's memory thread. The request context's memory entry doesn't survive a
 * durable step on another process; there the message list's, built from the run's
 * own state like the reply tool's, does. That one copies the list, so it comes second.
 */
function runThread(
  messageList: MessageList,
  requestContext: RequestContext | undefined,
): { id: string; resourceId?: string } | undefined {
  const memory = requestContext ? parseMemoryRequestContext(requestContext) : undefined;
  if (memory?.thread?.id) return { id: memory.thread.id, resourceId: memory.resourceId };
  const info = messageList.serialize().memoryInfo;
  if (info?.threadId) return { id: info.threadId, resourceId: info.resourceId };
  const controller = requestContext?.get('controller') as AgentControllerRequestContext | undefined;
  return controller?.threadId ? { id: controller.threadId } : undefined;
}

function readClock(metadata: Record<string, unknown> | undefined): ReplyClock | undefined {
  const clock = metadata?.[REPLY_CLOCK_KEY] as Partial<ReplyClock> | undefined;
  const { runId, quietSince } = clock ?? {};
  return typeof runId === 'string' && typeof quietSince === 'number' && Number.isFinite(quietSince)
    ? { runId, quietSince }
    : undefined;
}

/** Ids of the `reply_in_thread` calls this run has finished. */
function replyCalls(messages: MastraDBMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content.parts ?? []) {
      if (part.type !== 'tool-invocation') continue;
      const { toolName, toolCallId, state } = part.toolInvocation;
      if (toolName === REPLY_TOOL_NAME && state === 'result') ids.push(toolCallId);
    }
  }
  return ids;
}
