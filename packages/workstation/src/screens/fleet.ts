import { randomUUID } from 'node:crypto';
import type { MastraProject } from '@mastra/platform';
import { signalActivityIn, signalRequestsIn } from '@mastra/platform';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import type { DialogOptions } from '../components/dialog.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { describeError, messageText, safeText } from '../conversation.js';
import { fit, formatAgo } from '../format.js';
import { fleetGraph } from './fleet-graph.js';
import type { BlockedRow, ConversationRow, FleetGraph, FleetRequest, FleetThread } from './fleet-graph.js';

/** Agents read per load; a larger fleet is named in the title, not read. */
export const FLEET_AGENTS = 30;
/** Each agent's most recent threads with the person that are read. */
export const FLEET_THREADS = 5;
/** The newest messages of each of those threads that are read. */
export const FLEET_MESSAGES = 30;
/** Reads in flight at once, across the fleet. */
export const CONCURRENCY = 4;
export const POLL_MS = 15_000;
/** Ticks a read may stay in flight before it's given up and started over. */
const PATIENT_TICKS = 3;
/** Scheduled runs each start their own thread; this many of the newest are read beside the conversations. */
export const FLEET_SCHEDULE_RUNS = 1;
/** Threads listed per page while looking for an agent's conversations among its scheduled runs. */
const THREAD_PAGE = FLEET_THREADS * 4;
/** Pages listed at most per agent, so a schedule's runs can't make one read unbounded. */
export const FLEET_THREAD_PAGES = 5;
/** Suspended runs read per agent. */
const SUSPENDED_RUNS = 50;
/** Activity this recent counts as the agent being active. */
const ACTIVE_MS = 10 * 60_000;
/** Failed runs this recent mark an agent as failing. */
export const FAILURE_WINDOW_MS = 24 * 60 * 60_000;
/** Failed traces read per load to count each agent's failures. */
export const FAILURE_SCAN = 100;

export interface FleetHandlers {
  onOpenAgent: (agentId: string) => void;
  onOpenThread: (agentId: string, threadId: string) => void;
  /** Hands an agent with recent failed runs to Mastra Code to diagnose. */
  /** `uncounted` when Fleet's capped scan found none of the agent's failures, so Mastra Code looks past it. */
  onDiagnose: (agent: { id: string; name: string; uncounted?: boolean }) => void;
  openDialog: (options: Omit<DialogOptions, 'onCancel' | 'onChange'>) => () => void;
}

interface FleetAgent {
  id: string;
  name: string;
  model: string;
  lastActivity?: number;
  /** Requests the agent owes an answer to, in the threads read. */
  open: number;
  due: number;
  schedules: { active: number; paused: number };
  /** Failed runs in the last `FAILURE_WINDOW_MS`; undefined when the traces couldn't be read. */
  failed?: number;
  /** Set when the agent's threads couldn't be read. */
  error?: string;
  /** Set when the agent hadn't answered by the time the rest of the fleet had; its last read is shown. */
  slow?: string;
  /** Threads with a run waiting on the person. */
  waiting: number;
}

interface Fleet {
  agents: FleetAgent[];
  /** How many agents the project has; more than `agents` when the fleet is larger than one read covers. */
  total: number;
  threads: FleetThread[];
  /** Why the schedules column is empty, when the read failed. */
  schedulesError?: string;
  /** Why failures aren't counted, when the traces read failed. */
  failuresError?: string;
  /** More failed runs than one read covers: the counts are a floor. */
  failuresCapped?: boolean;
}

/** One agent's part of a fleet read. */
interface AgentRead {
  agent: FleetAgent;
  threads: FleetThread[];
}

/** An agent read in flight or settled but not yet shown, carried between fleet reads. */
interface CarriedRead {
  read: Promise<AgentRead>;
  abort: AbortController;
  tick: number;
  settled?: boolean;
}

/**
 * Agent reads that outlive a fleet read. When `patience` fires, agents still reading are shown with
 * their last read and the fleet lands; their reads carry over in `pending` and the next fleet read
 * waits on them rather than asking again. One older than `maxAge` ticks is given up and asked again.
 */
export interface FleetCarry {
  patience: AbortSignal;
  pending: Map<string, CarriedRead>;
  /** Held by every agent read until its requests settle, across fleet reads. */
  slots: ReadSlots;
  /** The poll tick this read started on. */
  tick: number;
  maxAge: number;
  previous?: Fleet;
}

type Pane = 'blocked' | 'conversations' | 'agents';
const PANES: readonly Pane[] = ['blocked', 'conversations', 'agents'];
type Message = { id?: unknown; role?: unknown; createdAt?: unknown; content?: unknown };

/**
 * At most `limit` agent reads in flight, first come first served. A read keeps its slot until its
 * requests settle, even after the fleet read that started it has landed without it; aborting a
 * read cancels its request, which frees the slot, and drops it from the queue if it was waiting.
 */
export class ReadSlots {
  #free: number;
  #waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.#free = limit;
  }

  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.#free > 0) this.#free--;
    else
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener('abort', drop);
          resolve();
        };
        const drop = () => {
          this.#waiting = this.#waiting.filter(waiting => waiting !== wake);
          reject(signal.reason);
        };
        this.#waiting.push(wake);
        signal.addEventListener('abort', drop, { once: true });
      });
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

