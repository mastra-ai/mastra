import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformSignalEvent } from '@mastra/platform';
import { signalActivityIn, signalRequestsIn } from '@mastra/platform';
import type { CodingRunRecord } from '../coding/host.js';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import type { DialogOptions } from '../components/dialog.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { describeError, messageText, safeText } from '../conversation.js';
import { fit, formatAgo } from '../format.js';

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
const FEED_LIMIT = 200;
/** Activity this recent counts as the agent being active. */
const ACTIVE_MS = 10 * 60_000;
const OPERATOR = 'operator';
/** Failed runs this recent mark an agent as failing. */
export const FAILURE_WINDOW_MS = 24 * 60 * 60_000;
/** Failed traces read per load to count each agent's failures. */
export const FAILURE_SCAN = 100;

export interface FleetHandlers {
  onOpenAgent: (agentId: string) => void;
  onOpenThread: (agentId: string, threadId: string) => void;
  /** The Operator row: the Workstation section, where coding runs report. */
  onOpenOperator: () => void;
  /** Hands an agent with recent failed runs to Operator to diagnose. */
  /** `uncounted` when Fleet's capped scan found none of the agent's failures, so Operator looks past it. */
  onDiagnose: (agent: { id: string; name: string; uncounted?: boolean }) => void;
  openDialog: (options: Omit<DialogOptions, 'onCancel' | 'onChange'>) => () => void;
  /** This session's coding runs, newest first. */
  codingRuns: () => readonly CodingRunRecord[];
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
}

interface FleetEvent {
  key: string;
  at: number;
  agentId: string;
  agentName: string;
  threadId?: string;
  kind: 'you' | 'agent' | 'signal' | 'run';
  text: string;
}

interface Fleet {
  agents: FleetAgent[];
  /** How many agents the project has; more than `agents` when the fleet is larger than one read covers. */
  total: number;
  events: FleetEvent[];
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
  events: FleetEvent[];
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

type Pane = 'agents' | 'feed';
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

function signalText(event: PlatformSignalEvent): string {
  if (event.kind === 'replied') return `answered request ${event.inReplyTo} as its run ended`;
  if (event.kind === 'sent') {
    if (event.handedOff) return `passed request ${event.handedOff} on`;
    if (event.inReplyTo) return `answered request ${event.inReplyTo}`;
    return event.requestId ? `asked for a reply (request ${event.requestId})` : 'sent a signal';
  }
  const from = event.fromAgentId ? ` from ${event.fromAgentId}` : '';
  if (event.inReplyTo) return `got the answer to request ${event.inReplyTo}${from}`;
  if (event.requestId) return `was asked for a reply${from} (request ${event.requestId})`;
  return `got a signal${from}`;
}

type SignalMeta = { type?: unknown; tagName?: unknown; attributes?: Record<string, unknown> };

/** A stored signal's own metadata: its type, tag and attributes. */
function signalMeta(message: Message): SignalMeta {
  const content = message.content as { metadata?: { signal?: SignalMeta } } | undefined;
  return content?.metadata?.signal ?? {};
}

/**
 * The activity one thread's messages show, each event timed by its message. Messages the person
 * sends are stored as `user` signals; a schedule's fire as a `schedule.run` notification (a
 * `schedule`-tagged signal when core's own worker fires it); signals
 * between agents carry who sent them and the request they open or answer.
 */
function threadEvents(agent: FleetAgent, threadId: string, messages: readonly Message[]): FleetEvent[] {
  const events: FleetEvent[] = [];
  messages.forEach((message, index) => {
    const at = Date.parse(String(message.createdAt));
    if (!Number.isFinite(at)) return;
    const id = typeof message.id === 'string' ? message.id : `${threadId}:${index}`;
    const base = { at, agentId: agent.id, agentName: agent.name, threadId };
    const text = firstLine(messageText(message.content));
    if (message.role === 'signal') {
      const meta = signalMeta(message);
      const attributes = meta.attributes ?? {};
      const fromAgent = ['fromAgentId', 'requestId', 'inReplyTo'].some(key => typeof attributes[key] === 'string');
      if (fromAgent)
        signalActivityIn([message]).forEach((event, n) =>
          events.push({
            ...base,
            key: `${id}:${n}`,
            kind: 'signal',
            text: `${signalText(event)}${text ? ` — ${text}` : ''}`,
          }),
        );
      else if (meta.type === 'user' || meta.type === 'user-message') {
        if (text) events.push({ ...base, key: id, kind: 'you', text });
      } else if (meta.tagName === 'schedule' || attributes.kind === 'schedule.run')
        events.push({ ...base, key: id, kind: 'signal', text: `schedule fired${text ? ` — ${text}` : ''}` });
      else events.push({ ...base, key: id, kind: 'signal', text: `got a signal${text ? ` — ${text}` : ''}` });
      return;
    }
    if (message.role === 'user' && text) events.push({ ...base, key: id, kind: 'you', text });
    if (message.role !== 'assistant') return;
    const said = firstLine(
      messageText({
        parts: ((message.content as { parts?: { type?: unknown }[] } | undefined)?.parts ?? []).filter(
          part => part.type === 'text',
        ),
      }),
    );
    // Listed newest first, so the answer comes before the signals the agent sent on the way to it.
    if (said) events.push({ ...base, key: id, kind: 'agent', text: said });
    // An assistant message carries the signals the agent sent through its signal tool.
    signalActivityIn([message]).forEach((event, n) =>
      events.push({ ...base, key: `${id}:${n}`, kind: 'signal', text: signalText(event) }),
    );
  });
  return events;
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
        ...(failures.counts ? { failed: failures.counts.get(id) ?? 0 } : {}),
        schedules: {
          active: scheduled.filter(row => row.status === 'active').length,
          paused: scheduled.filter(row => row.status === 'paused').length,
        },
      };
      if (signal.aborted) return { agent, events: [] };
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
        return { agent: current(outcome.agent), events: outcome.events };
      }
      const before = carry.previous?.agents.find(row => row.id === id);
      return {
        agent: { ...current(before && !before.error ? before : agent), slow: note },
        events: before ? (carry.previous?.events ?? []).filter(event => event.agentId === id) : [],
      };
    }),
  );
  const events = reads.flatMap(read => read.events).sort((a, b) => b.at - a.at);
  return {
    agents: reads.map(read => read.agent),
    total: entries.length,
    events: events.slice(0, FEED_LIMIT),
    ...(schedules.error ? { schedulesError: schedules.error } : {}),
    ...(failures.error ? { failuresError: failures.error } : {}),
    ...(failures.capped ? { failuresCapped: true } : {}),
  };
}

