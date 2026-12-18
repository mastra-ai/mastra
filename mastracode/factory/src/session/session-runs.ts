import { agentThreadStreamRuntime, DurableStepIds } from '@mastra/core/agent/durable';
import type { PubSub } from '@mastra/core/events';
import { getSnapshotMemoryInfo } from '@mastra/core/storage';
import type { MastraCompositeStore, WorkflowRun, WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';

import type { SeenSessions } from '../routes/project-sessions.js';
import type { RowSession } from './session-rows.js';

/** A memory thread, by the resource it sits under. */
export interface RunThread {
  readonly threadId: string;
  readonly resourceId: string;
}

/** A run in flight, on the thread it holds. */
export interface ThreadRun extends RunThread {
  readonly runId: string;
}

/** The sessions one reader may hear of in one project. */
export interface SessionRunsQuery {
  orgId: string;
  factoryProjectId: string;
  viewerUserId: string;
  /** The project's sessions the reader may see. */
  seen: SeenSessions<RowSession>;
  /** Every session the project's cards name, whoever may see it, by the id its row goes by. */
  cardSessionIds: ReadonlySet<string>;
  /**
   * The resource each card's session runs on, as its run binding records: the project's, its own id for
   * untrusted content, or its owner's for a private session a person put on a card. Every other session keeps
   * its threads under the project's resource or its owner's.
   */
  runResources?: ReadonlyMap<string, string>;
  /** Any of the project's sessions, seen by the reader or not. */
  session(sessionId: string): RowSession | undefined;
}

/** Which of a reader's sessions have a run going, and which wait on a person. */
export interface SessionRunFacts {
  running: ReadonlySet<string>;
  parked: ReadonlySet<string>;
}

/**
 * Where a host's runs are, as core writes them. Factory reads every session's status from these alone:
 * a run holds its thread's lease while it runs, and a run that waits on a person is stored parked.
 */
export interface SessionRunSources {
  /**
   * The memory resource the project's shared sessions keep their threads under. A private session keeps its
   * threads under its owner, and a card's session running untrusted work under its own id.
   */
  sharedResource(factoryProjectId: string): string;
  /**
   * The runs in flight on `threads`, the own threads of the sessions asked about. A host whose runs all go
   * through this process may name every run it holds instead, which also finds a session's later threads.
   */
  runs(threads: readonly RunThread[]): readonly ThreadRun[] | Promise<readonly ThreadRun[]>;
  /** The store core writes a run parked on a person to. Absent where no run waits on one. */
  workflows(): WorkflowsStorage | undefined | Promise<WorkflowsStorage | undefined>;
  /**
   * The session a thread belongs to when it is neither that session's own thread nor under its id: a thread
   * the session opened later, which names it. Absent where each session has one thread.
   */
  sessionOfThread?(thread: RunThread): string | undefined | Promise<string | undefined>;
  /**
   * The resource a thread sits under now, as memory stores it. Absent where a session's threads never move:
   * the resource the session keeps its threads under answers then.
   */
  threadResource?(threadId: string): string | undefined | Promise<string | undefined>;
}

/**
 * `runs` for a host whose runs may go through other processes: the run holding each thread's lease,
 * wherever it runs. A thread whose lease can't be read is left out.
 */
export function leasedThreadRuns(
  pubsub: PubSub | undefined | (() => PubSub | undefined | Promise<PubSub | undefined>),
): SessionRunSources['runs'] {
  return async threads => {
    const bus = typeof pubsub === 'function' ? await pubsub() : pubsub;
    const runs = await Promise.all(
      threads.map(async (thread): Promise<ThreadRun[]> => {
        try {
          const runId = await agentThreadStreamRuntime.getThreadLeaseOwnerRunId(bus, thread);
          return runId ? [{ ...thread, runId }] : [];
        } catch (error) {
          console.warn(
            `[factory] reading the lease of thread ${thread.threadId} failed; its session shows no run: ${error instanceof Error ? error.message : error}`,
          );
          return [];
        }
      }),
    );
    return runs.flat();
  };
}

/**
 * The sources of a host whose runs all go through this process, as Factory's own server: the runs this
 * process holds, and the parked runs and threads in its Mastra storage. A project's shared sessions keep
 * their threads under the project's id, and a thread a session opened later names it in `factorySessionId`.
 */
export function processSessionRuns({
  activeRuns,
  storage,
}: {
  /** The runs this process holds, as core's thread runtime lists them. */
  activeRuns: () => readonly { runId: string; threadId: string; resourceId?: string }[];
  storage: Pick<MastraCompositeStore, 'getStore'> | undefined;
}): SessionRunSources {
  const thread = async (threadId: string) => (await storage?.getStore('memory'))?.getThreadById({ threadId });
  return {
    sharedResource: factoryProjectId => factoryProjectId,
    runs: () =>
      activeRuns().flatMap(({ runId, threadId, resourceId }) =>
        resourceId === undefined ? [] : [{ runId, threadId, resourceId }],
      ),
    workflows: () => storage?.getStore('workflows'),
    sessionOfThread: async ({ threadId }) => {
      const stamp = (await thread(threadId))?.metadata?.factorySessionId;
      return typeof stamp === 'string' ? stamp : undefined;
    },
    // The resource migration leaves a person's session, shared or not, under its owner.
    threadResource: async threadId => (await thread(threadId))?.resourceId,
  };
}

/** The workflows a run's agentic loop is stored under: the classic loop and the durable one. */
const AGENTIC_LOOP_WORKFLOWS = ['agentic-loop', DurableStepIds.AGENTIC_LOOP];
const PAGE_SIZE = 100;

/**
 * Which of the reader's sessions run and which wait on a person, from where core writes it.
 *
 * A thread is parked while a run on it is stored waiting on a person (a submitted plan included). A parked
 * run keeps its thread's lease while it stays warm: its session is in both, as a host's run list always had
 * it, and reads waiting. A newer run holding the thread past a parked one is work alone. A session with one
 * thread running and another parked is in both too.
 *
 * A thread belongs to a session when it is the session's own thread, sits under the session's id, or names
 * the session (`sessionOfThread`), and only under a resource the reader's sessions use: the project's
 * shared one, the reader's own, a session's id, or the one a card's run binding names. Parked runs are only
 * listed under the project's resource, the reader's and the cards' bound ones, so other projects' runs cost the
 * read nothing. A session still under its own id from before resources were shared shows running. Once the
 * resource migration has moved it, it shows waiting on the runs it parks, but not on one it parked before the
 * move: core answers a stored approval under the thread's current resource, so no one can answer that run. The
 * same goes for a run a session parked before its owner shared it or made it private. Rejects when parked runs
 * can't be listed.
 */
export async function readSessionRuns(sources: SessionRunSources, query: SessionRunsQuery): Promise<SessionRunFacts> {
  const shared = sources.sharedResource(query.factoryProjectId);
  const asked = new Set([...query.seen.sessions.map(session => session.sessionId), ...query.cardSessionIds]);
  const facts = { running: new Set<string>(), parked: new Set<string>() };
  if (asked.size === 0) return facts;

  const bound = new Map([...(query.runResources ?? [])].filter(([sessionId]) => asked.has(sessionId)));
  // A card's run sits where its binding put it, else under the project's resource, as a shared session's does.
  const ownResource = (sessionId: string): string => {
    const boundTo = bound.get(sessionId);
    if (boundTo) return boundTo;
    const session = query.session(sessionId);
    if (session?.visibility === 'private' && !query.cardSessionIds.has(sessionId)) return session.userId;
    return shared;
  };
  const ownThreads = [...asked].map(sessionId => ({ threadId: sessionId, resourceId: ownResource(sessionId) }));
  // Only these resources hold a run the reader may see: a private session runs on its owner's unless a card names it.
  const readable = new Set([shared, query.viewerUserId, ...bound.values()]);
  const reaches = (resourceId: string) => readable.has(resourceId) || asked.has(resourceId);
  const [runs, parked] = await Promise.all([
    sources.runs(ownThreads),
    Promise.resolve(sources.workflows()).then(workflows => parkedRunsByThread(workflows, readable)),
  ]);

  const sessionOf = async (thread: RunThread): Promise<string | undefined> => {
    if (!reaches(thread.resourceId)) return undefined;
    if (asked.has(thread.threadId)) return thread.threadId;
    if (asked.has(thread.resourceId)) return thread.resourceId;
    const named = await sources.sessionOfThread?.(thread);
    if (!named || !asked.has(named)) return undefined;
    // Anyone in the project writes under its resource, and a card's owner under theirs: a private name counts
    // under its owner's resource alone.
    const session = query.session(named);
    if (session?.visibility === 'private' && thread.resourceId !== session.userId) return undefined;
    return named;
  };

  const working = new Set<string>();
  await Promise.all(
    runs.map(async run => {
      if (!parked.get(threadKey(run))?.runIds.has(run.runId)) working.add(threadKey(run));
      const sessionId = await sessionOf(run);
      if (sessionId) facts.running.add(sessionId);
    }),
  );
  await Promise.all(
    [...parked.entries()].map(async ([key, { thread }]) => {
      if (working.has(key)) return;
      const sessionId = await sessionOf(thread);
      if (!sessionId) return;
      // A run left under the resource its thread had before it moved (shared, made private, migrated) waits on no one.
      const current = (await sources.threadResource?.(thread.threadId)) ?? ownResource(sessionId);
      if (thread.resourceId === current) facts.parked.add(sessionId);
    }),
  );
  return facts;
}

function threadKey({ resourceId, threadId }: RunThread): string {
  return JSON.stringify([resourceId, threadId]);
}

/**
 * The runs stored parked on a person under `resources`, by thread. A read costs one listing per loop workflow
 * and resource, whatever other projects and people have parked.
 */
async function parkedRunsByThread(
  workflows: WorkflowsStorage | undefined,
  resources: ReadonlySet<string>,
): Promise<Map<string, { thread: RunThread; runIds: Set<string> }>> {
  const parked = new Map<string, { thread: RunThread; runIds: Set<string> }>();
  if (!workflows) return parked;
  await Promise.all(
    AGENTIC_LOOP_WORKFLOWS.flatMap(workflowName =>
      [...resources].map(async resourceId => {
        for await (const run of suspendedRuns(workflows, { workflowName, resourceId })) {
          const snapshot = parsedSnapshot(run.snapshot);
          if (snapshot?.status !== 'suspended') continue;
          const memory = getSnapshotMemoryInfo(snapshot);
          // Adapters may ignore a filter and return more; the run must sit under this resource.
          if (!memory?.threadId || (run.resourceId ?? memory.resourceId) !== resourceId) continue;
          const thread = { threadId: memory.threadId, resourceId };
          const entry = parked.get(threadKey(thread)) ?? { thread, runIds: new Set<string>() };
          entry.runIds.add(run.runId);
          parked.set(threadKey(thread), entry);
        }
      }),
    ),
  );
  return parked;
}

/** Every run of `workflowName` stored suspended under `resourceId`, page by page. */
async function* suspendedRuns(
  workflows: WorkflowsStorage,
  filter: { workflowName: string; resourceId: string },
): AsyncGenerator<WorkflowRun> {
  for (let page = 0; ; page++) {
    const { runs } = await workflows.listWorkflowRuns({ ...filter, status: 'suspended', perPage: PAGE_SIZE, page });
    yield* runs;
    if (runs.length < PAGE_SIZE) return;
  }
}

function parsedSnapshot(snapshot: WorkflowRunState | string): WorkflowRunState | undefined {
  if (typeof snapshot !== 'string') return snapshot;
  try {
    return JSON.parse(snapshot) as WorkflowRunState;
  } catch {
    return undefined;
  }
}