const firstLine = (text: string) =>
  text
    .split('\n')
    .find(line => line.trim())
    ?.trim() ?? '';

type SignalMeta = { type?: unknown; tagName?: unknown; attributes?: Record<string, unknown> };

/** A stored signal's own metadata: its type, tag and attributes. */
function signalMeta(message: Message): SignalMeta {
  const content = message.content as { metadata?: { signal?: SignalMeta } } | undefined;
  return content?.metadata?.signal ?? {};
}

/**
 * What one thread's messages say: who started it, its newest line, and the requests between agents
 * running through it, each timed by its message. Messages the person sends are stored as `user`
 * signals; a schedule's fire as a `schedule.run` notification (a `schedule`-tagged signal when
 * core's own worker fires it); signals between agents carry who sent them and the request they open
 * or answer. Pass the messages oldest first.
 */
function threadState(
  agent: FleetAgent,
  threadId: string,
  title: string,
  scheduled: boolean,
  messages: readonly Message[],
): FleetThread {
  const thread: FleetThread = {
    key: `${agent.id}/${threadId}`,
    agentId: agent.id,
    agentName: agent.name,
    threadId,
    title: safeText(firstLine(title)),
    origin: scheduled ? 'schedule' : 'you',
    asked: [],
    askedBy: [],
  };
  const asked = new Map<string, FleetRequest>();
  const askedBy = new Map<string, FleetThread['askedBy'][number]>();
  let first = true;
  for (const message of messages) {
    const at = Date.parse(String(message.createdAt));
    if (!Number.isFinite(at)) continue;
    let by: 'you' | 'agent' | 'signal' | undefined;
    let text = firstLine(messageText(message.content));
    if (message.role === 'signal') {
      const meta = signalMeta(message);
      const attributes = meta.attributes ?? {};
      const fromAgent = ['fromAgentId', 'requestId', 'inReplyTo'].some(key => typeof attributes[key] === 'string');
      const schedule = meta.tagName === 'schedule' || attributes.kind === 'schedule.run';
      by = !fromAgent && (meta.type === 'user' || meta.type === 'user-message') ? 'you' : 'signal';
      if (first) thread.origin = fromAgent ? 'agent' : schedule ? 'schedule' : by === 'you' ? 'you' : thread.origin;
    } else if (message.role === 'user') by = 'you';
    else if (message.role === 'assistant') {
      by = 'agent';
      text = firstLine(
        messageText({
          parts: ((message.content as { parts?: { type?: unknown }[] } | undefined)?.parts ?? []).filter(
            part => part.type === 'text',
          ),
        }),
      );
    }
    first = false;
    for (const event of signalActivityIn([message])) {
      if (event.kind === 'received') {
        if (event.requestId)
          askedBy.set(event.requestId, {
            id: event.requestId,
            at,
            ...(event.fromAgentId ? { fromAgentId: event.fromAgentId } : {}),
            ...(event.fromThreadId ? { fromThreadId: event.fromThreadId } : {}),
          });
        const answer = event.inReplyTo ? asked.get(event.inReplyTo) : undefined;
        if (answer) answer.answeredAt = at;
      } else if (event.kind === 'sent') {
        if (event.requestId) asked.set(event.requestId, { id: event.requestId, at });
        for (const closed of [event.inReplyTo, event.handedOff]) {
          const request = closed ? askedBy.get(closed) : undefined;
          if (request) request.answeredAt = at;
        }
      } else {
        const request = askedBy.get(event.inReplyTo);
        if (request) request.answeredAt = at;
      }
    }
    if (!by) continue;
    thread.lastActivity = Math.max(thread.lastActivity ?? 0, at);
    if (!text) continue;
    if (!thread.title) thread.title = safeText(text);
    // The newest line, unless it's what the title already says.
    thread.latest = safeText(text) === thread.title ? undefined : { by, text: safeText(text) };
  }
  thread.asked = [...asked.values()];
  thread.askedBy = [...askedBy.values()];
  if (!thread.title) thread.title = threadId;
  return thread;
}

/** What a suspended run waits on, said for the person: the tools to approve, or the one that paused. */
function suspendedText(toolCalls: readonly { toolName?: string; requiresApproval: boolean }[]): string {
  const approve = toolCalls.filter(call => call.requiresApproval).map(call => call.toolName ?? 'a tool');
  if (approve.length) return `approve ${[...new Set(approve)].join(', ')}`;
  return `${toolCalls[0]?.toolName ?? 'a tool'} paused for input`;
}

/**
 * Reads the fleet: each agent's model, its most recent threads with the person, the requests those
 * threads leave open, and their activity. Reads are bounded: `FLEET_AGENTS` agents, `FLEET_THREADS`
 * conversations and `FLEET_SCHEDULE_RUNS` scheduled runs each, found in at most `FLEET_THREAD_PAGES`
 * pages of the thread list, and the newest `FLEET_MESSAGES` messages of each — so a request opened
 * before that window isn't counted. One agent's failed read marks its row and leaves the rest; one
 * still reading when `carry.patience` fires shows its last read and carries over to the next fleet read.
 */