/** One agent's threads and the requests and activity in them; a failed read marks the row. */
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
  const id = agent.id;
  const events: FleetEvent[] = [];
  try {
    // A read given up on finishes cancelling before this one asks, so the two never overlap.
    await replaced;
    await slots.run(signal, () => readThreads(project, resourceId, agent, events, mayHaveRuns, claimed, signal));
  } catch (error) {
    agent.error = describeError(error);
  }
  return { agent, events };
}

async function readThreads(
  project: MastraProject,
  resourceId: string,
  agent: FleetAgent,
  events: FleetEvent[],
  mayHaveRuns: boolean,
  claimed: Set<string>,
  signal: AbortSignal,
): Promise<void> {
  const id = agent.id;
  const platformAgent = await project.getAgent(id, { signal });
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
  // Claimed before the reads below yield, so an agent read alongside can't take them too.
  for (const thread of reading) claimed.add(thread.id);
  for (const thread of reading) {
    signal.throwIfAborted();
    const { messages } = await platformAgent.listMessages(
      thread.id,
      { resourceId, perPage: FLEET_MESSAGES, orderBy: { field: 'createdAt', direction: 'DESC' } },
      { signal },
    );
    const oldestFirst = [...messages].reverse() as Message[];
    const requests = signalRequestsIn(oldestFirst);
    agent.open += requests.open.length;
    agent.due += requests.due.length;
    const threadActivity = threadEvents(agent, thread.id, oldestFirst);
    events.push(...threadActivity);
    // The thread's own time only when no message carries one: storage bumps it on writes that aren't activity.
    const updated = Date.parse(String(thread.updatedAt));
    const latest = threadActivity.length
      ? Math.max(...threadActivity.map(event => event.at))
      : Number.isFinite(updated)
        ? updated
        : 0;
    if (latest > 0) agent.lastActivity = Math.max(agent.lastActivity ?? 0, latest);
  }
}

