import type { FactoryBoardEngine } from '../board-engine/engine.js';
import { isInteractiveDecision } from '../rules/dispatcher.js';
import { isRunBearingDecision } from '../rules/run-bearing.js';
import { currentStage } from '../rules/transition-service.js';
import type {
  Card,
  FactoryDeferredDecisionRecord,
  FactoryPendingStartRecord,
  FactoryRunBindingRecord,
  WorkItemsStorage,
} from '../storage/domains/work-items/base.js';
import type { RunQueueResponse } from './contracts.js';

/** How many runs each list names; the counts cover every run. */
const LISTED_RUNS = 50;

type RunQueueEntry = RunQueueResponse['claimed'][number];
type RunSlots = Omit<NonNullable<RunQueueResponse['slots']>, 'scope'>;

/**
 * A run the queue shows: a run-bearing decision, or a kickoff a host starts on its own runtime.
 * A kickoff carries the binding that names its card and role.
 */
type QueuedRun =
  | { source: 'decision'; record: FactoryDeferredDecisionRecord }
  | { source: 'kickoff'; record: FactoryPendingStartRecord; binding: FactoryRunBindingRecord };

type KickoffRun = Extract<QueuedRun, { source: 'kickoff' }>;

function laneOf(run: QueuedRun): RunQueueEntry['lane'] {
  if (run.source === 'kickoff') return 'automated';
  return isInteractiveDecision(run.record.decision, run.record) ? 'interactive' : 'automated';
}

/** A lease past its expiry belongs to a server that stopped renewing it: the next claim takes it back. */
function holdsLease(record: { status: string; leaseExpiresAt: Date | null }, now: Date): boolean {
  return record.status === 'leased' && (record.leaseExpiresAt?.getTime() ?? 0) > now.getTime();
}

type RunState = 'running' | 'waiting';
type HostedRunStates = ReadonlyMap<string, RunState>;

export type ReadHostedRunStates = (input: {
  orgId: string;
  factoryProjectId: string;
  bindingIds: string[];
}) => Promise<HostedRunStates>;

/** The board engine's run state of a card, which says whether a host's run of it is going. */
export type ReadBoardRunState = NonNullable<FactoryBoardEngine['describe']>;

/** A kickoff a host was handed: its run is going while the card's board run is. */
function handedOff(record: FactoryPendingStartRecord): boolean {
  return record.status === 'sent' || record.status === 'running';
}

function runState(run: QueuedRun, now: Date, hosted: HostedRunStates | undefined): RunState | undefined {
  const { record } = run;
  if (run.source === 'kickoff' && handedOff(run.record)) {
    return hosted ? hosted.get(run.binding.id) : 'running';
  }
  if (record.status === 'leased') return holdsLease(record, now) ? 'running' : 'waiting';
  // A postponed move or a retry backing off is not waiting on a slot yet.
  return record.availableAt.getTime() <= now.getTime() ? 'waiting' : undefined;
}

function queueLanes(runs: QueuedRun[], now: Date, hosted: HostedRunStates | undefined) {
  const going: QueuedRun[] = [];
  const waiting: Record<RunQueueEntry['lane'], QueuedRun[]> = { interactive: [], automated: [] };
  for (const run of runs) {
    const state = runState(run, now, hosted);
    if (state === 'running') going.push(run);
    if (state === 'waiting') waiting[laneOf(run)].push(run);
  }
  going.sort((a, b) => a.record.createdAt.getTime() - b.record.createdAt.getTime());
  return { going, waitingReplies: waiting.interactive, waitingAutomated: waiting.automated };
}

function workItemIdOf(run: QueuedRun): string | null {
  return run.source === 'kickoff' ? run.binding.workItemId : run.record.workItemId;
}

function entry(run: QueuedRun, state: RunQueueEntry['state'], cards: ReadonlyMap<string, Card>): RunQueueEntry {
  const { record } = run;
  const workItemId = workItemIdOf(run);
  const card = workItemId ? cards.get(workItemId) : undefined;
  const since =
    state === 'claimed'
      ? record.updatedAt
      : new Date(Math.max(record.createdAt.getTime(), record.availableAt.getTime()));
  const payload = run.source === 'decision' ? run.record.decision : undefined;
  return {
    id: record.id,
    decisionId: run.source === 'decision' ? record.id : null,
    state,
    // A kickoff is the run of the phase decision that handed it over.
    type: payload ? (payload.type as RunQueueEntry['type']) : 'invokeSkill',
    lane: laneOf(run),
    role: run.source === 'kickoff' ? run.binding.role : typeof payload?.role === 'string' ? payload.role : null,
    skillName: payload?.type === 'invokeSkill' && typeof payload.skillName === 'string' ? payload.skillName : null,
    queuedSince: since.toISOString(),
    workItem: card
      ? {
          id: card.id,
          key: card.workItem.key,
          title: card.title,
          board: card.board,
          phase: currentStage(card.stages) ?? null,
        }
      : null,
  };
}