export async function readFleet(
  project: MastraProject,
  resourceId: string,
  signal: AbortSignal,
  carry: FleetCarry = {
    patience: new AbortController().signal,
    pending: new Map(),
    slots: new ReadSlots(CONCURRENCY),
    tick: 0,
    maxAge: Infinity,
  },
): Promise<Fleet> {
  // The lists take the read's signal, so a read given up on or left behind closes its requests.
  const [listed, schedules, failures] = await Promise.all([
    project.listAgents({ signal }),
    project.schedules.list({}, { signal }).then(
      rows => ({ rows, error: undefined as string | undefined }),
      (error: unknown) => ({ rows: [], error: describeError(error) }),
    ),
    // One read of recent failed traces, across environments, counted per agent.
    project
      .getObservability({ signal })
      .then(observability =>
        observability.listTraces({
          status: 'error',
          startedAfter: new Date(Date.now() - FAILURE_WINDOW_MS),
          allEnvironments: true,
          perPage: FAILURE_SCAN,
          signal,
        }),
      )
      .then(
        page => {
          const counts = new Map<string, number>();
          for (const trace of page.items)
            if (trace.entityType === 'agent' && trace.entityId)
              counts.set(trace.entityId, (counts.get(trace.entityId) ?? 0) + 1);
          return { counts, capped: page.hasMore, error: undefined as string | undefined };
        },
        (error: unknown) => ({ counts: undefined, capped: false, error: describeError(error) }),
      ),
  ]);
  const entries = Object.entries(listed);
  // Reads carried for agents no longer shown are given up.
  const shown = new Set(entries.slice(0, FLEET_AGENTS).map(([id]) => id));
  for (const [id, entry] of carry.pending)
    if (!shown.has(id)) {
      entry.abort.abort();
      carry.pending.delete(id);
    }
  // A Memory instance shared by several agents lists one thread under each; it counts once.
  const claimed = new Set<string>();
  const patient = new Promise<'late'>(resolve => {
    if (carry.patience.aborted) resolve('late');
    else carry.patience.addEventListener('abort', () => resolve('late'), { once: true });
  });
  // The slots bound the requests; every agent is asked at once and waits its turn.
  const reads = await Promise.all(
    entries.slice(0, FLEET_AGENTS).map(async ([id, summary]): Promise<AgentRead> => {
      const scheduled = schedules.rows.filter(row => 'agentId' in row && row.agentId === id);
      const agent: FleetAgent = {
        id,
        name: safeText(summary.name || id),
        model: safeText([summary.provider, summary.modelId].filter(Boolean).join('/') || '—'),
        open: 0,
        due: 0,
        waiting: 0,
        ...(failures.counts ? { failed: failures.counts.get(id) ?? 0 } : {}),
        schedules: {
          active: scheduled.filter(row => row.status === 'active').length,
          paused: scheduled.filter(row => row.status === 'paused').length,
        },
      };
      if (signal.aborted) return { agent, threads: [] };
      let pending = carry.pending.get(id);
      let note = 'hasn’t answered yet';
      let replaced: Promise<unknown> | undefined;
      if (pending && !pending.settled && carry.tick - pending.tick > carry.maxAge) {
        // Stuck for about a minute: given up (its request is cancelled) and asked again.
        pending.abort.abort();
        carry.pending.delete(id);
        replaced = pending.read;
        pending = undefined;
        note = 'took about a minute without an answer; asked again';
      }
      if (!pending) {
        const abort = new AbortController();
        const read = readAgent(
          project,
          resourceId,
          { ...agent, schedules: { ...agent.schedules } },
          // Without the schedule list, any agent may have runs to look for.
          schedules.error !== undefined || scheduled.length > 0,
          claimed,
          carry.slots,
          abort.signal,
          replaced,
        );
        const started: CarriedRead = { read, abort, tick: carry.tick };
        void read.then(() => (started.settled = true));
        pending = started;
        carry.pending.set(id, pending);
      }
      // What this read knows afresh wins over a carried or earlier read's threads.
      const current = ({ failed: _failed, slow: _slow, ...threads }: FleetAgent): FleetAgent => ({
        ...threads,
        name: agent.name,
        model: agent.model,
        schedules: agent.schedules,
        ...(agent.failed === undefined ? {} : { failed: agent.failed }),
      });
      // A read that settled since the last fleet read stays carried until a fleet read shows it,
      // so a slow agent's answer is never dropped between polls.
      const entry = pending;
      const outcome = await Promise.race([entry.read, patient]);
      if (outcome !== 'late') {
        if (!signal.aborted && carry.pending.get(id) === entry) carry.pending.delete(id);
        return { agent: current(outcome.agent), threads: outcome.threads };
      }
      const before = carry.previous?.agents.find(row => row.id === id);
      return {
        agent: { ...current(before && !before.error ? before : agent), slow: note },
        threads: before ? (carry.previous?.threads ?? []).filter(thread => thread.agentId === id) : [],
      };
    }),
  );
  return {
    agents: reads.map(read => read.agent),
    total: entries.length,
    threads: reads.flatMap(read => read.threads),
    ...(schedules.error ? { schedulesError: schedules.error } : {}),
    ...(failures.error ? { failuresError: failures.error } : {}),
    ...(failures.capped ? { failuresCapped: true } : {}),
  };
}