function runEvents(runs: readonly CodingRunRecord[]): FleetEvent[] {
  return runs.flatMap(run => {
    const task = firstLine(safeText(run.task));
    const base = { agentId: OPERATOR, agentName: 'Operator', kind: 'run' as const };
    const events: FleetEvent[] = [
      { ...base, key: `${run.runId}:start`, at: run.startedAt, text: `started a coding run: ${task}` },
    ];
    if (run.endedAt !== undefined)
      events.push({
        ...base,
        key: `${run.runId}:end`,
        at: run.endedAt,
        text: `coding run ${run.ended?.reason ?? 'ended'}${run.outcome ? ` · ${run.outcome.status}` : ''}: ${task}`,
      });
    return events;
  });
}

/**
 * The fleet at a glance: one row per managed agent (status, model, last activity, the signal
 * requests it owes, its schedules) and Operator's coding runs, above a feed of recent activity
 * across them, newest first. Enter opens an agent or the event's thread; d delegates a task.
 */
export class FleetView extends Screen {
  #fleet?: Fleet;
  #state?: ViewState = { kind: 'loading', message: 'Reading the fleet…' };
  /** The last read failed; what's shown is the read before it. */
  #stale = '';
  #notice = '';
  #pane: Pane = 'agents';
  #agentCursor = 0;
  #feedCursor = 0;
  /** What the cursors are on, so a refresh that reorders rows keeps them there. */
  #agentKey?: string;
  #feedKey?: string;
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