/**
 * Kickoffs that start a run, on a binding still active. A kickoff with no message starts none, and a
 * revoked binding means its card moved on: the host neither starts it nor counts the card busy. With
 * `boardRunState`, a kickoff handed to the host counts while its card's board run is going, so a run
 * paused for approval or given up on drops out, and one the board starts again is queued again.
 */
async function openKickoffs(
  workItems: WorkItemsStorage,
  orgId: string,
  factoryProjectId: string,
  boardRunState: ReadBoardRunState | undefined,
): Promise<KickoffRun[]> {
  const statuses: FactoryPendingStartRecord['status'][] = ['pending', 'retry', 'leased'];
  if (boardRunState) statuses.push('sent', 'running');
  const kickoffs = (await workItems.listPendingStarts(orgId, factoryProjectId, { statuses })).filter(
    kickoff => kickoff.message !== null,
  );
  const bindings = new Map(
    (
      await workItems.listRunBindingsByIds({ orgId, factoryProjectId, ids: kickoffs.map(kickoff => kickoff.bindingId) })
    ).map(binding => [binding.id, binding]),
  );
  const active = kickoffs.flatMap(record => {
    const binding = bindings.get(record.bindingId);
    return binding?.status === 'active' ? [{ source: 'kickoff' as const, record, binding }] : [];
  });
  const going = await Promise.all(
    active.map(async run => {
      if (!handedOff(run.record)) return true;
      const state = await boardRunState?.({ workItemId: run.binding.workItemId });
      return state?.state === 'running' || state?.state === 'probing';
    }),
  );
  return active.filter((_, index) => going[index]);
}

/**
 * Run-bearing decisions whose run no kickoff holds yet. A host that runs phase agents itself writes
 * the kickoff, keyed by the decision's idempotency key, before the decision settles: from then on
 * the kickoff is the run, and counting the decision too would show it both going and waiting.
 */
function decisionRunsNotHandedOff(
  decisions: readonly FactoryDeferredDecisionRecord[],
  kickoffs: readonly KickoffRun[],
): QueuedRun[] {
  const handedOff = new Set(kickoffs.map(kickoff => kickoff.record.kickoffKey));
  return decisions
    .filter(record => isRunBearingDecision(record.decision) && !handedOff.has(record.idempotencyKey))
    .map(record => ({ source: 'decision', record }));
}

/**
 * A run is a run-bearing decision or a kickoff a host runs on its own runtime.
 * The host can report which open kickoffs still have work on its queue.
 * Each lane is claimed oldest first, interactive first, and kickoffs before automated decisions,
 * so the waiting list puts every waiting reply first, then kickoffs, then automated decisions.
 */
export async function readRunQueue(input: {
  workItems: WorkItemsStorage;
  orgId: string;
  factoryProjectId: string;
  /** This server's dispatcher slots, when the host reports them. */
  slots: RunSlots | undefined;
  /** For a host whose `executePhaseKickoff` runs each phase itself: how a handed-off run's card stands. */
  boardRunState?: ReadBoardRunState;
  hostedRunStates?: ReadHostedRunStates;
  now: Date;
}): Promise<RunQueueResponse> {
  const { workItems, orgId, factoryProjectId, now } = input;
  const [decisions, kickoffs] = await Promise.all([
    workItems.listDeferredDecisions(orgId, factoryProjectId, { statuses: ['pending', 'retry', 'leased'] }),
    openKickoffs(workItems, orgId, factoryProjectId, input.boardRunState),
  ]);
  const decisionRuns = decisionRunsNotHandedOff(decisions, kickoffs);

  const bindingIds = kickoffs.filter(run => handedOff(run.record)).map(run => run.binding.id);
  const hosted = bindingIds.length ? await input.hostedRunStates?.({ orgId, factoryProjectId, bindingIds }) : undefined;
  const { going, waitingReplies, waitingAutomated } = queueLanes([...kickoffs, ...decisionRuns], now, hosted);
  const listedGoing = going.slice(0, LISTED_RUNS);
  const listedWaiting = [...waitingReplies, ...waitingAutomated].slice(0, LISTED_RUNS);

  const ids = [...listedGoing, ...listedWaiting].flatMap(run => workItemIdOf(run) ?? []);
  const cards = new Map((await workItems.listByIds({ orgId, factoryProjectId, ids })).map(card => [card.id, card]));
  const positions = { automated: 0, interactive: 0 };
  return {
    slots: input.slots ? { scope: 'server', ...input.slots } : null,
    running: going.length,
    claimed: listedGoing.map(run => entry(run, 'claimed', cards)),
    queuedCount: waitingReplies.length + waitingAutomated.length,
    queuedByLane: { automated: waitingAutomated.length, interactive: waitingReplies.length },
    queued: listedWaiting.map(run => {
      const queued = entry(run, 'waiting', cards);
      positions[queued.lane] += 1;
      return { ...queued, position: positions[queued.lane] };
    }),
  };
}