/** One agent's threads, the requests in them and its runs waiting on the person; a failed read marks the row. */
async function readAgent(
  project: MastraProject,
  resourceId: string,
  agent: FleetAgent,
  mayHaveRuns: boolean,
  claimed: Set<string>,
  slots: ReadSlots,
  signal: AbortSignal,
  replaced?: Promise<unknown>,
): Promise<AgentRead> {
  const threads: FleetThread[] = [];
  try {
    // A read given up on finishes cancelling before this one asks, so the two never overlap.
    await replaced;
    await slots.run(signal, () => readThreads(project, resourceId, agent, threads, mayHaveRuns, claimed, signal));
  } catch (error) {
    agent.error = describeError(error);
  }
  return { agent, threads };
}

async function readThreads(
  project: MastraProject,
  resourceId: string,
  agent: FleetAgent,
  threads: FleetThread[],
  mayHaveRuns: boolean,
  claimed: Set<string>,
  signal: AbortSignal,
): Promise<void> {
  const id = agent.id;
  const platformAgent = await project.getAgent(id, { signal });
  // Runs waiting on the person, from storage: tool approvals and tools that suspended.
  const suspended = await platformAgent.conversation.listSuspendedRuns({ resourceId, perPage: SUSPENDED_RUNS });
  const waiting = new Map<string, { at: number; text: string }>();
  for (const run of suspended.runs) {
    const at = Date.parse(String(run.suspendedAt));
    if (!run.threadId || !Number.isFinite(at)) continue;
    const known = waiting.get(run.threadId);
    if (!known || at < known.at) waiting.set(run.threadId, { at, text: suspendedText(run.toolCalls) });
  }
  type Thread = Awaited<ReturnType<typeof platformAgent.listThreads>>['threads'][number];
  // The Platform binds each thread to its agent in `metadata.agentId`; others' threads are skipped.
  const mine = (thread: Thread) => {
    const owner = (thread.metadata as { agentId?: unknown } | null | undefined)?.agentId;
    return (owner === undefined || owner === id) && !claimed.has(thread.id);
  };
  // A schedule's runs each start a thread marked with its `scheduleId`; a busy schedule would
  // otherwise push the person's own conversations, and the requests in them, out of the window,
  // so pages are listed until enough conversations, and for an agent on a schedule its newest
  // runs, turn up, up to FLEET_THREAD_PAGES.
  const run = (thread: Thread) => Boolean((thread.metadata as { scheduleId?: unknown } | null | undefined)?.scheduleId);
  const own: Thread[] = [];
  // Pages are offsets into a list sorted by last update, so a thread bumped between two reads
  // comes back on the next page too; it's kept once.
  const listedIds = new Set<string>();
  for (let page = 0; page < FLEET_THREAD_PAGES; page++) {
    signal.throwIfAborted();
    const listed = await platformAgent.listThreads({ resourceId, page, perPage: THREAD_PAGE }, { signal });
    for (const thread of listed.threads) {
      if (listedIds.has(thread.id) || !mine(thread)) continue;
      listedIds.add(thread.id);
      own.push(thread);
    }
    const conversations = own.filter(thread => !run(thread)).length;
    const runs = own.length - conversations;
    if (conversations >= FLEET_THREADS && (!mayHaveRuns || runs >= FLEET_SCHEDULE_RUNS)) break;
    if (!(listed.hasMore ?? listed.threads.length === THREAD_PAGE)) break;
  }
  // Checked again: an agent read alongside may have claimed some while the pages were listed.
  const unclaimed = own.filter(thread => !claimed.has(thread.id));
  const reading = [
    ...unclaimed.filter(thread => !run(thread)).slice(0, FLEET_THREADS),
    ...unclaimed.filter(run).slice(0, FLEET_SCHEDULE_RUNS),
  ];
  const toRead = reading.map((thread): { id: string; title: string; updatedAt?: unknown; scheduled: boolean } => ({
    id: thread.id,
    title: thread.title ?? '',
    updatedAt: thread.updatedAt,
    scheduled: run(thread),
  }));
  // A thread waiting on the person is read even when it's older than the threads above.
  for (const [threadId] of waiting)
    if (!toRead.some(thread => thread.id === threadId) && !claimed.has(threadId)) {
      const listed = own.find(thread => thread.id === threadId);
      toRead.push({
        id: threadId,
        title: listed?.title ?? '',
        updatedAt: listed?.updatedAt,
        scheduled: listed ? run(listed) : false,
      });
    }
  // Claimed before the reads below yield, so an agent read alongside can't take them too.
  for (const thread of toRead) claimed.add(thread.id);
  for (const thread of toRead) {
    signal.throwIfAborted();
    const { messages } = await platformAgent.listMessages(
      thread.id,
      { resourceId, perPage: FLEET_MESSAGES, orderBy: { field: 'createdAt', direction: 'DESC' } },
      { signal },
    );
    // The newest page comes back oldest first on some stores and newest first on others; sorted here.
    const time = (message: Message) => Date.parse(String(message.createdAt));
    const oldestFirst = ([...messages] as Message[]).sort((a, b) => time(a) - time(b));
    const requests = signalRequestsIn(oldestFirst);
    agent.open += requests.open.length;
    agent.due += requests.due.length;
    const state = threadState(agent, thread.id, thread.title, thread.scheduled, oldestFirst);
    // The thread's own time only when no message carries one: storage bumps it on writes that aren't activity.
    const updated = Date.parse(String(thread.updatedAt));
    if (state.lastActivity === undefined && Number.isFinite(updated)) state.lastActivity = updated;
    if (state.lastActivity) agent.lastActivity = Math.max(agent.lastActivity ?? 0, state.lastActivity);
    const wait = waiting.get(thread.id);
    if (wait) {
      state.waitingOnYou = wait;
      agent.waiting++;
    }
    threads.push(state);
  }
}