  /**
   * Puts the cursors back on the rows they were on, then clamps them to the lists. A row that's
   * gone leaves its cursor where it was; on a key press (`settle`) the cursor takes the row now
   * there, and the pane whose selected row went is returned so that key isn't acted on.
   */
  #place(agents: readonly FleetAgent[], events: readonly FleetEvent[], settle = false): Pane | undefined {
    const agentAt = agents.findIndex(agent => agent.id === this.#agentKey);
    const feedAt = events.findIndex(event => event.key === this.#feedKey);
    this.#agentCursor = Math.max(0, Math.min(agents.length - 1, agentAt >= 0 ? agentAt : this.#agentCursor));
    this.#feedCursor = Math.max(0, Math.min(events.length - 1, feedAt >= 0 ? feedAt : this.#feedCursor));
    const lost: Pane | undefined =
      this.#pane === 'agents'
        ? this.#agentKey !== undefined && agentAt < 0
          ? 'agents'
          : undefined
        : this.#feedKey !== undefined && feedAt < 0
          ? 'feed'
          : undefined;
    if (settle || this.#agentKey === undefined) this.#agentKey = agents[this.#agentCursor]?.id;
    if (settle || this.#feedKey === undefined) this.#feedKey = events[this.#feedCursor]?.key;
    return settle ? lost : undefined;
  }

  #agents(): (FleetAgent & { operator?: CodingRunRecord })[] {
    const agents = this.#fleet?.agents ?? [];
    const runs = this.handlers.codingRuns();
    if (!runs.length) return agents;
    const latest = runs[0]!;
    return [
      ...agents,
      {
        id: OPERATOR,
        name: 'Operator',
        model: 'Mastra Code',
        lastActivity: latest.endedAt ?? latest.startedAt,
        open: 0,
        due: 0,
        schedules: { active: 0, paused: 0 },
        operator: latest,
      },
    ];
  }

  #events(): FleetEvent[] {
    const events = [...(this.#fleet?.events ?? []), ...runEvents(this.handlers.codingRuns())];
    return events.sort((a, b) => b.at - a.at).slice(0, FEED_LIMIT);
  }

  #status(agent: FleetAgent & { operator?: CodingRunRecord }, now: number): { text: string; color: string } {
    const { theme } = this.env;
    if (agent.operator)
      return agent.operator.status === 'running'
        ? { text: 'running', color: theme.success }
        : { text: 'idle', color: theme.muted };
    if (agent.error) return { text: 'read failed', color: theme.error };
    if (agent.failed)
      return { text: `${agent.failed}${this.#fleet?.failuresCapped ? '+' : ''} failed`, color: theme.error };
    if (agent.slow) return { text: 'slow', color: theme.warning };
    if (agent.due) return { text: `owes ${agent.due}`, color: theme.warning };
    if (agent.lastActivity && now - agent.lastActivity < ACTIVE_MS) return { text: 'active', color: theme.success };
    return { text: 'idle', color: theme.muted };
  }

  handleKey(data: string): boolean {
    const agents = this.#agents();
    const events = this.#events();
    const lost = this.#place(agents, events, true);
    // A notice is read once; the next key gives the line back to the scope note.
    if (this.#notice) {
      this.#notice = '';
      this.changed();
    }
    // The selected row left in a refresh: show where the cursor is now rather than act on it.
    if (lost && (isKey(data, 'enter') || data === 'd' || data === 'f')) {
      this.#notice = `The ${lost === 'agents' ? 'agent' : 'event'} you had selected is gone after a refresh; the cursor moved.`;
      this.changed();
      return true;
    }
    if (isKey(data, 'tab')) {
      this.#pane = this.#pane === 'agents' ? 'feed' : 'agents';
      this.changed();
      return true;
    }
    if (isKey(data, 'up') || isKey(data, 'down')) {
      const step = isKey(data, 'up') ? -1 : 1;
      if (this.#pane === 'agents')
        this.#agentCursor = Math.max(0, Math.min(agents.length - 1, this.#agentCursor + step));
      else this.#feedCursor = Math.max(0, Math.min(events.length - 1, this.#feedCursor + step));
      this.#agentKey = agents[this.#agentCursor]?.id;
      this.#feedKey = events[this.#feedCursor]?.key;
      this.changed();
      return true;
    }
    if (isKey(data, 'enter')) {
      this.#open(this.#pane, this.#pane === 'agents' ? this.#agentCursor : this.#feedCursor);
      return true;
    }
    if (data === 'f') {
      const agentId = this.#pane === 'agents' ? agents[this.#agentCursor]?.id : events[this.#feedCursor]?.agentId;
      const agent = agents.find(row => row.id === agentId);
      if (!agent || agent.id === OPERATOR) return true;
      if (agent.failed) this.handlers.onDiagnose({ id: agent.id, name: agent.name });
      // The scan stopped at the project's newest failures; Operator reads this agent's own.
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
      const agentId = this.#pane === 'agents' ? agents[this.#agentCursor]?.id : events[this.#feedCursor]?.agentId;
      const agent = agents.find(row => row.id === agentId);
      if (agent && agentId !== OPERATOR) this.#delegate(agent);
      return true;
    }
    return false;
  }

  click(row: number): boolean {
    const target = this.#targets[row];
    if (!target) return false;
    this.#pane = target.pane;
    if (target.pane === 'agents') {
      this.#agentCursor = target.index;
      this.#agentKey = this.#agents()[target.index]?.id;
    } else {
      this.#feedCursor = target.index;
      this.#feedKey = this.#events()[target.index]?.key;
    }
    this.#open(target.pane, target.index);
    return true;
  }

  #open(pane: Pane, index: number) {
    if (pane === 'agents') {
      const agent = this.#agents()[index];
      if (!agent) return;
      if (agent.id === OPERATOR) this.handlers.onOpenOperator();
      else this.handlers.onOpenAgent(agent.id);
      return;
    }
    const event = this.#events()[index];
    if (!event) return;
    if (event.agentId === OPERATOR) this.handlers.onOpenOperator();
    else if (event.threadId) this.handlers.onOpenThread(event.agentId, event.threadId);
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

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const now = Date.now();
    this.#targets = [];
    const fleet = this.#fleet;
    const agents = this.#agents();
    const events = this.#events();
    this.#place(agents, events);

    const owing = agents.filter(agent => agent.due).length;
    const scheduled = agents.filter(agent => agent.schedules.active).length;
    const failing = agents.filter(agent => agent.failed).length;
    const summary = fleet
      ? [
          `${fleet.total} ${fleet.total === 1 ? 'agent' : 'agents'}`,
          fleet.total > fleet.agents.length ? `reading the first ${fleet.agents.length}` : '',
          failing ? `${failing} with failed runs in 24h` : '',
          owing ? `${owing} ${owing === 1 ? 'owes' : 'owe'} a reply` : '',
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
            : `Requests and activity from your ${FLEET_THREADS} latest conversations with each agent and its newest scheduled run.`,
          {
            color: this.#stale || fleet.schedulesError ? theme.warning : theme.muted,
          },
        ),
        width,
      ),
    );
    lines.push('');

    const name = Math.max(10, Math.min(20, Math.floor(width * 0.2)));
    const model = Math.max(10, Math.min(28, Math.floor(width * 0.24)));
    const status = 11;
    const last = 13;
    const requests = 14;
    const header = `  ${fit('Agent', name)} ${fit('Status', status)} ${fit('Model', model)} ${fit('Last activity', last)} ${fit('Requests', requests)} Schedules`;
    lines.push(fitLine(paint(header, { color: theme.muted }), width));

    const feedMin = 6;
    const agentRows = Math.max(1, Math.min(agents.length, height - lines.length - feedMin - 3));
    const agentStart = Math.max(0, Math.min(this.#agentCursor - agentRows + 1, agents.length - agentRows));
    if (!agents.length)
      lines.push(
        fitLine(paint('  No managed agents yet. Ctrl+N in Agents creates one.', { color: theme.muted }), width),
      );
    agents.slice(agentStart, agentStart + agentRows).forEach((agent, offset) => {
      const index = agentStart + offset;
      const selected = index === this.#agentCursor;
      const active = selected && focused && this.#pane === 'agents';
      const state = this.#status(agent, now);
      const sched = agent.operator
        ? '—'
        : fleet.schedulesError
          ? '?'
          : [
              agent.schedules.active ? `${agent.schedules.active} active` : '',
              agent.schedules.paused ? `${agent.schedules.paused} paused` : '',
            ]
              .filter(Boolean)
              .join(', ') || '—';
      const owed = agent.operator
        ? '—'
        : agent.open
          ? `${agent.open} open${agent.due ? `, ${agent.due} due` : ''}`
          : '—';
      const lastText = agent.lastActivity ? formatAgo(new Date(agent.lastActivity).toISOString(), now) : '—';
      const line =
        paint(selected ? '▸ ' : '  ', { color: theme.accent }) +
        paint(fit(agent.name, name), { color: theme.text, bold: active }) +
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
    const unread = agents.find((agent, index) => index === this.#agentCursor && (agent.error || agent.slow));
    if (unread?.error) lines.push(fitLine(paint(`  ${unread.name}: ${unread.error}`, { color: theme.error }), width));
    else if (unread?.slow)
      lines.push(
        fitLine(paint(`  ${unread.name} ${unread.slow} · Showing its last read.`, { color: theme.warning }), width),
      );

    lines.push('');
    lines.push(
      fitLine(
        paint('Activity', { color: this.#pane === 'feed' && focused ? theme.accent : theme.text, bold: true }) +
          paint(' · newest first · Tab moves here, Enter opens the thread', { color: theme.muted }),
        width,
      ),
    );
    const feedRows = Math.max(0, height - lines.length);
    if (!events.length && feedRows)
      lines.push(fitLine(paint('  Nothing yet in your threads with these agents.', { color: theme.muted }), width));
    const feedStart = Math.max(0, Math.min(this.#feedCursor - feedRows + 1, events.length - feedRows));
    const kindColor = { you: theme.secondary, agent: theme.text, signal: theme.highlight, run: theme.accent };
    const who = Math.max(10, Math.min(16, Math.floor(width * 0.16)));
    events.slice(feedStart, feedStart + feedRows).forEach((event, offset) => {
      const index = feedStart + offset;
      const selected = index === this.#feedCursor && this.#pane === 'feed';
      const speaker = event.kind === 'you' ? 'you →' : event.kind === 'agent' ? 'replied' : '';
      const line =
        paint(selected ? '▸ ' : '  ', { color: theme.accent }) +
        paint(fit(formatAgo(new Date(event.at).toISOString(), now), 12), { color: theme.muted }) +
        ' ' +
        paint(fit(event.agentName, who), { color: theme.text, bold: selected && focused }) +
        ' ' +
        paint(speaker ? `${speaker} ` : '', { color: theme.muted }) +
        paint(safeText(event.text), { color: kindColor[event.kind] });
      this.#targets[lines.length] = { pane: 'feed', index };
      lines.push(fitLine(line, width));
    });
    return lines.slice(0, height);
  }
}