/**
 * The fleet at a glance, by what's stuck: threads blocked on the person or on another agent, the
 * conversations agents hold with each other as a tree of who asked whom, and a compact row per
 * agent. Tab moves between the three; Enter opens a thread or an agent; d delegates a task; f
 * diagnoses an agent's failed runs.
 */
export class FleetView extends Screen {
  #fleet?: Fleet;
  #state?: ViewState = { kind: 'loading', message: 'Reading the fleet…' };
  /** The last read failed; what's shown is the read before it. */
  #stale = '';
  #notice = '';
  #pane: Pane = 'blocked';
  /** The pane was picked, by the person or on the first read; until then it follows what's blocked. */
  #paneSet = false;
  #cursor: Record<Pane, number> = { blocked: 0, conversations: 0, agents: 0 };
  /** What each cursor is on, so a refresh that reorders rows keeps it there. */
  #key: Partial<Record<Pane, string>> = {};
  /** The graph of the fleet shown, worked out once per read. */
  #graph?: { fleet: Fleet; graph: FleetGraph };
  /** A read is in flight; poll ticks wait for it rather than abort it. */
  #reading = false;
  /** Poll ticks the read in flight has let pass. */
  #waited = 0;
  /** Fires on the first tick a read is still waiting, so agents that answered aren't held up. */
  #patience = new AbortController();
  /** Agent reads still running after the fleet read that started them landed. */
  #pending: FleetCarry['pending'] = new Map();
  /** Shared by every fleet read, so reads carried past a poll still count against the limit. */
  #slots = new ReadSlots(CONCURRENCY);
  #ticks = 0;
  #revision = 0;
  #visible = false;
  #polls = 0;
  /** What each rendered line opens, for clicks. */
  #targets: ({ pane: Pane; index: number } | undefined)[] = [];

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly resourceId: string,
    private readonly handlers: FleetHandlers,
  ) {
    super(env);
    this.changed();
  }

  /** False while another section is shown: no reads, no polling. */
  set visible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.changed();
  }

  protected override effects(): void {
    // Agent reads carried between fleet reads stop when the section is left or closed.
    this.effect('carry', [this.#visible], () => () => {
      for (const { abort } of this.#pending.values()) abort.abort();
      this.#pending.clear();
    });
    this.effect('poll', [this.#visible], () => {
      if (!this.#visible) return;
      const timer = setInterval(() => {
        this.#ticks++;
        // Agents still reading stop holding up the rest; the read lands with their last read shown.
        this.#patience.abort();
        // A read still waiting (on the agent list or schedules) is left to finish; one stuck for
        // about a minute is given up and started over.
        if (this.#reading && this.#waited++ < PATIENT_TICKS) return;
        if (this.#reading && this.#fleet)
          this.#stale = 'The last read took about a minute without an answer · Reading again.';
        this.#polls++;
        this.changed();
      }, POLL_MS);
      return () => clearInterval(timer);
    });
    this.effect('read', [this.#visible, this.#revision, this.#polls, this.refreshes], () => {
      if (!this.#visible) return;
      const abort = new AbortController();
      this.#reading = true;
      this.#waited = 0;
      this.#patience = new AbortController();
      void readFleet(this.project, this.resourceId, abort.signal, {
        patience: this.#patience.signal,
        pending: this.#pending,
        slots: this.#slots,
        tick: this.#ticks,
        maxAge: PATIENT_TICKS,
        ...(this.#fleet ? { previous: this.#fleet } : {}),
      })
        .then(fleet => {
          if (abort.signal.aborted) return;
          this.#reading = false;
          this.#fleet = fleet;
          this.#state = undefined;
          this.#stale = '';
          this.changed();
        })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          this.#reading = false;
          if (this.#fleet) this.#stale = `${describeError(error)} · Showing the last read.`;
          else this.#state = errorState(error);
          this.changed();
        });
      return () => {
        abort.abort();
        this.#reading = false;
      };
    });
  }

  #view(): { graph: FleetGraph; lists: Record<Pane, readonly { key: string }[]>; agents: FleetAgent[] } {
    const fleet = this.#fleet;
    const agents = fleet?.agents ?? [];
    if (fleet && this.#graph?.fleet !== fleet) {
      const names = new Map(agents.map(agent => [agent.id, agent.name]));
      this.#graph = { fleet, graph: fleetGraph(fleet.threads, id => names.get(id) ?? safeText(id)) };
    }
    const graph = fleet && this.#graph ? this.#graph.graph : { blocked: [], holds: new Map(), rows: [], connected: 0 };
    return {
      graph,
      agents,
      lists: { blocked: graph.blocked, conversations: graph.rows, agents: agents.map(agent => ({ key: agent.id })) },
    };
  }

  /**
   * Puts the cursors back on the rows they were on, then clamps them to the lists. A row that's
   * gone leaves its cursor where it was; on a key press (`settle`) the cursor takes the row now
   * there, and the pane whose selected row went is returned so that key isn't acted on.
   */
  #place(lists: Record<Pane, readonly { key: string }[]>, settle = false): Pane | undefined {
    // Until the person picks a pane, Fleet opens on what's blocked, or on the conversations when nothing is.
    if (!this.#paneSet && this.#fleet) {
      this.#pane = lists.blocked.length ? 'blocked' : 'conversations';
      this.#paneSet = true;
    }
    let lost: Pane | undefined;
    for (const pane of PANES) {
      const list = lists[pane];
      const at = list.findIndex(row => row.key === this.#key[pane]);
      this.#cursor[pane] = Math.max(0, Math.min(list.length - 1, at >= 0 ? at : this.#cursor[pane]));
      if (pane === this.#pane && this.#key[pane] !== undefined && at < 0) lost = pane;
      if (settle || this.#key[pane] === undefined) this.#key[pane] = list[this.#cursor[pane]]?.key;
    }
    return settle ? lost : undefined;
  }

  #status(agent: FleetAgent, now: number): { text: string; color: string } {
    const { theme } = this.env;
    if (agent.error) return { text: 'read failed', color: theme.error };
    if (agent.failed)
      return { text: `${agent.failed}${this.#fleet?.failuresCapped ? '+' : ''} failed`, color: theme.error };
    if (agent.slow) return { text: 'slow', color: theme.warning };
    if (agent.waiting) return { text: 'needs you', color: theme.warning };
    if (agent.due) return { text: `owes ${agent.due}`, color: theme.warning };
    if (agent.lastActivity && now - agent.lastActivity < ACTIVE_MS) return { text: 'active', color: theme.success };
    return { text: 'idle', color: theme.muted };
  }

  /** The agent of the row at `index` in `pane`. */
  #agentAt(pane: Pane, index: number): FleetAgent | undefined {
    const { graph, agents } = this.#view();
    const id =
      pane === 'agents'
        ? agents[index]?.id
        : pane === 'blocked'
          ? graph.blocked[index]?.thread.agentId
          : graph.rows[index]?.thread.agentId;
    return agents.find(agent => agent.id === id);
  }

  handleKey(data: string): boolean {
    const { lists } = this.#view();
    const lost = this.#place(lists, true);
    // A notice is read once; the next key gives the line back to the scope note.
    if (this.#notice) {
      this.#notice = '';
      this.changed();
    }
    // The selected row left in a refresh: show where the cursor is now rather than act on it.
    if (lost && (isKey(data, 'enter') || data === 'd' || data === 'f')) {
      const noun = { blocked: 'blocked thread', conversations: 'thread', agents: 'agent' }[lost];
      this.#notice = `The ${noun} you had selected is gone after a refresh; the cursor moved.`;
      this.changed();
      return true;
    }
    if (isKey(data, 'tab') || isKey(data, 'shift+tab')) {
      const step = isKey(data, 'tab') ? 1 : PANES.length - 1;
      this.#pane = PANES[(PANES.indexOf(this.#pane) + step) % PANES.length]!;
      this.changed();
      return true;
    }
    if (isKey(data, 'up') || isKey(data, 'down')) {
      const list = lists[this.#pane];
      const step = isKey(data, 'up') ? -1 : 1;
      this.#cursor[this.#pane] = Math.max(0, Math.min(list.length - 1, this.#cursor[this.#pane] + step));
      this.#key[this.#pane] = list[this.#cursor[this.#pane]]?.key;
      this.changed();
      return true;
    }
    if (isKey(data, 'enter')) {
      this.#open(this.#pane, this.#cursor[this.#pane]);
      return true;
    }
    if (data === 'f') {
      const agent = this.#agentAt(this.#pane, this.#cursor[this.#pane]);
      if (!agent) return true;
      if (agent.failed) this.handlers.onDiagnose({ id: agent.id, name: agent.name });
      // The scan stopped at the project's newest failures; Mastra Code reads this agent's own.
      else if (agent.failed === 0 && this.#fleet?.failuresCapped)
        this.handlers.onDiagnose({ id: agent.id, name: agent.name, uncounted: true });
      else {
        this.#notice =
          agent.failed === 0
            ? `${agent.name} has no failed runs in the last 24 hours.`
            : `Failed runs couldn't be read: ${this.#fleet?.failuresError ?? 'no traces yet'}`;
        this.changed();
      }
      return true;
    }
    if (data === 'd') {
      const agent = this.#agentAt(this.#pane, this.#cursor[this.#pane]);
      if (agent) this.#delegate(agent);
      return true;
    }
    return false;
  }

  click(row: number): boolean {
    const target = this.#targets[row];
    if (!target) return false;
    this.#pane = target.pane;
    this.#paneSet = true;
    this.#cursor[target.pane] = target.index;
    this.#key[target.pane] = this.#view().lists[target.pane][target.index]?.key;
    this.#open(target.pane, target.index);
    return true;
  }

  #open(pane: Pane, index: number) {
    const { graph, agents } = this.#view();
    if (pane === 'agents') {
      const agent = agents[index];
      if (agent) this.handlers.onOpenAgent(agent.id);
      return;
    }
    const thread = pane === 'blocked' ? graph.blocked[index]?.thread : graph.rows[index]?.thread;
    if (thread) this.handlers.onOpenThread(thread.agentId, thread.threadId);
  }

  /** Sends `agent` a task as a new turn in a new thread of the person's, after they submit the form. */
  #delegate(agent: FleetAgent) {
    const close = this.handlers.openDialog({
      title: `Delegate to ${agent.name}`,
      note: `Sends the task as your message in a new thread with ${agent.name}; the agent starts on it at once.`,
      fields: [{ id: 'task', label: 'Task', required: true, placeholder: 'What to do, and what done looks like' }],
      submitLabel: 'Send',
      onSubmit: async ({ values }) => {
        const threadId = `delegation-${randomUUID()}`;
        const platformAgent = await this.project.getAgent(agent.id);
        await platformAgent.conversation.sendMessage({
          resourceId: this.resourceId,
          threadId,
          message: { contents: values.task! },
        });
        close();
        // A read of the agent still out from before the send can't have the new thread: ask again.
        this.#pending.get(agent.id)?.abort.abort();
        this.#pending.delete(agent.id);
        this.#notice = `Sent to ${agent.name} in thread ${threadId}.`;
        this.#revision++;
        this.changed();
      },
    });
  }

  /** The pane's title, accented while the cursor is in it. */
  #title(text: string, note: string, pane: Pane, focused: boolean, width: number): string {
    const { theme } = this.env;
    return fitLine(
      paint(text, { color: this.#pane === pane && focused ? theme.accent : theme.text, bold: true }) +
        paint(note ? ` · ${note}` : '', { color: theme.muted }),
      width,
    );
  }

  /** What a thread is held up by, or whether it's moving. */
  #threadState(thread: FleetThread, holds: FleetGraph['holds'], now: number): { text: string; color: string } {
    const { theme } = this.env;
    const row = holds.get(thread.key);
    if (row) return { text: row.label, color: row.kind === 'agent' ? theme.highlight : theme.warning };
    if (thread.lastActivity && now - thread.lastActivity < ACTIVE_MS) return { text: 'active', color: theme.success };
    return { text: 'idle', color: theme.muted };
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const now = Date.now();
    this.#targets = [];
    const fleet = this.#fleet;
    const { graph, lists, agents } = this.#view();
    this.#place(lists);

    const threads = (kind: BlockedRow['kind']) =>
      new Set(graph.blocked.filter(row => row.kind === kind).map(row => row.thread.key)).size;
    const plural = (n: number) => `${n} ${n === 1 ? 'thread' : 'threads'}`;
    const [onYou, onAgent, owing] = [threads('you'), threads('agent'), threads('owes')];
    const scheduled = agents.filter(agent => agent.schedules.active).length;
    const failing = agents.filter(agent => agent.failed).length;
    const summary = fleet
      ? [
          `${fleet.total} ${fleet.total === 1 ? 'agent' : 'agents'}`,
          fleet.total > fleet.agents.length ? `reading the first ${fleet.agents.length}` : '',
          onYou ? `${plural(onYou)} waiting on you` : '',
          onAgent ? `${plural(onAgent)} waiting on an agent` : '',
          owing ? `${plural(owing)} owing a reply` : '',
          failing ? `${failing} with failed runs in 24h` : '',
          scheduled ? `${scheduled} on a schedule` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined;
    const lines: string[] = [];
    if (summary) lines.push(fitLine(paint(summary, { color: theme.text, bold: true }), width));
    if (!fleet) {
      lines.push(...stateView(theme, width, this.#state ?? { kind: 'loading', message: 'Reading the fleet…' }));
      return lines.slice(0, height);
    }
    const note = this.#stale || this.#notice || fleet.schedulesError;
    lines.push(
      fitLine(
        paint(
          note
            ? safeText(note)
            : `From your ${FLEET_THREADS} latest threads with each agent, its newest scheduled run, and any run waiting on you.`,
          { color: this.#stale || fleet.schedulesError ? theme.warning : theme.muted },
        ),
        width,
      ),
    );
    lines.push('');

    const selectedAgent = agents[this.#cursor.agents];
    const unread = selectedAgent?.error || selectedAgent?.slow ? selectedAgent : undefined;
    // Blocked and Agents keep a few rows each; the conversations take the rest.
    let blockedRows = Math.min(Math.max(1, graph.blocked.length), 6);
    let agentRows = Math.min(Math.max(1, agents.length), 6);
    const fixed = lines.length + 1 + 1 + 1 + 1 + 2 + (unread ? 1 : 0);
    const room = () => height - fixed - blockedRows - agentRows;
    while (room() < 3 && agentRows > 1) agentRows--;
    while (room() < 3 && blockedRows > 1) blockedRows--;
    const conversationRows = Math.max(0, room());
    const start = (count: number, rows: number, cursor: number) =>
      Math.max(0, Math.min(cursor - rows + 1, count - rows));
    const age = (at?: number) =>
      paint(fit(at ? formatAgo(new Date(at).toISOString(), now) : '', 12), { color: theme.muted });
    const who = Math.max(10, Math.min(16, Math.floor(width * 0.14)));
    const pointer = (selected: boolean) => paint(selected ? '▸ ' : '  ', { color: theme.accent });

    lines.push(this.#title('Blocked', 'waiting on you first, then longest waiting', 'blocked', focused, width));
    if (!graph.blocked.length)
      lines.push(
        fitLine(
          paint('  Nothing is blocked: no thread waits on you or on another agent.', { color: theme.muted }),
          width,
        ),
      );
    const blockedStart = start(graph.blocked.length, blockedRows, this.#cursor.blocked);
    graph.blocked.slice(blockedStart, blockedStart + blockedRows).forEach((row, offset) => {
      const index = blockedStart + offset;
      const selected = index === this.#cursor.blocked && this.#pane === 'blocked';
      const line =
        pointer(selected) +
        age(row.at) +
        ' ' +
        paint(fit(row.label, 26), { color: row.kind === 'agent' ? theme.highlight : theme.warning }) +
        ' ' +
        paint(fit(row.thread.agentName, who), { color: theme.text, bold: selected && focused }) +
        ' ' +
        paint(row.thread.title, { color: theme.text }) +
        paint(` · ${safeText(row.detail)}`, { color: theme.muted });
      this.#targets[lines.length] = { pane: 'blocked', index };
      lines.push(fitLine(line, width));
    });
    lines.push('');

    lines.push(
      this.#title(
        'Threads',
        graph.connected
          ? `${graph.connected} between agents, then the rest · newest first`
          : 'none between agents yet · newest first',
        'conversations',
        focused,
        width,
      ),
    );
    if (!graph.rows.length && conversationRows)
      lines.push(fitLine(paint('  Nothing yet in your threads with these agents.', { color: theme.muted }), width));
    const rowsStart = start(graph.rows.length, conversationRows, this.#cursor.conversations);
    graph.rows.slice(rowsStart, rowsStart + conversationRows).forEach((row: ConversationRow, offset) => {
      const index = rowsStart + offset;
      const selected = index === this.#cursor.conversations && this.#pane === 'conversations';
      const state = row.shown ? this.#threadState(row.thread, graph.holds, now) : { text: '', color: theme.muted };
      const latest = row.shown ? row.thread.latest : undefined;
      const line =
        pointer(selected) +
        age(row.shown ? row.thread.lastActivity : undefined) +
        ' ' +
        paint(fit(state.text, 26), { color: state.color }) +
        ' ' +
        paint(`${'  '.repeat(row.depth)}${row.depth ? '└ ' : ''}`, { color: theme.muted }) +
        paint(safeText(row.text), {
          color: row.connected ? theme.text : theme.secondary,
          bold: selected && focused,
        }) +
        paint(row.shown ? ` · ${row.thread.title}` : '', { color: row.connected ? theme.text : theme.secondary }) +
        paint(latest ? ` — ${latest.by === 'you' ? 'you: ' : ''}${latest.text}` : '', { color: theme.muted });
      this.#targets[lines.length] = { pane: 'conversations', index };
      lines.push(fitLine(line, width));
    });
    lines.push('');

    lines.push(this.#title('Agents', '', 'agents', focused, width));
    const name = Math.max(10, Math.min(20, Math.floor(width * 0.2)));
    const model = Math.max(10, Math.min(28, Math.floor(width * 0.24)));
    const status = 11;
    const last = 13;
    const requests = 14;
    const header = `  ${fit('Agent', name)} ${fit('Status', status)} ${fit('Model', model)} ${fit('Last active', last)} ${fit('Requests', requests)} Schedules`;
    lines.push(fitLine(paint(header, { color: theme.muted }), width));
    if (!agents.length)
      lines.push(
        fitLine(paint('  No managed agents yet. Ctrl+N in Agents creates one.', { color: theme.muted }), width),
      );
    const agentStart = start(agents.length, agentRows, this.#cursor.agents);
    agents.slice(agentStart, agentStart + agentRows).forEach((agent, offset) => {
      const index = agentStart + offset;
      const selected = index === this.#cursor.agents && this.#pane === 'agents';
      const state = this.#status(agent, now);
      const sched = fleet.schedulesError
        ? '?'
        : [
            agent.schedules.active ? `${agent.schedules.active} active` : '',
            agent.schedules.paused ? `${agent.schedules.paused} paused` : '',
          ]
            .filter(Boolean)
            .join(', ') || '—';
      const owed = agent.open ? `${agent.open} open${agent.due ? `, ${agent.due} due` : ''}` : '—';
      const lastText = agent.lastActivity ? formatAgo(new Date(agent.lastActivity).toISOString(), now) : '—';
      const line =
        pointer(selected) +
        paint(fit(agent.name, name), { color: theme.text, bold: selected && focused }) +
        ' ' +
        paint(fit(state.text, status), { color: state.color }) +
        ' ' +
        paint(fit(agent.model, model), { color: theme.secondary }) +
        ' ' +
        paint(fit(lastText, last), { color: theme.secondary }) +
        ' ' +
        paint(fit(owed, requests), { color: agent.due ? theme.warning : theme.secondary }) +
        ' ' +
        paint(sched, { color: theme.secondary });
      this.#targets[lines.length] = { pane: 'agents', index };
      lines.push(fitLine(line, width));
    });
    if (unread?.error) lines.push(fitLine(paint(`  ${unread.name}: ${unread.error}`, { color: theme.error }), width));
    else if (unread?.slow)
      lines.push(
        fitLine(paint(`  ${unread.name} ${unread.slow} · Showing its last read.`, { color: theme.warning }), width),
      );
    return lines.slice(0, height);
  }
}
