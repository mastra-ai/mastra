import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { claimControllerRunContext } from '../agent-controller/worker-run-binding';
import { ErrorCategory, ErrorDomain, getErrorFromUnknown, MastraError } from '../error';
import { withAck } from '../events/acking-callback';
import { EventEmitterPubSub } from '../events/event-emitter';
import { isLeaseProvider, NoopLeaseProvider } from '../events/pubsub';
import type { LeaseProvider, PubSub } from '../events/pubsub';
import { reachesOtherProcesses } from '../events/reach';
import type { EventCallback } from '../events/types';
import { AGENTIC_LOOP_WORKFLOW_ID } from '../loop/loop-builder';
import { persistGeneratedMessages } from '../memory/internal';
import { parseMemoryRequestContext } from '../memory/types';
import type { MastraDBMessage } from '../memory/types';
import {
  MASTRA_AUTH_TOKEN_KEY,
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_SCOPES_KEY,
  MASTRA_THREAD_ID_KEY,
  RequestContext,
  withoutLiveRequestKeys,
} from '../request-context';
import { getRequestContextInputSource } from '../request-context/input-source';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { pendingQueueThreadId, queuedQueueThreadId, takenQueueThreadId } from '../storage/domains/memory/queue-thread';
import { currentRunGeneration } from '../storage/run-fencing';
import type { MastraModelOutput } from '../stream/base/output';
import { getChunkProducedAt } from '../stream/base/produced-at';
import { isSignalChunkExcluded } from '../stream/signal-exclusions';
import { stripModelSnapshots } from '../stream/strip-model-snapshots';
import { ChunkFrom } from '../stream/types';
import type {
  ChunkType,
  ThreadHistoryChunk,
  ThreadRunStatusChunk,
  UserMessagePendingChunk,
  UserMessageCancelledChunk,
} from '../stream/types';
import { readPositiveIntEnv } from '../utils';
import { TERMINAL_WORKFLOW_RUN_STATUSES } from '../workflows/constants';
import type { WorkflowRunStatus } from '../workflows/types';
import { createActiveRunSignalQueues } from './active-run-signal-queues';
import type { ActiveRunSignalQueues } from './active-run-signal-queues';
import { ActiveThreadRuns } from './active-thread-runs';
import type { Agent } from './agent';
import type { AgentExecutionOptions } from './agent.types';
import { DurableStepIds } from './durable/constants';
import { EXECUTION_CONFLICT_ERROR_ID } from './durable/execution-fence';
import { RemoteRunWait } from './durable/thread-hold/remote-run-wait';
import { agentTakesLease, agentUsesStorage } from './durable/thread-hold/thread-store-lookup';
import type { SignalRunAdmissionStore, StoredStartInput } from './durable/thread-hold/thread-store-lookup';
import type { MessageListInput } from './message-list';
import {
  controllerSessionOptions,
  createQueuedTurn,
  queuedTurnOptions,
  readQueuedTurn,
  restoreQueuedTurnOptions,
  withQueuedTurn,
} from './queued-turn';
import type { QueuedTurn } from './queued-turn';
import { createRecentRequests } from './recent-requests';
import { RemoteStreamFilters } from './remote-stream-filters';
import { liveRequestEntries, restoreRequestContext, snapshotRequestContextEntries } from './request-context-snapshot';
import {
  clearRunLeaseFence,
  getRunLeaseFence,
  hasRunningRunStep,
  isRunStepActive,
  setRunLeaseFence,
  whenRunStepsSettle,
} from './run-lease-fence';
import { AGENT_LEASE_LOST_TOOL_GRACE_MS, AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from './run-ownership';
import { deriveAgentRunRequestContext, resolveAgentScopes } from './scopes';
import { createSignal, mastraDBMessageToSignal, resolveDeliveryAttributes, withQueuedRunId } from './signals';
import type {
  AgentMessageInput,
  AgentSignalInput,
  AgentStateSignalInput,
  CreatedAgentSignal,
  PendingSignalListener,
} from './signals';
import { applyStateSignal } from './state-signals';
import { createStoredRunSignals } from './stored-run-signals';
import type { StoredRunSignals } from './stored-run-signals';
import { maySignalsBeStored, resolveThreadSignalsStore, storedRowsToSignals } from './stored-signals';
import type { ThreadSignalsStore } from './stored-signals';
import { publishSignalAvailable } from './streams/abort-transport';
import { hasDurableExecution } from './streams/execution-capability';
import { resumesWithNextMessage } from './suspended-run-snapshot';
import { createThreadHistoryFilter, getPartProducedAt, stampPartProducedAt } from './thread-history';
import { CallMemory } from './thread-hold/call-memory';
import { LeaseThreadHold } from './thread-hold/lease-thread-hold';
import type { HeldThread, HolderAnswer, PickedThreadHold, ThreadHold, ThreadMessage } from './thread-hold/thread-hold';
import { onThreadMessagesSaved } from './thread-saves';
import { AGENT_THREAD_KEY_SEPARATOR, agentThreadStreamKey, agentThreadStreamTopicForKey } from './thread-stream-topic';
import type {
  AgentAbortThreadOptions,
  AgentClaimThreadPeerOptions,
  AgentSignal,
  AgentSubscribeToThreadOptions,
  AgentThreadIdentityOptions,
  AgentThreadPeerAdvertisement,
  AgentThreadPeerInfo,
  AgentThreadSubscription,
  AgentUpdateThreadPeerOptions,
  DiscoverAgentThreadPeersOptions,
  DurableAgentLike,
  CancelQueuedAgentMessagesOptions,
  CancelQueuedAgentMessagesResult,
  AgentThreadEventListener,
  SubscribeAgentThreadEventsOptions,
  QueueAgentMessageOptions,
  QueueAgentMessageResult,
  QueueAgentSignalOptions,
  QueueAgentSignalResult,
  AgentSignalActiveBehavior,
  SendAgentMessageOptions,
  SendAgentMessageResult,
  SendAgentSignalOptions,
  SendAgentSignalAccepted,
  SendAgentSignalResult,
  SendAgentStateSignalOptions,
  SendAgentStateSignalResult,
} from './types';

/**
 * DurableAgent.stream() resolves to a wrapper whose `output` is the model output;
 * Agent.stream() resolves to the model output itself. Normalize to the latter.
 */
function toModelOutput<OUTPUT>(result: unknown): MastraModelOutput<OUTPUT> {
  const inner = (result as { output?: unknown } | null)?.output;
  if (inner && typeof inner === 'object' && 'fullStream' in inner) {
    return inner as MastraModelOutput<OUTPUT>;
  }
  return result as MastraModelOutput<OUTPUT>;
}

function isReadOnlyCall(memory: AgentExecutionOptions<any>['memory']): boolean {
  return !!memory?.options?.readOnly;
}

function userMessageSignalId(part: unknown): string | undefined {
  if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'data-user-message') return;
  if (!('data' in part) || !part.data || typeof part.data !== 'object') return;
  return 'id' in part.data && typeof part.data.id === 'string' ? part.data.id : undefined;
}

const SIGNAL_ID_IN_USE_ERROR_ID = 'AGENT_SIGNAL_ID_IN_USE';

function signalIdInUse(signalId: string): MastraError {
  return new MastraError({
    id: SIGNAL_ID_IN_USE_ERROR_ID,
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `The id "${signalId}" is already used by another message`,
    // Server handlers map `details.status` to the HTTP status.
    details: { status: 409 },
  });
}

/** Keys {@link AgentThreadRuntimeState.claimedQueuedMessages} by thread and signal id. */
function claimedQueuedMessageKey(key: string, signalId: string): string {
  return JSON.stringify([key, signalId]);
}

/**
 * What a signal says, without its attributes: those depend on whether it woke a run or joined one, so the same
 * message can arrive with different ones.
 */
export function signalContentKey(signal: CreatedAgentSignal): string {
  return createHash('sha256')
    .update(JSON.stringify([signal.type, signal.tagName, signal.contents]))
    .digest('hex');
}

/**
 * Formats a thread key for use in error messages.
 *
 * Thread keys are `resourceId + NUL + threadId`. Never put a raw key in an
 * error message: these errors flow back to senders (e.g. `agent_signal_send`)
 * and into a notification's `lastDeliveryError`, and anything that treats the
 * string as NUL-terminated (SQLite text binding, terminals, the TUI) silently
 * drops everything after the resource id, including the thread id and the rest
 * of the message. Ids themselves may contain NUL, so it is escaped as well.
 */
function describeThreadKey(key: string): string {
  const separator = key.indexOf(AGENT_THREAD_KEY_SEPARATOR);
  // An id containing NUL makes the split ambiguous: show the whole key, escaped.
  if (separator === -1 || key.lastIndexOf(AGENT_THREAD_KEY_SEPARATOR) !== separator) {
    return `thread ${key.replaceAll(AGENT_THREAD_KEY_SEPARATOR, '\\0')}`;
  }
  const resourceId = key.slice(0, separator);
  const threadId = key.slice(separator + AGENT_THREAD_KEY_SEPARATOR.length);
  return resourceId ? `thread ${threadId} (resource ${resourceId})` : `thread ${threadId}`;
}

/** The thread and resource of a key, or `undefined` when either is missing or the split is ambiguous. */
function threadOfKey(key: string): { resourceId: string; threadId: string } | undefined {
  const separator = key.indexOf(AGENT_THREAD_KEY_SEPARATOR);
  if (separator <= 0 || key.lastIndexOf(AGENT_THREAD_KEY_SEPARATOR) !== separator) return undefined;
  const threadId = key.slice(separator + AGENT_THREAD_KEY_SEPARATOR.length);
  return threadId ? { resourceId: key.slice(0, separator), threadId } : undefined;
}

const AGENT_THREAD_OWNER_DISCOVERY_TOPIC = 'agent.thread-owner-discovery';
/**
 * Per-attempt window for a claimed thread owner to answer a discovery request.
 * Kept short because the claim path waits out the full window whenever no owner
 * exists. Overridable via `MASTRA_AGENT_THREAD_OWNER_DISCOVERY_TIMEOUT_MS`.
 */
const AGENT_THREAD_OWNER_DISCOVERY_TIMEOUT_MS = readPositiveIntEnv(
  'MASTRA_AGENT_THREAD_OWNER_DISCOVERY_TIMEOUT_MS',
  100,
);
/**
 * Total budget a `requireClaimedOwner` wake spends retrying owner discovery
 * before rejecting. A live owner on a loaded host can miss a single short
 * window; retrying with growing per-attempt timeouts keeps that from reading as
 * "no owner". Overridable via `MASTRA_AGENT_THREAD_WAKE_OWNER_DISCOVERY_DEADLINE_MS`.
 */
const AGENT_THREAD_WAKE_OWNER_DISCOVERY_DEADLINE_MS = readPositiveIntEnv(
  'MASTRA_AGENT_THREAD_WAKE_OWNER_DISCOVERY_DEADLINE_MS',
  1_000,
);
const AGENT_THREAD_CLAIM_LEASE_PREFIX = 'thread-claim:';
const AGENT_THREAD_OWNER_ACCEPTANCE_TIMEOUT_MS = 5_000;
// Long enough for live subscribers (including cross-process readers polling the
// topic) to read an unsaved run's output before its entries are deleted.
const UNSAVED_RUN_TRIM_DELAY_MS = 30_000;
/** Waits before a parked storage-backed run tries again to let go of its thread for queued input (#30190). */
const PARKED_STORED_RUN_RELEASE_RETRY_DELAYS_MS = [100, 200, 400, 800, 1_600, 3_200];
const AGENT_THREAD_PEER_DISCOVERY_TOPIC = 'agent.thread-peer-discovery';
const AGENT_THREAD_PEER_DISCOVERY_TIMEOUT_MS = 100;
const THREAD_LEASE_OWNER_PREFIX = 'mastra:thread-lease:';

type ThreadLeaseIdentity =
  | [runId: string, kind: 'run', value: null]
  | [runId: string, kind: 'generation', value: number]
  | [runId: string, kind: 'execution' | 'retake', value: string];

function encodeThreadLeaseOwner(identity: ThreadLeaseIdentity): string {
  return THREAD_LEASE_OWNER_PREFIX + JSON.stringify(identity);
}

function parseThreadLeaseOwner(owner: string | undefined): ThreadLeaseIdentity | undefined {
  if (!owner?.startsWith(THREAD_LEASE_OWNER_PREFIX)) return undefined;
  try {
    const identity: unknown = JSON.parse(owner.slice(THREAD_LEASE_OWNER_PREFIX.length));
    if (!Array.isArray(identity) || identity.length !== 3 || typeof identity[0] !== 'string') return undefined;
    const [runId, kind, value] = identity;
    if (kind === 'run' && value === null) return [runId, kind, value];
    if (kind === 'generation' && typeof value === 'number') return [runId, kind, value];
    if ((kind === 'execution' || kind === 'retake') && typeof value === 'string') return [runId, kind, value];
  } catch {
    // Legacy owners are bare run IDs, including IDs that happen to start with the encoding prefix.
  }
  return undefined;
}

function threadLeaseOwner(runId: string, generation?: number, executionId?: string): string {
  if (generation !== undefined) return encodeThreadLeaseOwner([runId, 'generation', generation]);
  if (executionId) return encodeThreadLeaseOwner([runId, 'execution', executionId]);
  return runId.startsWith(THREAD_LEASE_OWNER_PREFIX) ? encodeThreadLeaseOwner([runId, 'run', null]) : runId;
}

function threadLeaseRunId(owner: string): string {
  return parseThreadLeaseOwner(owner)?.[0] ?? owner;
}

// Retake token suffix written by releases before the encoded lease-owner format.
const LEGACY_RETAKE_LEASE_MARKER = '\u0000retake\u0000';

/** Resolves a follow-up address forwarded as a lease owner, in either format, to its run ID. */
function forwardedSignalRunId(address: string): string {
  const legacyRetake = address.lastIndexOf(LEGACY_RETAKE_LEASE_MARKER);
  const owner = legacyRetake > 0 ? address.slice(0, legacyRetake) : address;
  return threadLeaseRunId(owner);
}

/**
 * A handover token in either format. The legacy shape can also be a caller-supplied run id, so it is only
 * ever waited on, never rejected.
 */
function isHandoverLeaseOwner(owner: string | undefined): boolean {
  if (isRetakeLeaseOwner(owner)) return true;
  return !!owner && !parseThreadLeaseOwner(owner) && owner.lastIndexOf(LEGACY_RETAKE_LEASE_MARKER) > 0;
}

/** @internal Distinguishes temporary handover tokens from qualified execution owners. */
export function isRetakeLeaseOwner(owner: string | undefined): boolean {
  return parseThreadLeaseOwner(owner)?.[1] === 'retake';
}

// How much longer than its window a discovery may wait for a caller whose event loop was busy.
const AGENT_THREAD_PEER_DISCOVERY_MAX_EXTRA_MS = 1_000;

/**
 * Calls `close` once the caller has had `windowMs` in which it could read replies, or after
 * `windowMs + maxExtraMs` of wall time. Time the event loop spent busy doesn't count: replies that
 * arrived meanwhile are still unread when the loop frees up, so closing on a plain timer then
 * would drop every answer and report live peers as absent. Elapsed time is read from the monotonic
 * clock, so a wall-clock step can't keep the window open. Returns a cancel function.
 */
function startListeningWindow(windowMs: number, maxExtraMs: number, close: () => void): () => void {
  const tickMs = Math.max(1, Math.min(10, Math.floor(windowMs / 10)));
  const startedAt = performance.now();
  let lastTickAt = startedAt;
  let listenedMs = 0;
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    const now = performance.now();
    // A tick far later than scheduled means the loop was busy; credit only a normal tick for it.
    listenedMs += Math.min(now - lastTickAt, tickMs * 2);
    lastTickAt = now;
    if (listenedMs >= windowMs || now - startedAt >= windowMs + maxExtraMs) close();
    else timer = setTimeout(tick, tickMs);
  };
  timer = setTimeout(tick, tickMs);
  return () => clearTimeout(timer);
}

/**
 * Slack added to a request's carried `expiresAt` before a responder drops it
 * as stale. Requests cross processes, so the check compares two machines'
 * clocks; without slack, skew larger than the 100ms discovery window would
 * make responders drop every live request and silently break cross-process
 * discovery. The grace only needs to be small next to the delays it exists to
 * reject — reclaim redelivery (tens of seconds) and backlog replay on a fresh
 * fan-out group (arbitrarily old) — where a late reply would recreate the
 * caller's already-released reply stream on persistent backends.
 */
const AGENT_REQUEST_EXPIRY_SKEW_GRACE_MS = 5_000;

/**
 * True when a request's caller-side deadline has passed by more than the skew
 * grace. Tolerates events without a deadline (older senders): comparisons
 * against `undefined`/`NaN` are false, which degrades to the previous
 * always-respond behavior.
 */
function isStaleRequest(expiresAt: number | undefined): boolean {
  return (
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    Date.now() - expiresAt > AGENT_REQUEST_EXPIRY_SKEW_GRACE_MS
  );
}

/** Thread lease TTL and renew interval; shared with the durable execution lease. */
const AGENT_THREAD_LEASE_TTL_MS = AGENT_LEASE_TTL_MS;
const AGENT_THREAD_LEASE_RENEW_INTERVAL_MS = AGENT_LEASE_RENEW_INTERVAL_MS;
/** How long a resume waits for the lease backend to move a parked run's lease before it gives up. */
const PARKED_LEASE_MOVE_WAIT_MS = 2 * AGENT_THREAD_LEASE_TTL_MS;
const DURABLE_THREAD_CLAIM_WAIT_MS = 5_000;
const DURABLE_THREAD_CLAIM_POLL_MS = 100;
/**
 * TTL for a suspended run's warm in-memory state — the parked thread-run record
 * (swept by #sweepStaleSuspendedRecords). The Mastra internal-workflow registry
 * reads the same `MASTRA_SUSPENDED_RUN_TTL_MS` so both expire on one bound. A
 * suspended run is kept warm so a same-instance resume can reattach and the thread
 * stays blocked; once it lapses the state is evicted and resume falls back to the
 * durable snapshot. Multi-instance deployments (resume rarely lands on the origin)
 * can shed it sooner; 30 minute default.
 */
const AGENT_SUSPENDED_RUN_TTL_MS = readPositiveIntEnv('MASTRA_SUSPENDED_RUN_TTL_MS', 30 * 60 * 1000);

export const AGENT_THREAD_LEASE_CONFLICT_CODE = 'AGENT_THREAD_LEASE_CONFLICT';

export class AgentThreadLeaseConflictError extends Error {
  readonly code = AGENT_THREAD_LEASE_CONFLICT_CODE;

  constructor(runId: string, owner: string) {
    super(`Cannot register run ${runId}: thread lease is held by ${owner}`);
    this.name = 'AgentThreadLeaseConflictError';
  }
}

/** A woken run stops before it starts: while it waited for its thread, `answeredBy` answered a repeat of its signal. */
export class SignalAlreadyAnsweredError extends Error {
  constructor(
    runId: string,
    readonly answeredBy: string,
  ) {
    super(`Run ${runId} did not start: run ${answeredBy} already answered its signal`);
    this.name = 'SignalAlreadyAnsweredError';
  }
}

function deliveredElsewhere(error: unknown): RunPreparation {
  if (error instanceof SignalAlreadyAnsweredError) return { action: 'deliver', runId: error.answeredBy };
  throw error;
}

/** The `reason` an `abort` chunk carries when its run stopped because another run holds its thread lease. */
export const THREAD_LEASE_LOST_ABORT_REASON = 'thread-lease-lost';

export class AgentThreadLeaseLostError extends Error {
  constructor(runId: string) {
    super(`Thread run ${runId} lost its lease before publishing a terminal event`);
    this.name = 'AgentThreadLeaseLostError';
  }
}

export let defaultAgentThreadPubSub: PubSub = new EventEmitterPubSub();

/**
 * Strip raw model-request bookkeeping from a chunk before it is broadcast to
 * the thread-stream topic (and retained for subscriber replay). `step-start`
 * embeds the full serialized provider request (including any base64 media in
 * context), and `step-finish`/`finish` repeat it via `metadata.request`,
 * `output.steps[]` (each step re-embeds its cumulative request/response) and
 * `messages`. No thread subscriber needs those — they are available to the
 * local caller via `output.request`/`output.steps` — and broadcasting them
 * multiplies the largest object in the system ≥5× per step, persists it in
 * durable pubsub backends, and exposes prompt contents to every subscriber.
 * Delegated agent chunks are wrapped in `tool-output.payload.output`, so known
 * agent-stream wrappers are sanitized recursively. Only broadcast copies are
 * rewritten; the caller's MastraModelOutput is untouched.
 */
const DEFAULT_INITIAL_HISTORY_PER_PAGE = 40;

function sanitizeBroadcastPart(part: unknown): unknown {
  if (!part || typeof part !== 'object' || !('type' in part)) return part;
  const typed = part as { type?: string; payload?: Record<string, unknown> };
  const payload = typed.payload;
  if (!payload || typeof payload !== 'object') return part;

  if (typed.type === 'tool-output') {
    const output = payload.output;
    if (output && typeof output === 'object' && 'type' in output && 'from' in output && output.from === 'AGENT') {
      const sanitizedOutput = sanitizeBroadcastPart(output);
      if (sanitizedOutput !== output) {
        return { ...typed, payload: { ...payload, output: sanitizedOutput } };
      }
    }
    return part;
  }

  // A reader rebuilds a step's response messages from the run stream with its own state, and they hold tool results
  // as the transcript has them, without output processors. A follower cannot check either, and none reads them.
  if (typed.type === 'step-finish' && '_durableResponseMessages' in payload) {
    const { _durableResponseMessages: _messages, ...rest } = payload;
    return stripModelSnapshots({ ...typed, payload: rest });
  }

  return stripModelSnapshots(part);
}

/**
 * Tear down a per-request reply topic once its request has settled. The
 * requester mints the topic name (it embeds a fresh UUID), is its only
 * subscriber, and nothing will publish to it again — so beyond unsubscribing,
 * ask the broker to drop the topic entirely. On persistent backends (e.g.
 * Redis Streams) merely subscribing creates a real key; without the
 * `clearTopic` every discovery/acceptance round trip would leak one stream
 * forever. Best-effort and fire-and-forget: `clearTopic` is a no-op on
 * in-memory brokers and failures here must never affect the request outcome.
 */
function releaseReplyTopic(pubsub: PubSub, replyTopic: string, cb: EventCallback): void {
  void pubsub
    .unsubscribe(replyTopic, cb)
    .catch(() => {})
    .then(() => pubsub.clearTopic(replyTopic))
    .catch(() => {});
}

/**
 * The caller's request context as it crosses to a claimed owner in another process. Scopes are
 * dropped: they don't cross processes (a message naming scopes is refused before it gets here).
 * The caller's signed-in user is dropped too: the owner's run acts as the owner's own user.
 */
function snapshotWireRequestContext(requestContext: RequestContext | undefined): Record<string, unknown> | undefined {
  const entries = snapshotRequestContextEntries(getRequestContextInputSource(requestContext) ?? requestContext);
  if (!entries) return undefined;
  const { [MASTRA_SCOPES_KEY]: _scopes, ...rest } = withoutLiveRequestKeys(entries);
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * The caller's request context, as a claimed owner's run uses it. The caller's thread and
 * resource keys would override the owner's `memory` (Agent reads them first), so the run would
 * execute and save on the caller's thread: the owner's own values (usually none) replace them.
 * An owner with its own auth token keeps it; an owner without one acts with the caller's.
 * The caller's context is returned as-is when nothing differs.
 */
function claimedOwnerRequestContext(caller: RequestContext, owner: RequestContext | undefined): RequestContext {
  // An owner with its own token runs as its own signed-in user: its whole live identity (token,
  // user, roles, permissions) replaces the caller's, as on the remote path. An owner without one
  // keeps the caller's whole identity, so the two are never mixed.
  const ownerHasToken = owner?.getRaw(MASTRA_AUTH_TOKEN_KEY) !== undefined;
  const ownerLive = ownerHasToken ? liveRequestEntries(owner) : [];
  const swapLive = ownerHasToken && !sameEntries(liveRequestEntries(caller), ownerLive);
  const replaced = [MASTRA_THREAD_ID_KEY, MASTRA_RESOURCE_ID_KEY]
    .map(key => [key, owner?.getRaw(key)] as const)
    .filter(([key, value]) => caller.getRaw(key) !== value);
  if (!swapLive && replaced.length === 0) return caller;
  // Copy the input form, so a schema-transformed tool view is validated as its inputs again.
  const source = Object.fromEntries((getRequestContextInputSource(caller) ?? caller).entries());
  const restored: RequestContext = new RequestContext<unknown>(
    swapLive ? [...Object.entries(withoutLiveRequestKeys(source)), ...ownerLive] : Object.entries(source),
  );
  for (const [key, value] of replaced) {
    if (value === undefined) restored.deleteRaw(key);
    else restored.setRaw(key, value);
  }
  return restored;
}

/** Two entry lists hold the same keys with identical values. */
function sameEntries(a: [string, unknown][], b: [string, unknown][]): boolean {
  const right = new Map(b);
  return a.length === b.length && a.every(([key, value]) => right.has(key) && right.get(key) === value);
}

/** Unions scope lists, dropping duplicates. */
function unionScopes(...lists: Array<readonly string[] | undefined>): string[] {
  return [...new Set(lists.flatMap(list => list ?? []))];
}

/** Two scope lists hold the same scopes, ignoring order and duplicates. */
function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(scope => right.has(scope));
}

type ThreadTargetScopes = {
  scopes?: string[];
  ifIdle?: { streamOptions?: { scopes?: string[]; requestContext?: RequestContext } };
};

/**
 * Validates the scopes a thread target carries: top-level `scopes` unioned with
 * `ifIdle.streamOptions.scopes`. `resource:`/`thread:` scopes must equal the target's ids.
 * Returns the union, or undefined when the target carries no scopes.
 *
 * The agent's Mastra instance and the queued run's request context are passed through so
 * the boundary checks fire at intake — an outdated registered server
 * (`AGENT_SCOPES_SERVER_OUTDATED`) or a reserved-key identity conflict must reject the
 * signal before `accepted` resolves, not when the queued run eventually starts.
 */
function resolveThreadTargetScopes(
  target: ThreadTargetScopes,
  ids: { resourceId?: string; threadId?: string },
  mastra?: { getMastraServer?(): unknown },
): string[] | undefined {
  const idleScopes = target.ifIdle?.streamOptions?.scopes;
  if (target.scopes === undefined && idleScopes === undefined) return undefined;
  const scopes = unionScopes(target.scopes, idleScopes);
  resolveAgentScopes({
    callScopes: scopes,
    resourceId: ids.resourceId,
    threadId: ids.threadId,
    requestContext: target.ifIdle?.streamOptions?.requestContext,
    mastra,
  });
  return scopes;
}

/**
 * Moves a signal target's top-level `scopes` onto the run it may start
 * (`ifIdle.streamOptions.scopes`). A target that delivers to a known run only has its
 * scopes validated: an active run keeps the scopes it started with.
 */
function withThreadTargetScopes<T extends SendAgentSignalOptions<any>>(
  target: T,
  mastra?: { getMastraServer?(): unknown },
): T {
  const scopes = resolveThreadTargetScopes(target, target, mastra);
  if (target.scopes === undefined) return target;
  const { scopes: _scopes, ...rest } = target;
  const startsRun = !!target.resourceId && !!target.threadId && (target.runId === undefined || !!target.ifIdle);
  if (!startsRun) return rest as T;
  return {
    ...rest,
    ifIdle: { ...target.ifIdle, streamOptions: { ...target.ifIdle?.streamOptions, scopes } },
  } as T;
}

function withThreadMemory(memory: unknown, resourceId: string, threadId: string) {
  return {
    ...((memory && typeof memory === 'object' ? memory : {}) as Record<string, unknown>),
    resource: (memory as { resource?: string } | undefined)?.resource ?? resourceId,
    thread: (memory as { thread?: string } | undefined)?.thread ?? threadId,
  };
}

type RunMemoryOption = AgentExecutionOptions<any>['memory'];

/**
 * The memory a resume that names no thread continues its run with: the run's thread and resource, the run's
 * settings, and on top of those every setting the resume passes itself (`options` merged key by key, so a resume
 * that sets only `lastMessages` or `readOnly` keeps the rest).
 */
function resumeMemoryOnOwnThread({
  run,
  resume,
  threadId,
  resourceId,
}: {
  run: RunMemoryOption;
  resume: RunMemoryOption;
  threadId: string;
  resourceId: string | undefined;
}): NonNullable<RunMemoryOption> {
  const options = run?.options || resume?.options ? { ...run?.options, ...resume?.options } : undefined;
  return {
    ...run,
    ...resume,
    thread: run?.thread ?? threadId,
    resource: run?.resource ?? resourceId,
    ...(options ? { options } : {}),
  };
}

/**
 * The options a resume leaves on its run's record. Resume callers hand over the resume's own
 * `autoResumeSuspendedTools`, not the agent default merged in, so `undefined` means the resume left it out. The run
 * then keeps the value it started with: a run that turned auto-resume off keeps holding a queued message for an
 * explicit resume after it parks again. Callers that resume a run rebuilt from storage pass the run's persisted value
 * instead, since this process has no record of it. (#30190)
 */
function keepRunAutoResume<OUTPUT>(
  resume: AgentExecutionOptions<OUTPUT>,
  run: Pick<AgentExecutionOptions<any>, 'autoResumeSuspendedTools'> | undefined,
): AgentExecutionOptions<OUTPUT> {
  if (resume.autoResumeSuspendedTools !== undefined || run?.autoResumeSuspendedTools === undefined) return resume;
  return { ...resume, autoResumeSuspendedTools: run.autoResumeSuspendedTools };
}

type AgentThreadRunLifecycle = 'running' | 'suspending' | 'suspended' | 'completed' | 'failed' | 'aborted';

type AgentThreadRunSuspension = {
  toolCallId?: string;
  toolName?: string;
  kind: 'approval' | 'generic-tool';
};

type AgentThreadRunContinuation<OUTPUT = unknown> = {
  sourceOutput: MastraModelOutput<OUTPUT>;
  canContinue: () => boolean;
  didPublishTerminal: () => boolean;
};

type AgentThreadRunRecord<OUTPUT = unknown> = {
  agent: Agent<any, any, any, any>;
  /**
   * Where signals sent to this run are kept, as decided when the run was
   * prepared; `undefined` keeps them in this runtime's queues unless
   * `resolveSignalsStore` is set.
   */
  signalsStore?: ThreadSignalsStore;
  /** See {@link AgentThreadRunClaim.resolveSignalsStore}. */
  resolveSignalsStore?: () => Promise<ThreadSignalsStore | undefined> | undefined;
  /** The source output that owns the subscriber-facing broadcast. */
  output: MastraModelOutput<OUTPUT>;
  /** The latest execution segment attached to a suspension-spanning broadcast. */
  currentSegmentOutput?: MastraModelOutput<OUTPUT>;
  runId: string;
  streamId: string;
  streamSeq: number;
  /** Claim generation of the durable execution producing this stream, if fenced. */
  generation?: number;
  /**
   * The processes that produce the run's output write this stream to the thread themselves. This process still
   * reads the run for its local subscribers and bookkeeping, but publishes none of the stream's parts or its end.
   */
  produced?: boolean;
  /** Registered by a recovering process: the run's streams under earlier generations are superseded. */
  supersedes?: boolean;
  /** See {@link AgentThreadRunClaim.ownershipLost}. */
  ownershipLost?: () => boolean;
  /** See {@link AgentThreadRunClaim.stepOwner}. */
  stepOwner?: () => object | undefined;
  /**
   * The abort controller of the run's last prepared segment, kept once that segment is cleaned up: a step raising a
   * suspension can end the segment while a sibling tool call of the same step still executes under it.
   */
  segmentAbortController?: AbortController;
  /** This process read the record's own `run-registered` back from the thread topic. */
  registrationSeen?: boolean;
  /** Another process registered the run after this record did, so it executes the run now: that registration's stream. */
  registeredElsewhere?: string;
  /** Resumes of this parked run that are still setting up; queued input is theirs, see {@link AgentThreadStreamRuntime.holdParkedRunForResume}. */
  resumeHolds?: number;
  /**
   * A resume this record doesn't follow ran the run and left it parked again, so the record's suspension and options
   * may be stale: queued input never releases it. A resume that registers replaces the record. (#30190)
   */
  resumedUntracked?: boolean;
  /**
   * Another process holds queued work behind this run (`queued-input-waiting`). Kept until the run is released, so a
   * notice that arrives while a resume holds the run still counts once the hold ends. (#30190, #32093)
   */
  queuedInputElsewhere?: boolean;
  /**
   * This record's retake gave up while its handoff was still in flight, so that handoff may yet install the run id
   * on a lease nothing here renews. Ending must leave such a lease to expire rather than release a successor's.
   * Kept on the record, not on the run id: a later execution reusing the id owns its own lease again.
   */
  lateRetakeHandoff?: boolean;
  /**
   * The parked record of the run this registration replaced, kept for a registration that passed
   * `discardIfUnregistered`. If the registration fails, the run stays parked, so this record takes its place again.
   */
  replacedParkedRecord?: AgentThreadRunRecord<any>;
  /** The owner this record took the thread lease under. Ending releases only this owner. */
  leaseOwner?: string;
  /** Registration did not get the thread lease, so ending must not release whichever owner holds it. */
  leaseNotAcquired?: boolean;
  /** A read-only run started while another run was working. The thread and its queued messages stay with that run. */
  leavesThread?: boolean;
  /** Signals of the run's own processors, for a run that `leavesThread`. */
  ownSignals?: CreatedAgentSignal[];
  hold: ThreadHold;
  /** See {@link AgentThreadRunClaim.threadRelease}. */
  threadRelease?: ThreadRelease;
  lifecycle: AgentThreadRunLifecycle;
  suspensions?: Map<string | undefined, AgentThreadRunSuspension>;
  /** The run that reserved the thread while this one is parked. It gets the thread back if that one can't start. */
  gaveThreadTo?: string;
  /** When the record was parked as suspended (ms epoch); drives the TTL sweep. */
  suspendedAt?: number;
  /** Called once the run parks, for turns that may take its thread over then. */
  parkWaiters?: Array<() => void>;
  /** Set while a stop finds out whether it is for this run or for one that took its thread over. */
  pendingStop?: Promise<unknown>;
  threadId: string;
  resourceId?: string;
  streamOptions: AgentExecutionOptions<OUTPUT>;
  createSubscriberStream?: () => ReadableStream<unknown>;
  /** Settles once every stream-part broadcast publish for this run completed. */
  broadcastFinished?: Promise<void>;
  /** The sanitized error part the run's broadcast carried last, if any. */
  failurePart?: () => unknown;
  /** Present only while the broadcast may accept resumed execution segments. */
  continuation?: AgentThreadRunContinuation<OUTPUT>;
};

type ThreadControlSubscription = {
  ready: Promise<void>;
  references: number;
  observers: number;
  ownedRunIds: Set<string>;
  admittedSignalIds: Set<string>;
  /**
   * Ids a `signals-cancelled` event named. A forward whose insert failed is
   * reopened to redelivery in `admittedSignalIds` only when it is not one of
   * these: a cancel handled while that insert waited deleted nothing.
   */
  cancelledSignalIds: Set<string>;
  /**
   * Runs this process lost to an execution elsewhere while idle messages or
   * continuations stayed queued here, keyed to the lost execution's stream.
   * The successor's terminal event drains those queues; the lost stream's own
   * terminal event does not, since the run is still executing elsewhere.
   */
  successorRunIds: Map<string, string>;
  /**
   * Runs that another runtime registered on the thread while this one had a run
   * active there, mapped to that run. When one of them ends after the local run
   * parked on a tool suspension, the thread has moved on without the parked run.
   */
  supersedingRunIds: Map<string, string>;
  unsubscribe: () => void;
};

type PreparedThreadRun = {
  threadKey?: string;
  /** Logs for the run before it registers, such as a failed publish of its abort. */
  agent?: Pick<Agent<any, any, any, any>, '__getLogger'>;
  abortController: AbortController;
  cleanup: () => void;
  cleanupAbortedRun?: () => Promise<boolean>;
  output?: WeakRef<{ status: string }>;
  finalizerToken?: object;
  /** The model is done, but the output processors, which also save the reply, are not. */
  isSavingReply?: boolean;
};

/** The runs whose output processors the current code was called by. */
const savingRuns = new AsyncLocalStorage<PreparedThreadRun[]>();

type PendingIdleSignal<OUTPUT = unknown> = {
  agent: Agent<any, any, any, any>;
  signal: CreatedAgentSignal;
  runId: string;
  resourceId: string;
  threadId: string;
  streamOptions?: AgentExecutionOptions<OUTPUT>;
  queueOwnerId?: string;
  cancelled?: boolean;
  /** Queued with `queueSignal`: it waits for the thread to be idle, so a run in flight elsewhere must not take it. */
  queued?: boolean;
  /** Its sender chose the id, so storage can know it already. An id made here is always new. */
  mayBeRetry?: boolean;
};

type PendingContinuation<OUTPUT = unknown> = {
  agent: Agent<any, any, any, any>;
  messages: MessageListInput;
  runId: string;
  resourceId: string;
  threadId: string;
  streamOptions?: AgentExecutionOptions<OUTPUT>;
};

type ClaimedThreadOwnerStreamOptions =
  | AgentExecutionOptions<any>
  | (() => AgentExecutionOptions<any> | Promise<AgentExecutionOptions<any>>);

type ClaimedThreadOwner<OUTPUT = unknown> = {
  agent: Agent<any, any, any, any>;
  resourceId: string;
  threadId: string;
  streamOptions?: ClaimedThreadOwnerStreamOptions;
  peer?: AdvertisedThreadPeer;
  unsubscribe: () => void;
};

type AdvertisedThreadPeer = AgentThreadPeerInfo & {
  sourceId: string;
  unsubscribe: () => void;
};

type ThreadEventListenerRegistration = SubscribeAgentThreadEventsOptions & {
  agent: Agent<any, any, any, any>;
  listener: AgentThreadEventListener;
  lastCount: number;
};

/**
 * What a claimed owner remembers about an idle signal once it has acted on it.
 * A redelivery must not act on the signal again, but it may still have to
 * deliver the caller's reply if the first attempt never reached the backend.
 */
type HandledIdleSignal = {
  /** Where the caller is waiting for its reply. */
  replyTopic: string;
  /** The acceptance reply, kept so a repeat can re-send it verbatim. */
  reply?: AgentThreadIdleSignalAcceptanceEvent;
  /** Whether that reply reached the backend. Set once its publish resolves. */
  replyPublished: boolean;
};

/**
 * A claimed owner's record of a logical cross-agent message it has already
 * accepted. `HandledIdleSignal` remembers the transport request id, but a sender
 * whose acknowledgement never landed retries the *same* logical message with a
 * fresh request id, so accepting has to be remembered against the message's own
 * identity instead. Starting the wake is not idempotent — it re-runs the turn's
 * tools — so the retry must resolve to whatever the first attempt reached.
 */
type AcceptedIdleMessage = {
  /** The run that accepted the logical message, whether queued or started. */
  runId: string;
  /**
   * Set once the accepted message can no longer run (for example it was
   * cancelled while queued), so a retry is told the original outcome instead of
   * waiting on a run that will never start.
   */
  terminalReason?: string;
  /** The thread was blocked by run `runId`, so a waiting duplicate is told the same. */
  blocked?: true;
  /**
   * Set while the first delivery attempt is still resolving its admission — the
   * owner's stream options, the thread control subscription, the execution lease.
   * A duplicate arriving in that window waits on this promise for the real
   * outcome; answering it from the provisional reservation would report a
   * delivery for a wake the first attempt may yet reject.
   */
  admission?: Promise<AcceptedIdleMessage>;
};

type RunPreparation = { action: 'deliver' | 'blocked'; runId: string };

type ThreadAdmissionOutcome = {
  /** `released`: the thread was free, yet no run starts from the reservation. What joined it is sent again. */
  action: 'local' | 'remote' | 'blocked' | 'released';
  runId: string;
};

type DrainingSignal = StoredStartInput & {
  signal: CreatedAgentSignal;
  cancelled: boolean;
  handedOff: boolean;
  runId?: string;
  store?: ThreadSignalsStore;
  /** The follow-up only takes the stored row once it gets the thread. Until then the row can still be cancelled. */
  takesRowOnEntry?: boolean;
  /** The turn of a queued message started with a signed-in user. */
  hasSender?: boolean;
};

type SignalToSave = { signal: CreatedAgentSignal; resourceId: string; threadId: string; memory: CallMemory };
/** A run as a subscriber reads it. It has no `hold`: the run can be another server's, which holds the thread there. */
type SubscribedRun = Omit<AgentThreadRunRecord<any>, 'hold'>;

type IdleSignal = SignalToSave & { agent: Agent<any, any, any, any>; pickHold: () => PickedThreadHold };

type PendingThreadAdmission = {
  runId: string;
  /** The agent whose run holds the reservation. */
  agentId: string;
  outcome: Promise<ThreadAdmissionOutcome>;
  /** The start may wait for storage or a memory function, so followers are shown what joins it at once. */
  mayUseStorage?: boolean;
};

/** The finished run an end-of-run check starts the thread's next turn from. */
type EndedThreadRun = Pick<
  AgentThreadRunRecord<any>,
  'agent' | 'streamOptions' | 'runId' | 'resourceId' | 'threadId' | 'signalsStore' | 'resolveSignalsStore' | 'hold'
> &
  Partial<Pick<AgentThreadRunRecord<any>, 'leaseOwner'>> & {
    /** The run id its end-of-run check goes by, when a follow-up took over the lease meanwhile. */
    checkId?: string;
    /** No run ended: only messages with a turn of their own may start, since others continue as the ended run. */
    startsQueuedTurnsOnly?: boolean;
  };

/** A run's store, or a resolution of it that settles in a write of the thread's stored signals. */
type SignalsStoreRef = ThreadSignalsStore | Promise<ThreadSignalsStore | undefined>;

/** A claimed-owner message queued for a run in flight, tracked so cancelling it ends the logical message. */
type ClaimedQueuedMessage = {
  identity?: string;
  /** The run the logical message was settled on, once it is. */
  runId?: string;
  cancelled?: boolean;
};

const CANCELLED_BEFORE_RUN = 'The accepted message was cancelled before it ran';

/** An idle message forwarded to the run holding the thread lease, kept until that run admits it. */
type ForwardedIdleSignal = {
  pendingIdle: PendingIdleSignal<any>;
  /** The run it was forwarded to, as the owner resolves the address (see `forwardedSignalRunId`). */
  runId: string;
  /** The last lease check found the lease no longer naming `runId`. */
  leaseGone?: boolean;
};

type AgentThreadRuntimeState = {
  threadRunsById: Map<string, AgentThreadRunRecord<any>>;
  threadRunsByStreamId: Map<string, AgentThreadRunRecord<any>>;
  threadKeysByRunId: Map<string, string>;
  remoteThreadKeysByRunId: Map<string, string>;
  remoteAgentIdsByRunId: Map<string, string>;
  unobservedRemoteRunIds: Set<string>;
  /** The run holding each thread. A signal that run already has is not given to it again. */
  activeThreadRunIds: ActiveThreadRuns;
  activeThreadStreamIds: Map<string, string>;
  streamSeqByRunId: Map<string, number>;
  approvalSuspendedRunIds: Set<string>;
  suspendedRunIds: Set<string>;
  suspensionMetadataByRunId: Map<string, Map<string | undefined, AgentThreadRunSuspension>>;
  signalQueues: ActiveRunSignalQueues;
  // Signal IDs this runtime queued locally before publishing them, mapped to the owner run they were
  // later forwarded to (if any). Replays of these are echoes, except one addressed to that forwarded owner.
  locallyQueuedSignalIdsByThread: Map<string, Map<string, string | undefined>>;
  // Signal IDs this runtime took from its queues as a turn's input. A copy of one forwarded back from another
  // process is never admitted again, so one message starts at most one turn here. (#30190)
  startedSignalIdsByThread: Map<string, Set<string>>;
  pendingSignalListenersByRunId: Map<string, Set<PendingSignalListener>>;
  /**
   * Threads whose queued signals belong to a run whose execution here lost it
   * before the run's next execution registered, keyed by thread key to that
   * execution's record. The next registration takes the queues: one in this
   * process adopts them, one of the same run elsewhere gets them re-published.
   */
  lostRunsByThread: Map<string, AgentThreadRunRecord<any>>;
  pendingIdleSignalsByThread: Map<string, PendingIdleSignal<any>[]>;
  /**
   * Per thread key and signal id, the messages queued here that wait in storage. Storage decides whether a message
   * still waits. This only counts them for listeners and keeps their live options, for a turn that starts here.
   */
  storedQueuedTurns: Map<string, Map<string, PendingIdleSignal<any>>>;
  /**
   * Idle messages this runtime forwarded to another process's lease-owning run, keyed by thread key and then
   * signal ID. A forward can reach the owner after its run has finished locally, and the owner then drops it, so
   * each copy is kept until the owner admits it on that run (`user-message-admitted`, or the pending presentation
   * from owners that predate it) and is queued
   * again here if the run ends first, or if the lease stops naming that run (see `forwardedIdleLeaseChecks`).
   */
  forwardedIdleSignalsByThread: Map<string, Map<string, ForwardedIdleSignal>>;
  /** Per thread key, the timer that checks the lease while `forwardedIdleSignalsByThread` holds messages for it. */
  forwardedIdleLeaseChecks: Map<string, ReturnType<typeof setInterval>>;
  /**
   * Runs the suspended-run TTL sweep evicted, mapped to when their lease was last
   * known to be extended. The sweep keeps their lease, so until it lapses an idle
   * send loses the lease to a run that no longer exists here.
   */
  sweptLeasedRunIds: Map<string, number>;
  /** Lease renewals still awaiting a result, by runId. */
  pendingLeaseRenewals: Map<string, number>;
  /** A dequeued idle message retains its cancellation identity until execution begins. */
  drainingIdleSignalsByThread: Map<string, PendingIdleSignal<any>>;
  /**
   * Threads whose storage-backed run ended here within one lease TTL, so the thread's control events stay subscribed:
   * the run's worker can still hold its lease, and a sender in another process forwards to it.
   */
  recentlyEndedStoredRunTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** A follow-up of a storage-backed run also names its run id and the store its leftovers were read from. */
  drainingPendingSignalsByThread: Map<string, DrainingSignal>;
  pendingContinuationsByThread: Map<string, PendingContinuation<any>[]>;
  claimedThreadOwnerDiscoveries: Map<string, Promise<string | undefined>>;
  /** Idle-start reservations whose execution lease has not resolved yet. */
  pendingThreadAdmissions: Map<string, PendingThreadAdmission>;
  storedSignals: StoredRunSignals<EndedThreadRun>;
  /** Call scopes of runs this process reserved through an idle start, until their record registers. */
  reservedRunScopes: Map<string, string[] | undefined>;
  /**
   * Idle signals this process has already acted on, keyed by request id, with the
   * reply it sent. Backends deliver at least once, so a redelivery of a signal
   * that already started or joined a run must not queue it again or start a
   * second run — the wake path is not idempotent — but it may still have to
   * re-send a reply that never reached the caller.
   */
  handledIdleSignals: ReturnType<typeof createRecentRequests<HandledIdleSignal>>;
  /**
   * Logical cross-agent messages this process has already accepted, keyed by
   * target agent, thread, source peer and message id — the identity a sender
   * preserves when it retries a message whose acknowledgement never landed.
   */
  acceptedIdleMessagesByIdentity: ReturnType<typeof createRecentRequests<AcceptedIdleMessage>>;
  /** The result a signal waits for while its run is prepared, by run ID. Rejects when the run cannot be started. */
  runPreparations: Map<string, Promise<RunPreparation>>;
  /**
   * Claimed-owner messages queued for a run in flight, keyed by {@link claimedQueuedMessageKey}: the thread and the
   * signal id, since callers may choose signal ids and two threads can queue the same one.
   */
  claimedQueuedMessages: ReturnType<typeof createRecentRequests<ClaimedQueuedMessage>>;
  /**
   * Streams this process registered on a thread. A retained backend replays a registration to every later
   * subscription, including one opened after the run ended here and its record was dropped, and the ending process
   * of a produced run may not have published the run's end yet. Such a replay names a run nothing consumes: it is
   * still shown, but never becomes the thread's active run again. A stream is listed again when its run ends here, so
   * newer registrations can't push it out before then. The suspended-run sweep drops a record without ending its run,
   * so it removes the stream from this set.
   */
  registeredStreamIds: ReturnType<typeof createRecentRequests<true>>;
  claimedThreadOwners: Map<string, ClaimedThreadOwner<any>>;
  advertisedThreadPeers: Map<string, AdvertisedThreadPeer>;
  watchedThreadStreamIds: Set<string>;
  preparedRunsById: Map<string, PreparedThreadRun>;
  resumeTailsByRunId: Map<string, Promise<void>>;
  abortedRunIds: Set<string>;
  /**
   * Durable runs that start in this process and may not have the thread yet. `hold` is set once they ask for it, and
   * `waitsFor` while they wait for a run. A thread abort is not for them while another run is the thread's reply.
   */
  enteringRuns: Map<string, { hold?: ThreadHold; waitsFor?: string }>;
  resumeFencedRunIds: Set<string>;
  startingQueuedRunIds: Set<string>;
  /** Run ids an idle `persist` signal holds while its storage write is pending. */
  persistingIdleRunIds: Set<string>;
  /**
   * Active lease-renewal timers keyed by runId. Set when the owner
   * process wins the cross-process lease, cleared on release. Stored
   * here (not on a Map<key,timer>) so a run's renewal timer survives even
   * if `activeThreadRunIds` is rotated by a follow-up signal.
   */
  leaseRenewalTimers: Map<string, ReturnType<typeof setInterval>>;
  leaseOwners: Map<string, string>;
  /**
   * Per-run local lease deadline: one TTL after the last acquire or renewal
   * this process sent and had confirmed. When it fires, the run can no longer
   * prove it still holds the lease, so it is aborted.
   */
  leaseDeadlines: Map<string, { timer: ReturnType<typeof setTimeout>; confirmedSentAt: number }>;
  leaseFences: Map<string, () => Promise<void>>;
  /** A run's in-flight attempt to take back a lease that lapsed, so the renewal, deadline and fence share one. */
  leaseRetakes: Map<string, Promise<boolean>>;
  /**
   * Resumes of a parked run moving its lease in this process, by run id. A hand-back that lands late restarts the
   * parked renewal only while none is in flight, since such a resume stopped that renewal on purpose.
   */
  parkedLeaseMoves: Map<string, number>;
  /** Runs this runtime stopped because another run holds their thread lease, until their abort is broadcast. */
  leaseLostRunIds: Set<string>;
  /**
   * Streams of runs a shutting-down Mastra is handing back, by stream id. `ending` while an aborted run gets a
   * moment to stop: its parts still go out, but its own end publishes nothing and keeps its lease. `ended` once
   * shutdown published its terminal event and released its lease: nothing more goes out for it.
   */
  shutdownStreams: Map<string, 'ending' | 'ended'>;
  /**
   * Streams registered with `discardIfUnregistered` whose `run-registered` publish failed. Followers never learned of
   * them, so their parts stay off the thread, and their end is announced as `run-discarded`: a `run-completed` would
   * end the run for followers, although a resume whose registration failed leaves the run parked.
   */
  unregisteredStreamIds: Set<string>;
  threadEventListeners: Set<ThreadEventListenerRegistration>;
  threadControlSubscriptions: Map<string, ThreadControlSubscription>;
  /**
   * Thread subscribers reading a run's stream, by run id, with the stream each
   * reads. A parked run that continues across its suspension keeps its stream
   * open; once the thread moves on without it, its readers stop and read the
   * runs queued behind it.
   */
  runStreamReaders: Map<string, Set<{ streamId: string; stop: () => void }>>;
  /**
   * Parked records the thread moved on without: swept, taken over, released or
   * aborted. A subscriber that queued one before reading it skips it instead of
   * waiting on its open stream, and ends an aborted one with an abort.
   */
  displacedRecords: WeakMap<SubscribedRun, 'moved-on' | 'aborted'>;
};

export type AgentThreadState = 'active' | 'idle';

export type ActiveThreadRun = { runId: string; resourceId?: string; threadId: string };

type AgentThreadRunContinuationMode = 'across-suspension';

export interface ThreadRelease {
  /** Gives the thread back, if the run did not do so as it ended. */
  release(): Promise<void>;
  /** Resolves once storage has the thread back, or once the run parked. */
  released: Promise<void>;
  readonly isReleased: boolean;
  /** Called before a server that shuts down stops the run: once it ended, storage refuses what it still writes. */
  prepareShutdown(): void;
  /** The same for a run that did not end in time. The next run can have the thread at once. */
  abandon(): Promise<void>;
}

/** The durable execution claim producing a run, when the run is fenced. */
type AgentThreadRunClaim = {
  /**
   * Whether the execution producing the run lost its claim to another
   * execution. That execution holds the run's thread lease under the same
   * runId, so a run that ends after losing its claim leaves the lease alone
   * and leaves the follow-ups queued for it to the run's next execution.
   */
  ownershipLost?: () => boolean;
  /**
   * The object a durable run's steps mark themselves running under (its registry entry). A run that loses its
   * thread lease lets those steps finish before it stops; a run this runtime prepared uses its own abort signal.
   */
  stepOwner?: () => object | undefined;
  /**
   * Where the run keeps the signals sent to it, as decided when it was
   * prepared and carried in its workflow input. Absent for a run that keeps
   * them in this runtime's queues.
   */
  signalsStore?: ThreadSignalsStore;
  /**
   * For a run that keeps its signals in storage whose store could not be
   * resolved when it registered: resolves it again. A send, cancel or check
   * of the thread for the run calls it until it resolves.
   */
  resolveSignalsStore?: () => Promise<ThreadSignalsStore | undefined> | undefined;
  /** The run's producers write the new stream to the thread; see {@link AgentThreadRunRecord.produced}. */
  produced?: boolean;
  /** Set for a run that takes no thread lease. */
  hold?: ThreadHold;
  /** Set for a run that gives its thread back in storage itself. */
  threadRelease?: ThreadRelease;
  /**
   * The new stream carries on a run that already ran, in a process that may never have held it: local subscribers get
   * a synthetic `start` for it, as for a later stream of a run this process registered before.
   */
  resumes?: boolean;
};

export type AgentThreadStrictRegistrationOptions = AgentThreadRunClaim & {
  strict: true;
  continuation?: AgentThreadRunContinuationMode;
  /**
   * Revalidates ownership held outside this runtime (for example, a durable
   * recovery lease). A validation failure rolls back local registration but
   * deliberately leaves the same-run thread lease intact for the new owner.
   */
  validate?: () => void | Promise<void>;
  /**
   * Claim generation of the durable execution producing this run. A recovering
   * process strictly re-registers the run under a later generation, and
   * subscribers stop following the run's streams under earlier generations.
   */
  generation?: number;
};

type AgentThreadStreamRegistrationOptions = AgentThreadRunClaim & {
  strict?: false;
  continuation?: AgentThreadRunContinuationMode;
  /**
   * Claim generation of the durable execution producing this run. Stamped on
   * the stream; unlike a strict registration's, it supersedes nothing — a
   * resume claims a later generation but follows a cleanly suspended half.
   */
  generation?: number;
  /**
   * When the `run-registered` publish fails, keep the stream off the thread: none of its parts go out, and its end is
   * announced as `run-discarded`. Only for a caller that runs nothing without the registration, such as a durable
   * resume, whose run stays parked: any other run executes anyway, and followers show it from its first part.
   */
  discardIfUnregistered?: boolean;
};

/** What a non-strict registration resolves with once its `run-registered` event is published. */
export type AgentThreadRunRegistered = {
  /** The thread stream this registration opened, which a durable execution records on its claim. */
  streamId: string;
  /** The thread the stream is on, as the registration resolved it, so the claim names the same one. */
  threadId: string;
  resourceId?: string;
};

export type AgentThreadRunRegistration = AgentThreadRunRegistered & {
  /**
   * Remove this exact registration. Callers that lost an external ownership
   * claim can preserve the same-run thread lease for its successor.
   */
  rollback(options?: { releaseLease?: boolean }): Promise<void>;
};

/** The thread a produced stream is written to, as its claim names it. */
export type ProducedThreadTarget = { threadId: string; resourceId?: string };

/** One part a producing process writes to a produced stream. */
export type ProducedThreadPart = {
  runId: string;
  streamId: string;
  /** The part as the run stream carries it; it is sanitized for the thread on publish. */
  part: unknown;
  /** `exec:<executionId>` of the execution that produced it, never a runtime's own source id. */
  sourceId: string;
  generation?: number;
  /** When the part was produced (ms epoch); defaults to the stamp the chunk carries. */
  producedAt?: number;
};

/** A registered stream of a run, as one subscription knows it. */
type RunHalfRegistration = {
  streamSeq: number;
  /** A registration that can still be discarded. It answers nothing until its stream shows it ran. */
  tentative?: boolean;
  sourceId?: string;
  generation?: number;
  order: number;
  /** The sequence is a follower's placeholder until the stream's registration supplies the real one. */
  provisional?: boolean;
};

type SerializableAgentSignal = AgentSignal & Pick<CreatedAgentSignal, 'id' | 'createdAt'>;

type AgentThreadStreamRuntimeEvent =
  | {
      type: 'run-registered';
      runId: string;
      streamId: string;
      streamSeq: number;
      sourceId?: string;
      agentId?: string;
      generation?: number;
      /** See {@link AgentThreadRunRecord.supersedes}. */
      supersedes?: boolean;
      /** The run keeps the signals sent to it in storage. Absent when it does not, or from a release that never says. */
      signalsStored?: boolean;
      /** The stream's producers write it to the thread (see {@link AgentThreadRunRecord.produced}). Absent: relayed. */
      mode?: 'produced';
      /** The registration can still be discarded: the stream answers the run's suspension only once it runs. */
      discardable?: boolean;
    }
  | {
      type: 'stream-part';
      runId: string;
      streamId: string;
      part: unknown;
      sourceId: string;
      generation?: number;
      /** Epoch ms the part was produced; publishing can lag behind it. */
      producedAt?: number;
      /** Kept by save-time trims; removed only when the whole run is trimmed. */
      pinned?: boolean;
    }
  | {
      type: 'run-completed';
      runId: string;
      streamId?: string;
      persisted?: boolean;
      /**
       * The run's final status; `success` means storage holds all of it and nothing is left to act on. A shutdown
       * hand-back of a durable run sends `interrupted`, which isn't final: recovery can continue the run.
       */
      status?: string;
      /** Remains non-authoritative even if retention evicts the recovery registration. */
      superseded?: boolean;
      /**
       * The sanitized error part a failed run ended with. It outlives the run's unsaved output, which is trimmed soon
       * after the run ends, so a subscriber that reopens later still learns why the run failed.
       */
      failure?: unknown;
    }
  | { type: 'run-suspended'; runId: string; streamId?: string }
  /**
   * A process holding queued work behind run `runId`, which it doesn't execute, asks the run's holder to let go of the
   * thread if the run counts as ended for queued work: parked with auto-resume on. (#30190, #32093)
   */
  | { type: 'queued-input-waiting'; runId: string; sourceId: string }
  /** The holder of run `runId`, parked with auto-resume on, let go of the thread for queued work. (#30190, #32093) */
  | { type: 'parked-run-released'; runId: string; streamId: string; sourceId: string }
  | { type: 'run-discarded'; runId: string; streamId: string }
  // Without a streamId the sender found the run through the thread lease, not a stream it watches.
  | { type: 'run-abort-requested'; runId: string; streamId?: string; clearPendingSignals?: boolean }
  | { type: 'signals-cancelled'; signalIds: string[] }
  // runId is the run whose trim removes the entry; a cancellation has no owning run.
  | { type: 'user-message-presentation'; runId?: string; chunk: UserMessagePendingChunk | UserMessageCancelledChunk }
  | { type: 'user-message-delivered'; signalId: string }
  // The owner admitted a forwarded message on admittedRunId. Unlike the presentation, it carries no runId of its own, so
  // the run's trim keeps it for a forwarder that reads the thread after that run ended.
  | { type: 'user-message-admitted'; signalId: string; admittedRunId: string }
  | { type: 'run-aborted'; runId: string; streamId?: string; superseded?: boolean }
  | { type: 'run-failed'; runId: string; streamId?: string; error: string }
  | {
      type: 'signal-enqueued';
      runId: string;
      signal: SerializableAgentSignal;
      sourceId: string;
      preRun?: boolean;
      /** The sender holds the message until the run admits it, and queues it again if the run ends first. (#30190) */
      senderKeepsCopy?: boolean;
      /** The sender stored the signal for the run itself, so the run's holder must not store it again. */
      stored?: boolean;
      /**
       * Queued input (`queueSignal`, `queueMessage`): the run's holder queues it for after that run instead of
       * joining it. Absent from senders before this field, whose forwards join the run as before.
       */
      queued?: boolean;
      /** What the turn of queued input runs with. Absent from senders before this field. */
      turn?: QueuedTurn;
    }
  | {
      type: 'idle-signal-enqueued';
      runId: string;
      signal: SerializableAgentSignal;
      sourceId: string;
      requestId: string;
      replyTopic: string;
      targetSourceId: string;
      /**
       * Caller's absolute deadline. Optional only on the wire: current senders
       * always set it, but during a rolling deploy an older process publishes
       * `timeoutMs` instead. The receiving handler normalizes.
       */
      expiresAt?: number;
      /** Legacy relative window from pre-`expiresAt` senders. */
      timeoutMs?: number;
      /**
       * The sender asks for this to join a run in flight at the owner. Absent (queued input, and every
       * sender from before this field) keeps it waiting until the thread is idle.
       */
      joinActiveRun?: boolean;
      /**
       * The same signal with the sender's `ifActive` attributes, for an owner that hands it to a run in flight. The
       * sender can't see that run, so `signal` carries its `ifIdle` attributes.
       */
      joinSignal?: SerializableAgentSignal;
      /**
       * JSON-safe snapshot of the caller's request context (see `snapshotRequestContextEntries`), so the owner's
       * run resolves request-scoped model, instructions and memory as the caller's would. Absent from senders
       * before this field, and when the caller passed no context.
       */
      requestContextEntries?: Record<string, unknown>;
      /**
       * The caller pinned the signal to this run. An owner whose thread runs a different run discards it instead of
       * joining that run. Absent for unpinned sends and senders from before this field.
       */
      pinnedRunId?: string;
    };

type AgentThreadIdleSignalAcceptanceEvent =
  | { type: 'idle-signal-accepted'; requestId: string; runId: string; sourceId: string }
  | {
      type: 'idle-signal-rejected';
      requestId: string;
      runId: string;
      sourceId: string;
      error: string;
      blocked?: true;
    }
  | { type: 'idle-signal-discarded'; requestId: string; runId: string; sourceId: string };

type AgentThreadOwnerDiscoveryEvent =
  | {
      type: 'thread-owner-request';
      key: string;
      requestId: string;
      replyTopic: string;
      sourceId: string;
      /** Caller's absolute deadline; optional on the wire (legacy senders omit it). */
      expiresAt?: number;
      /**
       * Set when the requester wants to own the thread itself (as opposed to
       * looking the owner up for signal delivery). Owners may yield to it.
       */
      intent?: 'claim';
      /** Lease owner the request is addressed to. Older senders omit it. */
      targetSourceId?: string;
    }
  | { type: 'thread-owner-response'; key: string; requestId: string; sourceId: string };

type AgentThreadPeerDiscoveryEvent =
  // expiresAt is optional on the wire: legacy senders omit it.
  | { type: 'thread-peer-request'; requestId: string; replyTopic: string; sourceId: string; expiresAt?: number }
  | { type: 'thread-peer-response'; requestId: string; peer: AgentThreadPeerInfo; sourceId: string };

/** Settles with `promise`, or rejects with the abort reason as soon as `signal` aborts. */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function toPublicThreadPeer(peer: AdvertisedThreadPeer): Omit<AdvertisedThreadPeer, 'unsubscribe'> {
  const { unsubscribe: _unsubscribe, ...publicPeer } = peer;
  return publicPeer;
}

function createThreadPeerId(agentId: string, resourceId: string, threadId: string): string {
  return [agentId, resourceId, threadId].map(part => encodeURIComponent(part)).join(':');
}

const MAX_LOCALLY_QUEUED_SIGNAL_IDS_PER_THREAD = 1000;
// Resume fences outlive their stream segment until the suspended snapshot is gone, so cap them.
const MAX_RESUME_FENCED_RUN_IDS = 1000;

function createRuntimeState(): AgentThreadRuntimeState {
  return {
    threadRunsById: new Map(),
    threadRunsByStreamId: new Map(),
    threadKeysByRunId: new Map(),
    remoteThreadKeysByRunId: new Map(),
    remoteAgentIdsByRunId: new Map(),
    unobservedRemoteRunIds: new Set(),
    activeThreadRunIds: new ActiveThreadRuns(),
    activeThreadStreamIds: new Map(),
    streamSeqByRunId: new Map(),
    approvalSuspendedRunIds: new Set(),
    suspendedRunIds: new Set(),
    suspensionMetadataByRunId: new Map(),
    signalQueues: createActiveRunSignalQueues(),
    locallyQueuedSignalIdsByThread: new Map(),
    startedSignalIdsByThread: new Map(),
    pendingSignalListenersByRunId: new Map(),
    lostRunsByThread: new Map(),
    pendingIdleSignalsByThread: new Map(),
    storedQueuedTurns: new Map(),
    forwardedIdleSignalsByThread: new Map(),
    forwardedIdleLeaseChecks: new Map(),
    sweptLeasedRunIds: new Map(),
    pendingLeaseRenewals: new Map(),
    drainingIdleSignalsByThread: new Map(),
    recentlyEndedStoredRunTimers: new Map(),
    drainingPendingSignalsByThread: new Map(),
    pendingContinuationsByThread: new Map(),
    claimedThreadOwnerDiscoveries: new Map(),
    pendingThreadAdmissions: new Map(),
    storedSignals: createStoredRunSignals<EndedThreadRun>(),
    reservedRunScopes: new Map(),
    handledIdleSignals: createRecentRequests<HandledIdleSignal>(),
    acceptedIdleMessagesByIdentity: createRecentRequests<AcceptedIdleMessage>(),
    runPreparations: new Map(),
    claimedQueuedMessages: createRecentRequests<ClaimedQueuedMessage>(),
    registeredStreamIds: createRecentRequests<true>(),
    claimedThreadOwners: new Map(),
    advertisedThreadPeers: new Map(),
    watchedThreadStreamIds: new Set(),
    preparedRunsById: new Map(),
    resumeTailsByRunId: new Map(),
    abortedRunIds: new Set(),
    enteringRuns: new Map(),
    resumeFencedRunIds: new Set(),
    startingQueuedRunIds: new Set(),
    persistingIdleRunIds: new Set(),
    leaseRenewalTimers: new Map(),
    leaseOwners: new Map(),
    leaseDeadlines: new Map(),
    leaseFences: new Map(),
    leaseRetakes: new Map(),
    parkedLeaseMoves: new Map(),
    leaseLostRunIds: new Set(),
    shutdownStreams: new Map(),
    unregisteredStreamIds: new Set(),
    threadEventListeners: new Set(),
    threadControlSubscriptions: new Map(),
    runStreamReaders: new Map(),
    displacedRecords: new WeakMap(),
  };
}

export class AgentThreadStreamRuntime {
  #id?: string;
  #statesByPubSub = new WeakMap<PubSub, AgentThreadRuntimeState>();
  #preparedRunsByAbortSignal = new WeakMap<AbortSignal, PreparedThreadRun>();
  #stalledLeaseReads = new WeakMap<LeaseProvider, Map<string, number>>();
  /** Thread lease releases still in flight, by thread key. */
  #pendingLeaseReleases = new WeakMap<LeaseProvider, Map<string, Promise<unknown>>>();
  /** Per run, the resolution of its signals store in flight (see `#signalsStoreOf`). */
  #storeResolutions = new WeakMap<object, Promise<ThreadSignalsStore | undefined>>();
  /**
   * Parked storage-backed runs letting go of their thread for queued input, one release at a time per run. `again`
   * records a trigger that arrived meanwhile, which checks the run again unless the release let go of the thread.
   */
  #releasingParkedStoredRuns = new WeakMap<AgentThreadRunRecord<any>, { again: boolean }>();
  // Some runtimes, such as Cloudflare Workers with a compatibility date before 2025-05-05, do not provide
  // FinalizationRegistry. There, an abandoned output that is never consumed keeps its prepared run until the
  // run finishes, is aborted, or the runtime state is reset; every other cleanup path is unchanged.
  #threadlessRunFinalizer =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<{
          state: AgentThreadRuntimeState;
          runId: string;
          token: object;
        }>(({ state, runId, token }) => {
          if (state.preparedRunsById.get(runId)?.finalizerToken !== token) return;
          this.#cleanupPreparedRun(state, runId);
        })
      : undefined;

  #getPubSub(pubsub?: PubSub): PubSub {
    return pubsub ?? defaultAgentThreadPubSub;
  }

  /**
   * Resolve the {@link LeaseProvider} for the configured pubsub. Leasing is
   * a separate capability from event delivery: a backend only implements it
   * when it can genuinely coordinate a distributed lock (Redis via SET-NX,
   * in-memory for single-process). We feature-detect once here so all lease
   * call sites can use the resolved provider unconditionally.
   *
   * `CachingPubSub` exposes its inner's lease provider via `getLeaseProvider`
   * (caching is transparent to leasing). Otherwise we duck-type the pubsub
   * directly. Backends that cannot lease fall back to {@link NoopLeaseProvider}
   * (always-win / no-op), preserving single-process behavior.
   */
  #getLeaseProvider(pubsub?: PubSub): LeaseProvider {
    const resolved = this.#getPubSub(pubsub);
    const unwrap = (resolved as { getLeaseProvider?: () => LeaseProvider | undefined }).getLeaseProvider;
    if (typeof unwrap === 'function') {
      const inner = unwrap.call(resolved);
      return inner ?? NoopLeaseProvider;
    }
    return isLeaseProvider(resolved) ? resolved : NoopLeaseProvider;
  }

  #resolveLeaseProvider(pubsub?: PubSub): { provider: LeaseProvider; isFallback: boolean } {
    const provider = this.#getLeaseProvider(pubsub);
    return { provider, isFallback: provider === NoopLeaseProvider };
  }

  /**
   * Remembers a lease read that outlived its deadline until it settles. Reads behind it on the same backend
   * connection can't answer sooner, so waiting on each of them again would cost a full deadline per event.
   * After one lease TTL the backend is asked again, so a read that never settles can't skip it for good.
   */
  #noteStalledLeaseRead(provider: LeaseProvider, key: string, read: Promise<unknown>) {
    let stalled = this.#stalledLeaseReads.get(provider);
    if (!stalled) this.#stalledLeaseReads.set(provider, (stalled = new Map()));
    if (this.#isLeaseReadStalled(provider, key)) return;
    const since = Date.now();
    // Reads that never settle never clear their own mark; drop expired marks so they can't pile up.
    for (const [staleKey, staleSince] of stalled) {
      if (since - staleSince >= AGENT_THREAD_LEASE_TTL_MS) stalled.delete(staleKey);
    }
    stalled.set(key, since);
    const clear = () => {
      if (stalled.get(key) === since) stalled.delete(key);
    };
    void read.then(clear, clear);
  }

  #isLeaseReadStalled(provider: LeaseProvider, key: string): boolean {
    const since = this.#stalledLeaseReads.get(provider)?.get(key);
    return since !== undefined && Date.now() - since < AGENT_THREAD_LEASE_TTL_MS;
  }

  /** @internal */
  async hasLiveThreadLease(pubsub: PubSub, key: string, runId: string): Promise<boolean> {
    const { provider, isFallback } = this.#resolveLeaseProvider(pubsub);
    if (isFallback) return true;
    // Subscribers process events in order, so a read that never answers would hold every later event, and
    // initial history waits on those events. An unanswered read counts as no lease, like a failed one.
    if (this.#isLeaseReadStalled(provider, key)) return false;
    const read = provider.getLeaseOwner(key);
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    // A read that answered by the time the deadline fired still wins, even when the deadline settles the race.
    let reply: boolean | undefined;
    const answered = await Promise.race([
      read.then(
        owner => (reply = owner !== undefined && threadLeaseRunId(owner) === runId && !isRetakeLeaseOwner(owner)),
        () => (reply = false),
      ),
      new Promise<undefined>(
        resolve => (giveUp = setTimeout(() => resolve(undefined), AGENT_THREAD_LEASE_RENEW_INTERVAL_MS)),
      ),
    ]).finally(() => clearTimeout(giveUp));
    if (answered !== undefined) return answered;
    if (reply !== undefined) return reply;
    this.#noteStalledLeaseRead(provider, key, read);
    return false;
  }

  /**
   * Like hasLiveThreadLease, but also counts a lease this process holds under a temporary
   * retake token for `runId`: it waits for that retake and counts the lease only once handed
   * back to the run. A token minted anywhere else doesn't count.
   */
  async #holdsThreadLeaseThroughRetake(pubsub: PubSub, key: string, runId: string): Promise<boolean> {
    const { provider, isFallback } = this.#resolveLeaseProvider(pubsub);
    if (isFallback) return true;
    // A backend that fails or doesn't answer in time is no proof the run holds the thread.
    const owner = await this.#readLeaseOwnerInTime(provider, key).catch(() => undefined);
    const expectedOwner = this.#threadLeaseOwner(pubsub, runId);
    if (owner === expectedOwner) return true;
    if (!isHandoverLeaseOwner(owner) || forwardedSignalRunId(owner!) !== runId) return false;
    const retake = this.#getState(pubsub).leaseRetakes.get(runId);
    if (retake) return retake.catch(() => false);
    // The retake may have settled between the two reads; the owner then names the run again.
    return (await this.#readLeaseOwnerInTime(provider, key).catch(() => undefined)) === expectedOwner;
  }

  /** The lease owner of `key`, rejecting when the backend doesn't answer within one renewal interval. */
  async #readLeaseOwnerInTime(provider: LeaseProvider, key: string): Promise<string | undefined> {
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      provider.getLeaseOwner(key),
      new Promise<never>((_, reject) => {
        giveUp = setTimeout(
          () => reject(new Error('Thread lease backend did not answer')),
          AGENT_THREAD_LEASE_RENEW_INTERVAL_MS,
        );
      }),
    ]).finally(() => clearTimeout(giveUp));
  }

  /**
   * Whether `runId` still holds its thread's lease, which it renews for as
   * long as it is live in some process. `false` without a lease backend.
   * Throws when the backend can't answer.
   */
  async isRunHoldingThreadLease(
    pubsub: PubSub | undefined,
    runId: string,
    threadId: string,
    resourceId?: string,
  ): Promise<boolean> {
    const { provider, isFallback } = this.#resolveLeaseProvider(pubsub);
    if (isFallback) return false;
    const owner = await provider.getLeaseOwner(this.#threadKey(resourceId, threadId));
    return owner !== undefined && threadLeaseRunId(owner) === runId && !isRetakeLeaseOwner(owner);
  }

  /**
   * The owner `runId` holds its thread lease under. A run keeps the owner it acquired the lease with for as long as
   * it holds it: a generation learned later must not change the owner its renewals, fence and release use. Pass
   * `generation` only to name the owner a new acquisition takes.
   */
  #threadLeaseOwner(pubsub: PubSub | undefined, runId: string, generation?: number): string {
    if (!reachesOtherProcesses(this.#getPubSub(pubsub))) return threadLeaseOwner(runId);
    if (generation !== undefined) return threadLeaseOwner(runId, generation);
    const state = this.#getState(pubsub);
    return state.leaseOwners.get(runId) ?? threadLeaseOwner(runId, state.threadRunsById.get(runId)?.generation);
  }

  /** @internal Qualify a shared thread lease before dispatching this execution. */
  async claimDurableThreadLease(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId: string | undefined,
    generation: number | undefined,
    executionId?: string,
    workerFenced = false,
  ): Promise<void> {
    const key = this.#threadKey(resourceId, threadId);
    const owner = threadLeaseOwner(runId, generation, executionId);
    let lease = await this.#acquireThreadLease(pubsub, key, runId, owner);
    const previousOwner = parseThreadLeaseOwner(lease.owner);
    if (
      !lease.acquired &&
      (lease.owner === undefined ||
        (previousOwner &&
          previousOwner[0] !== runId &&
          (previousOwner[1] === 'generation' || previousOwner[1] === 'execution')))
    ) {
      // A shared evented worker can publish finish before releasing the thread. An
      // ownerless failure can mean the lease disappeared between the claim and owner lookup.
      // Retry within the same deadline, but don't wait behind a new owner.
      const blockingOwner = lease.owner;
      const deadline = Date.now() + DURABLE_THREAD_CLAIM_WAIT_MS;
      while (!lease.acquired && (lease.owner === undefined || lease.owner === blockingOwner)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(remaining, DURABLE_THREAD_CLAIM_POLL_MS)));
        lease = await this.#acquireThreadLease(pubsub, key, runId, owner);
      }
    }
    if (!lease.acquired) throw new AgentThreadLeaseConflictError(runId, lease.owner ?? 'another owner');
    if (this.#getState(pubsub).leaseRenewalTimers.has(runId)) {
      this.#stopLeaseRenewal(pubsub, runId);
      this.#startLeaseRenewal(pubsub, key, runId, owner, workerFenced);
    }
  }

  /** @internal Renew only the captured execution's thread lease; never acquire or transfer it. */
  async renewDurableThreadLease(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId?: string,
    generation?: number,
    executionId?: string,
  ): Promise<boolean> {
    return this.#getLeaseProvider(pubsub).renewLease(
      this.#threadKey(resourceId, threadId),
      threadLeaseOwner(runId, generation, executionId),
      AGENT_THREAD_LEASE_TTL_MS,
    );
  }

  /**
   * @internal Renew the captured execution's thread lease, or take it back if it lapsed and nobody else holds it.
   * Only for an execution whose run ownership was just verified: a lease that expired while Redis was unreachable
   * (e.g. restarting) otherwise fences every redelivery of the run forever. Never takes a lease another owner holds.
   */
  async reclaimDurableThreadLease(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId?: string,
    generation?: number,
    executionId?: string,
  ): Promise<boolean> {
    const { acquired } = await this.#getLeaseProvider(pubsub).acquireLease(
      this.#threadKey(resourceId, threadId),
      threadLeaseOwner(runId, generation, executionId),
      AGENT_THREAD_LEASE_TTL_MS,
    );
    return acquired;
  }

  /** @internal Missing ownership is not evidence that another run took the thread. */
  async isDurableThreadLeaseHeldByAnotherRun(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId?: string,
  ): Promise<boolean> {
    const owner = await this.#getLeaseProvider(pubsub).getLeaseOwner(this.#threadKey(resourceId, threadId));
    return owner !== undefined && threadLeaseRunId(owner) !== runId;
  }

  /** @internal Whether `error` from the thread lease backend means it is refusing every client, not just this one. */
  isThreadLeaseBackendUnavailableToAll(pubsub: PubSub, error: unknown): boolean {
    return this.#getLeaseProvider(pubsub).isUnavailableToAll?.(error) === true;
  }

  /** @internal Release only the terminal execution's thread lease, never a recovered successor's. */
  async releaseDurableThreadLease(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId?: string,
    generation?: number,
    executionId?: string,
  ): Promise<void> {
    await this.#getLeaseProvider(pubsub).releaseLease(
      this.#threadKey(resourceId, threadId),
      threadLeaseOwner(runId, generation, executionId),
    );
  }

  /** @internal Stop this process renewing an abandoned execution's thread lease, then release it. */
  async abandonDurableThreadLease(
    pubsub: PubSub,
    runId: string,
    threadId: string,
    resourceId?: string,
    generation?: number,
    executionId?: string,
  ): Promise<void> {
    const owner = threadLeaseOwner(runId, generation, executionId);
    if (this.#getState(pubsub).leaseOwners.get(runId) === owner) this.#stopLeaseRenewal(pubsub, runId);
    await this.#getLeaseProvider(pubsub).releaseLease(this.#threadKey(resourceId, threadId), owner);
  }

  async #acquireThreadLease(
    pubsub: PubSub,
    key: string,
    runId: string,
    owner: string,
  ): Promise<{ acquired: boolean; owner?: string }> {
    const provider = this.#getLeaseProvider(pubsub);
    const releasing = this.#pendingLeaseRelease(provider, key);
    if (releasing) await releasing;
    const lease = await provider.acquireLease(key, owner, AGENT_THREAD_LEASE_TTL_MS);
    if (lease.acquired || !lease.owner || threadLeaseRunId(lease.owner) !== runId || isRetakeLeaseOwner(lease.owner))
      return lease;
    const previousIdentity = parseThreadLeaseOwner(lease.owner);
    const identity = parseThreadLeaseOwner(owner);
    if (
      identity?.[1] !== 'generation' ||
      (previousIdentity !== undefined &&
        previousIdentity[1] !== 'run' &&
        (previousIdentity[1] !== 'generation' || previousIdentity[2] >= identity[2]))
    )
      return lease;
    const acquired = await provider.transferLease(key, lease.owner, owner, AGENT_THREAD_LEASE_TTL_MS);
    return { acquired, owner: acquired ? owner : lease.owner };
  }

  /**
   * The run holding the thread's lease, wherever it executes. Lets a process
   * that never saw a thread's run find it. `undefined` without a lease backend
   * or when no run holds the lease; rejects when the backend can't answer
   * within one renewal interval.
   */
  async getThreadLeaseOwnerRunId(
    pubsub: PubSub | undefined,
    options: AgentThreadIdentityOptions,
  ): Promise<string | undefined> {
    const { provider, isFallback } = this.#resolveLeaseProvider(pubsub);
    if (isFallback) return undefined;
    const owner = await this.#readLeaseOwnerInTime(provider, this.#threadKey(options.resourceId, options.threadId));
    return owner ? forwardedSignalRunId(owner) : undefined;
  }

  /** @internal How `agent`'s runs hold a thread. */
  threadHold(
    agent: Agent<any, any, any, any>,
    { threadId, resourceId }: AgentThreadIdentityOptions,
    memory: CallMemory,
    pubsub?: PubSub,
  ): PickedThreadHold {
    const key = this.#threadKey(resourceId, threadId);
    const options = {
      runtime: this,
      thread: { pubsub: this.#getPubSub(pubsub), key, threadId, resourceId },
      agent,
      memory,
    };
    // Only for tests: many pass an object with just the methods they use. Every caller in the product passes an `Agent`.
    return agent.__threadHold?.(options) ?? new LeaseThreadHold(options);
  }

  #holdWithoutStorage(agent: Agent<any, any, any, any>, key: string, pubsub: PubSub | undefined): ThreadHold {
    const thread = { pubsub: this.#getPubSub(pubsub), key, ...this.#parseThreadKey(key) };
    const options = { runtime: this, thread, agent, memory: new CallMemory(agent, undefined) };
    return agent.__threadHoldWithoutStorage?.(options) ?? new LeaseThreadHold(options);
  }

  /** Never rejects: when storage can't be asked, the caller goes on without it. The next call asks again. */
  #pickHold(
    agent: Agent<any, any, any, any>,
    key: string,
    memory: CallMemory,
    pubsub: PubSub | undefined,
  ): PickedThreadHold {
    const picked = this.threadHold(agent, this.#parseThreadKey(key), memory, pubsub);
    return picked instanceof Promise ? picked.catch(() => this.#holdWithoutStorage(agent, key, pubsub)) : picked;
  }

  #startHold(
    agent: Agent<any, any, any, any>,
    key: string,
    streamOptions: Pick<AgentExecutionOptions<any>, 'requestContext'> | undefined,
    pubsub: PubSub | undefined,
  ): PickedThreadHold {
    const memory = new CallMemory(agent, streamOptions?.requestContext ?? new RequestContext());
    return this.#pickHold(agent, key, memory, pubsub);
  }

  /** Also true while storage has not answered yet. */
  #mayUseStorage(picked: PickedThreadHold): boolean {
    return picked instanceof Promise || picked.signalsStore !== undefined;
  }

  /** In the same tick for a hold that is known, so that agents on the lease ask for it as early as ever. */
  #reserve(picked: PickedThreadHold, ...run: Parameters<ThreadHold['reserve']>): ReturnType<ThreadHold['reserve']> {
    return picked instanceof Promise ? picked.then(hold => hold.reserve(...run)) : picked.reserve(...run);
  }

  // The next methods are for `ThreadHold` only.

  /** @internal Legacy, for `LeaseThreadHold`. */
  giveBackLease({ pubsub, key }: HeldThread, runId: string, owner?: string): void {
    this.#releaseThreadLease(pubsub, key, runId, owner);
  }

  /** @internal Gives up a thread held through storage. */
  leaveStoredThread({ pubsub, key }: HeldThread, runId: string): void {
    const state = this.#getState(pubsub);

    // A plain agent's run before this one, or a start whose storage failed, can leave a lease nobody takes over.
    if (state.leaseOwners.has(runId)) this.#releaseThreadLease(pubsub, key, runId);
    else this.#releaseUnusedThreadControlSubscription(state, key);
  }

  /** @internal Stores a signal for a run of any server. `false` when that run ended or the write failed. */
  async storeSignalForRun(
    { pubsub, key, threadId, resourceId }: HeldThread,
    agent: Agent<any, any, any, any>,
    store: MemoryStorage,
    { runId, signal }: { runId: string; signal: CreatedAgentSignal },
  ): Promise<boolean> {
    if (!resourceId || !store.pendingSignalsSharedAcrossProcesses) return false;

    const signalsStore = { store, threadId, resourceId };
    try {
      return await this.#forwardSignal(this.#getState(pubsub), pubsub, key, agent, runId, signal, false, signalsStore);
    } catch {
      return false;
    }
  }

  /** @internal How a run that this process holds has its thread. */
  holdOfRun(runId: string, pubsub?: PubSub): ThreadHold | undefined {
    return this.#getState(pubsub).threadRunsById.get(runId)?.hold;
  }

  /**
   * @internal After this server cancelled a run that is parked elsewhere, and whose server may be gone: tells who follows
   * the thread, and starts what waited behind the run.
   */
  async afterParkedRunCancelled(
    run: { runId: string; threadId: string; resourceId?: string; agent: Agent<any, any, any, any>; hold: ThreadHold },
    pubsub?: PubSub,
  ): Promise<void> {
    const { runId, threadId, resourceId, agent } = run;
    const key = this.#threadKey(resourceId, threadId);
    await this.#publishTerminal(pubsub, key, { type: 'run-aborted', runId }, agent);
    this.forgetRemoteRun({ pubsub: this.#getPubSub(pubsub), key }, runId);
    await this.#startWaitingInput(this.#getState(pubsub), pubsub, key, { ...run, streamOptions: {} });
  }

  /** @internal Forgets a run of another server that left the thread. */
  forgetRemoteRun({ pubsub, key }: Pick<HeldThread, 'pubsub' | 'key'>, runId: string, streamId?: string): void {
    const state = this.#getState(pubsub);
    if (state.activeThreadRunIds.get(key) !== runId) return;
    if (streamId && state.activeThreadStreamIds.get(key) !== streamId) return;

    state.activeThreadRunIds.delete(key);
    state.activeThreadStreamIds.delete(key);
    if (state.remoteThreadKeysByRunId.get(runId) !== key) return;

    state.remoteThreadKeysByRunId.delete(runId);
    state.remoteAgentIdsByRunId.delete(runId);
    state.storedSignals.forgetRemoteRun(runId);
    state.unobservedRemoteRunIds.delete(runId);
  }

  /** @internal */
  isRunSuspended({ pubsub }: HeldThread, runId: string): boolean {
    return this.#isSuspendedRun(this.#getState(pubsub), runId);
  }

  /** @internal While `wait` lasts, a "stop" of the thread reaches `runId` instead of `waitingRunId`. */
  async whileAwaiting<T>({ pubsub }: HeldThread, waitingRunId: string, runId: string, wait: Promise<T>): Promise<T> {
    const entering = this.#getState(pubsub).enteringRuns.get(waitingRunId);
    if (!entering) return wait;

    entering.waitsFor = runId;
    return wait.finally(() => (entering.waitsFor = undefined));
  }

  /** @internal Until `start` settles, a "stop" of the thread is for `runId` only when no other run has the thread. */
  async whileEntering<T>(
    pubsub: PubSub | undefined,
    runId: string,
    start: () => Promise<T>,
    hold?: ThreadHold,
  ): Promise<T> {
    const { enteringRuns } = this.#getState(pubsub);
    const entering = enteringRuns.get(runId);
    if (entering) {
      entering.hold ??= hold;
      return start();
    }

    enteringRuns.set(runId, { hold });
    try {
      return await start();
    } finally {
      enteringRuns.delete(runId);
    }
  }

  /** @internal Wakes the runs that wait for a thread whose run failed before it registered. */
  async announceUnstartedRun({ pubsub, key }: HeldThread, runId: string): Promise<void> {
    await this.#publishAndWait(pubsub, key, { type: 'run-discarded', runId, streamId: runId });
  }

  /**
   * Ask whichever process runs `runId` on the thread to stop it, clearing the
   * thread's queued input there when requested. For a run found through the
   * thread lease: the owner clears input only while that run still holds it.
   */
  requestThreadRunAbort(
    pubsub: PubSub | undefined,
    options: AgentThreadIdentityOptions & { clearPendingSignals?: boolean },
    runId: string,
  ): Promise<void> {
    return this.#publishAndWait(this.#getPubSub(pubsub), this.#threadKey(options.resourceId, options.threadId), {
      type: 'run-abort-requested',
      runId,
      ...(options.clearPendingSignals ? { clearPendingSignals: true } : {}),
    });
  }

  /** How long a thread lease outlives the process that stopped renewing it. */
  get threadLeaseTtlMs(): number {
    return AGENT_THREAD_LEASE_TTL_MS;
  }

  /**
   * @internal Hand back the thread runs a shutting-down Mastra (`owner`) still holds on `pubsub`. Observers in other
   * processes follow each run until its terminal event and watch its thread lease meanwhile; a process that exits
   * without either leaves them waiting for the lease to lapse and then failing the run as having lost its lease,
   * and leaves the thread blocked until then.
   *
   * A run still executing here is aborted and gets up to `abortGraceMs` to stop. A run parked on a suspension is
   * announced as `run-suspended`, so it stays resumable; any other run as an unpersisted `run-completed`. Each lease
   * is released only after that event is published, so no observer finds the thread free while the run still looks
   * live there. A run that hasn't stopped within the grace, such as one whose tool call ignores the abort, keeps its
   * lease until it expires, and its remaining tool calls fail. Every lease renewal
   * of the owner's runs stops, whether or not the run still held its thread. A run `executesElsewhere` reports as
   * executed by another process is left to that process, lease included.
   */
  async shutdown(
    pubsub: PubSub | undefined,
    owner: unknown,
    {
      abortGraceMs,
      executesElsewhere = () => false,
    }: { abortGraceMs: number; executesElsewhere?: (runId: string) => boolean },
  ): Promise<void> {
    const resolved = this.#getPubSub(pubsub);
    const state = this.#statesByPubSub.get(resolved);
    if (!state) return;
    const { provider, isFallback } = this.#resolveLeaseProvider(resolved);
    const records = [...state.threadRunsById.values()].filter(
      record => record.agent.getMastraInstance?.() === owner && !state.shutdownStreams.has(record.streamId),
    );

    const handBack = async (record: AgentThreadRunRecord<any>) => {
      const { runId, streamId } = record;
      // A run another process executes gets its end from that process; for a produced run a hand-back would put a
      // second, false end on its stream. A fenced produced run counts as executing elsewhere whether this process
      // started, resumed or recovered it. An unfenced one does not: shutdown abandons the claim only this process
      // holds, the run stops, and the hand-back's interrupted end is the only end its followers get.
      if (executesElsewhere(runId)) {
        // Another process executes this run and keeps its thread lease alive; leave the thread to it.
        this.#stopLeaseRenewal(resolved, runId);
        return;
      }
      // A run is parked only once its suspension settled and no step of it still executes. A partially resumed run is
      // still parked on its sibling suspensions while its resumed segment executes, and a step raising a suspension
      // can end its segment while a sibling tool call of that step still executes: both are aborted like any executing
      // run. Neither its suspension bookkeeping nor the output a resumed segment reuses says whether it still executes.
      // A durable run's steps register under its registry entry instead; abandoning the run already aborted them.
      const preparedRun = state.preparedRunsById.get(runId);
      const controller = preparedRun?.abortController ?? record.segmentAbortController;
      const stepOwners = this.#runStepOwners(state, record);
      const executing =
        (!!preparedRun && record.lifecycle !== 'suspended') || stepOwners.some(owner => hasRunningRunStep(owner));
      const abortController = executing ? controller : undefined;
      const { usesLease } = record.hold;
      const lostLease = usesLease && !state.leaseRenewalTimers.has(runId);
      if (lostLease || record.registeredElsewhere || record.lateRetakeHandoff) {
        // Another execution has the thread; it ends the run and releases the thread.
        abortController?.abort();
        this.#stopLeaseRenewal(resolved, runId);
        return;
      }
      const key = state.threadKeysByRunId.get(runId) ?? this.#threadKey(record.resourceId, record.threadId);
      const leaseOwner = state.leaseOwners.get(runId) ?? record.leaseOwner ?? this.#threadLeaseOwner(resolved, runId);
      // From here the run's own end neither publishes nor gives up its lease: shutdown does both below.
      state.shutdownStreams.set(streamId, 'ending');
      record.threadRelease?.prepareShutdown();
      abortController?.abort();
      // Ask the lease backend rather than the record: a durable run this Mastra just abandoned counts as having lost
      // its execution, yet still holds its thread here until released. The read runs while the run winds down and
      // shares its grace, so a slow backend can neither keep the run executing nor outlast shutdown; a backend that
      // doesn't answer in time leaves the lease to expire. The run has stopped once its output finished and no step
      // of it, such as a tool call ignoring the abort, still executes.
      const [holdsLease, stopped] = await Promise.all([
        isFallback ||
          !usesLease ||
          this.withinGrace(
            this.#readLeaseOwnerInTime(provider, key).then(
              current => current === leaseOwner,
              () => false,
            ),
            abortGraceMs,
            false,
          ),
        executing
          ? this.withinGrace(
              Promise.allSettled([
                preparedRun && (record.currentSegmentOutput ?? record.output)._waitUntilFinished(),
                preparedRun && record.broadcastFinished,
                ...stepOwners.map(owner => new Promise<void>(resolve => whenRunStepsSettle(owner, resolve))),
              ]).then(() => true),
              abortGraceMs,
              false,
            )
          : true,
      ]);
      state.shutdownStreams.set(streamId, 'ended');
      // Before the end is published: waiting servers ask for the thread then.
      await record.threadRelease?.abandon();
      const event: AgentThreadStreamRuntimeEvent = this.#isParkedRun(state, runId)
        ? { type: 'run-suspended', runId, streamId }
        : hasDurableExecution(record.agent)
          ? // Not final: durable recovery can continue the run under the same runId. Older subscribers read it as failed.
            { type: 'run-completed', runId, streamId, persisted: false, status: 'interrupted' }
          : // Nothing recovers a regular agent's run, so the hand-back ends it.
            { type: 'run-completed', runId, streamId, persisted: false };
      // Release even if the publish failed: holding the lease past this process only delays every observer by a TTL.
      await this.#publishTerminal(resolved, key, event, record.agent);
      this.#stopLeaseRenewal(resolved, runId);
      if (!stopped) {
        // The run's output didn't finish after the abort, so it may still call tools or write: fail its remaining
        // tool calls and leave the lease to expire instead of handing the thread over now.
        const handedBack = async () => {
          throw new AgentThreadLeaseLostError(runId);
        };
        state.leaseFences.set(runId, handedBack);
        setRunLeaseFence(runId, handedBack);
        return;
      }
      if (usesLease && holdsLease) await provider.releaseLease(key, leaseOwner).catch(() => {});
    };

    await Promise.all(records.map(handBack));
  }

  /** `promise`'s value, or `fallback` once `ms` pass first. */
  async withinGrace<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  #getSourceId(): string {
    this.#id ??= globalThis.crypto.randomUUID();
    return this.#id;
  }

  /**
   * Whether `runId` is a suspended run this instance's TTL sweep evicted whose kept
   * lease may still be held. Nothing here consumes signals for it any more.
   */
  /**
   * Whether a run on this thread was started with exactly `scopes` as its call scopes. A run
   * whose scopes this process can't see (owned by another process, or reserved without going
   * through an idle start) never matches, so a signal naming scopes waits for it instead.
   */
  #runHoldsScopes(state: AgentThreadRuntimeState, runId: string, scopes: readonly string[]): boolean {
    const record = state.threadRunsById.get(runId);
    if (record) return sameScopes(record.streamOptions?.scopes ?? [], scopes);
    if (!state.reservedRunScopes.has(runId)) return false;
    return sameScopes(state.reservedRunScopes.get(runId) ?? [], scopes);
  }

  /** Whether `runId` already names a run this runtime knows about (active, retained, reserved, queued or remote). */
  #isRunIdInUse(state: AgentThreadRuntimeState, runId: string): boolean {
    if (
      state.threadRunsById.has(runId) ||
      state.threadKeysByRunId.has(runId) ||
      state.reservedRunScopes.has(runId) ||
      state.remoteThreadKeysByRunId.has(runId) ||
      state.startingQueuedRunIds.has(runId) ||
      state.persistingIdleRunIds.has(runId) ||
      state.preparedRunsById.has(runId)
    ) {
      return true;
    }
    for (const queue of state.pendingIdleSignalsByThread.values()) {
      if (queue.some(pending => pending.runId === runId)) return true;
    }
    for (const draining of state.drainingIdleSignalsByThread.values()) {
      if (draining.runId === runId) return true;
    }
    for (const queue of state.pendingContinuationsByThread.values()) {
      if (queue.some(pending => pending.runId === runId)) return true;
    }
    return false;
  }

  /**
   * The run id a signal-started run uses: the caller's `ifIdle.streamOptions.runId` when
   * non-empty, else a fresh one (`agent.stream()` also replaces an empty id). A caller id naming a run already known here is refused.
   */
  #idleStartRunId(
    state: AgentThreadRuntimeState,
    requestedRunId: string | undefined,
    signalId: string,
  ): { runId: string; refused?: undefined } | { runId?: undefined; refused: Promise<never> } {
    if (!requestedRunId) return { runId: globalThis.crypto.randomUUID() };
    const isPromised = [...state.storedQueuedTurns.values()].some(waiting =>
      [...waiting.values()].some(({ runId, signal }) => runId === requestedRunId && signal.id !== signalId),
    );
    if (!isPromised && !this.#isRunIdInUse(state, requestedRunId)) return { runId: requestedRunId };
    const refused = Promise.reject(
      new Error(`Run id "${requestedRunId}" is already in use; ifIdle.streamOptions.runId must name a new run.`),
    );
    void refused.catch(() => {});
    return { refused };
  }

  #isSweptLeaseOwner(state: AgentThreadRuntimeState, runId: string): boolean {
    const sweptAt = state.sweptLeasedRunIds.get(runId);
    if (sweptAt === undefined || state.threadRunsById.has(runId)) return false;
    // A renewal still in flight may yet extend the kept lease, however old the marker is.
    return Date.now() - sweptAt <= AGENT_THREAD_LEASE_TTL_MS || state.pendingLeaseRenewals.has(runId);
  }

  /**
   * Fire-and-forget release of the cross-process thread lease held by
   * this owner. Safe to call when no lease was ever acquired — the
   * pubsub's `releaseLease` is a no-op for non-owners (Lua-guarded
   * GET+DEL on Redis), and the default in-memory implementation is
   * identical. Also stops the renewal timer if one is running for
   * this run.
   */
  #releaseThreadLease(pubsub: PubSub | undefined, key: string, runId: string, owner?: string): void {
    const resolved = this.#getPubSub(pubsub);
    const state = this.#getState(resolved);
    const current = this.#threadLeaseOwner(pubsub, runId);
    // An execution whose run id a successor re-registered under its own owner gives back only what it held.
    if (owner !== undefined && owner !== current && state.leaseOwners.has(runId)) {
      this.#sendLeaseRelease(this.#getLeaseProvider(resolved), key, owner);
      return;
    }
    this.#stopLeaseRenewal(resolved, runId);
    this.#sendLeaseRelease(this.#getLeaseProvider(resolved), key, owner ?? current);
    this.#releaseUnusedThreadControlSubscription(state, key);
  }

  #sendLeaseRelease(provider: LeaseProvider, key: string, owner: string): void {
    let releases = this.#pendingLeaseReleases.get(provider);
    if (!releases) this.#pendingLeaseReleases.set(provider, (releases = new Map()));
    const pending = Promise.all([releases.get(key), provider.releaseLease(key, owner).catch(() => {})]).then(() => {
      if (releases.get(key) === pending) releases.delete(key);
    });
    releases.set(key, pending);
  }

  /**
   * Wait for this process's own releases of the thread lease to land. Acquiring before that names the ended run
   * as the owner, and a message sent right after a stop would be delivered to it. Gives up after one renewal
   * interval so a backend that doesn't answer can't block the caller. `undefined` when none is in flight, so
   * callers don't delay the acquire.
   */
  #pendingLeaseRelease(provider: LeaseProvider, key: string): Promise<unknown> | undefined {
    const releases = this.#pendingLeaseReleases.get(provider);
    const pending = releases?.get(key);
    if (!releases || !pending) return undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>(resolve => {
      timeout = setTimeout(() => {
        // Later acquires must not wait for it again.
        if (releases.get(key) === pending) releases.delete(key);
        resolve();
      }, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
    });
    return Promise.race([pending, gaveUp]).finally(() => clearTimeout(timeout));
  }

  /**
   * Start a background timer that renews the cross-process lease at
   * TTL/3 intervals while the run is still going. A refused renewal takes
   * back a lease nobody holds; once another owner holds it the renewal
   * stops and the run is aborted, since a successor may own the thread.
   *
   * A renewal that rejects or never settles proves nothing either way, so
   * the run also keeps a local deadline one TTL after the send time of its
   * last confirmed acquire or renewal. The backend's lease can't outlive
   * that point, so once it passes a successor may own the thread and the
   * run is aborted, even if the backend never answers.
   */
  #startLeaseRenewal(
    pubsub: PubSub,
    key: string,
    runId: string,
    owner = this.#threadLeaseOwner(pubsub, runId),
    workerFenced = false,
    confirmedSentAt = Date.now(),
  ): void {
    const state = this.#getState(pubsub);
    if (state.leaseRenewalTimers.has(runId)) {
      if (state.leaseOwners.get(runId) === owner) return;
      this.#stopLeaseRenewal(pubsub, runId);
    }
    const leaseProvider = this.#getLeaseProvider(pubsub);
    // Shared evented dispatch delegates lease-loss decisions to the worker's execution fence.
    const timer = setInterval(() => {
      if (workerFenced && state.pendingLeaseRenewals.has(runId)) return;
      const sentAt = Date.now();
      state.pendingLeaseRenewals.set(runId, (state.pendingLeaseRenewals.get(runId) ?? 0) + 1);
      void leaseProvider
        .renewLease(key, owner, AGENT_THREAD_LEASE_TTL_MS)
        .then(renewed => {
          if (!renewed) {
            if (workerFenced) return;
            // A renewal that settles after the run ended or re-registered speaks for no live run, and must not
            // leave a rejecting fence behind for a later run with this id.
            if (state.leaseRenewalTimers.get(runId) !== timer) return;
            // The lease lapsed while this process was late (a stall under load), or the backend lost it while it
            // was live (a Redis eviction, say). Either way the run takes it back if nobody else did, and stops
            // only when another owner holds the thread.
            void this.#retakeLease(pubsub, key, runId, timer).then(kept => {
              if (kept || state.leaseRenewalTimers.get(runId) !== timer) return;
              this.#stopLeaseRenewal(pubsub, runId, timer);
              this.#abortLeaseLostRun(state, runId);
            });
          } else {
            if (!workerFenced && state.leaseRenewalTimers.get(runId) === timer) {
              this.#armLeaseDeadline(pubsub, key, runId, sentAt);
            }
            if (state.sweptLeasedRunIds.has(runId)) {
              // A renewal in flight when the sweep stopped this timer still extended the lease.
              state.sweptLeasedRunIds.set(runId, Date.now());
            }
          }
        })
        // A failed renewal leaves the deadline in place: the run stops once the lease may have lapsed.
        .catch(() => {})
        // Stop counting the renewal only after the marker is refreshed, so nothing sees a stale marker in between.
        .finally(() => {
          const pending = (state.pendingLeaseRenewals.get(runId) ?? 1) - 1;
          if (pending > 0) state.pendingLeaseRenewals.set(runId, pending);
          else state.pendingLeaseRenewals.delete(runId);
        });
    }, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
    // Don't keep the process alive solely to renew a lease.
    if (typeof timer === 'object' && timer && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    state.leaseRenewalTimers.set(runId, timer);
    state.leaseOwners.set(runId, owner);
    if (workerFenced) return;
    // The lease was acquired or transferred just before this call.
    this.#armLeaseDeadline(pubsub, key, runId, confirmedSentAt);
    // A pubsub that can't lease has no owner to check, so every tool call would look like a takeover.
    if (!this.#resolveLeaseProvider(pubsub).isFallback) {
      const fence = this.#leaseFence(pubsub, key, runId, timer, owner);
      state.leaseFences.set(runId, fence);
      setRunLeaseFence(runId, fence);
    }
  }

  /**
   * Checked before each tool call. Renewals run every TTL/3, so a lease that was
   * taken over is otherwise only noticed after the run may have called tools beside
   * its successor. A backend that can't answer leaves the decision to the deadline.
   * A lease with no owner, lapsed or lost by the backend, is taken back rather than stopping the run.
   */
  #leaseFence(
    pubsub: PubSub,
    key: string,
    runId: string,
    timer: ReturnType<typeof setInterval>,
    expectedOwner: string,
  ): () => Promise<void> {
    const state = this.#getState(pubsub);
    const leaseProvider = this.#getLeaseProvider(pubsub);
    return async () => {
      const deadline = state.leaseDeadlines.get(runId);
      if (state.leaseRenewalTimers.get(runId) !== timer || !deadline) return;
      let onExpired: (value: undefined) => void = () => {};
      const expiredAt = new Promise<undefined>(resolve => (onExpired = resolve));
      const expired = setTimeout(
        () => onExpired(undefined),
        Math.max(0, deadline.confirmedSentAt + AGENT_THREAD_LEASE_TTL_MS - Date.now()),
      );
      const unreachable = Symbol('unreachable');
      let owner = await Promise.race([leaseProvider.getLeaseOwner(key).catch(() => unreachable), expiredAt]).finally(
        () => clearTimeout(expired),
      );
      // A check that began before this process moved the run onto a new owner (a generation learned at
      // registration) reads the new owner; the run still holds the lease under it.
      const heldByRun = (current: unknown) =>
        current === expectedOwner ||
        (state.leaseRenewalTimers.get(runId) !== timer &&
          current !== undefined &&
          current === state.leaseOwners.get(runId));
      if (heldByRun(owner)) return;
      // This run's own retake holds the lease under a temporary token until it hands it to the run id, which a
      // queued tool call can still catch in flight. Nobody else took the thread, so the run keeps it.
      if (typeof owner === 'string' && threadLeaseRunId(owner) === runId && isRetakeLeaseOwner(owner)) {
        const retake = state.leaseRetakes.get(runId);
        if (await (retake ?? Promise.resolve(false))) return;
        // That check may have settled it, so read the owner once more. Bound that read by one renewal interval:
        // a backend that answered the token and then stalls must not leave this fence pending. A silent read is
        // reported as unreachable, and every answer falls through to the policy below exactly like the first read.
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        owner = await Promise.race([
          leaseProvider.getLeaseOwner(key).catch(() => unreachable),
          new Promise<typeof unreachable>(
            resolve => (giveUp = setTimeout(() => resolve(unreachable), AGENT_THREAD_LEASE_RENEW_INTERVAL_MS)),
          ),
        ]).finally(() => clearTimeout(giveUp));
        if (owner === expectedOwner) return;
      }
      // A backend error only passes while the last confirmed renewal still covers this call.
      if (owner === unreachable) {
        const covering = state.leaseDeadlines.get(runId);
        if (covering && Date.now() < covering.confirmedSentAt + AGENT_THREAD_LEASE_TTL_MS) return;
      }
      // No owner, or no answer past the deadline: the lease lapsed while this process was late or the backend lost
      // it, and is this run's again if nobody took it.
      if (typeof owner !== 'string' && (await this.#retakeLease(pubsub, key, runId, timer))) return;
      // Only the registration that owns this fence may stop the run.
      if (state.leaseRenewalTimers.get(runId) === timer) {
        this.#stopLeaseRenewal(pubsub, runId, timer);
        this.#abortLeaseLostRun(state, runId);
      }
      // A parked run calls no tools, so this call belongs to a resume of it. A resume on another server holds the
      // lease under this run id (a newer generation), and its step's delivery ownership is checked on its own, so
      // the parked registration doesn't stop it. A different run holding the thread is still a takeover.
      if (
        state.threadRunsById.get(runId)?.lifecycle === 'suspended' &&
        typeof owner === 'string' &&
        threadLeaseRunId(owner) === runId
      ) {
        return;
      }
      throw new AgentThreadLeaseLostError(runId);
    };
  }

  #armLeaseDeadline(pubsub: PubSub, key: string, runId: string, confirmedSentAt: number): void {
    const state = this.#getState(pubsub);
    const previous = state.leaseDeadlines.get(runId);
    // A slow renewal that settles after a newer one must not pull the deadline back.
    if (previous && previous.confirmedSentAt >= confirmedSentAt) return;
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(
      () => {
        if (state.leaseDeadlines.get(runId)?.timer !== timer) return;
        // The lease may have lapsed, say while this process stalled past the TTL. The run keeps going only
        // if it gets the lease back, which it can't when another run took the thread.
        const renewal = state.leaseRenewalTimers.get(runId);
        void (renewal ? this.#retakeLease(pubsub, key, runId, renewal) : Promise.resolve(false)).then(kept => {
          if (kept || (renewal && state.leaseRenewalTimers.get(runId) !== renewal)) return;
          this.#stopLeaseRenewal(pubsub, runId);
          this.#abortLeaseLostRun(state, runId);
        });
      },
      Math.max(0, confirmedSentAt + AGENT_THREAD_LEASE_TTL_MS - Date.now()),
    );
    if (typeof timer === 'object' && timer && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    state.leaseDeadlines.set(runId, { timer, confirmedSentAt });
  }

  /**
   * Takes back a lease that lapsed while its run was still going because this process was late:
   * it stalled past the TTL, so a renewal went out after the lease had run out, or not at all
   * before the deadline. It also takes back a live lease the backend lost, as Redis evicts keys
   * with a TTL under memory pressure. A free lease is acquired under a token unique to this
   * attempt and then handed to the run id; a lease still held under the run id is taken again under it. A run another process
   * took over under a different id is still stopped. A retake granted after this run gave up
   * releases only a grant made under its own token: a lease under the run id may be a successor's
   * (a durable recover takes the run under the same id), so it is left to expire.
   * The run keeps calling the model while this waits, so a backend that doesn't answer within one
   * renewal interval counts as a lost lease: a process that only stalled answers at once when it runs again.
   */
  #retakeLease(pubsub: PubSub, key: string, runId: string, timer: ReturnType<typeof setInterval>): Promise<boolean> {
    const state = this.#getState(pubsub);
    const inFlight = state.leaseRetakes.get(runId);
    if (inFlight) return inFlight;
    // The record this attempt belongs to. A later run can register under the same id while this attempt is in
    // flight, so the marking below must use this reference and never a fresh lookup that could land on it.
    const record = state.threadRunsById.get(runId);
    const expectedOwner = this.#threadLeaseOwner(pubsub, runId);
    const sentAt = Date.now();
    const leaseProvider = this.#getLeaseProvider(pubsub);
    const newToken = () => encodeThreadLeaseOwner([runId, 'retake', globalThis.crypto.randomUUID()]);
    let token = newToken();
    // Tokens this retake gave back. A release can land after the next acquire, which then names one as the owner.
    const released = new Set<string>();
    const releaseToken = (held = token) => {
      released.add(held);
      void leaseProvider.releaseLease(key, held).catch(() => {});
    };
    /**
     * `token` when it acquired a free lease under the token, `run` when the lease was still under the run id,
     * `refused` when another owner holds it, `unavailable` when the backend refused every client (so nobody else
     * could take the thread either), and `unanswered` when the backend failed to answer.
     */
    const take = async (asked: string): Promise<'token' | 'run' | 'refused' | 'unavailable' | 'unanswered'> => {
      // A token this retake already gave back, whose release hasn't landed yet: the thread is still this run's.
      const heldByReleasedToken = (owner: string | undefined) => owner !== undefined && released.has(owner);
      try {
        let lease = await leaseProvider.acquireLease(key, asked, AGENT_THREAD_LEASE_TTL_MS);
        if (!lease.acquired && asked === token && heldByReleasedToken(lease.owner)) {
          await leaseProvider.releaseLease(key, lease.owner!);
          lease = await leaseProvider.acquireLease(key, asked, AGENT_THREAD_LEASE_TTL_MS);
        }
        if (lease.acquired) return 'token';
        if (heldByReleasedToken(lease.owner)) return 'unanswered';
        if (lease.owner !== expectedOwner) return 'refused';
        return (await leaseProvider.acquireLease(key, expectedOwner, AGENT_THREAD_LEASE_TTL_MS)).acquired
          ? 'run'
          : 'refused';
      } catch (error) {
        return leaseProvider.isUnavailableToAll?.(error) ? 'unavailable' : 'unanswered';
      }
    };
    /**
     * While the run has a step running, a backend that doesn't answer is no reason to stop it: only another owner
     * is. The retake keeps asking, one renewal interval at a time, until it gets an answer or the run is idle, but
     * no longer than the grace period after the lease ran out: a backend silent that long is treated as lost too.
     * A backend refusing every client (restarting, say) can't have given the thread to anyone else, so an idle run
     * waits for it within the same grace period too.
     */
    const lapsedAt = (state.leaseDeadlines.get(runId)?.confirmedSentAt ?? sentAt) + AGENT_THREAD_LEASE_TTL_MS;
    let backendUnavailable = false;
    const keepAsking = () =>
      state.leaseRenewalTimers.get(runId) === timer &&
      Date.now() < lapsedAt + AGENT_LEASE_LOST_TOOL_GRACE_MS &&
      (backendUnavailable ||
        isRunStepActive(
          state.preparedRunsById.get(runId)?.abortController.signal ?? record?.stepOwner?.(),
          AGENT_THREAD_LEASE_RENEW_INTERVAL_MS,
        ));
    const retake = (async () => {
      // One renewal interval bounds each attempt, handoff included: a thread this process can't take back within
      // it counts as lost unless a step is running, so the deadline, renewal and fence paths never wait on a silent
      // backend for an idle run.
      let giveUpAt = sentAt + AGENT_THREAD_LEASE_RENEW_INTERVAL_MS;
      const gaveUp = Symbol('gave-up');
      const remaining = <T>(work: Promise<T>) => {
        const left = giveUpAt - Date.now();
        if (left <= 0) return Promise.resolve<T | typeof gaveUp>(gaveUp);
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          work,
          new Promise<typeof gaveUp>(resolve => (giveUp = setTimeout(() => resolve(gaveUp), left))),
        ]).finally(() => clearTimeout(giveUp)) as Promise<T | typeof gaveUp>;
      };
      // Every attempt of a round asks under the same token, and acquiring a lease its owner already holds succeeds,
      // so a late grant of an earlier attempt never reads as another owner. The first answer wins; attempts that
      // answer after the round settled give back what they took.
      let taken: 'token' | 'run';
      let takenSentAt: number;
      let handoverRetryDelay = 5;
      for (;;) {
        const asked = token;
        let settled = false;
        let answer!: (result: { taken: 'token' | 'run' | 'refused'; sentAt: number }) => void;
        const answered = new Promise<{ taken: 'token' | 'run' | 'refused'; sentAt: number }>(
          resolve => (answer = resolve),
        );
        const attempt = () => {
          const attemptSentAt = Date.now();
          void take(asked).then(result => {
            if (result === 'unavailable' || result === 'unanswered') {
              backendUnavailable = result === 'unavailable';
              return;
            }
            if (settled) {
              if (result === 'token') releaseToken(asked);
              return;
            }
            answer({ taken: result, sentAt: attemptSentAt });
          });
        };
        attempt();
        let first = await remaining(answered);
        while (first === gaveUp && keepAsking()) {
          giveUpAt = Date.now() + AGENT_THREAD_LEASE_RENEW_INTERVAL_MS;
          attempt();
          first = await remaining(answered);
        }
        settled = true;
        // The run stops now, but the backend may still grant an attempt; that grant is released above.
        if (first === gaveUp) return false;
        if (first.taken === 'refused') return false;
        taken = first.taken;
        takenSentAt = first.sentAt;
        if (taken !== 'token') break;
        // The run ended meanwhile: don't hold its thread for a TTL.
        if (state.leaseRenewalTimers.get(runId) !== timer) {
          releaseToken(asked);
          return false;
        }
        const transferring = leaseProvider
          .transferLease(key, asked, expectedOwner, AGENT_THREAD_LEASE_TTL_MS)
          .catch(() => false);
        let handedOver = await remaining(transferring);
        while (handedOver === gaveUp && keepAsking()) {
          // Keep the token alive while a slow handover runs, so it can still land.
          void leaseProvider.renewLease(key, asked, AGENT_THREAD_LEASE_TTL_MS).catch(() => false);
          giveUpAt = Date.now() + AGENT_THREAD_LEASE_RENEW_INTERVAL_MS;
          handedOver = await remaining(transferring);
        }
        if (handedOver === gaveUp) {
          // The run stops now. A handoff that lands after this installs the run id on a lease this execution no
          // longer renews, so this record's end must leave that lease to expire instead of releasing it. The flag
          // sits on this record, captured when the attempt began: a run that registered under the same id since
          // then owns its own lease and must not inherit the exemption.
          if (record) record.lateRetakeHandoff = true;
          releaseToken(asked);
          void transferring.then(late => {
            // Only the attempt that set the flag clears it, and only while that same record still holds the id.
            if (!late && record && state.threadRunsById.get(runId) === record) record.lateRetakeHandoff = false;
          });
          return false;
        }
        if (handedOver) break;
        releaseToken(asked);
        // The handoff failed, for instance because the token's lease ran out while it was slow. Nobody else is
        // known to hold the thread, so a run with a step running takes it again under a new token. A backend that
        // rejects every handoff at once would otherwise be asked in a tight loop, so wait a little longer each
        // round, never more than a quarter of the renewal interval so a retake can still land within one.
        if (!keepAsking()) return false;
        handoverRetryDelay = Math.min(handoverRetryDelay * 2, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS / 4);
        await new Promise(resolve => setTimeout(resolve, handoverRetryDelay));
        if (!keepAsking()) return false;
        token = newToken();
        giveUpAt = Date.now() + AGENT_THREAD_LEASE_RENEW_INTERVAL_MS;
      }
      if (state.leaseRenewalTimers.get(runId) !== timer) {
        // The run ended meanwhile. A lease this attempt handed over is its own, so free it unless a later
        // registration of the run now renews it. One it found under the run id may be a successor's: leave it.
        if (taken === 'token' && !state.leaseRenewalTimers.has(runId)) {
          void leaseProvider.releaseLease(key, expectedOwner).catch(() => {});
        }
        return false;
      }
      // A lease that was still live by this process's clock was lost by the backend; keep that visible.
      if (sentAt < lapsedAt) {
        state.threadRunsById
          .get(runId)
          ?.agent.__getLogger?.()
          ?.warn?.('Took back a thread lease the lease backend lost while it was live', {
            thread: describeThreadKey(key),
            runId,
          });
      }
      this.#armLeaseDeadline(pubsub, key, runId, takenSentAt);
      return true;
    })().finally(() => state.leaseRetakes.delete(runId));
    state.leaseRetakes.set(runId, retake);
    return retake;
  }

  #abortLeaseLostRun(state: AgentThreadRuntimeState, runId: string): void {
    const record = state.threadRunsById.get(runId);
    // A parked run calls neither the model nor tools, so there is nothing to stop, and aborting it would delete the
    // snapshot it resumes from. It gets no lost fence either: its resumed tool calls would throw on it. Its resume
    // must hold the lease again, so every resume calls reacquireParkedRunLease before it runs, which refuses the
    // resume when a successor now holds the thread. The in-place continuation is dropped so the resume registers
    // again. A run that is still suspending, or a partly resumed run whose sibling suspensions are pending, is still
    // executing (its lifecycle is not 'suspended'), so it is stopped.
    if (record?.lifecycle === 'suspended') {
      record.continuation = undefined;
      return;
    }
    state.leaseLostRunIds.add(runId);
    // Tool calls the step already queued check the fence after this, so they must keep failing until the
    // run ends, not find no fence and run beside the successor.
    const lost = async () => {
      throw new AgentThreadLeaseLostError(runId);
    };
    state.leaseFences.set(runId, lost);
    setRunLeaseFence(runId, lost);
    const preparedRun = state.preparedRunsById.get(runId);
    // A step already running (a model request or a tool call) finishes, fails or is aborted first: stopping it
    // mid-way would lose its work, and the fence above already keeps the run from starting a tool. The run stops as
    // soon as the step settles, before another can start. One that never ends is stopped after a grace period, so it
    // can't keep working beside the thread's new owner for long.
    let stopped = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(grace);
      if (preparedRun) preparedRun.abortController.abort(new AgentThreadLeaseLostError(runId));
      // Durable runs own their controller outside the thread runtime.
      else this.#abortAgentRunStream(state, runId);
    };
    grace = setTimeout(stop, AGENT_LEASE_LOST_TOOL_GRACE_MS);
    if (typeof grace === 'object' && grace && typeof (grace as any).unref === 'function') (grace as any).unref();
    whenRunStepsSettle(preparedRun?.abortController.signal ?? record?.stepOwner?.(), stop);
  }

  /** Guard the detached lease-loss callback; awaited control events must reject so the backend can retry. */
  #abortAgentRunStream(state: AgentThreadRuntimeState, runId: string): void {
    try {
      state.threadRunsById.get(runId)?.agent.abortRunStream?.(runId);
    } catch {
      // Nothing to recover: the caller has already fenced the run or released its queue.
    }
  }

  /**
   * Pass `only` to stop that timer alone, never one a later registration of the run started.
   * Without `only`, also clears the fence a lost lease left after its renewal had stopped.
   */
  #stopLeaseRenewal(pubsub: PubSub, runId: string, only?: ReturnType<typeof setInterval>): void {
    const state = this.#getState(pubsub);
    const timer = state.leaseRenewalTimers.get(runId);
    if (only ? timer !== only : !timer && !state.leaseFences.has(runId)) return;
    if (timer) clearInterval(timer);
    state.leaseRenewalTimers.delete(runId);
    state.leaseOwners.delete(runId);
    const fence = state.leaseFences.get(runId);
    if (fence) clearRunLeaseFence(runId, fence);
    state.leaseFences.delete(runId);
    const deadline = state.leaseDeadlines.get(runId);
    if (deadline) clearTimeout(deadline.timer);
    state.leaseDeadlines.delete(runId);
  }

  /**
   * Hand the cross-process thread lease from a finishing run (`fromRunId`)
   * to the run that will drain queued follow-up work next (`toRunId`),
   * without the lease key ever going empty.
   *
   * The previous owner releases its renewal timer and the new owner starts
   * its own; the lease key is re-stamped by `transferLease` (with a full fresh
   * TTL). On atomic backends (Redis, in-memory) a racing process cannot win a
   * freed key between a release and a re-acquire. Backends that can't transfer
   * atomically implement `transferLease` as release+acquire internally and own
   * that race cost. Returns `true` if the new owner now holds the lease.
   */
  async #transferThreadLease(
    pubsub: PubSub | undefined,
    key: string,
    fromRunId: string,
    toRunId: string,
    fromOwner?: string,
  ): Promise<boolean> {
    const resolved = this.#getPubSub(pubsub);
    const leaseProvider = this.#getLeaseProvider(resolved);
    // `transferLease` is a required `LeaseProvider` method. Atomic backends
    // (Redis, in-memory) swap the key gap-free; backends that can't be atomic
    // implement it as release+acquire internally and own that race cost.
    const toOwner = this.#threadLeaseOwner(resolved, toRunId);
    const from = fromOwner ?? this.#threadLeaseOwner(resolved, fromRunId);
    const held = await leaseProvider.transferLease(key, from, toOwner, AGENT_THREAD_LEASE_TTL_MS).catch(() => false);
    // Move the renewal timer to the new owner. A failed transfer stops only the renewal of the owner it tried to
    // move, never one the run took the lease under since.
    if (held || this.#getState(resolved).leaseOwners.get(fromRunId) === from)
      this.#stopLeaseRenewal(resolved, fromRunId);
    if (held) {
      this.#startLeaseRenewal(resolved, key, toRunId, toOwner);
    }
    return held;
  }

  async #waitForRetakeOwner(
    provider: LeaseProvider,
    key: string,
    lease: { acquired: boolean; owner?: string },
  ): Promise<{ acquired: boolean; owner?: string }> {
    if (lease.acquired) return lease;
    if (!isHandoverLeaseOwner(lease.owner)) return lease;
    // The token is not a run. Wait briefly for its handover, without acquiring a
    // new lease that could arrive after this caller has already given up.
    let stopped = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          while (!stopped) {
            await new Promise(resolve => setTimeout(resolve, 10));
            if (stopped) break;
            const owner = await provider.getLeaseOwner(key);
            // Stop on the first owner that differs from the token, even one shaped like a legacy token: a run id
            // can contain the marker, and the handover may resolve to it.
            if (!stopped && owner && owner !== lease.owner && !isRetakeLeaseOwner(owner))
              return { acquired: false, owner };
          }
          return lease;
        })().catch(() => lease),
        new Promise<typeof lease>(resolve => {
          timeout = setTimeout(() => resolve(lease), AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
        }),
      ]);
    } finally {
      stopped = true;
      clearTimeout(timeout);
    }
  }

  #trackPendingThreadAdmission(
    state: AgentThreadRuntimeState,
    key: string,
    runId: string,
    agentId: string,
    outcome: Promise<ThreadAdmissionOutcome>,
    mayUseStorage?: boolean,
  ): void {
    const pendingAdmission: PendingThreadAdmission = { runId, agentId, outcome, mayUseStorage };
    state.pendingThreadAdmissions.set(key, pendingAdmission);
    const clearPendingAdmission = () => {
      if (state.pendingThreadAdmissions.get(key) === pendingAdmission) {
        state.pendingThreadAdmissions.delete(key);
      }
    };
    void outcome.then(clearPendingAdmission, clearPendingAdmission);
  }

  #threadAdmissionOutcome(runId: string, lease: { acquired: boolean; owner?: string }): ThreadAdmissionOutcome {
    if (lease.acquired) return { action: 'local', runId };
    if (lease.owner && !isRetakeLeaseOwner(lease.owner))
      return { action: 'remote', runId: threadLeaseRunId(lease.owner) };
    return { action: 'blocked', runId: lease.owner ? threadLeaseRunId(lease.owner) : runId };
  }

  /**
   * Ensure this process owns the cross-process lease for `toRunId` before it
   * starts a run, regardless of whether it already held the lease.
   *
   * - When `fromRunId` is provided (draining after a run this process owned),
   *   atomically transfer the held lease to `toRunId` — gap-free, no empty key.
   * - When `fromRunId` is absent, or the transfer reports the old owner no
   *   longer holds the lease, fall back to a fresh `acquireLease`. This covers
   *   a *different* process that observed the owner finish via pub/sub and now
   *   wants to wake the thread: it never held the lease, so it must win one.
   *
   * On success the renewal timer is started for `toRunId`. On failure the
   * returned `owner` is the current holder so the caller can forward work to it.
   */
  async acquireOrTransferThreadLease(
    pubsub: PubSub | undefined,
    key: string,
    toRunId: string,
    fromRunId?: string,
    /** The exact owner `fromRunId` holds the lease under, when it differs from its default owner. */
    fromOwner?: string,
  ): Promise<{ acquired: boolean; owner?: string }> {
    const resolved = this.#getPubSub(pubsub);
    if (fromRunId) {
      const transferred = await this.#transferThreadLease(pubsub, key, fromRunId, toRunId, fromOwner);
      if (transferred) return { acquired: true, owner: toRunId };
      // Old owner lost the lease before the handoff — fall through to acquire.
    }
    const leaseProvider = this.#getLeaseProvider(resolved);
    const owner = this.#threadLeaseOwner(resolved, toRunId);
    const result = await this.#acquireThreadLease(resolved, key, toRunId, owner).catch(() => ({
      acquired: false as boolean,
      owner: undefined as string | undefined,
    }));
    if (result.acquired) {
      this.#startLeaseRenewal(resolved, key, toRunId, owner);
      return { acquired: true, owner: toRunId };
    }
    return this.#waitForRetakeOwner(leaseProvider, key, result);
  }

  /**
   * Whether the thread has any queued follow-up work that a finishing run's
   * completion handler would drain next: pending follow-up signals (including
   * any pre-run leftover that will be folded in), queued continuations, or
   * queued idle signals.
   */
  #hasPendingThreadWork(state: AgentThreadRuntimeState, key: string): boolean {
    return (
      state.signalQueues.hasSignals(key) ||
      (state.pendingContinuationsByThread.get(key)?.length ?? 0) > 0 ||
      (state.pendingIdleSignalsByThread.get(key)?.length ?? 0) > 0
    );
  }

  #ensureThreadControlSubscription(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
  ): ThreadControlSubscription {
    const ownedRunIds = new Set(
      [...state.threadKeysByRunId].filter(([, threadKey]) => threadKey === key).map(([runId]) => runId),
    );
    const existing = state.threadControlSubscriptions.get(key);
    if (existing) {
      for (const runId of ownedRunIds) existing.ownedRunIds.add(runId);
      return existing;
    }
    const resolvedPubSub = this.#getPubSub(pubsub);
    const topic = this.#threadTopic(key);
    let active = true;
    let tail = Promise.resolve();
    const handleEvent = async (event: Parameters<EventCallback>[0]) => {
      if (!active) return;
      const data = event.data as AgentThreadStreamRuntimeEvent | undefined;
      if (data?.type === 'signal-enqueued') {
        if (
          (data.sourceId === this.#id && this.#isLocalSignalEcho(state, key, data.signal.id, data.runId)) ||
          subscription.admittedSignalIds.has(data.signal.id) ||
          // Another process can forward a message this runtime already ran, e.g. one sent here while that process
          // was resuming the run: running it again would answer it twice.
          state.startedSignalIdsByThread.get(key)?.has(data.signal.id)
        )
          return;
        // Keep predecessor routing through a handoff, but never promote observer copies into execution.
        const answersTo = (runId: string) =>
          state.threadKeysByRunId.get(runId) === key ||
          subscription.ownedRunIds.has(runId) ||
          state.storedSignals.endedRun(key)?.run.runId === runId;
        // A sender on another lease-owner format forwards the lease owner verbatim. Use the literal
        // address when a run here answers to it (a caller run ID may look like an encoded owner).
        const runId = answersTo(data.runId) ? data.runId : forwardedSignalRunId(data.runId);
        if (!answersTo(runId)) {
          return;
        }
        const forwarded = createSignal(data.signal);
        if (this.#runWithInput(state, key, forwarded)) {
          // The run already has it. Tell a sender that keeps a copy, or it runs the message again later.
          if (this.#pendingUserMessageChunk(runId, forwarded, 'pending')) {
            this.#publish(pubsub, key, {
              type: 'user-message-admitted',
              signalId: forwarded.id,
              admittedRunId: runId,
            });
          }
          return;
        }
        // Another process resumed the run and executes it, so its follow-ups are that execution's input, wherever
        // they were sent. A copy kept here would run as a second reply turn once that execution's turn ends and this
        // stale record is released. (#30190)
        if (state.threadRunsById.get(runId)?.registeredElsewhere) return;
        // With no run on the thread here, the run's end may already have drained the queue. A sender that keeps its
        // copy queues it again once it reads that end. (#30190)
        if (data.senderKeepsCopy && !state.activeThreadRunIds.has(key)) return;
        // Queued input waits for the run in flight here, as `queueSignal` on this process would, even when it was
        // addressed to another run of the thread (one parked on an approval while a later run took the thread). A run
        // parked here with auto-resume on takes it as its next message, as it does from `queueSignal`. With no run in
        // flight, it takes the path below for the thread's next turn.
        const activeRunId = data.queued ? state.activeThreadRunIds.get(key) : undefined;
        const live = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
        if (live && this.#isThreadBlockingRun(state, live)) {
          const signal = createSignal(data.signal);
          subscription.admittedSignalIds.add(signal.id);
          // Under the addressed run: the sender holds its copy until the run it forwarded to admits it.
          const admit = () => {
            if (this.#pendingUserMessageChunk(runId, signal, 'pending')) {
              this.#publish(pubsub, key, { type: 'user-message-admitted', signalId: signal.id, admittedRunId: runId });
            }
          };
          // Shown queued to the thread's subscribers as `queueSignal` shows it for a plain run, since a sender that
          // forwards from its drain never showed it. A queued row is never claimed, so no run is told it committed.
          const admitStored = () => {
            this.#publishPendingUserMessage(pubsub, key, live.runId, signal, 'queued');
            admit();
            // A run parked with auto-resume on has ended for queued work: the queued row is its next message. (#30190)
            this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, live);
          };
          // A sender that stored a queued row left it to the store, which hands it to the thread's next run.
          if (data.stored) return admitStored();
          const liveStore = this.#signalsStoreOf(live);
          // A sender that predates `turn` says nothing about who sent it. It must not run as whoever started this run.
          const turn = data.turn ?? createQueuedTurn(live.agent);
          if (!liveStore) {
            const agent = this.#agentOfQueuedTurn(live.agent, turn);
            const { threadId, resourceId = '' } = this.#parseThreadKey(key);
            const queue = (streamOptions: AgentExecutionOptions<any>) => {
              const target = { runId: live.runId, threadId, resourceId, ifIdle: { streamOptions } };
              this.queueSignal(agent!, signal, target, pubsub);
              admit();
            };
            if (agent && !turn.user && !turn.controller) return queue(queuedTurnOptions(turn));
            return {
              settled: (async () => {
                try {
                  if (!agent) throw new Error(`Agent "${turn.agentId}" is not registered on this server`);
                  const restored = await restoreQueuedTurnOptions(agent.getMastraInstance?.(), turn, {
                    runId: globalThis.crypto.randomUUID(),
                    threadId,
                    resourceId,
                  });
                  if (!subscription.cancelledSignalIds.has(signal.id)) queue(restored);
                } catch (error) {
                  // As below: a redelivery may queue it.
                  if (!subscription.cancelledSignalIds.has(signal.id)) subscription.admittedSignalIds.delete(signal.id);
                  live.agent.__getLogger?.()?.warn?.('Could not queue a signal forwarded to a running run', {
                    runId,
                    signalId: signal.id,
                    error,
                  });
                  throw error;
                }
              })(),
            };
          }
          // A sender that did not know the run keeps its signals in storage sent the input only in this event. On the
          // evented engine it becomes a queued row here, so a crash of this process does not lose it. The insert joins
          // the thread's writes now, so a cancel handled after this event deletes the row.
          const to = { runId: live.runId, agent: live.agent };
          // A run that ended before the write leaves the input for the thread's next turn as a pending row, like an
          // unmarked forward that arrives too late.
          const written = this.#enqueueStoredSignal(state, key, liveStore, signal, to, true, true, turn);
          return {
            settled: (async () => {
              try {
                if ((await written) === 'run-closed') {
                  // A cancel handled meanwhile deletes the row after it is inserted, and announces that and settles
                  // the sender itself.
                  if (subscription.cancelledSignalIds.has(signal.id)) return;
                  this.#announceLeftoverSignal(state, pubsub, key, live, signal);
                  // The leftover is presented under the run that closed, which settles the sender only when it is
                  // the run the sender forwarded to.
                  if (live.runId !== runId) admit();
                  // A run resumed after it let go of the thread parks again without being the thread's signal run,
                  // and the leftover pending row is its next message.
                  this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, live);
                  return;
                }
              } catch (error) {
                // No row was stored, so a redelivery of the event may store it, unless a cancel named it meanwhile.
                if (!subscription.cancelledSignalIds.has(signal.id)) subscription.admittedSignalIds.delete(signal.id);
                live.agent.__getLogger?.()?.warn?.('Could not store a queued signal forwarded to a running run', {
                  runId,
                  signalId: signal.id,
                  error,
                });
                throw error;
              }
              admitStored();
            })(),
          };
        }
        // A storage-backed run that ended here, last on the thread, keeps a late signal for the thread's next turn.
        const ended = state.storedSignals.endedRun(key)?.run;
        const run = state.threadRunsById.get(runId) ?? (ended?.runId === runId ? ended : undefined);
        const store = run && this.#signalsStoreOf(run);
        if (store) {
          // Joins the thread's writes now; the delivery is acknowledged once the insert committed, without holding
          // the thread's later control events behind the store.
          return { settled: this.#admitForwardedStoredSignal(state, pubsub, key, subscription, run, data, store) };
        }
        if (state.signalQueues.includes(key, data.signal.id)) return;
        const signal = createSignal(data.signal);
        // Not awaited: if the run ended while this runtime waited on the publish, the forwarder would settle its copy
        // on this event while this runtime never queued it, losing the message.
        if (this.#pendingUserMessageChunk(runId, signal, 'pending')) {
          this.#publish(pubsub, key, { type: 'user-message-admitted', signalId: signal.id, admittedRunId: runId });
        }
        state.signalQueues.enqueue(data.preRun ? 'pre-run' : 'pending', key, signal);
        this.#recordRunInput(state, key, runId, signal);
        subscription.admittedSignalIds.add(data.signal.id);
        this.#publishPendingUserMessage(pubsub, key, runId, signal, 'pending');
        this.#notifyPendingSignals(state, key, signal);
        // Input from another process can be the answer a run parked here is waiting for.
        const record = state.threadRunsById.get(runId);
        if (record) {
          void this.#startQueuedTurnAfterParkedRun(state, pubsub, key, record).catch(error =>
            this.#logParkedRunReleaseFailure(record, error),
          );
        }
      } else if (data?.type === 'user-message-admitted') {
        this.#settleForwardedIdleSignal(state, key, data.signalId, data.admittedRunId);
      } else if (data?.type === 'user-message-presentation') {
        // Owners that predate user-message-admitted only announce the admission this way.
        const { chunk } = data;
        if (chunk.type === 'data-user-message-pending' && chunk.data.metadata?.status === 'pending') {
          this.#settleForwardedIdleSignal(state, key, chunk.data.id, chunk.runId);
        }
        if (chunk.type === 'data-user-message-cancelled') this.#forgetStoredQueuedTurns(state, key, [chunk.data.id]);
      } else if (data?.type === 'signals-cancelled') {
        for (const id of data.signalIds) this.#settleForwardedIdleSignal(state, key, id);
        // A backend retry can deliver the original enqueue after its cancellation.
        for (const id of data.signalIds) {
          subscription.admittedSignalIds.add(id);
          subscription.cancelledSignalIds.add(id);
        }
        // Cancelled in the store here even when the canceller shares it: a canceller whose agent keeps its signals
        // in memory only cancelled its own queues. The store returns only the rows this call deleted, so nothing
        // is announced twice.
        this.#cancelPendingSignals(state, key, new Set(data.signalIds), pubsub, this.#threadSignalsStore(state, key));
        this.#notifyThreadEvents(state);
      } else if (data?.type === 'queued-input-waiting') {
        // Another process holds queued work behind a run parked here: release the run if it counts as ended for it.
        const record = state.threadRunsById.get(data.runId);
        if (data.sourceId === this.#getSourceId() || !record || state.threadKeysByRunId.get(data.runId) !== key) return;
        record.queuedInputElsewhere = true;
        this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
      } else if (data?.type === 'parked-run-released') {
        // The run's holder let it go for queued work: queued work here starts as after the run's end.
        if (data.sourceId === this.#getSourceId() || state.activeThreadRunIds.get(key) !== data.runId) return;
        const record = state.threadRunsById.get(data.runId);
        if (record && record.registeredElsewhere === undefined) return;
        // Only the released stream: a late or replayed notice must not end a resume of the run that registered since.
        if (state.activeThreadStreamIds.get(key) !== data.streamId && record?.registeredElsewhere !== data.streamId)
          return;
        state.activeThreadRunIds.delete(key);
        state.activeThreadStreamIds.delete(key);
        this.#notifyThreadEvents(state);
        await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
      } else if (data?.type === 'run-abort-requested') {
        const ownsRun = () =>
          active &&
          (state.preparedRunsById.has(data.runId) || state.threadRunsById.has(data.runId)) &&
          state.threadKeysByRunId.get(data.runId) === key &&
          state.activeThreadRunIds.get(key) === data.runId &&
          (data.streamId === undefined || state.activeThreadStreamIds.get(key) === data.streamId);
        // Queued input is cleared only while this run still holds the lease: after a
        // handover it may belong to the successor. The run itself is stopped either way,
        // since one that lost its lease keeps running until its renewal or deadline notices.
        let clearPendingSignals = ownsRun() && data.clearPendingSignals === true;
        const usesLease = state.threadRunsById.get(data.runId)?.hold.usesLease ?? true;
        if (clearPendingSignals && usesLease) {
          clearPendingSignals = await this.#holdsThreadLeaseThroughRetake(resolvedPubSub, key, data.runId);
        }
        if (ownsRun()) {
          if (clearPendingSignals) {
            // The lease can move before the store write runs; the store then keeps the rows of a successor whose
            // preparation named it the thread's signal run.
            this.#cancelPendingSignals(state, key, undefined, pubsub, this.#threadSignalsStore(state, key), data.runId);
          }
          const parkedProduced =
            this.#isParkedRun(state, data.runId) && state.threadRunsById.get(data.runId)?.produced === true;
          if (parkedProduced) {
            // A produced run's end comes from its agent's stop, which cancels it in storage and ends its stream;
            // abortRun only releases the local record and publishes nothing for a produced one.
            state.threadRunsById.get(data.runId)?.agent.abortRunStream?.(data.runId);
          } else if (state.preparedRunsById.has(data.runId) || this.#isParkedRun(state, data.runId)) {
            // A parked (suspended) run has no prepared run left, but abortRun's
            // parked branch releases it so the thread stops blocking on it, closing a
            // storage-backed one's stored signals as a direct abort does.
            const agent = state.threadRunsById.get(data.runId)?.agent;
            this.abortRun(data.runId, resolvedPubSub, {
              closeStoredRun: agent && (runId => agent.__closeParkedRunSignals?.(runId)),
            });
          } else {
            // Durable runs own their controller outside the thread runtime.
            state.threadRunsById.get(data.runId)?.agent.abortRunStream?.(data.runId);
          }
          if (clearPendingSignals) this.#notifyThreadEvents(state);
        }
      } else if (data?.type === 'run-registered') {
        if (state.storedQueuedTurns.has(key)) void this.#forgetTurnsStartedElsewhere(state, key).catch(() => {});
        // Recorded whether or not the local run has parked yet: a run that starts
        // while it is still streaming can end after it parks.
        const localRunId = this.#localActiveRunId(state, key);
        if (localRunId !== undefined && localRunId !== data.runId && !state.threadRunsByStreamId.has(data.streamId)) {
          subscription.supersedingRunIds.set(data.runId, localRunId);
        }
        const lost = state.lostRunsByThread.get(key);
        if (data.sourceId === this.#id) {
          const record =
            state.threadRunsByStreamId.get(data.streamId) ?? (lost?.streamId === data.streamId ? lost : undefined);
          if (record) record.registrationSeen = true;
          return;
        }
        // Registrations of the run read before this process's own are history
        // (e.g. a replayed backlog); one read after it is a later execution.
        const current = state.threadRunsById.get(data.runId);
        if (current?.registrationSeen) current.registeredElsewhere = data.streamId;
        // Queued work held here behind the run waits for this execution now. (#30190, #32093)
        if (state.activeThreadRunIds.get(key) === data.runId) {
          this.#requestParkedRunReleaseElsewhere(state, resolvedPubSub, key, { executionChanged: true });
        }
        if (lost?.runId === data.runId && lost.registrationSeen) {
          state.lostRunsByThread.delete(key);
          this.#handOffQueuedSignals(state, resolvedPubSub, key, data.runId, lost.streamId);
        }
      } else if (data?.type === 'run-aborted' || data?.type === 'run-discarded') {
        // A superseding run that parks and is then aborted, or whose
        // registration is rolled back, never publishes a completion.
        this.#releaseRunSupersededBy(state, resolvedPubSub, key, subscription, data.runId);
        // A discarded run never starts, so it admits nothing. A stopped run still admits until its stream ends and
        // then completes; one stopped while parked never completes, and the lease check covers it.
        // A discard can roll back an older registration of a run that still lives under a newer one, which may have
        // admitted the forward already; while the lease still names the run (or can't be read), keep holding.
        if (
          data.type === 'run-discarded' &&
          !(
            state.forwardedIdleLeaseChecks.has(key) && (await this.#leaseMayStillName(resolvedPubSub, key, data.runId))
          ) &&
          this.#requeueUnadmittedForwards(state, key, data.runId)
        ) {
          await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
        }
      } else if (data?.type === 'run-completed' || data?.type === 'run-failed') {
        this.#releaseRunSupersededBy(state, resolvedPubSub, key, subscription, data.runId);
        // A shutdown hand-back ends that stream, not the run: recovery continues it, and a tool call the hand-back
        // stopped waiting for may still run. The record keeps routing to the run, and forwards to it stay held until
        // they are admitted, the run ends, or the lease check finds the lease gone. (#30190)
        if (
          data.type === 'run-completed' &&
          data.status === 'interrupted' &&
          state.threadRunsById.get(data.runId)?.registeredElsewhere === data.streamId
        ) {
          return;
        }
        this.#retireRunEndedElsewhere(state, resolvedPubSub, key, data.runId, data.streamId);
        // The process that ended a produced run ends its stream while this process may still read it. Its queued
        // work starts when the local record ends, from the local completion handler, as for a relayed run.
        if (data.type === 'run-completed' && this.#isLiveLocalProducedStream(state, data.streamId)) return;
        const lostStreamId = subscription.successorRunIds.get(data.runId);
        // The lost segment ended but the run goes on elsewhere: its forwards stay held so its admission settles them.
        if (lostStreamId !== undefined && data.streamId === lostStreamId) return;
        // A superseded end hands the run to another execution this runtime never registered, so it has no successor
        // id for it. The lease check requeues the forwards if that execution never admits them; without a lease
        // check (no lease provider) requeue now.
        if (
          lostStreamId === undefined &&
          data.type === 'run-completed' &&
          data.superseded &&
          state.forwardedIdleLeaseChecks.has(key)
        ) {
          return;
        }
        const requeued = this.#requeueUnadmittedForwards(state, key, data.runId);
        if (lostStreamId === undefined) {
          // Like a remote completion drain, take the lease over from the ended run if it still holds it.
          if (requeued) await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
          return;
        }
        subscription.successorRunIds.delete(data.runId);
        if (await this.#drainPendingContinuations(state, resolvedPubSub, key, data.runId)) return;
        await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
      }
    };
    const onEvent: EventCallback = (event, ack) => {
      const type = (event.data as AgentThreadStreamRuntimeEvent | undefined)?.type;
      const awaitingForwards = state.forwardedIdleSignalsByThread.has(key);
      if (
        type !== 'signal-enqueued' &&
        type !== 'queued-input-waiting' &&
        type !== 'parked-run-released' &&
        type !== 'signals-cancelled' &&
        type !== 'run-abort-requested' &&
        type !== 'run-registered' &&
        !(type === 'user-message-presentation' && state.storedQueuedTurns.has(key)) &&
        !((type === 'user-message-presentation' || type === 'user-message-admitted') && awaitingForwards) &&
        !(
          (type === 'run-completed' || type === 'run-failed') &&
          // While a local run is active, its superseding runs are looked up in
          // handleEvent: their registration may still be queued behind `tail`.
          (awaitingForwards ||
            subscription.successorRunIds.has((event.data as { runId: string }).runId) ||
            this.#localActiveRunId(state, key) !== undefined)
        ) &&
        !((type === 'run-aborted' || type === 'run-discarded') && this.#localActiveRunId(state, key) !== undefined) &&
        !(type === 'run-discarded' && awaitingForwards)
      )
        return ack?.();
      // Finish acknowledging the delivery before an empty queue can release its listener.
      subscription.references++;
      const handled = tail.then(() => handleEvent(event));
      tail = handled.then(
        () => {},
        () => {},
      );
      return handled
        .then(result => (result ? result.settled.then(() => ack?.()) : ack?.()))
        .finally(() => {
          subscription.references--;
          this.#releaseUnusedThreadControlSubscription(state, key);
        });
    };
    const subscription: ThreadControlSubscription = {
      ready: Promise.resolve(),
      references: 0,
      observers: 0,
      ownedRunIds,
      admittedSignalIds: new Set(),
      cancelledSignalIds: new Set(),
      successorRunIds: new Map(),
      supersedingRunIds: new Map(),
      unsubscribe: () => {
        active = false;
        void subscription.ready.then(() => resolvedPubSub.unsubscribe(topic, onEvent)).catch(() => {});
      },
    };
    state.threadControlSubscriptions.set(key, subscription);
    subscription.ready = resolvedPubSub.subscribe(topic, onEvent).catch(error => {
      if (state.threadControlSubscriptions.get(key) === subscription) state.threadControlSubscriptions.delete(key);
      active = false;
      void resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {});
      throw error;
    });
    // Synchronous queue APIs install immediately; their async execution/acceptance paths await readiness.
    void subscription.ready.catch(() => {});
    return subscription;
  }

  #releaseUnusedThreadControlSubscription(state: AgentThreadRuntimeState, key: string) {
    const subscription = state.threadControlSubscriptions.get(key);
    if (
      !subscription ||
      subscription.references > subscription.observers ||
      this.#hasPendingThreadWork(state, key) ||
      state.storedQueuedTurns.has(key) ||
      state.forwardedIdleSignalsByThread.has(key) ||
      state.drainingPendingSignalsByThread.has(key) ||
      state.drainingIdleSignalsByThread.has(key) ||
      state.recentlyEndedStoredRunTimers.has(key) ||
      [...state.threadKeysByRunId.values()].includes(key) ||
      [...state.preparedRunsById.values()].some(run => run.threadKey === key)
    )
      return;
    subscription.ownedRunIds.clear();
    subscription.admittedSignalIds.clear();
    subscription.cancelledSignalIds.clear();
    state.locallyQueuedSignalIdsByThread.delete(key);
    state.startedSignalIdsByThread.delete(key);
    if (subscription.observers) return;
    state.threadControlSubscriptions.delete(key);
    subscription.unsubscribe();
  }

  #getState(pubsub?: PubSub): AgentThreadRuntimeState {
    const resolvedPubSub = this.#getPubSub(pubsub);
    let state = this.#statesByPubSub.get(resolvedPubSub);
    if (!state) {
      state = createRuntimeState();
      this.#statesByPubSub.set(resolvedPubSub, state);
    }
    return state;
  }

  #queuedMessageCount(
    state: AgentThreadRuntimeState,
    scope: SubscribeAgentThreadEventsOptions & { agent: Agent<any, any, any, any> },
  ): number {
    const key = this.#threadKey(scope.resourceId, scope.threadId);
    const matches = (pending: PendingIdleSignal<any> | undefined) =>
      pending !== undefined &&
      !pending.cancelled &&
      (scope.queueOwnerId === undefined ||
        (pending.agent === scope.agent && pending.queueOwnerId === scope.queueOwnerId));
    let forwarded = 0;
    for (const entry of state.forwardedIdleSignalsByThread.get(key)?.values() ?? []) {
      if (matches(entry.pendingIdle)) forwarded++;
    }
    return (
      (state.pendingIdleSignalsByThread.get(key)?.filter(matches).length ?? 0) +
      [...(state.storedQueuedTurns.get(key)?.values() ?? [])].filter(matches).length +
      (matches(state.drainingIdleSignalsByThread.get(key)) ? 1 : 0) +
      forwarded
    );
  }

  /** The thread's active run, when it is one this runtime is running. */
  /**
   * Whether `streamId` is a produced stream this process registered and still reads. Its end comes from the process
   * that ended the run, possibly before this process read the rest of it, so process-wide thread state (the active
   * run, the suspension, queued work) waits for the local record to end.
   */
  #isLiveLocalProducedStream(state: AgentThreadRuntimeState, streamId: string | undefined): boolean {
    if (streamId === undefined) return false;
    const record = state.threadRunsByStreamId.get(streamId);
    return record?.produced === true && record.lifecycle !== 'completed';
  }

  #localActiveRunId(state: AgentThreadRuntimeState, key: string): string | undefined {
    const runId = state.activeThreadRunIds.get(key);
    return runId !== undefined && state.threadKeysByRunId.get(runId) === key && state.threadRunsById.has(runId)
      ? runId
      : undefined;
  }

  #notifyThreadEvents(state: AgentThreadRuntimeState): void {
    for (const registration of [...state.threadEventListeners]) {
      const count = this.#queuedMessageCount(state, registration);
      if (count === registration.lastCount) continue;
      registration.lastCount = count;
      try {
        registration.listener({ type: 'queue-count-changed', count });
      } catch {}
    }
    for (const key of state.threadControlSubscriptions.keys()) this.#releaseUnusedThreadControlSubscription(state, key);
  }

  /**
   * A `runId` target that also names a `resourceId` must name the run's own resource. Without this, the signal
   * would be created for the caller's resource and delivered into another resource's run. Core cannot know who the
   * caller is: a target naming only a `runId` is trusted, so callers exposing `runId` targets to untrusted input
   * must pass the caller's `resourceId` or check ownership with `getThreadRunTarget()` first.
   */
  #assertRunTargetOwner(state: AgentThreadRuntimeState, target: { runId?: string; resourceId?: string }): void {
    if (!target.runId || !target.resourceId) return;
    const owner = state.threadRunsById.get(target.runId)?.resourceId;
    if (owner && owner !== target.resourceId) {
      throw new Error(`Agent run ${target.runId} belongs to a different resource`);
    }
  }

  #threadKey(resourceId: string | undefined, threadId: string): string {
    return agentThreadStreamKey(resourceId, threadId);
  }

  #parseThreadKey(key: string): { resourceId?: string; threadId: string } {
    const separator = key.indexOf(AGENT_THREAD_KEY_SEPARATOR);
    const resourceId = key.slice(0, separator);
    return { resourceId: resourceId || undefined, threadId: key.slice(separator + AGENT_THREAD_KEY_SEPARATOR.length) };
  }

  #threadTopic(key: string): string {
    return agentThreadStreamTopicForKey(key);
  }

  /**
   * The identity of a logical cross-agent idle message: the target agent and
   * thread plus the sender's peer id and message id. These are the
   * `(targetAgentId, targetResourceId, targetThreadId, sourcePeerId, messageId)`
   * tuple a retrying sender preserves. Returns undefined for signals that carry
   * no message identity (for example a plain `sendSignal`), which are never
   * deduplicated — unlike the transport `requestId`, which the sender regenerates.
   */
  #idleMessageIdentity(agentId: string, key: string, signal: CreatedAgentSignal): string | undefined {
    const messageId = signal.attributes?.messageId;
    const sourcePeerId = signal.attributes?.sourcePeerId;
    if (typeof messageId !== 'string' || messageId === '') return undefined;
    if (typeof sourcePeerId !== 'string' || sourcePeerId === '') return undefined;
    return [agentId, key, sourcePeerId, messageId].map(part => encodeURIComponent(part)).join(':');
  }

  #recordRunInput(state: AgentThreadRuntimeState, key: string, runId: string, signal: CreatedAgentSignal): void {
    state.activeThreadRunIds.recordInput(key, runId, signal.id, signalContentKey(signal));
  }

  /** The run holding or waiting for the thread that already has this signal as input. */
  #runWithInput(state: AgentThreadRuntimeState, key: string, signal: CreatedAgentSignal): string | undefined {
    const runId = state.activeThreadRunIds.get(key);
    if (runId && state.activeThreadRunIds.hasInput(key, signal.id, signalContentKey(signal))) {
      const record = state.threadRunsById.get(runId);
      if (!record || this.#isThreadBlockingRun(state, record)) return runId;
    }
    return state.pendingIdleSignalsByThread
      .get(key)
      ?.find(
        pending => pending.signal.id === signal.id && signalContentKey(pending.signal) === signalContentKey(signal),
      )?.runId;
  }

  /**
   * Answers a signal its run already has, with the outcome of the first delivery. A sender that gave up waiting
   * for the first answer sends the signal again, and queuing it a second time would answer it twice.
   * Waits for a run still being prepared: if that fails, this sender may be the only one left to send it again.
   */
  #repeatedRunInput(
    state: AgentThreadRuntimeState,
    key: string,
    signal: CreatedAgentSignal,
  ): Promise<RunPreparation> | undefined {
    const runId = this.#runWithInput(state, key, signal);
    if (!runId) return undefined;
    const pending = state.pendingThreadAdmissions.get(key);
    const admitted = pending?.runId === runId ? pending.outcome : Promise.resolve({ action: 'local', runId });
    return admitted.then(async (outcome): Promise<RunPreparation> => {
      if (outcome.action === 'blocked') return { action: 'blocked', runId: outcome.runId };
      return (await state.runPreparations.get(outcome.runId)) ?? { action: 'deliver', runId: outcome.runId };
    });
  }

  /** Lets a repeat of a run's input wait until the run started, or get the reason it did not. */
  #trackRunPreparation(state: AgentThreadRuntimeState, runId: string, preparation: Promise<RunPreparation>): void {
    state.runPreparations.set(runId, preparation);
    const clear = () => {
      if (state.runPreparations.get(runId) === preparation) state.runPreparations.delete(runId);
    };
    void preparation.then(clear, clear);
  }

  /** {@link #repeatedRunInput}, or the outcome of a cross-agent message this owner accepted, even if its run ended. */
  #repeatedSignal(
    state: AgentThreadRuntimeState,
    key: string,
    agentId: string,
    signal: CreatedAgentSignal,
  ): Promise<SendAgentSignalAccepted<any>> | undefined {
    const identity = this.#idleMessageIdentity(agentId, key, signal);
    const accepted = identity ? state.acceptedIdleMessagesByIdentity.get(identity) : undefined;
    if (accepted) {
      return Promise.resolve(accepted.admission ?? accepted).then(({ runId, blocked, terminalReason }) => {
        if (blocked) return { action: 'blocked', reason: 'thread-blocked', runId };
        if (terminalReason) throw new Error(terminalReason);
        return { action: 'deliver', runId };
      });
    }
    return this.#repeatedRunInput(state, key, signal)?.then(({ action, runId }) =>
      action === 'blocked' ? { action, reason: 'thread-blocked', runId } : { action, runId },
    );
  }

  /**
   * Marks an accepted logical message as cancelled so a sender retrying it is
   * told the original outcome instead of waiting on a run that will never start.
   */
  #markIdleMessageCancelled(state: AgentThreadRuntimeState, key: string, pending: PendingIdleSignal<any>): void {
    const identity = this.#idleMessageIdentity(pending.agent.id, key, pending.signal);
    if (identity) this.#markAcceptedMessageCancelled(state, identity, pending.runId);
  }

  #markAcceptedMessageCancelled(state: AgentThreadRuntimeState, identity: string, runId: string): void {
    const acceptedMessage = state.acceptedIdleMessagesByIdentity.get(identity);
    if (!acceptedMessage || acceptedMessage.runId !== runId) return;
    state.acceptedIdleMessagesByIdentity.set(identity, { runId, terminalReason: CANCELLED_BEFORE_RUN });
  }

  /** Forgets a message whose run failed before the model read it, unless it was cancelled or a newer run took it. */
  #releaseUnreadMessage(state: AgentThreadRuntimeState, identity: string, runId: string): void {
    const accepted = state.acceptedIdleMessagesByIdentity.get(identity);
    if (accepted?.runId === runId && !accepted.admission && !accepted.terminalReason) {
      state.acceptedIdleMessagesByIdentity.delete(identity);
    }
  }

  /**
   * The accepted identity stops a retry from running the same turn twice. A run
   * that failed before any model step finished ran no turn, so let a retry of
   * the message start a new run instead of being answered with this one.
   */
  #releaseIdentityIfRunFailsBeforeModelStep(
    state: AgentThreadRuntimeState,
    identity: string,
    runId: string,
    output: MastraModelOutput<any>,
  ): void {
    if (typeof output._waitUntilFinished !== 'function') return;
    void output
      ._waitUntilFinished()
      .then(() => {
        if (output.status !== 'failed' || output._hasFinishedModelStep()) return;
        this.#releaseUnreadMessage(state, identity, runId);
      })
      .catch(() => {});
  }

  #isApprovalSuspendedRun(state: AgentThreadRuntimeState, runId: string) {
    return state.approvalSuspendedRunIds.has(runId);
  }

  #isSuspendedRun(state: AgentThreadRuntimeState, runId: string) {
    return state.suspendedRunIds.has(runId) || this.#isApprovalSuspendedRun(state, runId);
  }

  /**
   * Reads the persisted state of an agent run from the regular or durable agent
   * loop row, including the namespaced loop name a durable engine advertises
   * (e.g. Inngest). Returns 'missing' when storage was read but holds no row for the
   * run (both loops delete the row once a run finishes), and undefined when the
   * agent has no storage or the read fails, so callers keep the event-derived view.
   */
  async readStoredRunStatus(
    agent: Agent<any, any, any, any>,
    runId: string,
  ): Promise<WorkflowRunStatus | 'missing' | undefined> {
    try {
      const workflowsStore = await agent.getMastraInstance?.()?.getStorage?.()?.getStore('workflows');
      if (!workflowsStore) return undefined;
      const workflowNames = new Set([AGENTIC_LOOP_WORKFLOW_ID, DurableStepIds.AGENTIC_LOOP]);
      const advertisedLoopWorkflowName = (agent as Partial<Pick<DurableAgentLike, 'durableLoopWorkflowName'>>)
        .durableLoopWorkflowName;
      if (typeof advertisedLoopWorkflowName === 'string') workflowNames.add(advertisedLoopWorkflowName);
      // Status only: the full run would pull a multi-megabyte snapshot into memory.
      for (const workflowName of workflowNames) {
        const status = await workflowsStore.loadWorkflowRunStatus({ runId, workflowName });
        if (typeof status === 'string') return status;
      }
      return 'missing';
    } catch {
      return undefined;
    }
  }

  #isThreadBlockingRun(state: AgentThreadRuntimeState, record: AgentThreadRunRecord<any>) {
    return (
      record.output.status === 'running' ||
      record.output.status === 'suspended' ||
      record.lifecycle === 'suspending' ||
      record.lifecycle === 'suspended' ||
      !!record.suspensions?.size ||
      this.#isSuspendedRun(state, record.runId) ||
      this.#isSavingReply(state, record.runId)
    );
  }

  #isActivelyRunning(state: AgentThreadRuntimeState, record: AgentThreadRunRecord<any>) {
    // Activity is derived from the current execution segment and the record lifecycle only.
    // Pending sibling suspensions legitimately coexist with an actively running resumed
    // segment (partial resume), so suspension bookkeeping must not make the run look idle.
    if (record.lifecycle !== 'running') return false;

    const { status } = record.currentSegmentOutput ?? record.output;
    return status === 'running' || this.#isSavingReply(state, record.runId);
  }

  /** The next turn has to wait for this save to see the reply. A stop frees the thread, in case the save hangs. */
  #isSavingReply(state: AgentThreadRuntimeState, runId: string): boolean {
    const run = state.preparedRunsById.get(runId);
    return !!run?.isSavingReply && !run.abortController.signal.aborted;
  }

  /** @internal Runs the output processors of a plain run, which save its reply. `runSignal` is the run's own signal. */
  async whileSavingReply<T>(runSignal: AbortSignal | undefined, save: () => Promise<T>): Promise<T> {
    const run = runSignal && this.#preparedRunsByAbortSignal.get(runSignal);
    if (!run) return save();

    run.isSavingReply = true;
    const callers = savingRuns.getStore()?.filter(caller => caller.isSavingReply) ?? [];
    try {
      return await savingRuns.run([...callers, run], save);
    } finally {
      run.isSavingReply = false;
    }
  }

  #serializeSignal(signal: CreatedAgentSignal): SerializableAgentSignal {
    return signal;
  }

  #nextStreamIdentity(state: AgentThreadRuntimeState, runId: string) {
    const streamSeq = (state.streamSeqByRunId.get(runId) ?? 0) + 1;
    state.streamSeqByRunId.set(runId, streamSeq);
    return { streamId: globalThis.crypto.randomUUID(), streamSeq };
  }

  #markRunSuspending(
    state: AgentThreadRuntimeState,
    runId: string,
    streamId: string,
    suspension: AgentThreadRunSuspension,
  ) {
    state.suspendedRunIds.add(runId);
    const suspensions = state.suspensionMetadataByRunId.get(runId) ?? new Map();
    suspensions.set(suspension.toolCallId, suspension);
    state.suspensionMetadataByRunId.set(runId, suspensions);
    const record = state.threadRunsByStreamId.get(streamId) ?? state.threadRunsById.get(runId);
    if (record) {
      record.lifecycle = 'suspending';
      record.suspensions = suspensions;
    }
    if (suspension.kind === 'approval') {
      state.approvalSuspendedRunIds.add(runId);
    }
  }

  #clearSuspendedRun(state: AgentThreadRuntimeState, runId: string) {
    state.suspendedRunIds.delete(runId);
    state.suspensionMetadataByRunId.delete(runId);
    state.approvalSuspendedRunIds.delete(runId);
    const record = state.threadRunsById.get(runId);
    if (record) {
      record.suspensions = undefined;
    }
  }

  #clearSuspendedToolCall(state: AgentThreadRuntimeState, runId: string, toolCallId: string) {
    const suspensions = state.suspensionMetadataByRunId.get(runId);
    suspensions?.delete(toolCallId);

    if (suspensions?.size) {
      if (![...suspensions.values()].some(suspension => suspension.kind === 'approval')) {
        state.approvalSuspendedRunIds.delete(runId);
      }
      return;
    }

    this.#clearSuspendedRun(state, runId);
  }

  #generateSignalMessageId(
    agent: Agent<any, any, any, any>,
    target: { threadId?: string; resourceId?: string },
  ): string {
    return (
      agent.getMastraInstance?.()?.generateId({
        idType: 'message',
        source: 'agent',
        entityId: agent.id,
        threadId: target.threadId,
        resourceId: target.resourceId,
      }) ?? globalThis.crypto.randomUUID()
    );
  }

  #createMessageSignalInput(message: AgentMessageInput): AgentSignal {
    const normalizedMessage = typeof message === 'string' || Array.isArray(message) ? { contents: message } : message;
    return {
      ...normalizedMessage,
      type: 'user',
      tagName: 'user',
    };
  }

  getThreadState(options: { resourceId?: string; threadId: string }, pubsub?: PubSub): AgentThreadState {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const activeRunId = state.activeThreadRunIds.get(key);
    if (!activeRunId) return 'idle';

    const activeRecord = state.threadRunsById.get(activeRunId);
    if (activeRecord && !this.#isThreadBlockingRun(state, activeRecord)) {
      state.activeThreadRunIds.delete(key);
      return 'idle';
    }

    return 'active';
  }

  async claimThreadOwnership<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    options: {
      resourceId: string;
      threadId: string;
      streamOptions?: ClaimedThreadOwnerStreamOptions;
      peer?: false | AgentClaimThreadPeerOptions;
      yieldOwnership?: () => boolean;
      onOwnershipYielded?: () => void;
      onOwnershipLost?: () => void;
    },
    pubsub?: PubSub,
  ): Promise<{ claimed: boolean; unsubscribe: () => void }> {
    const resolvedPubSub = this.#getPubSub(pubsub);
    const state = this.#getState(resolvedPubSub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const topic = this.#threadTopic(key);
    const sourceId = this.#getSourceId();
    const initialLocalClaim = state.claimedThreadOwners.get(key);
    const claimLeaseKey = `${AGENT_THREAD_CLAIM_LEASE_PREFIX}${key}`;
    const { provider: leaseProvider, isFallback: isLeaseFallback } = this.#resolveLeaseProvider(resolvedPubSub);

    if (isLeaseFallback) {
      if (!initialLocalClaim) {
        const remoteOwnerSourceId = await this.#findClaimedThreadOwner(resolvedPubSub, key, {
          includeLocal: false,
          intent: 'claim',
        });
        if (remoteOwnerSourceId) {
          return { claimed: false, unsubscribe: () => {} };
        }
      }
    } else {
      let lease = await leaseProvider.acquireLease(claimLeaseKey, sourceId, AGENT_THREAD_LEASE_TTL_MS);
      if (!lease.acquired) {
        await this.#findClaimedThreadOwner(resolvedPubSub, key, {
          includeLocal: false,
          intent: 'claim',
          targetSourceId: lease.owner,
        });
        lease = await leaseProvider.acquireLease(claimLeaseKey, sourceId, AGENT_THREAD_LEASE_TTL_MS);
      }
      if (!lease.acquired) {
        return { claimed: false, unsubscribe: () => {} };
      }
    }

    const peerOptions = options.peer === false ? undefined : (options.peer ?? {});
    const peerAgentId = peerOptions?.agentId ?? agent.id;
    const peer: AdvertisedThreadPeer | undefined = peerOptions
      ? {
          id: peerOptions.id ?? createThreadPeerId(peerAgentId, options.resourceId, options.threadId),
          agentId: peerAgentId,
          resourceId: options.resourceId,
          threadId: options.threadId,
          ...(peerOptions.label ? { label: peerOptions.label } : {}),
          ...(peerOptions.title ? { title: peerOptions.title } : {}),
          ...(peerOptions.metadata ? { metadata: peerOptions.metadata } : {}),
          sourceId,
          unsubscribe: () => {},
        }
      : undefined;

    let active = false;

    const onEvent: EventCallback = withAck(async event => {
      if (!active) return;
      const data = event.data as AgentThreadStreamRuntimeEvent | undefined;
      if (data?.type !== 'idle-signal-enqueued' || data.sourceId === sourceId || data.targetSourceId !== sourceId) {
        return;
      }
      // The caller's deadline, normalized for a legacy sender (a rolling-deploy
      // peer on an older core) that published a relative `timeoutMs` instead of
      // an absolute `expiresAt`. Deriving at receipt is exactly what that
      // sender expected; without a deadline at all the checks degrade to the
      // previous always-respond behavior.
      const expiresAt =
        data.expiresAt ?? (data.timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + data.timeoutMs);
      // The caller already timed out on this request (it arrived via backlog
      // replay or redelivery). Starting a run now would duplicate work the
      // caller reported as failed, and the reply would recreate its released
      // reply stream. Returning still acks: a stale request must not redeliver.
      if (isStaleRequest(expiresAt)) return;
      const owner = state.claimedThreadOwners.get(key);
      if (!owner) return;

      const handled = state.handledIdleSignals.get(data.requestId);
      if (handled) {
        // Backends deliver at least once. This handler starts a run or queues the
        // signal onto one, and neither is idempotent, so the repeat must not touch
        // the signal again. What it still owes the caller is the reply: without
        // it the caller waits out its acceptance timeout and reports that no
        // owner accepted, when a run is in fact already in flight.
        if (handled.reply && !handled.replyPublished) {
          const reply = handled.reply;
          await resolvedPubSub.publish(handled.replyTopic, {
            type: reply.type,
            runId: reply.runId,
            data: reply,
          });
          handled.replyPublished = true;
        }
        return;
      }
      const handledSignal: HandledIdleSignal = { replyTopic: data.replyTopic, replyPublished: false };
      state.handledIdleSignals.set(data.requestId, handledSignal);

      let replyAttempted = false;
      const reply = async (response: AgentThreadIdleSignalAcceptanceEvent) => {
        if (replyAttempted) return;
        replyAttempted = true;
        // Record the reply before the publish settles, so a repeat can re-send the
        // same answer if this attempt never lands. A duplicate reply is harmless:
        // the caller settles on the first one it sees.
        handledSignal.reply = response;
        await resolvedPubSub.publish(handledSignal.replyTopic, {
          type: response.type,
          runId: response.runId,
          data: response,
        });
        handledSignal.replyPublished = true;
      };

      try {
        const accepted = await this.#startClaimedIdleRun(
          state,
          resolvedPubSub,
          key,
          owner,
          data.runId,
          createSignal(data.signal),
          // The caller's deadline translated onto this process's clock. The
          // deadline crossed machines, so the strict `Date.now() >= expiresAt`
          // checks inside #startClaimedIdleRun would reject live requests
          // whenever this clock runs ahead of the caller's; the same skew
          // grace `isStaleRequest` applies covers that. The cap keeps a
          // request that arrived late (but inside the grace) or a slow local
          // clock from granting more than one fresh acceptance window —
          // deriving an uncapped fresh window at receive time is exactly the
          // bug that let arbitrarily old replayed requests start runs.
          Math.min(
            expiresAt + AGENT_REQUEST_EXPIRY_SKEW_GRACE_MS,
            Date.now() + AGENT_THREAD_OWNER_ACCEPTANCE_TIMEOUT_MS,
          ),
          () => active && state.claimedThreadOwners.get(key)?.unsubscribe === unsubscribe,
          undefined,
          data.joinActiveRun !== true,
          data.joinActiveRun === true && data.joinSignal?.id === data.signal.id
            ? createSignal(data.joinSignal)
            : undefined,
          undefined,
          data.requestContextEntries,
          data.pinnedRunId,
        );
        if (!active || state.claimedThreadOwners.get(key)?.unsubscribe !== unsubscribe) return;
        if (!accepted) {
          await reply({
            type: 'idle-signal-rejected',
            requestId: data.requestId,
            runId: data.runId,
            sourceId,
            error: `Claimed thread owner could not acquire the execution lease for ${describeThreadKey(key)}`,
          });
        } else if (accepted.discarded) {
          await reply({ type: 'idle-signal-discarded', requestId: data.requestId, runId: accepted.runId, sourceId });
        } else if (accepted.error) {
          await reply({
            type: 'idle-signal-rejected',
            requestId: data.requestId,
            runId: accepted.runId,
            sourceId,
            error: accepted.error,
            ...(accepted.blocked ? { blocked: true as const } : {}),
          });
        } else {
          await reply({
            type: 'idle-signal-accepted',
            requestId: data.requestId,
            runId: accepted.runId,
            sourceId,
          });
        }
      } catch (error) {
        if (!active || state.claimedThreadOwners.get(key)?.unsubscribe !== unsubscribe) return;
        if (replyAttempted) {
          // The reply never reached the backend, so the caller cannot learn the
          // signal was accepted. Let the rejection reach the nack path: the
          // backend redelivers, and the repeat re-sends the remembered reply
          // instead of acting on the signal again. Swallowing it here would leave
          // the caller waiting on a timeout for a run that is already in flight.
          throw error;
        }
        await reply({
          type: 'idle-signal-rejected',
          requestId: data.requestId,
          runId: data.runId,
          sourceId,
          error: getErrorFromUnknown(error).message,
        });
      }
    });

    // Both discovery handlers await their reply before returning, so the request is only
    // acked once the reply publish has settled. Acking first would let a failed publish lose
    // the request — the backend sees it as handled and cannot redeliver, leaving the caller's
    // `#deliverAfterClaimedOwnerDiscovery` to throw with no response. Awaiting keeps the ack
    // behind the publish and lets a rejection reach the nack path, matching `onEvent`.
    const onOwnerDiscovery: EventCallback = withAck(async event => {
      if (!active) return;
      const data = event.data as AgentThreadOwnerDiscoveryEvent | undefined;
      if (
        data?.type !== 'thread-owner-request' ||
        data.key !== key ||
        data.sourceId === sourceId ||
        (data.targetSourceId !== undefined && data.targetSourceId !== sourceId)
      ) {
        return;
      }
      // A stale request's caller has timed out and released its reply topic;
      // replying would recreate the stream on persistent backends. Fan-out
      // groups anchor at the stream start, so a fresh claimant replays the
      // whole discovery backlog — without this guard it would answer every
      // request ever retained.
      if (isStaleRequest(data.expiresAt)) return;
      // Yield-on-demand: a requester that wants to own this thread asks first.
      // Lease-backed transports hand the claim over atomically before this
      // owner unsubscribes. Lease-less transports preserve the legacy silent
      // release, allowing the requester's discovery to settle without an owner.
      const requesterStillWaiting = data.expiresAt === undefined || Date.now() < data.expiresAt;
      if (data.intent === 'claim' && requesterStillWaiting && options.yieldOwnership?.()) {
        if (!isLeaseFallback) {
          const transferred = await leaseProvider.transferLease(
            claimLeaseKey,
            sourceId,
            data.sourceId,
            AGENT_THREAD_LEASE_TTL_MS,
          );
          if (!transferred) return;
          unsubscribe();
          options.onOwnershipYielded?.();
          await resolvedPubSub.publish(data.replyTopic, {
            type: 'thread-owner-response',
            runId: data.requestId,
            data: { type: 'thread-owner-response', key, requestId: data.requestId, sourceId },
          });
          return;
        }
        unsubscribe();
        options.onOwnershipYielded?.();
        return;
      }
      await resolvedPubSub.publish(data.replyTopic, {
        type: 'thread-owner-response',
        runId: data.requestId,
        data: { type: 'thread-owner-response', key, requestId: data.requestId, sourceId },
      });
    });

    const onPeerDiscovery: EventCallback = withAck(async event => {
      if (!active || !peer) return;
      const data = event.data as AgentThreadPeerDiscoveryEvent | undefined;
      if (data?.type !== 'thread-peer-request' || data.sourceId === sourceId) return;
      if (isStaleRequest(data.expiresAt)) return; // see onOwnerDiscovery
      await resolvedPubSub.publish(data.replyTopic, {
        type: 'thread-peer-response',
        runId: data.requestId,
        data: { type: 'thread-peer-response', requestId: data.requestId, peer: toPublicThreadPeer(peer), sourceId },
      });
    });

    let threadSubscribed = false;
    let ownerDiscoverySubscribed = false;
    let peerDiscoverySubscribed = false;
    try {
      await resolvedPubSub.subscribe(topic, onEvent);
      threadSubscribed = true;
      await resolvedPubSub.subscribe(AGENT_THREAD_OWNER_DISCOVERY_TOPIC, onOwnerDiscovery);
      ownerDiscoverySubscribed = true;
      if (peer) {
        await resolvedPubSub.subscribe(AGENT_THREAD_PEER_DISCOVERY_TOPIC, onPeerDiscovery);
        peerDiscoverySubscribed = true;
      }
    } catch (error) {
      await Promise.all([
        threadSubscribed ? resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {}) : Promise.resolve(),
        ownerDiscoverySubscribed
          ? resolvedPubSub.unsubscribe(AGENT_THREAD_OWNER_DISCOVERY_TOPIC, onOwnerDiscovery).catch(() => {})
          : Promise.resolve(),
        peerDiscoverySubscribed
          ? resolvedPubSub.unsubscribe(AGENT_THREAD_PEER_DISCOVERY_TOPIC, onPeerDiscovery).catch(() => {})
          : Promise.resolve(),
        !isLeaseFallback && !initialLocalClaim
          ? leaseProvider.releaseLease(claimLeaseKey, sourceId).catch(() => {})
          : Promise.resolve(),
      ]);
      throw error;
    }

    let claimLeaseRenewalTimer: ReturnType<typeof setInterval> | undefined;
    const unsubscribe = () => {
      active = false;
      if (claimLeaseRenewalTimer) {
        clearInterval(claimLeaseRenewalTimer);
        claimLeaseRenewalTimer = undefined;
      }
      const currentOwner = state.claimedThreadOwners.get(key);
      if (currentOwner?.unsubscribe === unsubscribe) {
        state.claimedThreadOwners.delete(key);
        if (!isLeaseFallback) void leaseProvider.releaseLease(claimLeaseKey, sourceId).catch(() => {});
      }
      if (peer && state.advertisedThreadPeers.get(peer.id)?.unsubscribe === unsubscribe) {
        state.advertisedThreadPeers.delete(peer.id);
      }
      void resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {});
      void resolvedPubSub.unsubscribe(AGENT_THREAD_OWNER_DISCOVERY_TOPIC, onOwnerDiscovery).catch(() => {});
      if (peer) {
        void resolvedPubSub.unsubscribe(AGENT_THREAD_PEER_DISCOVERY_TOPIC, onPeerDiscovery).catch(() => {});
      }
    };

    const displacedClaim = state.claimedThreadOwners.get(key);
    const displacedPeer = peer ? state.advertisedThreadPeers.get(peer.id) : undefined;
    if (peer) {
      peer.unsubscribe = unsubscribe;
      state.advertisedThreadPeers.set(peer.id, peer);
    }

    let claimLeaseRenewalInFlight = false;
    if (!isLeaseFallback) {
      claimLeaseRenewalTimer = setInterval(() => {
        if (claimLeaseRenewalInFlight) return;
        claimLeaseRenewalInFlight = true;
        void leaseProvider
          .renewLease(claimLeaseKey, sourceId, AGENT_THREAD_LEASE_TTL_MS)
          .then(async renewed => {
            if (renewed || !active || state.claimedThreadOwners.get(key)?.unsubscribe !== unsubscribe) return;
            const reacquired = await leaseProvider.acquireLease(claimLeaseKey, sourceId, AGENT_THREAD_LEASE_TTL_MS);
            if (reacquired.acquired || !active || state.claimedThreadOwners.get(key)?.unsubscribe !== unsubscribe)
              return;
            unsubscribe();
            options.onOwnershipLost?.();
          })
          .catch(() => {})
          .finally(() => {
            claimLeaseRenewalInFlight = false;
          });
      }, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
      claimLeaseRenewalTimer.unref?.();
    }
    state.claimedThreadOwners.set(key, {
      agent,
      resourceId: options.resourceId,
      threadId: options.threadId,
      streamOptions: options.streamOptions,
      peer,
      unsubscribe,
    });
    active = true;

    displacedClaim?.unsubscribe();
    if (displacedPeer?.unsubscribe !== displacedClaim?.unsubscribe) displacedPeer?.unsubscribe();

    return { claimed: true, unsubscribe };
  }

  updateThreadPeerAdvertisement(
    agent: Agent<any, any, any, any>,
    options: { resourceId: string; threadId: string; peer: AgentUpdateThreadPeerOptions },
    pubsub?: PubSub,
  ): boolean {
    const state = this.#getState(this.#getPubSub(pubsub));
    const key = this.#threadKey(options.resourceId, options.threadId);
    const owner = state.claimedThreadOwners.get(key);
    if (!owner?.peer || owner.agent.id !== agent.id) return false;

    const peer = owner.peer;
    if (Object.hasOwn(options.peer, 'label')) peer.label = options.peer.label;
    if (Object.hasOwn(options.peer, 'title')) peer.title = options.peer.title;
    if (Object.hasOwn(options.peer, 'metadata')) peer.metadata = options.peer.metadata;
    return true;
  }

  async discoverThreadPeers(
    options: DiscoverAgentThreadPeersOptions = {},
    pubsub?: PubSub,
    callerAgent?: Agent<any, any, any, any>,
  ): Promise<AgentThreadPeerAdvertisement[]> {
    const resolvedPubSub = this.#getPubSub(pubsub);
    const state = this.#getState(resolvedPubSub);
    const requestId = globalThis.crypto.randomUUID();
    const replyTopic = `${AGENT_THREAD_PEER_DISCOVERY_TOPIC}.${requestId}`;
    const peers = new Map<string, AgentThreadPeerAdvertisement>();
    const discoveredAt = new Date();

    for (const peer of state.advertisedThreadPeers.values()) {
      peers.set(peer.id, { ...toPublicThreadPeer(peer), discoveredAt });
    }

    await new Promise<void>(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        cancelWindow();
        resolve();
        releaseReplyTopic(resolvedPubSub, replyTopic, onReply);
      };
      const onReply: EventCallback = withAck(event => {
        const data = event.data as AgentThreadPeerDiscoveryEvent | undefined;
        if (data?.type !== 'thread-peer-response' || data.requestId !== requestId) return;
        peers.set(data.peer.id, { ...data.peer, sourceId: data.sourceId, discoveredAt: new Date() });
      });
      const timeoutMs = options.timeoutMs ?? AGENT_THREAD_PEER_DISCOVERY_TIMEOUT_MS;
      // Absolute deadline carried on the request so a responder that receives
      // it late (backlog replay, redelivery) can drop it instead of replying
      // into the released reply topic.
      const expiresAt = Date.now() + timeoutMs;
      const cancelWindow = startListeningWindow(timeoutMs, AGENT_THREAD_PEER_DISCOVERY_MAX_EXTRA_MS, finish);

      void resolvedPubSub
        .subscribe(replyTopic, onReply)
        .then(() => {
          // If the timeout already settled the request, the reply topic has
          // been released. Publishing now would invite replies that recreate
          // it, and the subscribe that just finished may have attached the
          // callback after the release — so release again instead.
          if (settled) {
            releaseReplyTopic(resolvedPubSub, replyTopic, onReply);
            return;
          }
          return resolvedPubSub.publish(AGENT_THREAD_PEER_DISCOVERY_TOPIC, {
            type: 'thread-peer-request',
            runId: requestId,
            data: { type: 'thread-peer-request', requestId, replyTopic, sourceId: this.#getSourceId(), expiresAt },
          });
        })
        .catch(() => finish());
    });

    // The mark is applied after every pass that can produce an entry: a reply can
    // describe a thread this caller already owns — a second live instance with the
    // same thread loaded answers discovery too, and its reply replaces the local
    // entry. The runtime is shared by every agent in the process, so the mark is
    // scoped to the claiming agent: a sibling agent's claim stays a real peer.
    if (callerAgent !== undefined) {
      for (const [id, peer] of peers) {
        const owner = state.claimedThreadOwners.get(this.#threadKey(peer.resourceId, peer.threadId));
        if (owner?.agent === callerAgent) peers.set(id, { ...peer, selfAdvertised: true });
      }
    }

    return [...peers.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async #startClaimedIdleRun<OUTPUT>(
    state: AgentThreadRuntimeState,
    pubsub: PubSub,
    key: string,
    owner: ClaimedThreadOwner<OUTPUT>,
    runId: string,
    signal: CreatedAgentSignal,
    expiresAt: number,
    isOwnerActive: () => boolean,
    incomingStreamOptions?: AgentExecutionOptions<any>,
    waitForIdle = false,
    joinSignal?: CreatedAgentSignal,
    messageScopes?: string[],
    remoteRequestContextEntries?: Record<string, unknown>,
    pinnedRunId?: string,
  ): Promise<
    | { runId: string; error?: string; blocked?: boolean; discarded?: boolean; output?: MastraModelOutput<OUTPUT> }
    | undefined
  > {
    // A message naming scopes joins only a run started with exactly those scopes; otherwise
    // it falls through to the queued idle start below, which runs after the run in flight.
    const joins = (activeRunId: string) =>
      !waitForIdle && (messageScopes === undefined || this.#runHoldsScopes(state, activeRunId, messageScopes));
    const messageIdentity = this.#idleMessageIdentity(owner.agent.id, key, signal);
    let admissionSettled = false;
    // Records this attempt's real admission outcome for the logical message and
    // resolves a duplicate that raced in behind the reservation on it. `keep`
    // retains the reservation (the message queued or ran); otherwise the
    // reservation is released so a later retry can route.
    let settleMessageIdentity: ((result: AcceptedIdleMessage, keep?: boolean) => void) | undefined;
    // Releases the reservation for an admission that produced no result to report.
    // A duplicate waiting on the reservation is rejected with the same failure
    // instead of being told the message was delivered.
    let failMessageIdentity: ((error: unknown) => void) | undefined;
    if (messageIdentity) {
      const acceptedMessage = state.acceptedIdleMessagesByIdentity.get(messageIdentity);
      if (acceptedMessage) {
        // This logical message was already accepted on an earlier delivery attempt.
        // The sender regenerates the transport request id when it retries, so
        // `handledIdleSignals` cannot catch this — and admitting it again would run
        // the wake a second time and repeat the turn's tools' side effects. Resolve
        // the retry to what the first attempt reached, waiting for an admission that
        // is still in flight: answering now would report a delivery for a wake that
        // may yet be rejected.
        const settled = acceptedMessage.admission ? await acceptedMessage.admission : acceptedMessage;
        return settled.terminalReason
          ? { runId: settled.runId, error: settled.terminalReason, blocked: settled.blocked }
          : { runId: settled.runId };
      }
      // Reserve the identity before the first await, so two delivery attempts of the
      // same logical message racing into this method cannot both admit a run. The
      // reservation carries the pending admission so a duplicate that arrives in that
      // window settles on this attempt's real outcome instead of a provisional one.
      // It is released below if this attempt turns out not to admit a run.
      const admission = new Promise<AcceptedIdleMessage>((resolve, reject) => {
        settleMessageIdentity = (result, keep = true) => {
          admissionSettled = true;
          if (state.acceptedIdleMessagesByIdentity.get(messageIdentity)?.runId === runId) {
            if (keep) state.acceptedIdleMessagesByIdentity.set(messageIdentity, result);
            else state.acceptedIdleMessagesByIdentity.delete(messageIdentity);
          }
          resolve(result);
        };
        failMessageIdentity = error => {
          admissionSettled = true;
          if (state.acceptedIdleMessagesByIdentity.get(messageIdentity)?.runId === runId) {
            state.acceptedIdleMessagesByIdentity.delete(messageIdentity);
          }
          reject(error);
        };
      });
      // A reservation nobody is waiting on must not surface as an unhandled
      // rejection when this attempt fails.
      void admission.catch(() => {});
      state.acceptedIdleMessagesByIdentity.set(messageIdentity, { runId, admission });
    }
    // Releases the reservation for an attempt that did not admit the message, so a
    // later retry of the same logical message is still free to route. A duplicate
    // already waiting on it observes the same failure.
    const releaseMessageIdentity = (failure: string | Error, blockedByRunId?: string) => {
      if (blockedByRunId !== undefined && typeof failure === 'string')
        settleMessageIdentity?.({ runId: blockedByRunId, terminalReason: failure, blocked: true }, false);
      else if (typeof failure === 'string') settleMessageIdentity?.({ runId, terminalReason: failure }, false);
      else failMessageIdentity?.(failure);
    };
    if (!isOwnerActive()) {
      releaseMessageIdentity(`Claimed thread owner was released for ${describeThreadKey(key)}`);
      return { runId, error: `Claimed thread owner was released for ${describeThreadKey(key)}` };
    }
    if (Date.now() >= expiresAt) {
      releaseMessageIdentity(`Claimed thread owner acceptance expired for ${describeThreadKey(key)}`);
      return { runId, error: `Claimed thread owner acceptance expired for ${describeThreadKey(key)}` };
    }
    // Only a wake or a queued run uses the owner's stream options, so they are resolved after the joins below,
    // which never read them: a slow or failing options factory must not hold up input joining a run.
    // Resolving them can reject. A later retry of the same logical message must be free to route instead of
    // being told this message was already accepted, so release the reservation before propagating.
    let streamOptions: AgentExecutionOptions<any> | undefined;
    let streamOptionsResolved = false;
    const resolveStreamOptions = async () => {
      let ownerStreamOptions: AgentExecutionOptions<any> | undefined;
      try {
        ownerStreamOptions =
          typeof owner.streamOptions === 'function' ? await owner.streamOptions() : owner.streamOptions;
      } catch (error) {
        releaseMessageIdentity(getErrorFromUnknown(error));
        throw error;
      }
      // The run executes inside the claiming owner's session, so the owner's
      // options stay authoritative for everything that shapes the run — memory,
      // toolsets, provider options. Only `requestContext` crosses over: it
      // identifies the caller this wake acts for rather than the shape of the run.
      // A dispatcher waking a session on behalf of an authenticated caller needs
      // that identity visible downstream, or the run starts anonymously and a
      // workspace resolver that requires a caller rejects it.
      //
      // Deliberately narrower than the no-owner path below, which spreads the whole
      // incoming `streamOptions` because there is no owner configuration to keep.
      //
      // Scopes cross over with the request context for the same reason: they say
      // what the caller acts as. They are unioned with any owner scopes.
      //
      // A caller in another process sends a snapshot instead of the live context.
      // It never holds an auth token, so the owner's own token is kept.
      //
      // Either way the run keeps the owner's thread and resource, and the owner's
      // own auth token when it has one (see `claimedOwnerRequestContext`).
      const callerRequestContext = remoteRequestContextEntries
        ? restoreRequestContext(remoteRequestContextEntries, ownerStreamOptions?.requestContext)
        : incomingStreamOptions?.requestContext;
      const incomingRequestContext =
        callerRequestContext && claimedOwnerRequestContext(callerRequestContext, ownerStreamOptions?.requestContext);
      streamOptions =
        incomingRequestContext === undefined
          ? ownerStreamOptions
          : { ...ownerStreamOptions, requestContext: incomingRequestContext };
      if (incomingStreamOptions?.scopes?.length) {
        streamOptions = {
          ...streamOptions,
          scopes: unionScopes(ownerStreamOptions?.scopes, incomingStreamOptions.scopes),
        };
      }
      streamOptionsResolved = true;
    };
    let control: ThreadControlSubscription | undefined;
    /** The input was never stored for the run it was handed to: forget it there and let a retry route it. */
    const unclaimStored = (error: unknown): never => {
      state.claimedQueuedMessages.delete(claimedQueuedMessageKey(key, signal.id));
      releaseMessageIdentity(getErrorFromUnknown(error));
      throw error;
    };
    try {
      let activeRunId: string | undefined;
      let activeRecord: AgentThreadRunRecord<any> | undefined;
      for (;;) {
        activeRunId = state.activeThreadRunIds.get(key);
        activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
        if (pinnedRunId && activeRunId && activeRunId !== pinnedRunId) {
          // Pinned to another run: never hand it to the run this thread is running.
          releaseMessageIdentity(`Signal is pinned to run ${pinnedRunId}`);
          return { runId: activeRunId, discarded: true };
        }
        const repeated = this.#repeatedRunInput(state, key, signal);
        if (repeated) {
          const first = await repeated.catch(error => {
            releaseMessageIdentity(getErrorFromUnknown(error));
            throw error;
          });
          if (first.action === 'blocked') {
            const error = `Thread ${describeThreadKey(key)} is blocked by run ${first.runId}`;
            releaseMessageIdentity(error, first.runId);
            return { runId: first.runId, error, blocked: true };
          }
          settleMessageIdentity?.({ runId: first.runId });
          return { runId: first.runId };
        }
        // Queued input waits for the thread to go idle; only a send joins a run in flight.
        const pendingAdmission =
          activeRunId && !activeRecord && joins(activeRunId) ? state.pendingThreadAdmissions.get(key) : undefined;
        if (pendingAdmission && pendingAdmission.runId === activeRunId && pendingAdmission.agentId === owner.agent.id) {
          // The owner has reserved the thread for a run that has not started yet. Hand
          // it the input for its first model request, as a local send does.
          state.signalQueues.enqueue('pre-run', key, joinSignal ?? signal);
          this.#recordRunInput(state, key, activeRunId!, signal);
          const queued: ClaimedQueuedMessage = { identity: messageIdentity };
          state.claimedQueuedMessages.set(claimedQueuedMessageKey(key, signal.id), queued);
          this.#recordLocallyQueuedSignal(state, key, signal.id);
          this.#notifyPendingSignals(state, key, joinSignal ?? signal);
          // A run that keeps its signals in storage moves this one there before its first model request; that
          // insert answers this send. A thread without a resource never has a storage-backed run.
          const inserted =
            maySignalsBeStored(owner.agent) && threadOfKey(key)
              ? this.#preRunInsertWaiter(state, pendingAdmission.runId, (joinSignal ?? signal).id)
              : undefined;
          const admission = await pendingAdmission.outcome.catch(() => undefined);
          if (admission?.action === 'local' && inserted) await inserted.catch(unclaimStored);
          if (queued.cancelled) {
            // Cancelled while waiting. It was admitted like queued input on an idle owner, so
            // this attempt is accepted; the message is ended so a retry learns it was cancelled.
            const cancelledRunId = admission?.action === 'local' ? admission.runId : runId;
            settleMessageIdentity?.({ runId: cancelledRunId, terminalReason: CANCELLED_BEFORE_RUN });
            return { runId: cancelledRunId };
          }
          if (admission?.action === 'local') {
            queued.runId = admission.runId;
            settleMessageIdentity?.({ runId: admission.runId });
            return { runId: admission.runId };
          }
          // That run never started here, so it will not take the input; route it again.
          state.claimedQueuedMessages.delete(claimedQueuedMessageKey(key, signal.id));
          this.#discardQueuedPreRunSignal(state, key, signal.id);
          if (!isOwnerActive()) {
            releaseMessageIdentity(`Claimed thread owner was released for ${describeThreadKey(key)}`);
            return { runId, error: `Claimed thread owner was released for ${describeThreadKey(key)}` };
          }
          activeRunId = state.activeThreadRunIds.get(key);
          activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
        }
        if (
          activeRecord &&
          joins(activeRecord.runId) &&
          activeRecord.agent.id === owner.agent.id &&
          this.#isThreadBlockingRun(state, activeRecord)
        ) {
          // The sender asked for an idle wake only because it cannot see this run from
          // its process. Hand the input to the run in flight, the way a local send does,
          // so it reaches the next model request instead of waiting for the run to end.
          // Tracked before it is queued: queuing can cut the run's request short at once, and
          // whatever cancels the input from there must find it.
          const queued: ClaimedQueuedMessage = { identity: messageIdentity, runId: activeRecord.runId };
          state.claimedQueuedMessages.set(claimedQueuedMessageKey(key, signal.id), queued);
          const store = this.#signalsStoreOf(activeRecord);
          if (store) {
            await this.#queueForStoredRun(state, pubsub, key, activeRecord, joinSignal ?? signal, store).catch(
              unclaimStored,
            );
          } else {
            this.#queueForActiveRun(state, pubsub, key, activeRecord, joinSignal ?? signal);
          }
          settleMessageIdentity?.(
            queued.cancelled
              ? { runId: activeRecord.runId, terminalReason: CANCELLED_BEFORE_RUN }
              : { runId: activeRecord.runId },
          );
          return { runId: activeRecord.runId };
        }
        if (streamOptionsResolved) break;
        // No join applies: this wakes or queues a run, which needs the owner's options and the thread's
        // control subscription. The thread may change while they settle, so look at it again after.
        await resolveStreamOptions();
        const subscription = this.#ensureThreadControlSubscription(state, pubsub, key);
        control = subscription;
        subscription.references++;
        await subscription.ready;
        if (!isOwnerActive()) {
          releaseMessageIdentity(`Claimed thread owner was released for ${describeThreadKey(key)}`);
          return { runId, error: `Claimed thread owner was released for ${describeThreadKey(key)}` };
        }
        if (Date.now() >= expiresAt) {
          releaseMessageIdentity(`Claimed thread owner acceptance expired for ${describeThreadKey(key)}`);
          return { runId, error: `Claimed thread owner acceptance expired for ${describeThreadKey(key)}` };
        }
      }
      if (activeRunId && (!activeRecord || this.#isThreadBlockingRun(state, activeRecord))) {
        const idleQueue = state.pendingIdleSignalsByThread.get(key) ?? [];
        idleQueue.push({
          agent: owner.agent,
          signal,
          runId,
          resourceId: owner.resourceId,
          threadId: owner.threadId,
          streamOptions,
          ...(waitForIdle ? { queued: true } : {}),
        });
        state.pendingIdleSignalsByThread.set(key, idleQueue);
        this.#publishPendingUserMessage(pubsub, key, activeRunId, signal, 'queued');
        if (activeRecord) {
          this.#watchThreadRunCompletion(state, pubsub, key, activeRecord);
          // A run parked with auto-resume on has ended for queued work: this is its next message. (#30190)
          this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, activeRecord);
        }
        this.#requestParkedRunReleaseElsewhere(state, pubsub, key);
        // No run starts here. The thread is held by another agent's run, or by a
        // reservation this process is not admitting, so the signal waits and starts
        // its own run once the thread clears. Returning without `output` is what tells the caller this
        // queued instead of running, so it reports `deliver` rather than `wake`. Queueing
        // is an admission, so a duplicate waiting on this reservation is told the
        // same thing rather than left to start a second run.
        settleMessageIdentity?.({ runId });
        return { runId };
      }
      if (activeRunId) {
        state.activeThreadRunIds.delete(key);
      }

      if (!isOwnerActive()) {
        releaseMessageIdentity(`Claimed thread owner was released for ${describeThreadKey(key)}`);
        return { runId, error: `Claimed thread owner was released for ${describeThreadKey(key)}` };
      }
      state.activeThreadRunIds.set(key, runId);
      state.threadKeysByRunId.set(runId, key);
      this.#recordRunInput(state, key, runId, signal);
      let settleThreadAdmission!: (outcome: ThreadAdmissionOutcome) => void;
      let failThreadAdmission!: (error: unknown) => void;
      const threadAdmission = new Promise<ThreadAdmissionOutcome>((resolve, reject) => {
        settleThreadAdmission = resolve;
        failThreadAdmission = reject;
      });
      this.#trackPendingThreadAdmission(state, key, runId, owner.agent.id, threadAdmission);
      const picked = this.#startHold(owner.agent, key, streamOptions, pubsub);
      const hold = picked instanceof Promise ? await picked : picked;
      let lease: { acquired: boolean; owner?: string };
      // A run that ended here can hold the lease until its worker settles it; take it over from its exact owner (COR-1676).
      const ended = state.storedSignals.endedRun(key);
      try {
        lease = await hold.reserve(runId, ended?.run.runId, ended?.leaseOwner);
      } catch (error) {
        failThreadAdmission(error);
        // No run and no lease exist for this attempt yet, so unwind the run
        // bookkeeping it just claimed and let a retry of the logical message route.
        releaseMessageIdentity(getErrorFromUnknown(error));
        if (state.activeThreadRunIds.get(key) === runId) {
          state.activeThreadRunIds.delete(key);
          // Concurrent senders queued pre-run copies behind this reservation;
          // dropping them keeps a later local run from replaying input this
          // attempt never delivered.
          state.signalQueues.discardPreRunQueue(key);
        }
        state.threadKeysByRunId.delete(runId);
        // Senders that joined this attempt answer from its admission; no run registers to remove their waiters.
        state.storedSignals.settlePreRunWaiters(runId);
        throw error;
      }
      const ownerActive = isOwnerActive();
      const expired = Date.now() >= expiresAt;
      if (!lease.acquired || !ownerActive || expired) {
        // This attempt admitted no run of its own — the owner went away, the
        // deadline passed, or the wake was handed to another live lease owner — so
        // a later retry of the same logical message must be free to route. Give up
        // the reservation identity-first: a newer reservation may own the thread
        // slot, and only this attempt's provisional pre-run copies (queued behind
        // its own admission and forwarded by their senders on a remote outcome)
        // may be discarded — otherwise a later local run replays them.
        if (state.activeThreadRunIds.get(key) === runId) {
          state.activeThreadRunIds.delete(key);
          state.signalQueues.discardPreRunQueue(key);
        }
        state.threadKeysByRunId.delete(runId);
        state.storedSignals.settlePreRunWaiters(runId);
        if (!ownerActive || expired) {
          settleThreadAdmission({ action: 'blocked', runId });
          const error = !ownerActive
            ? `Claimed thread owner was released for ${describeThreadKey(key)}`
            : `Claimed thread owner acceptance expired for ${describeThreadKey(key)}`;
          releaseMessageIdentity(error);
          const drained = await this.#drainPendingIdleSignals(state, pubsub, key, lease.acquired ? runId : undefined);
          if (lease.acquired && !drained) hold.giveBack(runId);
          return { runId, error };
        }
        if (lease.owner && isRetakeLeaseOwner(lease.owner)) {
          const ownerRunId = threadLeaseRunId(lease.owner);
          settleThreadAdmission({ action: 'blocked', runId: ownerRunId });
          const error = `Thread ${describeThreadKey(key)} is waiting for its lease owner to finish starting`;
          releaseMessageIdentity(error, ownerRunId);
          return { runId: ownerRunId, error, blocked: true };
        }
        const ownerRunId = lease.owner ? threadLeaseRunId(lease.owner) : undefined;
        if (ownerRunId && this.#isSweptLeaseOwner(state, ownerRunId)) {
          // The lease still belongs to a suspended run the TTL sweep evicted, so a
          // signal forwarded to it is never consumed. Fail the admission instead.
          settleThreadAdmission({ action: 'blocked', runId: ownerRunId });
          const error = `Thread ${describeThreadKey(key)} is still leased to a suspended run that was released from memory; retry once its lease expires`;
          releaseMessageIdentity(error, ownerRunId);
          return { runId: ownerRunId, error, blocked: true };
        }
        if (ownerRunId) {
          settleThreadAdmission({ action: 'remote', runId: ownerRunId });
          const forwarded = await this.#forwardToOwner(
            state,
            pubsub,
            key,
            owner.agent,
            ownerRunId,
            signal,
            waitForIdle,
            streamOptions,
          ).catch(error => {
            releaseMessageIdentity(getErrorFromUnknown(error));
            throw error;
          });
          if (!forwarded) {
            const error = `Thread ${describeThreadKey(key)} is held by run ${ownerRunId}, which ended before it took the message`;
            releaseMessageIdentity(error, ownerRunId);
            return { runId: ownerRunId, error, blocked: true };
          }
          // Another live lease owner took the wake, so this attempt delivered it
          // without running it here. Report that to a duplicate instead of leaving
          // it waiting, while still releasing the reservation so a later retry routes.
          settleMessageIdentity?.({ runId: ownerRunId }, false);
          return { runId: ownerRunId };
        }
        settleThreadAdmission({ action: 'blocked', runId });
        releaseMessageIdentity(
          new Error(`Claimed thread owner could not acquire the execution lease for ${describeThreadKey(key)}`),
        );
        await this.#drainPendingIdleSignals(state, pubsub, key);
        return undefined;
      }

      settleThreadAdmission({ action: 'local', runId });
      try {
        const started = owner.agent.stream(signal, {
          ...(streamOptions as any),
          runId,
          memory: withThreadMemory(streamOptions?.memory, owner.resourceId, owner.threadId),
        });
        this.#trackRunPreparation(
          state,
          runId,
          started.then(() => ({ action: 'deliver', runId }), deliveredElsewhere),
        );
        const output = toModelOutput<OUTPUT>(await started);
        settleMessageIdentity?.({ runId });
        if (messageIdentity) this.#releaseIdentityIfRunFailsBeforeModelStep(state, messageIdentity, runId, output);
        return { runId, output };
      } catch (error) {
        const message = getErrorFromUnknown(error).message;
        // The run failed while it was prepared, so the model never read the message
        // and no tool ran: a waiting retry gets this failure, and a later one starts a new run.
        const answered = error instanceof SignalAlreadyAnsweredError ? error : undefined;
        if (answered) settleMessageIdentity?.({ runId: answered.answeredBy });
        else releaseMessageIdentity(message);
        state.threadKeysByRunId.delete(runId);
        this.#cleanupPreparedRun(state, runId);
        if (state.activeThreadRunIds.get(key) === runId) {
          state.activeThreadRunIds.delete(key);
        }
        if (!answered) {
          void this.#publishTerminal(pubsub, key, { type: 'run-failed', runId, error: message }, owner.agent);
        }
        this.#trimRunLater(pubsub, key, runId);
        if (!(await this.#drainPendingIdleSignals(state, pubsub, key, runId))) {
          hold.giveBack(runId);
        }
        return answered ? { runId: answered.answeredBy } : { runId, error: message };
      }
    } finally {
      // An unexpected failure before admission settled (a control subscription that
      // never became ready, for example) must not leave a duplicate waiting on an
      // outcome that will never arrive.
      if (!admissionSettled) {
        failMessageIdentity?.(
          new Error(`Claimed thread owner admission for ${describeThreadKey(key)} did not complete`),
        );
      }
      if (control) {
        control.references--;
        this.#releaseUnusedThreadControlSubscription(state, key);
      }
    }
  }

  /** Stop tracking a forwarded idle message: admitted (by `runId`, when given) or cancelled. */
  #settleForwardedIdleSignal(state: AgentThreadRuntimeState, key: string, signalId: string, runId?: string) {
    const forwarded = state.forwardedIdleSignalsByThread.get(key);
    const entry = forwarded?.get(signalId);
    if (!forwarded || !entry || (runId !== undefined && entry.runId !== runId)) return;
    forwarded.delete(signalId);
    if (forwarded.size === 0) this.#stopTrackingForwards(state, key);
    this.#notifyThreadEvents(state);
  }

  #stopTrackingForwards(state: AgentThreadRuntimeState, key: string) {
    state.forwardedIdleSignalsByThread.delete(key);
    clearInterval(state.forwardedIdleLeaseChecks.get(key));
    state.forwardedIdleLeaseChecks.delete(key);
  }

  /**
   * Queues held forwards again once the lease stops naming the run they went to without this runtime seeing that
   * run end: its process died, or it ended before the forward was recorded. The lease must be gone on two checks in
   * a row, so an admission the owner published just before letting go still arrives first.
   */
  #watchForwardedIdleLease(state: AgentThreadRuntimeState, pubsub: PubSub | undefined, key: string) {
    if (state.forwardedIdleLeaseChecks.has(key)) return;
    const { provider, isFallback } = this.#resolveLeaseProvider(pubsub);
    if (isFallback) return;
    let checking = false;
    const checkLease = async () => {
      const forwarded = state.forwardedIdleSignalsByThread.get(key);
      if (!forwarded) return;
      const streamBeforeRead = state.activeThreadStreamIds.get(key);
      // Bounded, so a read that never returns frees the in-flight guard and the next tick retries.
      const owner = await this.#readLeaseOwnerInTime(provider, key);
      const holder = owner === undefined ? undefined : forwardedSignalRunId(owner);
      const ended = new Set<string>();
      for (const entry of forwarded.values()) {
        if (entry.runId === holder) entry.leaseGone = false;
        else if (entry.leaseGone) ended.add(entry.runId);
        else entry.leaseGone = true;
      }
      for (const runId of ended) {
        if (this.#requeueUnadmittedForwards(state, key, runId)) {
          // A record parked here for a run another process registered keeps the thread for that execution, which the
          // lease shows is gone: retire it, and start the follow-up on a fresh lease, never one taken from that run.
          // (#30190)
          const executedElsewhere = state.threadRunsById.get(runId)?.registeredElsewhere;
          if (executedElsewhere !== undefined) {
            this.#retireRunEndedElsewhere(state, this.#getPubSub(pubsub), key, runId, executedElsewhere);
          }
          // The lease has dropped that run, so a remote run this runtime saw register but never saw end (its observer
          // unsubscribed) no longer holds the thread; left marked active, it would keep the drain waiting. A run that
          // registered here, or a new stream that took the slot while the lease was read, is not that remote run.
          // The drain still runs either way: it waits while any run holds the thread.
          if (
            !state.threadRunsById.has(runId) &&
            state.activeThreadStreamIds.get(key) === streamBeforeRead &&
            state.activeThreadRunIds.get(key) === runId
          ) {
            state.activeThreadRunIds.delete(key);
            state.activeThreadStreamIds.delete(key);
          }
          await this.#drainPendingIdleSignals(state, pubsub, key, executedElsewhere === undefined ? runId : undefined);
        }
      }
    };
    // A slow lease read must not overlap the next tick: two overlapping reads would count as two checks.
    const check = setInterval(() => {
      if (checking) return;
      checking = true;
      void checkLease()
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    }, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
    check.unref?.();
    state.forwardedIdleLeaseChecks.set(key, check);
  }

  /**
   * Wait until the thread lease no longer names `runId`, for a produced run whose end this process read before the
   * workers that run it released the thread: their settle releases it after the run's last step. Polls as
   * `claimDurableThreadLease` does for the same race, and gives up after the same wait; the drain then transfers the
   * lease as it did before.
   */
  async #waitForProducedRunRelease(pubsub: PubSub | undefined, key: string, runId: string): Promise<void> {
    const deadline = Date.now() + DURABLE_THREAD_CLAIM_WAIT_MS;
    while (await this.#leaseMayStillName(pubsub, key, runId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, DURABLE_THREAD_CLAIM_POLL_MS)));
    }
  }

  /** Whether the thread lease may still name `runId`: it does, or the backend could not say. */
  async #leaseMayStillName(pubsub: PubSub | undefined, key: string, runId: string): Promise<boolean> {
    const { provider } = this.#resolveLeaseProvider(pubsub);
    try {
      const owner = await this.#readLeaseOwnerInTime(provider, key);
      return owner !== undefined && forwardedSignalRunId(owner) === runId;
    } catch {
      return true;
    }
  }

  /** Queue again the idle messages forwarded to `runId` that it ended without admitting. */
  #requeueUnadmittedForwards(state: AgentThreadRuntimeState, key: string, runId: string): boolean {
    const forwarded = state.forwardedIdleSignalsByThread.get(key);
    if (!forwarded) return false;
    const unadmitted = [...forwarded].filter(([, entry]) => entry.runId === runId);
    if (unadmitted.length === 0) return false;
    for (const [signalId] of unadmitted) forwarded.delete(signalId);
    if (forwarded.size === 0) this.#stopTrackingForwards(state, key);
    state.pendingIdleSignalsByThread.set(key, [
      ...unadmitted.map(([, entry]) => entry.pendingIdle),
      ...(state.pendingIdleSignalsByThread.get(key) ?? []),
    ]);
    return true;
  }

  /** Signals taken from this runtime's queues as a turn's input; `#forgetStartedSignals` undoes it on a requeue. */
  #recordStartedSignals(state: AgentThreadRuntimeState, key: string, signals: readonly CreatedAgentSignal[]) {
    if (signals.length === 0) return;
    const ids = state.startedSignalIdsByThread.get(key) ?? new Set<string>();
    for (const signal of signals) {
      ids.delete(signal.id);
      ids.add(signal.id);
    }
    // Bound memory like the local queue record: evict oldest first.
    while (ids.size > MAX_LOCALLY_QUEUED_SIGNAL_IDS_PER_THREAD) ids.delete(ids.values().next().value!);
    state.startedSignalIdsByThread.set(key, ids);
  }

  #forgetStartedSignals(state: AgentThreadRuntimeState, key: string, signals: readonly CreatedAgentSignal[]) {
    const ids = state.startedSignalIdsByThread.get(key);
    for (const signal of signals) ids?.delete(signal.id);
  }

  #recordLocallyQueuedSignal(state: AgentThreadRuntimeState, key: string, signalId: string) {
    const ids = state.locallyQueuedSignalIdsByThread.get(key) ?? new Map<string, string | undefined>();
    ids.delete(signalId);
    ids.set(signalId, undefined);
    // Bound memory: retained replays of very old local signals are vanishingly rare, so evict oldest first.
    if (ids.size > MAX_LOCALLY_QUEUED_SIGNAL_IDS_PER_THREAD) ids.delete(ids.keys().next().value!);
    state.locallyQueuedSignalIdsByThread.set(key, ids);
  }

  /** Undo `#recordLocallyQueuedSignal` for a signal whose stored row was never written. */
  #forgetLocallyQueuedSignal(state: AgentThreadRuntimeState, key: string, signalId: string) {
    const ids = state.locallyQueuedSignalIdsByThread.get(key);
    ids?.delete(signalId);
    if (ids?.size === 0) state.locallyQueuedSignalIdsByThread.delete(key);
  }

  /**
   * Remove exactly one caller's queued pre-run copy. A reservation's losing
   * rollback can only clear the whole queue while it still owns the thread
   * slot; once a newer reservation replaced it, each sender discards its own
   * acknowledged-or-rejected copy here so a later run cannot replay it.
   */
  #discardQueuedPreRunSignal(state: AgentThreadRuntimeState, key: string, signalId: string) {
    state.signalQueues.discardPreRunSignal(key, signalId);
  }

  #isLocalSignalEcho(state: AgentThreadRuntimeState, key: string, signalId: string, runId: string) {
    const ids = state.locallyQueuedSignalIdsByThread.get(key);
    return !!ids?.has(signalId) && ids.get(signalId) !== runId;
  }

  #publish(pubsub: PubSub | undefined, key: string, event: AgentThreadStreamRuntimeEvent) {
    void this.#publishAndWait(pubsub, key, event).catch(() => {});
  }

  /**
   * Publish the event that ends a run for the thread's followers. Nothing retries it beyond the pubsub's own publish
   * retries, and a follower that misses it waits for the run forever, so a failure is logged instead of dropped
   * (#32977). Resolves to whether it was published.
   */
  #publishTerminal(
    pubsub: PubSub | undefined,
    key: string,
    event: AgentThreadStreamRuntimeEvent & { runId: string },
    agent: Pick<Agent<any, any, any, any>, '__getLogger'> | undefined,
  ): Promise<boolean> {
    return this.#publishAndWait(pubsub, key, event).then(
      () => true,
      error => {
        this.#logTerminalPublishFailure(key, event, agent, error);
        return false;
      },
    );
  }

  #logTerminalPublishFailure(
    key: string,
    event: AgentThreadStreamRuntimeEvent & { runId: string },
    agent: Pick<Agent<any, any, any, any>, '__getLogger'> | undefined,
    error: unknown,
  ) {
    agent?.__getLogger?.()?.warn?.('Could not publish the end of a run to its thread; followers will not see it end', {
      thread: describeThreadKey(key),
      runId: event.runId,
      event: event.type,
      error,
    });
  }

  async #publishAndWait(pubsub: PubSub | undefined, key: string, event: AgentThreadStreamRuntimeEvent) {
    const resolvedPubSub = this.#getPubSub(pubsub);
    const topic = this.#threadTopic(key);
    await resolvedPubSub.publish(topic, {
      type: event.type,
      // Events tied to a run carry its ID so that run's trim removes them; thread-scoped
      // control events fall back to the thread key.
      runId: ('runId' in event ? event.runId : undefined) ?? key,
      data: event,
    });
  }

  async #deliverToClaimedThreadOwner(
    pubsub: PubSub,
    key: string,
    runId: string,
    signal: CreatedAgentSignal,
    targetSourceId: string,
    waitForIdle: boolean,
    joinSignal?: CreatedAgentSignal,
    requestContext?: RequestContext,
    pinnedRunId?: string,
  ): Promise<{ runId: string; blocked?: true } | undefined> {
    const requestId = globalThis.crypto.randomUUID();
    const requestContextEntries = snapshotWireRequestContext(requestContext);
    const replyTopic = `${this.#threadTopic(key)}.idle-acceptance.${requestId}`;

    // Resolves undefined when the owner discarded a pinned signal.
    return new Promise<{ runId: string; blocked?: true } | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (result: { runId: string; blocked?: true } | { error: Error } | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (result && 'error' in result) reject(result.error);
        else resolve(result);
        releaseReplyTopic(pubsub, replyTopic, onReply);
      };
      const onReply: EventCallback = withAck(event => {
        const data = event.data as AgentThreadIdleSignalAcceptanceEvent | undefined;
        if (!data || data.requestId !== requestId || data.sourceId !== targetSourceId) return;
        if (data.type === 'idle-signal-rejected') {
          // The owner lost the lease to a run swept from its memory: report it as
          // blocked, the same as a send from the owner's own process.
          finish(data.blocked ? { runId: data.runId, blocked: true } : { error: new Error(data.error) });
          return;
        }
        if (data.type === 'idle-signal-discarded') {
          finish(undefined);
          return;
        }
        if (data.type === 'idle-signal-accepted') {
          finish({ runId: data.runId });
        }
      });
      // Absolute deadline carried on the request so a responder that receives
      // it late (backlog replay, redelivery) drops it instead of starting a run
      // this caller has already reported as timed out.
      const expiresAt = Date.now() + AGENT_THREAD_OWNER_ACCEPTANCE_TIMEOUT_MS;
      const timeout = setTimeout(
        () => finish({ error: new Error(`Claimed thread owner did not accept signal for ${describeThreadKey(key)}`) }),
        AGENT_THREAD_OWNER_ACCEPTANCE_TIMEOUT_MS,
      );

      // This event can reach a claimed owner in another process. Besides the
      // signal, the request/reply ids and the timeout, it carries a JSON-safe
      // snapshot of the caller's request context, so the owner's run sees the
      // caller's request-scoped values as a locally claimed owner's does (see
      // `#startClaimedIdleRun`). The live context is an open map that may hold
      // non-serializable values; the snapshot keeps only what survives JSON and
      // never the auth token.
      void pubsub
        .subscribe(replyTopic, onReply)
        .then(() => {
          // If the acceptance timeout already settled the request, the reply
          // topic has been released and the caller has its timeout error.
          // Publishing now would recreate the topic and enqueue a signal the
          // caller will never see accepted, and the subscribe that just
          // finished may have attached the callback after the release — so
          // release again instead.
          if (settled) {
            releaseReplyTopic(pubsub, replyTopic, onReply);
            return;
          }
          return this.#publishAndWait(pubsub, key, {
            type: 'idle-signal-enqueued',
            runId,
            signal: this.#serializeSignal(signal),
            sourceId: this.#getSourceId(),
            requestId,
            replyTopic,
            targetSourceId,
            expiresAt,
            ...(waitForIdle ? {} : { joinActiveRun: true }),
            ...(!waitForIdle && joinSignal ? { joinSignal: this.#serializeSignal(joinSignal) } : {}),
            ...(requestContextEntries ? { requestContextEntries } : {}),
            ...(pinnedRunId ? { pinnedRunId } : {}),
          });
        })
        .catch(error => finish({ error: getErrorFromUnknown(error) }));
    });
  }

  async #deliverAfterClaimedOwnerDiscovery<OUTPUT>(
    pubsub: PubSub,
    key: string,
    runId: string,
    signal: CreatedAgentSignal,
    discovery: Promise<string | undefined>,
    waitForIdle = false,
    joinSignal?: CreatedAgentSignal,
    requestContext?: RequestContext,
    pinnedRunId?: string,
  ): Promise<SendAgentSignalAccepted<OUTPUT>> {
    const claimedOwnerSourceId = await discovery;
    if (!claimedOwnerSourceId) {
      throw new Error(
        `No claimed thread owner responded for ${describeThreadKey(key)} within ${AGENT_THREAD_WAKE_OWNER_DISCOVERY_DEADLINE_MS}ms`,
      );
    }
    const accepted = await this.#deliverToClaimedThreadOwner(
      pubsub,
      key,
      runId,
      signal,
      claimedOwnerSourceId,
      waitForIdle,
      joinSignal,
      requestContext,
      pinnedRunId,
    );
    if (accepted === undefined) return { action: 'discard' };
    if (accepted.blocked) return { action: 'blocked', reason: 'thread-blocked', runId: accepted.runId };
    return { action: 'deliver', runId: accepted.runId };
  }

  async #findClaimedThreadOwnerWithRetry(pubsub: PubSub, key: string): Promise<string | undefined> {
    const deadline = Date.now() + AGENT_THREAD_WAKE_OWNER_DISCOVERY_DEADLINE_MS;
    let attemptTimeoutMs = AGENT_THREAD_OWNER_DISCOVERY_TIMEOUT_MS;
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return undefined;
      const attemptMs = Math.min(attemptTimeoutMs, remainingMs);
      const attemptStartedAt = Date.now();
      const sourceId = await this.#findClaimedThreadOwner(pubsub, key, {
        includeLocal: false,
        timeoutMs: attemptMs,
      });
      if (sourceId) return sourceId;
      // A PubSub subscribe/publish failure settles the attempt immediately;
      // wait out the rest of its window so retries stay paced.
      const unusedMs = attemptMs - (Date.now() - attemptStartedAt);
      if (unusedMs > 0) await new Promise(resolve => setTimeout(resolve, unusedMs));
      // Stop when this window ran to the deadline. Rereading Date.now() here can come up a
      // millisecond short, since timers can fire just before it reaches their due time.
      if (attemptStartedAt + attemptMs >= deadline) return undefined;
      attemptTimeoutMs *= 2;
    }
  }

  async #findClaimedThreadOwner(
    pubsub: PubSub,
    key: string,
    options?: { includeLocal?: boolean; intent?: 'claim'; targetSourceId?: string; timeoutMs?: number },
  ): Promise<string | undefined> {
    const hasLocalOwner = this.#getState(pubsub).claimedThreadOwners.has(key);
    if (options?.includeLocal !== false && hasLocalOwner) {
      return this.#getSourceId();
    }

    const requestId = globalThis.crypto.randomUUID();
    const replyTopic = `${AGENT_THREAD_OWNER_DISCOVERY_TOPIC}.${requestId}`;

    return new Promise<string | undefined>(resolve => {
      let settled = false;
      const finish = (sourceId?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(sourceId);
        releaseReplyTopic(pubsub, replyTopic, onReply);
      };
      const onReply: EventCallback = withAck(event => {
        const data = event.data as AgentThreadOwnerDiscoveryEvent | undefined;
        if (data?.type === 'thread-owner-response' && data.key === key && data.requestId === requestId) {
          finish(data.sourceId);
        }
      });
      // Absolute deadline carried on the request; see discoverThreadPeers.
      const timeoutMs = options?.timeoutMs ?? AGENT_THREAD_OWNER_DISCOVERY_TIMEOUT_MS;
      const expiresAt = Date.now() + timeoutMs;
      const timeout = setTimeout(() => finish(), timeoutMs);

      void pubsub
        .subscribe(replyTopic, onReply)
        .then(() => {
          // If the timeout already settled the request, the reply topic has
          // been released. Publishing now would invite replies that recreate
          // it, and the subscribe that just finished may have attached the
          // callback after the release — so release again instead.
          if (settled) {
            releaseReplyTopic(pubsub, replyTopic, onReply);
            return;
          }
          return pubsub.publish(AGENT_THREAD_OWNER_DISCOVERY_TOPIC, {
            type: 'thread-owner-request',
            runId: requestId,
            data: {
              type: 'thread-owner-request',
              key,
              requestId,
              replyTopic,
              sourceId: this.#getSourceId(),
              expiresAt,
              ...(options?.intent ? { intent: options.intent } : {}),
              ...(options?.targetSourceId ? { targetSourceId: options.targetSourceId } : {}),
            },
          });
        })
        .catch(() => finish());
    });
  }

  #withBroadcastStream<OUTPUT>(
    output: MastraModelOutput<OUTPUT>,
    pubsub: PubSub | undefined,
    key: string,
    streamId: string,
    resumed = false,
    // Read per part: a run continued across suspension takes the resuming claim's generation.
    getGeneration?: () => number | undefined,
    // The run's producers write this stream to the thread: the pump only feeds local subscribers and bookkeeping.
    produced = false,
  ) {
    const runtime = this;

    const parts: unknown[] = [];
    // Parts already dropped from the front of `parts`; reader positions are absolute.
    let dropped = 0;
    let published = 0;
    const readers = new Set<{ index: number }>();
    let startPart: unknown;
    // The last error part broadcast: why the run failed, kept with its outcome.
    let failurePart: unknown;
    const waiters = new Set<() => void>();
    let started = false;
    let done = false;
    let cancelled = false;
    let failed = false;
    let publishedTerminal = false;
    let error: unknown;
    let cancelSource: (() => Promise<void>) | undefined;
    let suspensionBoundaryHandler: (() => Promise<void>) | undefined;
    let stopSaveListener: (() => void) | undefined;
    let startSaveListener: () => void;
    // Resolves once the broadcast pump has drained the source stream AND every
    // stream-part publish has completed. Terminal events (`run-completed` /
    // `run-suspended`) must wait on this: publishing the terminal event while
    // part publishes are still in flight lets it overtake them on the wire,
    // and a subscriber that deferred the run would flush an empty buffer and
    // then drop the late-arriving parts.
    let resolveBroadcastFinished!: () => void;
    const broadcastFinished = new Promise<void>(resolve => {
      resolveBroadcastFinished = resolve;
    });

    const wake = () => {
      const pending = [...waiters];
      waiters.clear();
      for (const waiter of pending) waiter();
    };

    let needsStart = resumed;
    const emitPart = async (rawPart: unknown): Promise<void> => {
      // A stream whose registration failed is unknown to followers, and the run it would have resumed is still parked:
      // none of its parts go out, nor to sessions in this process that attached while the registration was pending.
      // Only the end of the broadcast is kept, so the stream's end can still be announced.
      if (runtime.#getState(pubsub).unregisteredStreamIds.has(streamId)) {
        if ((rawPart as { type?: string } | null | undefined)?.type === 'error') {
          failed = true;
          resolveBroadcastFinished();
          // A session that attached while the registration was pending learns the stream failed now, not only once the
          // source stream ends.
          wake();
        }
        return;
      }
      startSaveListener();
      if (needsStart) {
        needsStart = false;
        // A resumed half of a run doesn't emit its own `start`, and the first
        // half's is dropped once saved. Open the resumed half so subscribers
        // (and joiners) see the run running again.
        if ((rawPart as { type?: string } | null | undefined)?.type !== 'start') {
          await emitPart({
            type: 'start',
            runId: output.runId,
            from: ChunkFrom.AGENT,
            payload: { messageId: output.messageId },
          });
        }
      }
      let isSuspensionBoundary = false;
      if (rawPart && typeof rawPart === 'object' && 'type' in rawPart) {
        const typedPart = rawPart as { type?: string; payload?: { toolCallId?: string; toolName?: string } };
        if (typedPart.type === 'tool-call-approval' || typedPart.type === 'tool-call-suspended') {
          isSuspensionBoundary = true;
          runtime.#markRunSuspending(runtime.#getState(pubsub), output.runId, streamId, {
            toolCallId: typedPart.payload?.toolCallId,
            toolName: typedPart.payload?.toolName,
            kind: typedPart.type === 'tool-call-approval' ? 'approval' : 'generic-tool',
          });
        }
      }
      let part = sanitizeBroadcastPart(rawPart);
      const producedAt = getChunkProducedAt(rawPart) ?? Date.now();
      // Say why a run stopped when it lost its thread lease, so a subscriber can show more than "aborted".
      if ((part as { type?: string } | null)?.type === 'abort') {
        const runState = runtime.#getState(pubsub);
        if (runState.leaseLostRunIds.delete(output.runId)) {
          const abortPart = part as { payload?: Record<string, unknown> };
          part = { ...abortPart, payload: { ...abortPart.payload, reason: THREAD_LEASE_LOST_ABORT_REASON } };
        }
      }
      stampPartProducedAt(part, producedAt);
      parts.push(part);
      if ((part as { type?: string } | null | undefined)?.type === 'start') startPart = part;
      const partType = (part as { type?: string } | null | undefined)?.type;
      if (partType === 'error') failurePart = part;
      // A produced stream's parts reach followers from the processes that produced them, ahead of this copy: the
      // pump still reads every part, because local subscribers read this buffer and the run's local end waits for
      // the pump, but it publishes none of them.
      const deliveredSignalId = userMessageSignalId(part);
      if (deliveredSignalId && !produced) {
        await runtime.#publishAndWait(pubsub, key, { type: 'user-message-delivered', signalId: deliveredSignalId });
      }
      // Shutdown already announced this run's end; a later part would make observers track the stream again.
      if (!produced && runtime.#getState(pubsub).shutdownStreams.get(streamId) !== 'ended') {
        await runtime.#publishAndWait(pubsub, key, {
          type: 'stream-part',
          runId: output.runId,
          streamId,
          part,
          sourceId: runtime.#getSourceId(),
          generation: getGeneration?.(),
          producedAt,
          // `start` and prompts stay on the topic until the run is trimmed as a
          // whole, so a subscriber joining mid-run still sees the run begin.
          ...(partType === 'start' || partType === 'tool-call-approval' || partType === 'tool-call-suspended'
            ? { pinned: true }
            : {}),
        });
      }
      const typedPart = part as { type?: string; finishReason?: string; payload?: { finishReason?: string } };
      const finishReason = typedPart.finishReason ?? typedPart.payload?.finishReason;
      if (
        typedPart.type === 'error' ||
        typedPart.type === 'abort' ||
        typedPart.type === 'tripwire' ||
        (typedPart.type === 'finish' && finishReason !== 'tool-calls')
      ) {
        publishedTerminal = true;
      }
      published++;
      if (savedAt !== undefined) trimSaved();
      wake();
      if (isSuspensionBoundary) {
        await suspensionBoundaryHandler?.().catch(() => {});
        stopSaveListener?.();
        stopSaveListener = undefined;
      }
      // An error chunk settles `_waitUntilFinished()` without closing
      // `fullStream` (durable error-recovery keeps consuming), so the pump can
      // stay blocked on `read()` forever. The error chunk is the last part
      // this run broadcasts, and it has now been published — settle
      // `broadcastFinished` here so the terminal publish gate (and the lease
      // release/drain behind it) is never stranded on the error path.
      if ((part as { type?: string } | null | undefined)?.type === 'error') {
        failed = true;
        resolveBroadcastFinished();
      }
    };

    const start = () => {
      if (started) return;
      started = true;
      void (async () => {
        try {
          if (cancelled) return;
          const source = (output.__getUnfilteredFullStream?.() ?? output.fullStream) as
            | ReadableStream<unknown>
            | undefined;
          if (!source) return;

          if (typeof source.getReader === 'function') {
            const reader = source.getReader();
            cancelSource = async () => {
              await reader.cancel().catch(() => {});
            };
            try {
              while (!cancelled) {
                const { value: part, done: streamDone } = await reader.read();
                if (streamDone) break;
                await emitPart(part);
              }
            } finally {
              reader.releaseLock();
            }
          } else {
            const iterable = source as AsyncIterable<unknown> | Iterable<unknown>;
            const iterator =
              Symbol.asyncIterator in Object(iterable)
                ? (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]()
                : (iterable as Iterable<unknown>)[Symbol.iterator]();
            let iteratorClosed = false;
            const closeIterator = async () => {
              if (iteratorClosed) return;
              iteratorClosed = true;
              await iterator.return?.();
            };
            cancelSource = async () => {
              await closeIterator().catch(() => {});
            };
            try {
              while (!cancelled) {
                const { value: part, done: streamDone } = await iterator.next();
                if (streamDone) {
                  iteratorClosed = true;
                  break;
                }
                await emitPart(part);
              }
            } finally {
              if (!iteratorClosed) await closeIterator();
            }
          }
        } catch (caught) {
          failed = true;
          error = caught;
        } finally {
          done = true;
          resolveBroadcastFinished();
          wake();
        }
      })();
    };

    const cancel = async () => {
      if (cancelled) return;
      cancelled = true;
      if (!started) {
        done = true;
        resolveBroadcastFinished();
        wake();
        return;
      }
      await cancelSource?.();
      // The pump can already be awaiting an in-flight publish. Do not let the
      // rollback return until that work has drained and no later part can land.
      await broadcastFinished;
    };

    // Messages saved mid-run (e.g. at each step) already hold every part up to
    // the last finished step: drop those parts from the topic and, once every
    // open reader has passed them, from this buffer.
    // Latest save not yet fully trimmed; publishing can lag behind the save.
    let savedAt: number | undefined;
    let trimmedThrough = -1;
    const trimSaved = () => {
      if (savedAt === undefined) return;
      let cutoff = -1;
      let cutoffAt: number | undefined;
      for (let i = dropped; i < published; i++) {
        const part = parts[i - dropped] as { type?: string } | undefined;
        const at = getPartProducedAt(part);
        if (at === undefined || at > savedAt) {
          // Saves at a step's end (savePerStep) start before its step-finish is
          // produced: every part of the step is saved, only the marker is newer.
          if (at !== undefined && part?.type === 'step-finish' && i > cutoff + 1) {
            cutoff = i;
            cutoffAt = at;
          }
          savedAt = undefined;
          break;
        }
        if (part?.type === 'step-finish') {
          cutoff = i;
          cutoffAt = at;
        }
      }
      if (cutoffAt === undefined || cutoff <= trimmedThrough) return;
      trimmedThrough = cutoff;
      // The topic holds a produced stream's parts as its producers wrote them, which this process does not track.
      if (!produced) {
        void runtime.#getPubSub(pubsub)
          .trimTopic(runtime.#threadTopic(key), { runId: output.runId, producedBefore: cutoffAt })
          .catch(() => {});
      }
      let keep = cutoff + 1;
      for (const reader of readers) keep = Math.min(keep, reader.index);
      for (let i = dropped; i < keep; i++) {
        const type = (parts[i - dropped] as { type?: string } | undefined)?.type;
        if (type === 'tool-call-approval' || type === 'tool-call-suspended') {
          keep = i;
          break;
        }
      }
      if (keep > dropped) {
        parts.splice(0, keep - dropped);
        dropped = keep;
      }
    };
    const { threadId: savedThreadId, resourceId: savedResourceId } = runtime.#parseThreadKey(key);
    startSaveListener = () => {
      // Once the broadcast has finished (including the error path, where the pump
      // keeps reading), nothing would stop a listener attached here.
      if (stopSaveListener || done || failed || cancelled) return;
      stopSaveListener = onThreadMessagesSaved({ threadId: savedThreadId, resourceId: savedResourceId }, at => {
        savedAt = Math.max(savedAt ?? at, at);
        trimSaved();
      });
    };
    startSaveListener();
    void broadcastFinished.then(() => {
      stopSaveListener?.();
      stopSaveListener = undefined;
    });

    const createStream = () => {
      // A subscriber that joins late starts after parts already dropped as
      // saved, but still gets the run's `start`.
      const reader = { index: dropped };
      let pendingStart = dropped > 0 ? startPart : undefined;
      let closed = false;
      let waiter: (() => void) | undefined;
      readers.add(reader);
      return new ReadableStream({
        async pull(controller) {
          start();
          while (!closed) {
            if (pendingStart !== undefined) {
              controller.enqueue(pendingStart);
              pendingStart = undefined;
              return;
            }
            if (reader.index < dropped) reader.index = dropped;
            if (reader.index - dropped < parts.length) {
              controller.enqueue(parts[reader.index++ - dropped]);
              return;
            }
            if (error) {
              controller.error(error);
              return;
            }
            if (done) {
              readers.delete(reader);
              controller.close();
              return;
            }
            await new Promise<void>(resolve => {
              waiter = resolve;
              waiters.add(resolve);
            });
            if (waiter) {
              waiters.delete(waiter);
              waiter = undefined;
            }
          }
        },
        cancel() {
          closed = true;
          readers.delete(reader);
          if (waiter) {
            waiters.delete(waiter);
            waiter();
            waiter = undefined;
          }
        },
      });
    };

    return {
      output,
      createSubscriberStream: createStream,
      startBroadcast: start,
      cancelBroadcast: cancel,
      canContinueBroadcast: () => started && !done && !cancelled && !failed,
      setSuspensionBoundaryHandler: (handler: () => Promise<void>) => {
        suspensionBoundaryHandler = handler;
      },
      didPublishTerminal: () => publishedTerminal,
      broadcastFinished,
      failurePart: () => failurePart,
    };
  }

  #getThreadTarget(options?: { memory?: AgentExecutionOptions<any>['memory']; requestContext?: RequestContext }) {
    const thread = options?.memory?.thread;
    const threadId =
      (options?.requestContext?.get(MASTRA_THREAD_ID_KEY) as string | undefined) ||
      (typeof thread === 'string' ? thread : thread?.id);
    const resourceId =
      (options?.requestContext?.get(MASTRA_RESOURCE_ID_KEY) as string | undefined) || options?.memory?.resource;

    return { threadId, resourceId };
  }

  prepareRunOptions<OUTPUT>(
    options: AgentExecutionOptions<OUTPUT>,
    pubsub?: PubSub,
    cleanupAbortedRun?: () => Promise<boolean>,
    agent?: Pick<Agent<any, any, any, any>, '__getLogger'>,
  ): AgentExecutionOptions<OUTPUT> {
    if (!options.runId) return options;
    const { threadId, resourceId } = this.#getThreadTarget(options);
    const key = threadId ? this.#threadKey(resourceId, threadId) : undefined;

    const state = this.#getState(pubsub);
    const abortController = new AbortController();
    const upstreamAbortSignal = options.abortSignal;
    const abort = () => abortController.abort(upstreamAbortSignal?.reason);
    if (upstreamAbortSignal?.aborted) {
      abort();
    } else {
      upstreamAbortSignal?.addEventListener('abort', abort, { once: true });
    }

    const preparedRun: PreparedThreadRun = {
      ...(key ? { threadKey: key } : {}),
      abortController,
      cleanup: () => upstreamAbortSignal?.removeEventListener('abort', abort),
      cleanupAbortedRun,
      ...(agent ? { agent } : {}),
    };
    state.preparedRunsById.set(options.runId, preparedRun);
    this.#preparedRunsByAbortSignal.set(abortController.signal, preparedRun);
    if (key) this.#ensureThreadControlSubscription(state, pubsub, key);

    if (state.abortedRunIds.has(options.runId)) {
      abort();
    }

    const requestContext = options.requestContext;
    const controllerContext = requestContext?.get('controller');
    if (requestContext && typeof controllerContext === 'object' && controllerContext !== null) {
      const preparedRequestContext = new RequestContext(requestContext.entries());
      // A run started from another run's context reads its own model and pins, not that run's.
      const runControllerContext = claimControllerRunContext(preparedRequestContext, controllerContext, options.runId);
      preparedRequestContext.set('controller', { ...runControllerContext, abortSignal: abortController.signal });
      return {
        ...options,
        abortSignal: abortController.signal,
        requestContext: preparedRequestContext,
      };
    }

    return {
      ...options,
      abortSignal: abortController.signal,
    };
  }

  isRunAborted(runId: string, pubsub?: PubSub): boolean {
    return this.#getState(pubsub).abortedRunIds.has(runId);
  }

  /** @internal The stored signal that follow-up `runId` starts with. */
  storedStartInput(runId: string, pubsub?: PubSub): StoredStartInput | undefined {
    const state = this.#getState(pubsub);
    const draining = state.drainingPendingSignalsByThread.get(state.threadKeysByRunId.get(runId) ?? '');
    return draining?.runId === runId ? draining : undefined;
  }

  /**
   * Whether an abort stopped `runId` while it was waiting on a tool approval or
   * suspension, so that suspension must never be resumed.
   */
  isResumeFenced(runId: string, pubsub?: PubSub): boolean {
    return this.#getState(pubsub).resumeFencedRunIds.has(runId);
  }

  #fenceResume(state: AgentThreadRuntimeState, runId: string): void {
    state.resumeFencedRunIds.delete(runId);
    state.resumeFencedRunIds.add(runId);
    if (state.resumeFencedRunIds.size > MAX_RESUME_FENCED_RUN_IDS) {
      state.resumeFencedRunIds.delete(state.resumeFencedRunIds.values().next().value!);
    }
  }

  /**
   * `fenceResume: false` is for lifecycle teardowns (detach, thread switch) that
   * stop the local segment but leave its parked suspensions answerable.
   */
  abortRun(
    runId: string,
    pubsub?: PubSub,
    options: {
      fenceResume?: boolean;
      /** Closes the stored signals of a parked run this call releases; only called for a storage-backed run. */
      closeStoredRun?: (runId: string) => Promise<unknown> | undefined;
    } = {},
  ): boolean {
    const fenceResume = options.fenceResume ?? true;
    const state = this.#getState(pubsub);
    const preparedRun = state.preparedRunsById.get(runId);
    if (!preparedRun) {
      state.abortedRunIds.add(runId);
      if (fenceResume) this.#fenceResume(state, runId);
      // A run parked on a tool suspension (a question to the user, a pending
      // generation) has no prepared run left to abort, and its completion
      // watcher returned when it suspended, so nothing else frees its thread.
      return this.#releaseParkedRun(state, pubsub, runId, options.closeStoredRun);
    }

    preparedRun.abortController.abort();
    state.abortedRunIds.add(runId);
    // Only a suspension that already existed is fenced. One that parks after the
    // abort (the loop finishing its in-flight tools) stays answerable (#26871).
    if (fenceResume && preparedRun.output?.deref()?.status === 'suspended') this.#fenceResume(state, runId);

    const key = state.threadKeysByRunId.get(runId);
    if (key) {
      const streamId = state.activeThreadRunIds.get(key) === runId ? state.activeThreadStreamIds.get(key) : undefined;
      const record = streamId ? state.threadRunsByStreamId.get(streamId) : undefined;
      const run = state.threadRunsById.get(runId);
      if (run) run.hold.giveBack(runId);
      else this.#releaseThreadLease(pubsub, key, runId);
      void this.#publishTerminal(
        pubsub,
        key,
        {
          type: 'run-aborted',
          runId,
          streamId,
          superseded: record?.ownershipLost?.() || record?.lateRetakeHandoff,
        },
        (run ?? record)?.agent ?? preparedRun.agent,
      );
    }

    return true;
  }

  /**
   * A run parked on a tool suspension: its active segment ended (so it was
   * evicted from `preparedRunsById` by {@link #cleanupPreparedRun}), but its
   * record remains the thread's blocking run until it is resumed or released.
   */
  /** Whether `runId` is parked on a tool suspension in this process. */
  isRunParked(runId: string, pubsub?: PubSub): boolean {
    return this.#isParkedRun(this.#getState(pubsub), runId);
  }

  /** The run parked here that a stop concerns, when another server's run may have taken its thread over. */
  #parkedRunToStop(options: AgentAbortThreadOptions, pubsub?: PubSub): AgentThreadRunRecord<any> | undefined {
    if (options.expectedRunId !== undefined || options.localOnly) return undefined;

    const state = this.#getState(pubsub);
    const record = state.threadRunsById.get(this.getActiveThreadRunId(options, pubsub) ?? '');
    if (!record?.hold.signalsStore) return undefined;

    return this.#isParkedRun(state, record.runId) ? record : undefined;
  }

  /**
   * @internal Does what can't wait for storage, before the caller goes on: holds back an approval and clears queued
   * input. Call `settle` once it is known whether the stop is for this run.
   */
  beginParkedStop(options: AgentAbortThreadOptions, pubsub?: PubSub) {
    const record = this.#parkedRunToStop(options, pubsub);
    if (!record) return undefined;

    const state = this.#getState(pubsub);
    const { runId, agent, hold } = record;
    let decided!: () => void;
    const decision = new Promise<void>(resolve => (decided = resolve));
    const pendingStop = Promise.all([record.pendingStop, decision]);
    record.pendingStop = pendingStop;
    if (options.clearPendingSignals) {
      const key = this.#threadKey(options.resourceId, options.threadId);
      this.#cancelPendingSignals(state, key, undefined, pubsub, this.#threadSignalsStore(state, key), runId);
      this.#notifyThreadEvents(state);
    }

    return {
      runId,
      agent,
      hold,
      isRunHere: (id: string) => state.threadRunsById.has(id),
      settle: (stopsThisRun: boolean) => {
        if (stopsThisRun) this.#fenceResume(state, runId);
        if (record.pendingStop === pendingStop) record.pendingStop = undefined;
        decided();
      },
    };
  }

  /** @internal Set while a stop finds out whether it is for the parked run `runId`. A resume waits for it. */
  pendingStopOf(runId: string, pubsub?: PubSub): Promise<unknown> | undefined {
    return this.#getState(pubsub).threadRunsById.get(runId)?.pendingStop;
  }

  #isParkedRun(state: AgentThreadRuntimeState, runId: string): boolean {
    const record = state.threadRunsById.get(runId);
    return state.suspendedRunIds.has(runId) || record?.lifecycle === 'suspended' || record?.lifecycle === 'suspending';
  }

  /**
   * Release an aborted run that is parked on a tool suspension. Its completion
   * watcher returned when it suspended, so without this the thread keeps it as
   * its blocking run: every later message is queued onto a run that will never
   * resume, and nothing sent after Stop is answered. The run is released the
   * way a finished run is: its records and thread reservation are dropped, then
   * the thread's pending work starts or its lease is given up. A run parked on
   * a tool approval is released the same way: the abort is the decision.
   *
   * A storage-backed run is closed first through `closeStoredRun`, which puts
   * the signals it claimed and never consumed back to pending for the thread,
   * and the thread's pending work is checked once that close settled.
   */
  #releaseParkedRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    runId: string,
    closeStoredRun?: (runId: string) => Promise<unknown> | undefined,
  ): boolean {
    const record = state.threadRunsById.get(runId);
    if (!this.#isParkedRun(state, runId) || !record) return false;
    const storageBacked = this.#isStorageBacked(record);
    const closing = storageBacked ? closeStoredRun?.(runId) : undefined;
    const key = state.threadKeysByRunId.get(runId) ?? this.#threadKey(record.resourceId, record.threadId);
    this.#clearSuspendedRun(state, runId);
    record.lifecycle = 'completed';
    state.displacedRecords.set(record, 'aborted');
    state.threadRunsByStreamId.delete(record.streamId);
    if (state.threadRunsById.get(runId) === record) state.threadRunsById.delete(runId);
    state.threadKeysByRunId.delete(runId);
    if (state.activeThreadRunIds.get(key) !== runId) return true;
    state.activeThreadRunIds.delete(key);
    if (state.activeThreadStreamIds.get(key) === record.streamId) state.activeThreadStreamIds.delete(key);
    // A produced stream's end comes with the run-stream abort the agent publishes once storage canceled the run, which
    // writes the abort parts and a canceled end. An early `run-aborted` here would put those parts after an end.
    if (!record.produced) {
      void this.#publishTerminal(
        pubsub,
        key,
        {
          type: 'run-aborted',
          runId,
          streamId: record.streamId,
          superseded: record.ownershipLost?.() || record.lateRetakeHandoff,
        },
        record.agent,
      );
    }
    if (storageBacked) {
      // As at the end of any storage-backed run, the lease is released unless queued work here takes it, and the
      // check of the store acquires it fresh. A produced run counts as parked once its approval part is read, which
      // can be before its worker saved the suspension under the run's claim: the check waits until that claim is no
      // longer live, so a follow-up doesn't take the lease from the worker. A failed close still waits for the claim.
      const queued = this.#hasPendingThreadWork(state, key);
      if (!queued) this.#releaseEndedStoredRun(state, pubsub, key, record);
      const check = () => void this.#drainPendingSignals(state, pubsub, key, record, { freshLease: !queued });
      const claimReleased = record.produced
        ? this.#waitForRunClaimRelease(record, this.#claimWaitWanted(pubsub, state, key, record))
        : undefined;
      if (closing || record.produced) {
        void Promise.allSettled([closing, claimReleased]).then(([, wait]) => {
          if (wait.status !== 'fulfilled' || wait.value !== false) check();
        });
      } else check();
      return true;
    }
    if (!record.hold.usesLease) {
      void this.#startWaitingInput(state, pubsub, key, record);
    } else if (this.#hasPendingThreadWork(state, key)) {
      void this.#drainPendingSignals(state, pubsub, key, record);
    } else {
      this.#releaseThreadLease(pubsub, key, runId);
      void this.#startNextQueued(state, pubsub, key);
    }
    return true;
  }

  /**
   * The execution another process registered for a run parked here has ended, so nothing executes the run any more.
   * The stale record stops routing the thread's input to it: input sent from now on runs as a new turn here, and
   * forwards that crossed the end are queued again by the terminal handler. (#30190)
   */
  #retireRunEndedElsewhere(
    state: AgentThreadRuntimeState,
    pubsub: PubSub,
    key: string,
    runId: string,
    streamId: string | undefined,
  ): void {
    const record = state.threadRunsById.get(runId);
    if (!record || streamId === undefined || record.registeredElsewhere !== streamId) return;
    record.lifecycle = 'completed';
    this.#clearSuspendedRun(state, runId);
    this.#stopLeaseRenewal(pubsub, runId);
    state.threadRunsByStreamId.delete(record.streamId);
    state.threadRunsById.delete(runId);
    state.threadKeysByRunId.delete(runId);
    if (state.activeThreadRunIds.get(key) === runId) {
      state.activeThreadRunIds.delete(key);
      state.activeThreadStreamIds.delete(key);
    }
    this.#notifyThreadEvents(state);
  }

  /** Release the local run that `runId` superseded, if it superseded one. */
  #releaseRunSupersededBy(
    state: AgentThreadRuntimeState,
    pubsub: PubSub,
    key: string,
    subscription: ThreadControlSubscription,
    runId: string,
  ): void {
    const supersededRunId = subscription.supersedingRunIds.get(runId);
    if (supersededRunId === undefined) return;
    subscription.supersedingRunIds.delete(runId);
    this.#releaseSupersededParkedRun(state, pubsub, key, supersededRunId);
  }

  /**
   * Another runtime ran the thread to an end while this process's run was
   * parked on it. The parked run keeps its record and stays resumable, but it
   * no longer holds the thread: otherwise every later send would be queued
   * onto it, reported delivered, and never run. Queued work starts now, the
   * way it does after a run finishes.
   */
  #releaseSupersededParkedRun(state: AgentThreadRuntimeState, pubsub: PubSub, key: string, runId: string): boolean {
    const record = state.threadRunsById.get(runId);
    if (!record || state.activeThreadRunIds.get(key) !== runId || !this.#isParkedRun(state, runId)) return false;
    state.activeThreadRunIds.delete(key);
    if (state.activeThreadStreamIds.get(key) === record.streamId) state.activeThreadStreamIds.delete(key);
    this.#stopReadingDisplacedRun(state, runId);
    if (this.#keepsSignalsHere(record)) {
      void this.#startWaitingInput(state, pubsub, key, record);
    } else if (this.#hasPendingThreadWork(state, key)) {
      void this.#drainPendingSignals(state, pubsub, key, record);
    } else {
      record.hold.giveBack(runId);
      void this.#startNextQueued(state, pubsub, key);
    }
    return true;
  }

  /**
   * With `autoResumeSuspendedTools`, the next turn is what resumes a run parked on
   * a tool's suspend(): the model reads the user's answer from the new message.
   * The parked run itself never drains its queue, so a message queued onto it
   * would be reported delivered and never run (#30190). Once the run has parked,
   * queued messages start the next turn the way a stream call on the thread
   * would; the parked run keeps its record and stays resumable.
   *
   * Without auto-resume, the message keeps waiting for the explicit resume (an
   * AgentController prompt waits for its answer), and a run parked on a tool
   * approval keeps holding the thread: consent arrives through the approval APIs.
   *
   * Any input starts the turn: a sent message, a continuation, or work queued
   * for after the run (`queueMessage`, `queueSignal`, here, forwarded from
   * another process, or held by another process that sent `queued-input-waiting`). Queued work waits for the thread's run to end (#32093), and
   * a run parked with auto-resume on counts as ended: it waits for the next
   * message and nothing else, so queued work is that message. Every other run
   * still holds queued work: one in flight, one parked without auto-resume, and
   * one parked on an approval.
   */
  async #startQueuedTurnAfterParkedRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
  ): Promise<void> {
    // The options the decision below reads. A resume of this record replaces them (`continueRun`), and can park the
    // run again with auto-resume off while this check awaits; that park checks again with the new options.
    const options = record.streamOptions;
    const storageBacked = this.#isStorageBacked(record);
    const canStart = () =>
      // A resume registers a new record under the run id; that one holds the thread now.
      state.threadRunsById.get(record.runId) === record &&
      record.streamOptions === options &&
      record.lifecycle === 'suspended' &&
      // A resume that another process registered executes the run there; this record only looks parked. A follow-up
      // sent here is only forwarded to that process (`#queueForActiveRun`), which runs the reply turn once.
      !record.registeredElsewhere &&
      // A resume setting up runs the tool again on this run; queued input is its next model input.
      !record.resumeHolds &&
      !record.resumedUntracked &&
      !this.#isApprovalSuspendedRun(state, record.runId) &&
      // Shutdown hands parked runs back as they are; it starts no new turns.
      !state.shutdownStreams.has(record.streamId) &&
      // A storage-backed run's input is a pending or queued row of its thread, read below.
      (storageBacked || record.queuedInputElsewhere === true || this.#hasPendingThreadWork(state, key));
    if (!canStart()) return;
    // A call's own option wins over the agent's default, as when the run was started.
    const autoResume =
      options.autoResumeSuspendedTools ??
      (await record.agent.getDefaultOptions({ requestContext: options.requestContext })).autoResumeSuspendedTools;
    if (!autoResume || !canStart()) return;
    // A step that raises a suspension can end its segment while a sibling tool call of that step still runs. The
    // next turn waits for it rather than run beside it on the thread.
    let owners = this.#runStepOwners(state, record);
    while (canStart() && owners.some(owner => hasRunningRunStep(owner))) {
      await Promise.all(owners.map(owner => new Promise<void>(resolve => whenRunStepsSettle(owner, resolve))));
      owners = this.#runStepOwners(state, record);
    }
    if (!canStart()) return;
    const released = storageBacked
      ? await this.#releaseParkedStoredRunForInput(state, pubsub, key, record, canStart)
      : this.#releaseSupersededParkedRun(state, this.#getPubSub(pubsub), key, record.runId);
    // Queued work held in other processes starts there now, as after the run's end. The lease, if this process still
    // holds it for the run, is taken over from the run.
    if (released) {
      record.queuedInputElsewhere = false;
      this.#publish(pubsub, key, {
        type: 'parked-run-released',
        runId: record.runId,
        streamId: record.streamId,
        sourceId: this.#getSourceId(),
      });
    }
  }

  /**
   * Whether the thread of a storage-backed run has input for it: a pending or queued row (`listPendingSignals` returns
   * both), or a continuation or queued work held here.
   */
  async #hasStoredRunInput(
    state: AgentThreadRuntimeState,
    key: string,
    record: AgentThreadRunRecord<any>,
  ): Promise<boolean> {
    if (this.#hasPendingThreadWork(state, key)) return true;
    const store = await this.#signalsStoreOf(record);
    if (!store) return false;
    return (await store.store.listPendingSignals({ threadId: store.threadId })).length > 0;
  }

  /**
   * `#releaseSupersededParkedRun` for a storage-backed run: its input waits in its store, so the thread is checked
   * as at the end of a run, which starts the next turn with the oldest pending row. The run's signals are closed first,
   * as when a parked run is aborted, so rows it took and never consumed are pending again for that turn. The run keeps
   * its record and stays resumable; a resume keeps the thread's signal run as it finds it. (#30190)
   */
  async #releaseParkedStoredRunForInput(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
    canStart: () => boolean,
  ): Promise<boolean> {
    const inFlight = this.#releasingParkedStoredRuns.get(record);
    if (inFlight) {
      inFlight.again = true;
      return false;
    }
    const release = { again: false };
    this.#releasingParkedStoredRuns.set(record, release);
    let released = false;
    const { runId } = record;
    const holds = () => canStart() && state.activeThreadRunIds.get(key) === runId && this.#isParkedRun(state, runId);
    try {
      for (let attempt = 0; ; attempt++) {
        // One link of the thread's writes, so a cancel either deletes the input before this reads it or runs after
        // the run let go of the thread. The run keeps the thread and its lease until its close committed: until then
        // its taken rows, consumed ones included, would come back to another process's next run.
        const outcome = await state.storedSignals
          .runWrite(key, async (): Promise<'released' | 'kept' | 'retry'> => {
            if (!holds() || !(record.queuedInputElsewhere || (await this.#hasStoredRunInput(state, key, record))))
              return 'kept';
            // A resume that took its hold during the read keeps the run's signals for its next model request.
            if (!holds()) return 'kept';
            // `false`: the run was left open, as when its committed state isn't readable yet or a resume holds it.
            if ((await record.agent.__closeParkedRunSignals?.(runId, { exclusiveOfResume: true })) === false) {
              return 'retry';
            }
            if (!holds()) return 'kept';
            state.activeThreadRunIds.delete(key);
            if (state.activeThreadStreamIds.get(key) === record.streamId) state.activeThreadStreamIds.delete(key);
            this.#stopReadingDisplacedRun(state, runId);
            return 'released';
          })
          .catch(error => {
            this.#logParkedRunReleaseFailure(record, error);
            return 'retry' as const;
          });
        if (outcome === 'kept') return false;
        if (outcome === 'released') {
          released = true;
          break;
        }
        if (attempt >= PARKED_STORED_RUN_RELEASE_RETRY_DELAYS_MS.length) {
          this.#logParkedRunReleaseFailure(record, new Error('The parked run kept the thread after every retry'));
          return false;
        }
        await new Promise(resolve => setTimeout(resolve, PARKED_STORED_RUN_RELEASE_RETRY_DELAYS_MS[attempt]));
      }
    } finally {
      this.#releasingParkedStoredRuns.delete(record);
      if (release.again && !released) {
        this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
      }
    }
    // As at the end of any storage-backed run, the lease is released unless queued work here takes it, and the
    // check of the store acquires it fresh.
    const queued = this.#hasPendingThreadWork(state, key);
    if (!queued) this.#releaseEndedStoredRun(state, pubsub, key, record);
    void this.#drainPendingSignals(state, pubsub, key, record, { freshLease: !queued });
    return true;
  }

  /**
   * Holds a parked run for a resume that is setting up, so input queued meanwhile stays the resumed run's next model
   * input, as it was before parked runs were released for queued input, instead of starting a turn beside the resumed
   * tool. The returned function ends the hold; if the run is still parked then, for example because the resume
   * failed, queued input starts the next turn, unless `startQueuedTurn` is false: a caller whose resume this record
   * doesn't follow, and that left the run parked again, marks the record so queued input keeps waiting. (#30190)
   */
  holdParkedRunForResume(runId: string, pubsub?: PubSub): (options?: { startQueuedTurn?: boolean }) => void {
    const state = this.#getState(pubsub);
    const record = state.threadRunsById.get(runId);
    if (!record) return () => {};
    record.resumeHolds = (record.resumeHolds ?? 0) + 1;
    let held = true;
    return ({ startQueuedTurn = true } = {}) => {
      if (!held) return;
      held = false;
      record.resumeHolds = (record.resumeHolds ?? 1) - 1;
      if (!startQueuedTurn) record.resumedUntracked = true;
      if (record.resumeHolds > 0 || !startQueuedTurn) return;
      const key = this.#threadKey(record.resourceId, record.threadId);
      void this.#startQueuedTurnAfterParkedRun(state, pubsub, key, record).catch(error =>
        this.#logParkedRunReleaseFailure(record, error),
      );
    };
  }

  #startQueuedTurnAfterParkedRunLater(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
  ): void {
    void this.#startQueuedTurnAfterParkedRun(state, pubsub, key, record).catch(error =>
      this.#logParkedRunReleaseFailure(record, error),
    );
  }

  /**
   * The message that triggered the release was already answered `deliver`, so a failure here would otherwise
   * leave it queued on the parked run with no trace.
   */
  #logParkedRunReleaseFailure(record: AgentThreadRunRecord<any>, error: unknown): void {
    record.agent.__getLogger?.()?.error('Could not start the queued turn for a run parked on a suspended tool', {
      runId: record.runId,
      threadId: record.threadId,
      resourceId: record.resourceId,
      error,
    });
  }

  /**
   * The objects the steps of a run register under while they run: the abort signal of its prepared run or current
   * segment, and a durable run's registry entry.
   */
  #runStepOwners(state: AgentThreadRuntimeState, record: AgentThreadRunRecord<any>): object[] {
    const controller = state.preparedRunsById.get(record.runId)?.abortController ?? record.segmentAbortController;
    return [controller?.signal, record.stepOwner?.()].filter(owner => owner !== undefined);
  }

  /**
   * A parked run no longer holds its thread, so its answer resumes it on a new
   * stream. Subscribers reading its open stream, or with it still queued, move on
   * to the runs queued behind it.
   */
  #stopReadingDisplacedRun(state: AgentThreadRuntimeState, runId: string, streamId?: string): void {
    if (streamId === undefined) {
      const record = state.threadRunsById.get(runId);
      if (record) state.displacedRecords.set(record, 'moved-on');
    }
    for (const reader of [...(state.runStreamReaders.get(runId) ?? [])]) {
      if (streamId === undefined || reader.streamId === streamId) reader.stop();
    }
  }

  getActiveThreadRunId(options: AgentThreadIdentityOptions, pubsub?: PubSub): string | undefined {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const activeRunId = state.activeThreadRunIds.get(key);
    if (!activeRunId) return undefined;

    const record = state.threadRunsById.get(activeRunId);
    if (record && !this.#isThreadBlockingRun(state, record)) return undefined;

    return activeRunId;
  }

  /** Same predicate as {@link getActiveThreadRunId}, over every tracked thread. */
  listActiveThreadRuns(pubsub?: PubSub): ActiveThreadRun[] {
    const state = this.#getState(pubsub);
    const runs: ActiveThreadRun[] = [];
    for (const [key, runId] of state.activeThreadRunIds) {
      const record = state.threadRunsById.get(runId);
      if (record && !this.#isThreadBlockingRun(state, record)) continue;
      runs.push({ runId, ...this.#parseThreadKey(key) });
    }
    return runs;
  }

  hasThreadRun(runId: string, pubsub?: PubSub): boolean {
    return this.#getState(pubsub).threadRunsById.has(runId);
  }

  /** The resource and thread a `runId`-only signal or message target resolves to in this process. */
  getThreadRunTarget(runId: string, pubsub?: PubSub): { resourceId?: string; threadId: string } | undefined {
    const record = this.#getState(pubsub).threadRunsById.get(runId);
    return record ? { resourceId: record.resourceId, threadId: record.threadId } : undefined;
  }

  /** Whether the run's original stream is still live and carries its resumed segments. */
  hasRunContinuation(runId: string, pubsub?: PubSub): boolean {
    return this.#getState(pubsub).threadRunsById.get(runId)?.continuation?.canContinue() === true;
  }

  /** Capture whether the currently registered continuation publishes its terminal stream part. */
  captureThreadRunTerminalPublish(runId: string, pubsub?: PubSub): (() => boolean) | undefined {
    return this.#getState(pubsub).threadRunsById.get(runId)?.continuation?.didPublishTerminal;
  }

  getResumableThreadRunSuspension(
    options: AgentSubscribeToThreadOptions & { runId: string; toolCallId?: string },
    pubsub?: PubSub,
  ): AgentThreadRunSuspension | undefined {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const record = state.threadRunsById.get(options.runId);
    const isSuspended = this.#isSuspendedRun(state, options.runId);
    if (!record || state.threadKeysByRunId.get(options.runId) !== key || !isSuspended) {
      return undefined;
    }

    const suspensions = state.suspensionMetadataByRunId.get(options.runId);
    return options.toolCallId ? suspensions?.get(options.toolCallId) : suspensions?.values().next().value;
  }

  /** @internal Restore a suspension consumed while attaching a second observer. */
  __restoreThreadRunSuspension(
    options: AgentSubscribeToThreadOptions & { runId: string },
    suspension: AgentThreadRunSuspension,
    pubsub?: PubSub,
  ): boolean {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const record = state.threadRunsById.get(options.runId);
    if (
      !record ||
      state.threadKeysByRunId.get(options.runId) !== key ||
      (record.lifecycle !== 'suspending' && record.lifecycle !== 'suspended')
    ) {
      return false;
    }
    const lifecycle = record.lifecycle;
    this.#markRunSuspending(state, options.runId, record.streamId, suspension);
    record.lifecycle = lifecycle;
    return true;
  }

  getResumableThreadRun(
    options: AgentSubscribeToThreadOptions & { runId: string; toolCallId?: string },
    pubsub?: PubSub,
  ): { runId: string; toolCallId?: string } | undefined {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const record = state.threadRunsById.get(options.runId);
    const isSuspended = this.#isSuspendedRun(state, options.runId);
    if (!record || state.threadKeysByRunId.get(options.runId) !== key || !isSuspended) {
      return undefined;
    }

    const suspensions = state.suspensionMetadataByRunId.get(options.runId);
    const suspension = options.toolCallId ? suspensions?.get(options.toolCallId) : suspensions?.values().next().value;
    if (options.toolCallId && !suspension) {
      return undefined;
    }

    return { runId: options.runId, toolCallId: options.toolCallId ?? suspension?.toolCallId };
  }

  /**
   * Starts resumes for the same parent run one at a time. A resume mutates the
   * parent's persisted workflow snapshot, so overlapping resumes can each load
   * the same stale snapshot and lose a sibling tool result. Callers still
   * resolve as soon as their resumed stream starts; only the next queued resume
   * waits for the current stream to suspend or finish.
   */
  async queueStreamResume<OUTPUT>(
    runId: string,
    resume: () => Promise<MastraModelOutput<OUTPUT>>,
    pubsub?: PubSub,
  ): Promise<MastraModelOutput<OUTPUT>> {
    const state = this.#getState(pubsub);
    const previousTail = state.resumeTailsByRunId.get(runId) ?? Promise.resolve();
    let resolveStarted!: (output: MastraModelOutput<OUTPUT>) => void;
    let rejectStarted!: (error: unknown) => void;
    const started = new Promise<MastraModelOutput<OUTPUT>>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });

    const resumeTail = previousTail
      .catch(() => {})
      .then(async () => {
        try {
          const output = await resume();
          resolveStarted(output);
          await output._waitUntilFinished();
        } catch (error) {
          rejectStarted(error);
          throw error;
        }
      });
    const settledTail = resumeTail
      .catch(() => {})
      .finally(() => {
        if (state.resumeTailsByRunId.get(runId) === settledTail) {
          state.resumeTailsByRunId.delete(runId);
        }
      });
    state.resumeTailsByRunId.set(runId, settledTail);

    return started;
  }

  abortThread(
    options: AgentAbortThreadOptions,
    pubsub?: PubSub,
    closeStoredRun?: (runId: string) => Promise<unknown> | undefined,
  ): boolean {
    const resolvedPubSub = this.#getPubSub(pubsub);
    const state = this.#getState(resolvedPubSub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const runId = this.getActiveThreadRunId(options, resolvedPubSub);
    // A stale request conditioned on a run that is no longer active must not
    // stop the successor run or clear input queued for it.
    if (options.expectedRunId !== undefined && options.expectedRunId !== runId) return false;
    // Stored rows of a run held elsewhere are cleared by its holder, which checks it still holds the lease. The store
    // keeps the rows of a run that took the thread from this one once its preparation named it the signal run.
    if (options.clearPendingSignals) {
      // A storage-backed run is named once it registers; a clear for one not yet named deletes the thread's rows.
      const forRunId = runId && state.threadRunsById.has(runId) ? runId : undefined;
      this.#cancelPendingSignals(state, key, undefined, pubsub, this.#threadSignalsStore(state, key), forRunId);
    }
    try {
      if (!runId) return false;
      // A run that doesn't have the thread yet may not be its running reply: the agent finds out which run is.
      const stopsReply = !options.expectedRunId && !options.localOnly;
      if (stopsReply && state.enteringRuns.has(runId)) return false;
      if (options.localOnly && this.#isParkedRun(state, runId) && !state.preparedRunsById.has(runId)) {
        this.#releaseSupersededParkedRun(state, resolvedPubSub, key, runId);
        return true;
      }
      const abortOptions = { fenceResume: !options.localOnly, closeStoredRun };
      if (state.preparedRunsById.has(runId)) return this.abortRun(runId, resolvedPubSub, abortOptions);
      const parkedProduced = this.#isParkedRun(state, runId) ? state.threadRunsById.get(runId) : undefined;
      if (
        parkedProduced?.produced &&
        parkedProduced.agent.abortRunStream &&
        state.threadKeysByRunId.get(runId) === key
      ) {
        // A produced run's end comes from its agent's stop, which cancels it in storage and ends its stream, and
        // releases the record here; abortRun alone would only release the record and publish nothing for it.
        return parkedProduced.agent.abortRunStream(runId);
      }
      if (state.threadKeysByRunId.get(runId) === key) {
        // A durable run that already started, from a wake the session did not send (an agent-level signal or
        // notification), reads no recorded abort: its agent's stop ends it here or on the worker executing it.
        // A local teardown leaves it running.
        const startedDurable = state.threadRunsById.get(runId);
        if (
          !options.localOnly &&
          startedDurable?.agent.__hasDurableExecution?.() &&
          startedDurable.agent.abortRunStream
        ) {
          startedDurable.agent.abortRunStream(runId);
          return true;
        }
        // Reserved locally (a sendSignal wake that has not prepared its run yet):
        // record the abort intent so preparation aborts the run before it starts.
        this.abortRun(runId, resolvedPubSub, abortOptions);
        return true;
      }
      if (state.remoteThreadKeysByRunId.get(runId) !== key) return false;
      const streamId = state.activeThreadStreamIds.get(key);
      if (!streamId) return false;
      // A remote owner's run is only stopped when the abort is meant for it. Thread
      // lifecycle transitions abort locally on the way out and must not reach across
      // processes: a follower running `/new` would otherwise kill the owner's run.
      if (options.localOnly) return false;
      this.#publish(resolvedPubSub, key, {
        type: 'run-abort-requested',
        runId,
        streamId,
        ...(options.clearPendingSignals ? { clearPendingSignals: true } : {}),
      });
      return true;
    } finally {
      // Synchronous listeners must see the completed clear/abort, not an intermediate state.
      if (options.clearPendingSignals) this.#notifyThreadEvents(state);
    }
  }

  /** @internal */
  resetForTests() {
    for (const pubsub of [defaultAgentThreadPubSub]) {
      this.#resetState(pubsub);
      void (pubsub as { close?: () => Promise<void> }).close?.();
    }
    defaultAgentThreadPubSub = new EventEmitterPubSub();
  }

  #resetState(pubsub: PubSub) {
    const state = this.#statesByPubSub.get(pubsub);
    if (!state) return;

    state.preparedRunsById.forEach(preparedRun => {
      preparedRun.abortController.abort();
      preparedRun.cleanup();
    });
    for (const subscription of state.threadControlSubscriptions.values()) subscription.unsubscribe();
    state.threadControlSubscriptions.clear();
    state.leaseRenewalTimers.forEach(timer => clearInterval(timer));
    state.leaseRenewalTimers.clear();
    state.leaseDeadlines.forEach(({ timer }) => clearTimeout(timer));
    state.leaseDeadlines.clear();
    state.recentlyEndedStoredRunTimers.forEach(timer => clearTimeout(timer));
    state.recentlyEndedStoredRunTimers.clear();
    state.leaseFences.forEach((fence, runId) => clearRunLeaseFence(runId, fence));
    state.leaseFences.clear();
    state.threadRunsById.clear();
    state.threadRunsByStreamId.clear();
    state.threadKeysByRunId.clear();
    state.remoteThreadKeysByRunId.clear();
    state.remoteAgentIdsByRunId.clear();
    state.unobservedRemoteRunIds.clear();
    state.activeThreadRunIds.clear();
    state.approvalSuspendedRunIds.clear();
    state.suspendedRunIds.clear();
    state.suspensionMetadataByRunId.clear();
    state.signalQueues.clear();
    state.locallyQueuedSignalIdsByThread.clear();
    state.startedSignalIdsByThread.clear();
    state.lostRunsByThread.clear();
    state.pendingIdleSignalsByThread.clear();
    state.storedQueuedTurns.clear();
    state.forwardedIdleSignalsByThread.clear();
    for (const check of state.forwardedIdleLeaseChecks.values()) clearInterval(check);
    state.forwardedIdleLeaseChecks.clear();
    state.sweptLeasedRunIds.clear();
    state.pendingLeaseRenewals.clear();
    state.leaseRetakes.clear();
    state.leaseLostRunIds.clear();
    state.shutdownStreams.clear();
    state.drainingPendingSignalsByThread.clear();
    state.pendingContinuationsByThread.clear();
    state.claimedThreadOwnerDiscoveries.clear();
    state.pendingThreadAdmissions.clear();
    state.storedSignals.clear();
    state.handledIdleSignals.clear();
    state.acceptedIdleMessagesByIdentity.clear();
    state.runPreparations.clear();
    state.claimedQueuedMessages.clear();
    state.registeredStreamIds.clear();
    for (const claim of [...state.claimedThreadOwners.values()]) {
      claim.unsubscribe();
    }
    state.claimedThreadOwners.clear();
    for (const peer of [...state.advertisedThreadPeers.values()]) {
      peer.unsubscribe();
    }
    state.advertisedThreadPeers.clear();
    state.activeThreadStreamIds.clear();
    state.streamSeqByRunId.clear();
    state.watchedThreadStreamIds.clear();
    for (const preparedRun of state.preparedRunsById.values()) {
      if (preparedRun.finalizerToken) this.#threadlessRunFinalizer?.unregister(preparedRun.finalizerToken);
    }
    state.preparedRunsById.clear();
    state.resumeTailsByRunId.clear();
    state.abortedRunIds.clear();
    state.resumeFencedRunIds.clear();
  }

  #cleanupPreparedRun(state: AgentThreadRuntimeState, runId: string, expectedPreparedRun?: PreparedThreadRun) {
    const preparedRun = state.preparedRunsById.get(runId);
    if (expectedPreparedRun && preparedRun !== expectedPreparedRun) {
      expectedPreparedRun.cleanup();
      if (expectedPreparedRun.finalizerToken) {
        this.#threadlessRunFinalizer?.unregister(expectedPreparedRun.finalizerToken);
      }
      return;
    }
    preparedRun?.cleanup();
    if (preparedRun?.finalizerToken) this.#threadlessRunFinalizer?.unregister(preparedRun.finalizerToken);
    const record = state.threadRunsById.get(runId);
    if (preparedRun && record) record.segmentAbortController = preparedRun.abortController;
    state.preparedRunsById.delete(runId);
    state.storedSignals.settlePreRunWaiters(runId);
    state.pendingSignalListenersByRunId.delete(runId);
    state.abortedRunIds.delete(runId);
    if (state.resumeFencedRunIds.has(runId) && preparedRun?.cleanupAbortedRun) {
      // The aborted segment persisted a suspended snapshot. Keep the fence until that
      // snapshot is deleted; if deletion fails the fence stays (bounded by MAX_RESUME_FENCED_RUN_IDS).
      void preparedRun.cleanupAbortedRun().then(
        deleted => {
          if (deleted) state.resumeFencedRunIds.delete(runId);
        },
        () => {},
      );
    }
  }

  #pendingUserMessageChunk(
    runId: string,
    signal: CreatedAgentSignal,
    status: 'pending' | 'queued',
  ): UserMessagePendingChunk | undefined {
    if (signal.type !== 'user' || signal.transient) return;
    const { data } = signal.toDataPart();
    return {
      type: 'data-user-message-pending',
      runId,
      from: ChunkFrom.AGENT,
      transient: true,
      data: { ...data, metadata: { ...data.metadata, status } },
    };
  }

  /**
   * Queues a signal for in-loop draining by a same-agent run that is already in
   * flight here, so it becomes that run's next model input instead of waiting for
   * the run to finish. If the run is parked on a suspension that auto-resume
   * answers, the signal starts the next turn instead.
   */
  #queueForActiveRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
    signal: CreatedAgentSignal,
  ) {
    this.#recordLocallyQueuedSignal(state, key, signal.id);
    this.#recordRunInput(state, key, record.runId, signal);
    if (record.registeredElsewhere) {
      // Another process resumed the run and executes it, so the signal is that execution's input: it admits it from
      // the `signal-enqueued` below, and runs the reply turn itself if the run parked there. No copy stays here: a
      // copy would start a second reply turn once that execution's turn ends and this stale record is released.
      // A user message is held until that execution admits it, like an idle forward: one that ends first never
      // admits it, and its terminal event queues the message here again as a new turn. (#30190)
      const senderKeepsCopy = !!this.#pendingUserMessageChunk(record.runId, signal, 'pending');
      if (senderKeepsCopy) {
        const forwarded = state.forwardedIdleSignalsByThread.get(key) ?? new Map();
        forwarded.set(signal.id, {
          pendingIdle: {
            agent: record.agent,
            signal,
            runId: globalThis.crypto.randomUUID(),
            resourceId: record.resourceId ?? '',
            threadId: record.threadId,
            streamOptions: { ...record.streamOptions, abortSignal: undefined },
          },
          runId: record.runId,
        });
        state.forwardedIdleSignalsByThread.set(key, forwarded);
        this.#ensureThreadControlSubscription(state, pubsub, key);
        this.#watchForwardedIdleLease(state, pubsub, key);
      }
      this.#publish(pubsub, key, {
        type: 'signal-enqueued',
        runId: record.runId,
        signal: this.#serializeSignal(signal),
        sourceId: this.#getSourceId(),
        ...(senderKeepsCopy ? { senderKeepsCopy } : {}),
      });
      return;
    }
    state.signalQueues.enqueue('pending', key, signal);
    this.#publishPendingUserMessage(pubsub, key, record.runId, signal, 'pending');
    this.#notifyPendingSignals(state, key, signal);
    this.#publish(pubsub, key, {
      type: 'signal-enqueued',
      runId: record.runId,
      signal: this.#serializeSignal(signal),
      sourceId: this.#getSourceId(),
    });
    this.#watchThreadRunCompletion(state, pubsub, key, record);
    this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
  }

  /**
   * `#queueForActiveRun` for a run that keeps its signals in storage. Resolves
   * once the row committed; everything the map path announces at once is
   * announced only then. A run that closed in the meantime gets the signal as
   * the thread's next turn.
   */
  async #queueForStoredRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
    signal: CreatedAgentSignal,
    store: SignalsStoreRef,
  ): Promise<void> {
    this.#recordLocallyQueuedSignal(state, key, signal.id);
    let written: 'accepted' | 'run-closed';
    try {
      written = await this.#enqueueStoredSignal(state, key, store, signal, record, false, true);
    } catch (error) {
      this.#forgetLocallyQueuedSignal(state, key, signal.id);
      throw error;
    }
    if (written === 'run-closed') {
      this.#announceLeftoverSignal(state, pubsub, key, record, signal);
      // A run resumed after it let go of the thread parks again without being the thread's signal run, and the
      // check the leftover triggered finds it holding the thread.
      this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
      return;
    }
    this.#publishSignalAvailable(record.agent, record.runId, signal.id);
    this.#publishPendingUserMessage(pubsub, key, record.runId, signal, 'pending');
    this.#notifyPendingSignals(state, key, signal, record.runId);
    this.#publish(pubsub, key, {
      type: 'signal-enqueued',
      runId: record.runId,
      signal: this.#serializeSignal(signal),
      sourceId: this.#getSourceId(),
      stored: true,
    });
    this.#watchThreadRunCompletion(state, pubsub, key, record);
    this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
  }

  /**
   * `signal-enqueued` for a run this runtime holds that keeps its signals in
   * storage. The event says whether its sender stored the signal; when it did
   * not, this runtime is the one that stores it. Resolves once the insert
   * committed, so an event whose insert failed can be delivered again.
   */
  async #admitForwardedStoredSignal(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    subscription: ThreadControlSubscription,
    run: EndedThreadRun,
    data: Extract<AgentThreadStreamRuntimeEvent, { type: 'signal-enqueued' }>,
    store: SignalsStoreRef,
  ) {
    const { runId } = run;
    subscription.admittedSignalIds.add(data.signal.id);
    const signal = createSignal(data.signal);
    if (!data.stored) {
      try {
        if ((await this.#enqueueStoredSignal(state, key, store, signal, run, false, true)) === 'run-closed') {
          // A cancel handled meanwhile deletes the row after it is inserted and announces that itself.
          if (!subscription.cancelledSignalIds.has(signal.id)) {
            this.#announceLeftoverSignal(state, pubsub, key, run, signal);
            const parked = state.threadRunsById.get(runId);
            if (parked) this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, parked);
          }
          return;
        }
      } catch (error) {
        // No row was stored, so a redelivery of the event may store it, unless a cancel named it meanwhile.
        if (!subscription.cancelledSignalIds.has(data.signal.id)) subscription.admittedSignalIds.delete(data.signal.id);
        run.agent
          .__getLogger?.()
          ?.warn?.('Could not store a signal forwarded to a running run', { runId, signalId: signal.id, error });
        throw error;
      }
      // A sender that stored the row announced it itself.
      this.#publishSignalAvailable(run.agent, runId, signal.id);
    }
    if (this.#pendingUserMessageChunk(runId, signal, 'pending')) {
      this.#publish(pubsub, key, { type: 'user-message-admitted', signalId: signal.id, admittedRunId: runId });
    }
    this.#publishPendingUserMessage(pubsub, key, runId, signal, 'pending');
    this.#notifyPendingSignals(state, key, signal, runId);
    const record = state.threadRunsById.get(runId);
    // Input from another process can be the answer a run parked here is waiting for.
    if (record) this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, record);
    // The run ended here but is still the thread's signal run until it is settled, so the insert was accepted for it.
    // Its end-of-run check already ran, so run it again: the signal starts the thread's next turn.
    else void this.#drainPendingSignals(state, pubsub, key, run, { freshLease: true });
  }

  /**
   * Move the signals this runtime queued for a run that is only reserved into
   * the store the run registered with: conditional inserts for the run, in
   * queue order, joining the thread's writes now. Senders waiting for their
   * signal's insert get its outcome. A signal whose insert fails after its
   * sender was answered goes back to the front of the thread's pre-run queue,
   * for the thread's next storage-backed run here to move again. One the store
   * refuses because the run is no longer the thread's signal run is kept for
   * the thread's next run, and the thread is checked as at the end of a run.
   * Resolves once every insert settled; never rejects.
   */
  #moveQueuedSignalsToStore(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    run: EndedThreadRun,
    store: SignalsStoreRef,
  ): Promise<void> {
    const { runId, agent } = run;
    const signals = [...state.signalQueues.take('pre-run', key), ...state.signalQueues.take('pending', key)];
    const waiters = state.storedSignals.takePreRunWaiters(runId);
    const unstored: CreatedAgentSignal[] = [];
    let leftForNextRun = false;
    const inserts = signals.map(signal => {
      const waiter = waiters.take(signal.id);
      return this.#enqueueStoredSignal(state, key, store, signal, { runId, agent }, false, true)
        .then(written => {
          if (written === 'run-closed') leftForNextRun = true;
        })
        .then(
          () => waiter?.resolve(),
          error => {
            if (waiter) {
              this.#forgetLocallyQueuedSignal(state, key, signal.id);
              return waiter.reject(error);
            }
            unstored.push(signal);
            agent
              .__getLogger?.()
              ?.error?.(
                "Could not store a signal sent while its run was starting; it waits in this process for the thread's next run",
                {
                  agentId: agent.id,
                  runId,
                  threadId: run.threadId,
                  resourceId: run.resourceId,
                  signalId: signal.id,
                  error,
                },
              );
          },
        );
    });
    // Waiters whose signal was no longer queued (cancelled, or taken elsewhere) have no insert to wait for.
    waiters.resolveRest();
    return Promise.all(inserts).then(() => {
      if (unstored.length) {
        // In send order, ahead of what was queued for the thread since.
        const later = state.signalQueues.take('pre-run', key);
        for (const signal of [...unstored, ...later]) state.signalQueues.enqueue('pre-run', key, signal);
      }
      if (leftForNextRun) void this.#drainPendingSignals(state, pubsub, key, run, { freshLease: true });
    });
  }

  /**
   * Store as pending rows of the thread, in queue order, the signals this
   * runtime still queues for it with no run to take them, such as one put back
   * after its move into the store failed. Called inside a write of the
   * thread's stored signals. What fails to store stays queued, in order.
   */
  async #storeQueuedSignalsForThread(
    state: AgentThreadRuntimeState,
    key: string,
    store: ThreadSignalsStore,
    endedRun: EndedThreadRun,
  ): Promise<void> {
    const queued = [...state.signalQueues.take('pre-run', key), ...state.signalQueues.take('pending', key)];
    for (const [index, signal] of queued.entries()) {
      try {
        await this.#insertStoredSignal(state, key, store, signal);
      } catch (error) {
        endedRun.agent
          .__getLogger?.()
          ?.error?.("Could not store a signal queued in this process for the thread's next run", {
            agentId: endedRun.agent.id,
            threadId: endedRun.threadId,
            resourceId: endedRun.resourceId,
            signalId: signal.id,
            error,
          });
        const later = state.signalQueues.take('pre-run', key);
        for (const left of [...queued.slice(index), ...later]) state.signalQueues.enqueue('pre-run', key, left);
        return;
      }
    }
  }

  /**
   * For a sender that just queued `signalId` for `runId`, a run only reserved
   * here: settles once that run decided where the signal goes, and, when it
   * moved the signal into its store, once that insert committed. The sender
   * waits for it only when its answer waits for the reservation's outcome.
   */
  #preRunInsertWaiter(state: AgentThreadRuntimeState, runId: string, signalId: string): Promise<void> | undefined {
    if (state.threadRunsById.has(runId) || !state.threadKeysByRunId.has(runId)) return undefined;
    return state.storedSignals.preRunInsertWaiter(runId, signalId);
  }

  /**
   * Release the thread lease of a storage-backed run that gives up its thread
   * here, and remember the run and the owner it held the lease under, so a
   * later end-of-run check of that run takes the lease over from it instead of
   * racing its release, and a signal forwarded to it late is kept for the
   * thread's next turn. A run without a lease is remembered while it may still execute.
   */
  #releaseEndedStoredRun(state: AgentThreadRuntimeState, pubsub: PubSub | undefined, key: string, run: EndedThreadRun) {
    // Read before the release, which forgets the owner the run holds the lease under.
    const leaseOwner = run.leaseOwner ?? this.#threadLeaseOwner(pubsub, run.runId);
    // The run's worker can take the lease back until it settles the run, so a sender in another process may be refused
    // the lease and forward to this run. Keep listening while the run may still hold the lease, checking once per lease TTL.
    const leaseProvider = this.#getLeaseProvider(this.#getPubSub(pubsub));
    const listen = () => {
      clearTimeout(state.recentlyEndedStoredRunTimers.get(key));
      const timer = setTimeout(async () => {
        if (state.recentlyEndedStoredRunTimers.get(key) !== timer) return;
        const mayHold = run.hold.usesLease
          ? await this.#endedRunMayHoldThreadLease(leaseProvider, key, run)
          : await this.#mayStillExecute(run);
        if (state.recentlyEndedStoredRunTimers.get(key) !== timer) return;
        if (mayHold) return listen();
        state.recentlyEndedStoredRunTimers.delete(key);
        this.#releaseUnusedThreadControlSubscription(state, key);
      }, AGENT_THREAD_LEASE_TTL_MS);
      timer.unref?.();
      state.recentlyEndedStoredRunTimers.set(key, timer);
    };
    listen();
    run.hold.giveBack(run.runId, leaseOwner);
    // Only what a follow-up start and a late forward read, not the run's record.
    const { agent, streamOptions, runId, resourceId, threadId, signalsStore, resolveSignalsStore, hold } = run;
    state.storedSignals.rememberEndedRun(
      key,
      { agent, streamOptions, runId, resourceId, threadId, signalsStore, resolveSignalsStore, hold },
      leaseOwner,
    );
  }

  /** A claim that can't be read may still be live. After a shutdown, storage is closed and no answer would come. */
  async #mayStillExecute(run: Pick<EndedThreadRun, 'agent' | 'runId'>): Promise<boolean> {
    if (this.#runHostShuttingDown(run)) return false;
    const claim = await this.readRunClaimInTime(run);
    return claim === 'live' || claim === 'unknown';
  }

  /**
   * Whether a storage-backed run that ended here holds its thread lease, or may still take it back: its worker can
   * reclaim the lease while storage shows a live execution claim for the run, even after another owner held it for a
   * while. A read that fails or doesn't answer in time proves nothing, so it counts as held.
   */
  async #endedRunMayHoldThreadLease(provider: LeaseProvider, key: string, run: EndedThreadRun): Promise<boolean> {
    let owner: string | undefined;
    try {
      owner = await this.#readLeaseOwnerInTime(provider, key);
    } catch {
      return true;
    }
    if (owner !== undefined && threadLeaseRunId(owner) === run.runId) return true;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const readClaim = async () => {
      const store = await run.agent.getMastraInstance?.()?.getStorage?.()?.getStore('workflows');
      if (!store || !(await store.supportsRunFencing())) return false;
      return ((await store.getRunOwnership({ runId: run.runId }))?.leaseExpiresAt ?? null) !== null;
    };
    return Promise.race([
      readClaim(),
      new Promise<boolean>(resolve => (giveUp = setTimeout(() => resolve(true), AGENT_THREAD_LEASE_RENEW_INTERVAL_MS))),
    ])
      .catch(() => true)
      .finally(() => clearTimeout(giveUp));
  }

  /**
   * Wait until the execution claim of a produced run that ended here is no longer live, before a check of its stored
   * leftovers starts a follow-up that takes the thread lease. This process can read the run's end while the run's last
   * step is still settling: the worker that ran it renews and may reclaim the thread lease under the same owner until
   * its settle releases the claim, and a follow-up that took the lease meanwhile makes that worker lose the run, which
   * then ends failed although it finished. A free lease the worker simply takes back. A run settled here releases its
   * claim in this process right after its end, and a run whose claim already lapsed or was released (never dispatched,
   * settled, parked) goes on at once. Without run fencing nothing records the claim, and the run goes on as before.
   *
   * A claim that is live, or that can't be read in time, is read again: the stored input waits in storage meanwhile,
   * so nothing is lost. A dead worker's claim stops being live once its lease expires, so the wait ends on its own.
   * It is given up when `wanted` turns false: the thread's state here was replaced, or another run holds the thread,
   * which then takes the stored input. It is given up too once the run's Mastra shuts down, checked before each read
   * and before the check goes on: an ended run has no record left for the runtime's shutdown to stop, and a follow-up
   * must not start in a process that is stopping. The stored input then waits for the thread's next run.
   * @param wanted - Whether the check this wait guards is still wanted
   * @returns Whether to go on with the check
   */
  async #waitForRunClaimRelease(run: EndedThreadRun, wanted: () => boolean): Promise<boolean> {
    for (;;) {
      if (this.#runHostShuttingDown(run)) return false;
      const claim = await this.readRunClaimInTime(run);
      // Checked again after the read, which can take a while, and before a released claim lets the check go on.
      if (!wanted()) return false;
      if (claim === 'released' || claim === 'unfenced') return true;
      await new Promise(resolve => {
        const retry = setTimeout(resolve, DURABLE_THREAD_CLAIM_POLL_MS);
        retry.unref?.();
      });
    }
  }

  /**
   * One read of a run's execution claim, bounded as {@link #readLeaseOwnerInTime} bounds a lease read: store
   * resolution and the ownership read share one deadline. `unknown` when they fail or don't answer in time, which
   * says nothing about the claim; `unfenced` when storage has no run fencing to record one.
   */
  async readRunClaimInTime(
    run: Pick<EndedThreadRun, 'agent' | 'runId'>,
  ): Promise<'live' | 'released' | 'unknown' | 'unfenced'> {
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const read = (async function readRunClaim() {
      const store = await run.agent.getMastraInstance?.()?.getStorage?.()?.getStore('workflows');
      if (!store || !(await store.supportsRunFencing())) return 'unfenced' as const;
      return (await store.getRunOwnership({ runId: run.runId }))?.live === true
        ? ('live' as const)
        : ('released' as const);
    })();
    return Promise.race([
      read,
      new Promise<'unknown'>(resolve => {
        giveUp = setTimeout(() => resolve('unknown'), AGENT_THREAD_LEASE_RENEW_INTERVAL_MS);
        giveUp.unref?.();
      }),
    ])
      .catch(() => 'unknown' as const)
      .finally(() => clearTimeout(giveUp));
  }

  /**
   * Whether a check that waits for `run`'s claim, for the thread at `key`, is still wanted: the run's Mastra isn't
   * shutting down, the thread's state here is still `state`, and no other run holds the thread.
   */
  #claimWaitWanted(pubsub: PubSub | undefined, state: AgentThreadRuntimeState, key: string, run: EndedThreadRun) {
    return () => {
      if (this.#runHostShuttingDown(run)) return false;
      const active = state.activeThreadRunIds.get(key);
      return (
        this.#statesByPubSub.get(this.#getPubSub(pubsub)) === state && (active === undefined || active === run.runId)
      );
    };
  }

  /** Whether the Mastra instance `run`'s agent belongs to has started shutting down. */
  #runHostShuttingDown(run: Pick<EndedThreadRun, 'agent'>): boolean {
    return run.agent.getMastraInstance?.()?.__shuttingDown === true;
  }

  /**
   * A run's record exists: a storage-backed run moves what was queued here
   * while it was only reserved into its store, joining the thread's writes
   * now, so sends to the registered run stay behind those inserts. Its
   * workflow starts once they committed (see `storedSignalWritesSettled`).
   * Senders still waiting on the run's decision are released.
   */
  #takeQueuedSignalsAtRegistration(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
  ) {
    if (this.#isStorageBacked(record)) {
      // A run registered without its store resolves it only when there is something to move.
      const store = state.signalQueues.hasSignals(key) ? this.#signalsStoreOf(record) : undefined;
      if (store) void this.#moveQueuedSignalsToStore(state, pubsub, key, record, store);
    }
    // The thread has a run again: a signal forwarded late to the run that ended before is not stored for it.
    state.storedSignals.forgetEndedRun(key);
    state.storedSignals.settlePreRunWaiters(record.runId);
  }

  /**
   * Settles once the writes this runtime started for the thread's stored
   * signals so far settled, such as the inserts a run's registration made for
   * what was sent while it was only reserved. A run's workflow starts after
   * them, so its first model request claims those signals.
   */
  storedSignalWritesSettled(store: ThreadSignalsStore, pubsub?: PubSub): Promise<void> | undefined {
    return this.#getState(pubsub).storedSignals.writesSettled(this.#threadKey(store.resourceId, store.threadId));
  }

  /**
   * After a signal whose run closed first was kept as a pending row of the
   * thread (`#enqueueStoredSignal` with `keepWhenClosed`), in the process that
   * started that run: present it, then run the end-of-run check again, since
   * the run's own check may have found nothing.
   */
  #announceLeftoverSignal(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    endedRun: EndedThreadRun,
    signal: CreatedAgentSignal,
  ): void {
    this.#publishPendingUserMessage(pubsub, key, endedRun.runId, signal, 'pending');
    void this.#drainPendingSignals(state, pubsub, key, endedRun, { freshLease: true });
  }

  /**
   * Hand a signal to a run another process holds. When this sender may store
   * for it (see `#runSignalsStore`), the row is inserted here and the event
   * only carries bookkeeping; otherwise the process holding the run stores it
   * when the event arrives. Returns `false` when the store reports that run
   * closed.
   */
  async #forwardSignal(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    agent: Agent<any, any, any, any>,
    runId: string,
    signal: CreatedAgentSignal,
    queued = false,
    knownStore?: ThreadSignalsStore,
    /** What the turn of a queued signal runs with. */
    turn?: QueuedTurn,
  ): Promise<boolean> {
    const target = forwardedSignalRunId(runId);
    const store = knownStore ?? (await this.#runSignalsStore(state, agent, target, key));
    if (store) {
      const to = { runId: target, agent };
      if ((await this.#enqueueStoredSignal(state, key, store, signal, to, queued, false, turn)) === 'run-closed') {
        return false;
      }
      // The hint makes the run's model request step claim again, cutting a reasoning-only request short, and a
      // queued row is one that claim never returns.
      if (!queued) this.#publishSignalAvailable(agent, target, signal.id);
      this.#recordLocallyQueuedSignal(state, key, signal.id);
      state.locallyQueuedSignalIdsByThread.get(key)?.set(signal.id, target);
    }
    await this.#publishAndWait(pubsub, key, {
      type: 'signal-enqueued',
      runId,
      signal: this.#serializeSignal(signal),
      sourceId: this.#getSourceId(),
      ...(store ? { stored: true } : {}),
      ...(queued ? { queued: true, turn } : {}),
    }).catch(error => {
      // A queued row is durable, but a queued signal the owner never stored is only in this event.
      if (queued && !store) throw error;
    });
    return true;
  }

  /**
   * Whether a sender here may store a signal itself for `runId`, a run this
   * process does not hold, decided without resolving anything: the run is one
   * of the same agent that announced it keeps its signals in storage, and the
   * agent's memory is a fixed instance. A run held here, or any other run, is
   * reached through the event its holder stores or queues from.
   */
  #mayStoreForRunHeldElsewhere(
    state: AgentThreadRuntimeState,
    agent: Agent<any, any, any, any>,
    runId: string,
  ): boolean {
    if (state.threadRunsById.has(runId) || state.threadKeysByRunId.has(runId)) return false;
    return (
      state.remoteAgentIdsByRunId.get(runId) === agent.id &&
      state.storedSignals.isRemoteRunStored(runId) &&
      maySignalsBeStored(agent) &&
      agent.__hasFixedMemory?.() === true
    );
  }

  /**
   * Hand `signal` to `ownerRunId`, a run another process holds. Queued input must wait for that run to end, so it is
   * never a row the run would claim: for a storage-backed run it is stored as a queued row, otherwise it travels as a
   * marked event its holder queues, and a failed publish of that event rejects. Other input is stored for a
   * storage-backed run and published otherwise, ignoring publish failure. Answers false only when the storage-backed
   * run ended before it took the row.
   */
  async #forwardToOwner(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    agent: Agent<any, any, any, any>,
    ownerRunId: string,
    signal: CreatedAgentSignal,
    queued: boolean,
    streamOptions: AgentExecutionOptions<any> = {},
  ): Promise<boolean> {
    const target = forwardedSignalRunId(ownerRunId);
    const turn = queued ? createQueuedTurn(agent, streamOptions) : undefined;
    if (this.#mayStoreForRunHeldElsewhere(state, agent, target)) {
      // The evented engine keeps queued input durable: a queued row the owner's run never claims and the store
      // makes pending when that run ends, so a crash of the owner does not lose it.
      return this.#forwardSignal(state, pubsub, key, agent, ownerRunId, signal, queued, undefined, turn);
    }
    const published = this.#publishAndWait(pubsub, key, {
      type: 'signal-enqueued',
      runId: ownerRunId,
      signal: this.#serializeSignal(signal),
      sourceId: this.#getSourceId(),
      ...(queued ? { queued: true, turn } : {}),
    });
    await (queued ? published : published.catch(() => {}));
    return true;
  }

  /**
   * Where `runId` keeps its signals as far as this process knows: the
   * decision on its record here (none for a run only reserved here), or, for
   * a run another process holds that passes `#mayStoreForRunHeldElsewhere`,
   * the agent's store when it is shared by every process. A process without
   * the run's request context never resolves a memory given as a function.
   */
  async #runSignalsStore(
    state: AgentThreadRuntimeState,
    agent: Agent<any, any, any, any>,
    runId: string,
    key: string,
  ): Promise<ThreadSignalsStore | undefined> {
    if (state.threadRunsById.has(runId) || state.threadKeysByRunId.has(runId)) {
      const record = state.threadRunsById.get(runId);
      return record && this.#isStorageBacked(record) ? await this.#signalsStoreOf(record) : undefined;
    }
    const thread = this.#mayStoreForRunHeldElsewhere(state, agent, runId) ? threadOfKey(key) : undefined;
    const store = thread ? await resolveThreadSignalsStore(agent, thread) : undefined;
    return store?.store.pendingSignalsSharedAcrossProcesses ? store : undefined;
  }

  /** Whether `run` keeps its signals in storage, resolved or not. */
  #isStorageBacked(run: Pick<EndedThreadRun, 'signalsStore' | 'resolveSignalsStore'>): boolean {
    return !!(run.signalsStore || run.resolveSignalsStore);
  }

  /** Whether another run holds the thread here without a lease. The lease is free then, but the thread isn't. */
  #isHeldHereWithoutLease(state: AgentThreadRuntimeState, key: string, runId: string): boolean {
    const current = state.threadRunsById.get(state.activeThreadRunIds.get(key) ?? '');
    if (!current || current.runId === runId || current.hold.usesLease) return false;
    return this.#isThreadBlockingRun(state, current);
  }

  /** A fast approval can resume a run here before its second `run-suspended` arrives (`announceThreadAvailable`). */
  #hasResumedHere(state: AgentThreadRuntimeState, runId: string, suspendedStreamId?: string): boolean {
    const record = state.threadRunsById.get(runId);
    if (record?.lifecycle !== 'running' || record.hold.usesLease) return false;
    if (record.registeredElsewhere !== undefined) return false;

    // A produced stream is still read here after its workers parked it, so that record only looks resumed.
    const isReadingParkedStream = record.produced && record.streamId === suspendedStreamId;
    return !isReadingParkedStream;
  }

  /** Whether what was sent to `run` waits here, with no lease to hand on. So for a read-only run, or one in memory. */
  #keepsSignalsHere(run: EndedThreadRun): boolean {
    return !run.hold.usesLease && !this.#isStorageBacked(run);
  }

  /**
   * Where `run` keeps its signals: its store, or, for a run registered without
   * it, a resolution that is kept once it succeeds and shared by the calls
   * made while it is pending. `undefined` for a run that keeps them in this
   * runtime's queues.
   */
  #signalsStoreOf(run: Pick<EndedThreadRun, 'signalsStore' | 'resolveSignalsStore'>): SignalsStoreRef | undefined {
    const resolve = run.resolveSignalsStore;
    if (run.signalsStore || !resolve) return run.signalsStore;
    const pending = this.#storeResolutions.get(run);
    if (pending) return pending;
    const resolving = Promise.resolve()
      .then(resolve)
      .catch(() => undefined)
      .then(store => {
        // A failure is not kept: the next call resolves again.
        this.#storeResolutions.delete(run);
        if (store) run.signalsStore = store;
        return store;
      });
    this.#storeResolutions.set(run, resolving);
    return resolving;
  }

  /**
   * Insert a signal as a pending row of the thread, behind this process's
   * earlier writes for it. With `to` the row is only inserted while that run
   * is the thread's signal run, and a thread without a row rejects. With
   * `keepWhenClosed`, a run that closed first leaves the signal as a pending
   * row for the thread's next turn, inserted in the same write: a cancel
   * handled after this call is ordered after that insert too, so it deletes
   * the row. The answer is still `run-closed`.
   */
  #enqueueStoredSignal(
    state: AgentThreadRuntimeState,
    key: string,
    storeRef: SignalsStoreRef,
    signal: CreatedAgentSignal,
    to?: { runId: string; agent: Agent<any, any, any, any> },
    queued = false,
    keepWhenClosed = false,
    turn?: QueuedTurn,
  ): Promise<'accepted' | 'run-closed'> {
    return state.storedSignals.runWrite(key, async () => {
      const store = storeRef instanceof Promise ? await storeRef : storeRef;
      if (!store) {
        throw new Error(
          `The memory storage that keeps the signals of ${describeThreadKey(key)} could not be resolved, so the signal was not stored`,
        );
      }
      const written = await this.#insertStoredSignal(state, key, store, signal, to, queued, turn);
      if (written === 'run-closed' && keepWhenClosed) {
        await this.#insertStoredSignal(state, key, store, signal, undefined, false, turn);
      }
      return written;
    });
  }

  /** The insert of `#enqueueStoredSignal`, for a caller already inside a write of the thread's stored signals. */
  async #insertStoredSignal(
    state: AgentThreadRuntimeState,
    key: string,
    store: ThreadSignalsStore,
    signal: CreatedAgentSignal,
    to?: { runId: string; agent: Agent<any, any, any, any> },
    queued = false,
    turn?: QueuedTurn,
  ): Promise<'accepted' | 'run-closed'> {
    const signalMessage = signal.toDBMessage({ threadId: store.threadId, resourceId: store.resourceId });
    // Rows sort by `createdAt`. A queued message keeps its place in the queue, whatever time its sender gave it: that
    // one stays in the signal.
    const message = turn ? { ...withQueuedTurn(signalMessage, turn), createdAt: new Date() } : signalMessage;
    const recordAccepted = state.storedSignals.stampNewRow(key, message);
    const written = await store.store.enqueuePendingSignal({
      message,
      ...(to ? { toRunId: to.runId } : {}),
      ...(queued ? { queued: true } : {}),
    });
    if (written === 'thread-not-found') {
      throw new Error(
        `Thread ${store.threadId} of resource ${store.resourceId} was not found in the memory storage of agent ${to?.agent.id}, so the signal was not stored`,
      );
    }
    if (written === 'accepted') recordAccepted();
    return written;
  }

  /**
   * Tell the process running `runId`'s model request that a row for it committed, on the transport its abort
   * requests travel on, where every executing process listens. The row reaches the run's next drain either way, so
   * a failed publish changes nothing the sender is told.
   */
  #publishSignalAvailable(agent: Agent<any, any, any, any>, runId: string, signalId: string): void {
    const logWarning = (error: unknown) =>
      agent.__getLogger?.()?.warn?.('Could not announce a stored signal to the run executing it', {
        runId,
        signalId,
        error,
      });
    try {
      const pubsub = agent.__getStreamBus()?.forRun(agent.__usesSharedRunLog()).pubsub;
      if (pubsub) void publishSignalAvailable(pubsub, runId, signalId).catch(logWarning);
    } catch (error) {
      logWarning(error);
    }
  }

  /**
   * The store of the thread's signals as far as this process knows: the
   * decision of the run it registered there or of the follow-up turn it is
   * starting there, or, when it holds none, the calling agent's when its
   * memory is a fixed instance and the thread's run is known to keep its
   * signals in storage (a run another process announced so, or, on an idle
   * thread, the storage-backed run that last ended here). A
   * memory given as a function is never resolved without the run's request
   * context, so on an idle thread its stored rows wait for the thread's next
   * run and a cancel reports no id for them.
   */
  #threadSignalsStore(
    state: AgentThreadRuntimeState,
    key: string,
    agent?: Agent<any, any, any, any>,
  ): SignalsStoreRef | undefined {
    const runId = state.activeThreadRunIds.get(key);
    const record = runId ? state.threadRunsById.get(runId) : undefined;
    const recordStore = record && this.#signalsStoreOf(record);
    if (recordStore) return recordStore;
    // A message queued here is in storage even when the run on the thread keeps its own signals elsewhere.
    const [queued] = state.storedQueuedTurns.get(key)?.values() ?? [];
    if (queued) {
      const picked = this.#startHold(queued.agent, key, queued.streamOptions, queued.agent.getPubSub());
      return picked instanceof Promise ? picked.then(hold => hold.signalsStore) : picked.signalsStore;
    }
    if (record) return undefined;
    // A follow-up waiting for the thread's lease has no record yet, and its first claim takes every pending row.
    const draining = state.drainingPendingSignalsByThread.get(key);
    if (runId && draining?.runId === runId) return draining.store;
    const storageBacked = runId
      ? state.storedSignals.isRemoteRunStored(runId)
      : state.storedSignals.endedRun(key) !== undefined;
    const thread =
      storageBacked && agent && maySignalsBeStored(agent) && agent.__hasFixedMemory?.() ? threadOfKey(key) : undefined;
    return thread ? resolveThreadSignalsStore(agent, thread).catch(() => undefined) : undefined;
  }

  #publishPendingUserMessage(
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    signal: CreatedAgentSignal,
    status: 'pending' | 'queued',
  ) {
    const chunk = this.#pendingUserMessageChunk(runId, signal, status);
    if (chunk) this.#publish(pubsub, key, { type: 'user-message-presentation', runId, chunk });
  }

  #publishCancelledUserMessages(pubsub: PubSub | undefined, key: string, signalIds: string[]) {
    for (const id of signalIds) {
      this.#publish(pubsub, key, {
        type: 'user-message-presentation',
        chunk: { type: 'data-user-message-cancelled', runId: '', from: ChunkFrom.AGENT, transient: true, data: { id } },
      });
    }
  }

  async #persistSignal({ signal, resourceId, threadId, memory: callMemory }: SignalToSave) {
    // Transient signals are delivery-only: never save them as messages, even when the
    // active-behavior asked to persist. Honored here (not just in the memory layer) so it holds
    // for any memory implementation, including ones without a signal-aware save filter.
    if (signal.transient) return;
    const memory = await callMemory.load();
    if (!memory) return;
    const message = signal.toDBMessage({ resourceId, threadId });
    await persistGeneratedMessages(memory, { messages: [message] }, [message.id]);
  }

  #broadcastPersistedSignal(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    { agent, signal, resourceId, threadId }: IdleSignal,
    hold: ThreadHold,
  ) {
    const agentId = agent.id;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => {
      finish = resolve;
    });
    // Mirror the shape every real `start` emitter uses (see loop/workflows/stream.ts).
    // The messageId is derived from the signal id rather than reused verbatim so
    // consumers keying messages by id don't collide with the persisted signal row.
    const startChunk: ChunkType = {
      type: 'start',
      runId,
      from: ChunkFrom.AGENT,
      payload: { id: agentId, messageId: `persisted-signal:${signal.id}` },
    };
    const parts: any[] = [
      startChunk,
      { ...signal.toDataPart(), runId },
      {
        type: 'finish',
        runId,
        from: ChunkFrom.AGENT,
        payload: {
          stepResult: { reason: 'stop' },
          output: {
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          },
        },
      },
    ];
    const output = {
      runId,
      status: 'running',
      fullStream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
          finish();
        },
      }),
      _waitUntilFinished: () => finished,
    } as MastraModelOutput<any>;
    const { streamId, streamSeq } = this.#nextStreamIdentity(state, runId);
    const {
      output: outputForSubscribers,
      createSubscriberStream,
      startBroadcast,
      broadcastFinished,
    } = this.#withBroadcastStream(output, pubsub, key, streamId);
    const record: AgentThreadRunRecord<any> = {
      agent: { id: `persisted-signal:${signal.id}` } as Agent<any, any, any, any>,
      output: outputForSubscribers,
      runId,
      streamId,
      streamSeq,
      // It only shows the signal, so a shutdown has nothing to hand back for it.
      hold: new LeaseThreadHold({ runtime: this, thread: { pubsub: this.#getPubSub(pubsub), key, threadId }, agent }),
      lifecycle: 'running',
      threadId,
      resourceId,
      streamOptions: {},
      createSubscriberStream,
    };

    state.threadRunsById.set(runId, record);
    state.threadRunsByStreamId.set(streamId, record);
    state.registeredStreamIds.set(streamId, true);
    state.threadKeysByRunId.set(runId, key);
    // A different turn may have started while the idle signal was being saved.
    const activeRunId = state.activeThreadRunIds.get(key);
    if (!activeRunId || activeRunId === runId) {
      state.activeThreadStreamIds.set(key, streamId);
    }
    const registered = this.#publishAndWait(pubsub, key, {
      type: 'run-registered',
      runId,
      streamId,
      streamSeq,
      sourceId: this.#getSourceId(),
      agentId,
    });
    void registered.then(startBroadcast, startBroadcast);
    // Wait for the local stream to finish AND for every stream-part publish to
    // land before publishing `run-completed`: the terminal event must not
    // overtake the parts on the wire, or a deferred subscriber flushes an
    // empty buffer and drops the late parts.
    void Promise.allSettled([outputForSubscribers._waitUntilFinished(), broadcastFinished]).then(() => {
      setTimeout(() => {
        state.threadRunsByStreamId.delete(streamId);
        if (state.threadRunsById.get(runId) === record) {
          state.threadRunsById.delete(runId);
          state.threadKeysByRunId.delete(runId);
        }
        if (state.activeThreadRunIds.get(key) === runId && state.activeThreadStreamIds.get(key) === streamId) {
          state.activeThreadRunIds.delete(key);
          state.activeThreadStreamIds.delete(key);
        }
        if (state.shutdownStreams.has(streamId)) return;
        hold.giveBack(runId);
        // The signal this run rebroadcasts is persisted by definition.
        // The signal this run rebroadcasts is persisted by definition, so once
        // run-completed lands its entries can leave the topic.
        void this.#publishTerminal(
          pubsub,
          key,
          { type: 'run-completed', runId, streamId, persisted: true, status: 'success' },
          agent,
        )
          .then(published =>
            published
              ? this.#getPubSub(pubsub).trimTopic(this.#threadTopic(key), { runId, retainTerminalEvents: true })
              : undefined,
          )
          .catch(() => {});
      }, 0);
    });
  }

  async #persistAndBroadcastIdleSignal(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    save: IdleSignal,
    asking?: Promise<HolderAnswer | undefined>,
  ) {
    if (save.signal.transient) return;

    state.persistingIdleRunIds.add(runId);
    try {
      const answer = asking && (await asking);
      if (answer) return;

      await this.#persistSignal(save);
      const picked = save.pickHold();
      const hold = picked instanceof Promise ? await picked : picked;
      this.#broadcastPersistedSignal(state, pubsub, key, runId, save, hold);
    } finally {
      state.persistingIdleRunIds.delete(runId);
    }
  }

  #persistIfAnswered(accepted: Promise<SendAgentSignalAccepted<any> | undefined>, save: SignalToSave): Promise<void> {
    const persisted = accepted.then(answer => (answer?.action === 'persist' ? this.#persistSignal(save) : undefined));
    void persisted.catch(() => {});
    return persisted;
  }

  /** Saves or drops a signal for an idle thread, unless a run of another server is on it. */
  #sendWithoutWaking<OUTPUT>(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    { save, message, idleBehavior }: { save: IdleSignal; message: ThreadMessage; idleBehavior: 'persist' | 'discard' },
  ): SendAgentSignalResult<OUTPUT> {
    const { signal } = save;
    // Transient signals are never saved as messages, so an idle `persist` behavior drops
    // them entirely (no store, no broadcast) — report that as `discard`, not `persist`.
    const saves = idleBehavior === 'persist' && !signal.transient;
    const whenIdle = { action: saves ? ('persist' as const) : ('discard' as const) };

    // Nobody is asked when the answer changes nothing. A run known here is another agent's.
    const answerMatters = idleBehavior !== message.ifActive || message.onlyRunId !== undefined;
    const seemsIdle = !state.activeThreadRunIds.has(key);
    const picked = answerMatters && seemsIdle ? save.pickHold() : undefined;
    const asking =
      picked instanceof Promise ? picked.then(hold => hold.sendToHolder(message)) : picked?.sendToHolder(message);

    const persistedHere = saves
      ? this.#persistAndBroadcastIdleSignal(state, pubsub, key, runId, save, asking)
      : undefined;
    void persistedHere?.catch(() => {});

    if (!asking) {
      const accepted = Promise.resolve(whenIdle);
      return persistedHere ? { signal, persisted: persistedHere, accepted } : { signal, accepted };
    }

    const byRun = asking.then(answer => {
      // Storing the signal recorded its id. Without an open control subscription nothing else forgets it.
      if (!state.threadControlSubscriptions.has(key)) this.#forgetLocallyQueuedSignal(state, key, signal.id);
      return answer?.accepted;
    });
    const accepted = byRun.then(answer => answer ?? whenIdle);
    void accepted.catch(() => {});

    const maySave = !signal.transient && (saves || message.ifActive === 'persist');
    if (!maySave) return { signal, accepted };

    const persistedForRun = this.#persistIfAnswered(byRun, { ...save, signal: message.signal });
    const persisted = Promise.all([persistedForRun, persistedHere]).then(() => {});
    void persisted.catch(() => {});
    return { signal, accepted, persisted };
  }

  #dropReservation(state: AgentThreadRuntimeState, key: string, runId: string): void {
    if (state.activeThreadRunIds.get(key) === runId) {
      state.activeThreadRunIds.delete(key);
      state.signalQueues.discardPreRunQueue(key);
    }
    state.threadKeysByRunId.delete(runId);
    state.storedSignals.settlePreRunWaiters(runId);
  }

  /**
   * Evict SUSPENDED records parked longer than {@link AGENT_SUSPENDED_RUN_TTL_MS}.
   * Called lazily on each registration so cleanup is proportional to activity and
   * zero-cost when idle — mirrors the internal-workflow registry sweep. Bounds the
   * records left behind by abandoned suspends and by resumes that land on a
   * different instance (which never clean the origin instance's record).
   *
   * An expiring record only proves that this runtime no longer owns warm state.
   * Another instance may have resumed the same runId and taken over its lease, so
   * cleanup must remain local: stop this runtime's renewal timer and let an
   * abandoned lease expire naturally instead of releasing or broadcasting a
   * terminal event that could disrupt the resumed run.
   */
  #sweepStaleSuspendedRecords(state: AgentThreadRuntimeState, pubsub: PubSub | undefined) {
    const now = Date.now();
    for (const [runId, sweptAt] of state.sweptLeasedRunIds) {
      if (now - sweptAt > AGENT_THREAD_LEASE_TTL_MS && !state.pendingLeaseRenewals.has(runId)) {
        state.sweptLeasedRunIds.delete(runId);
      }
    }
    for (const [streamId, record] of state.threadRunsByStreamId) {
      if (record.lifecycle !== 'suspended' || record.suspendedAt === undefined) continue;
      if (now - record.suspendedAt <= AGENT_SUSPENDED_RUN_TTL_MS) continue;
      state.threadRunsByStreamId.delete(streamId);
      state.watchedThreadStreamIds.delete(streamId);
      // Dropping the record is not the run's end, so its stream keeps no ended-here mark.
      state.registeredStreamIds.delete(streamId);
      // A same-instance resume re-registers the run under a newer streamId, so a
      // record that is no longer the run's current record is just the superseded
      // older stream: dropping its stream entry above is enough. Only the current
      // record (an abandoned suspend) gets the full run-level teardown below.
      if (state.threadRunsById.get(record.runId) !== record) continue;
      const staleKey = this.#threadKey(record.resourceId, record.threadId);
      state.threadRunsById.delete(record.runId);
      state.threadKeysByRunId.delete(record.runId);
      this.#clearSuspendedRun(state, record.runId);
      this.#stopLeaseRenewal(this.#getPubSub(pubsub), record.runId);
      state.sweptLeasedRunIds.set(record.runId, now);
      state.displacedRecords.set(record, 'moved-on');
      // A run parked across its suspension keeps its stream open, so subscribers
      // reading it would never reach the runs queued behind it. Only this record's
      // stream: a subscriber may be reading another instance's resume of the run.
      this.#stopReadingDisplacedRun(state, record.runId, streamId);
      if (
        state.activeThreadRunIds.get(staleKey) === record.runId &&
        state.activeThreadStreamIds.get(staleKey) === streamId
      ) {
        state.activeThreadRunIds.delete(staleKey);
        state.activeThreadStreamIds.delete(staleKey);
      }
      this.#releaseUnusedThreadControlSubscription(state, staleKey);
    }
  }

  /**
   * @internal The thread stream this process holds for `runId`. A stream continued with `continueRun` keeps the id
   * it was registered with, which `continueRun` does not return because its callers only need to know whether it
   * continued. Read it right after `continueRun` returns `true`: a later registration of the run replaces it.
   */
  getThreadRunStreamId(runId: string, pubsub?: PubSub): string | undefined {
    return this.#getState(pubsub).threadRunsById.get(runId)?.streamId;
  }

  /**
   * @internal Whether the thread stream this process holds for `runId` is written by the run's producers. A resume
   * that continues the stream with `continueRun` keeps that mode, so it reads it here for the claim it dispatches.
   */
  isThreadRunProduced(runId: string, pubsub?: PubSub): boolean {
    return this.#getState(pubsub).threadRunsById.get(runId)?.produced === true;
  }

  /**
   * @internal The claim generation of the execution producing the thread stream this process holds for `runId`, so a
   * caller can tell it from a newer stream another process registered for the run.
   */
  getThreadRunGeneration(runId: string, pubsub?: PubSub): number | undefined {
    return this.#getState(pubsub).threadRunsById.get(runId)?.generation;
  }

  /**
   * Keep the run's open thread stream for a resume in the process that registered it, instead of registering a new
   * one. Returns `false` when the stream cannot continue, so the caller registers a new stream.
   */
  continueRun<OUTPUT>(
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub?: PubSub,
    claim?: AgentThreadRunClaim & { generation?: number },
  ): boolean {
    const state = this.#getState(pubsub);
    this.#sweepStaleSuspendedRecords(state, pubsub);
    const existing = state.threadRunsById.get(output.runId);
    const named = this.#getThreadTarget(streamOptions);
    // A resume can name only its run, as Inngest's `approveToolCall({ runId, toolCallId })` does. It continues on the
    // thread the run holds; otherwise the answered approval stays recorded and the run never gives up the thread
    // to a follow-up queued behind it. (#30190)
    // A resume that names another resource is not this run's; it keeps the old path and registers separately.
    const continuesOwnThread =
      !named.threadId &&
      existing !== undefined &&
      (named.resourceId === undefined || named.resourceId === existing.resourceId);
    const { threadId, resourceId } = continuesOwnThread ? existing : named;
    if (!threadId) return false;
    const key = this.#threadKey(resourceId, threadId);
    if (
      !existing?.continuation?.canContinue() ||
      existing.agent !== agent ||
      existing.threadId !== threadId ||
      existing.resourceId !== resourceId ||
      state.activeThreadRunIds.get(key) !== output.runId ||
      state.activeThreadStreamIds.get(key) !== existing.streamId ||
      (output.status !== 'running' && output.status !== 'suspended') ||
      existing.lifecycle === 'completed' ||
      existing.lifecycle === 'failed' ||
      existing.lifecycle === 'aborted'
    ) {
      return false;
    }

    const resumedToolCallId = (streamOptions as AgentExecutionOptions<OUTPUT> & { toolCallId?: string }).toolCallId;
    if (resumedToolCallId) this.#clearSuspendedToolCall(state, output.runId, resumedToolCallId);
    else this.#clearSuspendedRun(state, output.runId);
    existing.lifecycle = 'running';
    // A resume that names no thread keeps the run's thread and resource, and the memory settings it does not pass
    // itself, so the turns it starts later keep them too.
    const resumeOptions = keepRunAutoResume(streamOptions, existing.streamOptions);
    existing.streamOptions = continuesOwnThread
      ? {
          ...resumeOptions,
          memory: resumeMemoryOnOwnThread({
            run: existing.streamOptions.memory,
            resume: streamOptions.memory,
            threadId,
            resourceId,
          }),
        }
      : resumeOptions;
    existing.currentSegmentOutput = output;
    if (claim?.generation !== undefined) existing.generation = claim.generation;
    if (claim?.ownershipLost) existing.ownershipLost = claim.ownershipLost;
    if (claim?.stepOwner) existing.stepOwner = claim.stepOwner;
    // Resume callers may only send an approval and never read this segment.
    // Drain its native output so completion and subsequent approvals advance.
    void output.consumeStream();
    return true;
  }

  /**
   * A parked run whose lease lapsed keeps its record (its snapshot is still needed) but holds no
   * lease, renewal or deadline. A resume can start executing before it re-registers, and non-strict
   * registration runs on even when another owner holds the lease, so the resume must take the lease
   * here, before it calls the model or tools. The lease is taken under the owner the run held it with,
   * since its renewals use that owner. It is a no-op when this process has no record of the run that is
   * the thread's active run, or the parked run still holds (and renews) its lease. The record is parked,
   * except for a produced run resumed with a generation: its record may still be running or parking,
   * because the resume claimed the stored suspension before this process's reader reached it.
   *
   * A durable resume passes its claim's `generation`. The lease then moves to that generation's owner, whether the
   * parked run still renews it or it lapsed, the way a resume registered in another process takes it. The lease is
   * then under the owner a worker carrying the resume's claim renews it as, before the resume is dispatched. When the
   * owner does not change (no generation, or a pubsub whose owners carry none), this keeps the behavior above.
   *
   * @throws AgentThreadLeaseConflictError when another run now holds the thread, so the resume is
   * refused and the run stays parked.
   */
  async reacquireParkedRunLease(runId: string, pubsub?: PubSub, generation?: number): Promise<void> {
    let settle!: (refused: boolean) => void;
    const refused = new Promise<boolean>(resolve => (settle = resolve));
    const moves = this.#getState(pubsub).parkedLeaseMoves;
    moves.set(runId, (moves.get(runId) ?? 0) + 1);
    try {
      await this.#reacquireParkedRunLease(runId, pubsub, generation, refused);
      settle(false);
    } catch (error) {
      settle(true);
      throw error;
    } finally {
      const left = (moves.get(runId) ?? 1) - 1;
      if (left > 0) moves.set(runId, left);
      else moves.delete(runId);
    }
  }

  /**
   * The work of `reacquireParkedRunLease`. `refused` settles once that call ended: `true` when it refused the resume,
   * `false` when the resume went on. A lease request that answers after this gave up on it waits for that before it
   * hands a late commit back, since the resume may still go on with the lease.
   */
  async #reacquireParkedRunLease(
    runId: string,
    pubsub: PubSub | undefined,
    generation: number | undefined,
    refused: Promise<boolean>,
  ): Promise<void> {
    const state = this.#getState(pubsub);
    const record = state.threadRunsById.get(runId);
    if (!record) return;
    // Workers of a produced run renew the thread lease under the resume's claim, so the lease has to move to it even
    // when this process has not yet read the run's suspension (its reader lags the stored snapshot the resume
    // claimed), or a sibling suspension is still settling. A relayed run's workers never check that lease.
    const parkedLifecycle = record.lifecycle;
    const movesUnparked =
      record.produced === true &&
      generation !== undefined &&
      (parkedLifecycle === 'running' || parkedLifecycle === 'suspending');
    if (parkedLifecycle !== 'suspended' && !movesUnparked) return;
    // A record that was still running when the move began may park while the move is in flight: its reader reaches the
    // suspension the stored snapshot already holds. That is the same run, and the moved lease is still its own.
    const stillMovable = () =>
      record.lifecycle === parkedLifecycle ||
      (movesUnparked &&
        (record.lifecycle === 'running' || record.lifecycle === 'suspending' || record.lifecycle === 'suspended'));
    const key = this.#threadKey(record.resourceId, record.threadId);
    if (state.activeThreadRunIds.get(key) !== runId) return;
    const resolvedPubSub = this.#getPubSub(pubsub);
    const renewing = state.leaseRenewalTimers.has(runId);
    const heldOwner = state.leaseOwners.get(runId) ?? record.leaseOwner;
    const owner =
      generation === undefined
        ? (record.leaseOwner ?? this.#threadLeaseOwner(resolvedPubSub, runId, record.generation))
        : this.#threadLeaseOwner(resolvedPubSub, runId, generation);
    if (renewing && (generation === undefined || owner === heldOwner)) return;
    // Stop the parked renewal before the transfer. Renewals under the old owner are refused once the lease is under
    // the new one. While the old timer is still the run's, a refusal counts: for the parked record it drops the
    // continuation, so the resume registers a second stream instead of continuing the parked one, and once the resume
    // marks the record running (continueRun is synchronous) it would abort the run as having lost its lease. After the
    // stop, an answer to a renewal already in flight is ignored, because the renewal checks that its timer is still
    // the run's before acting on it.
    const confirmedSentAt = renewing ? state.leaseDeadlines.get(runId)?.confirmedSentAt : undefined;
    if (renewing) this.#stopLeaseRenewal(resolvedPubSub, runId);
    // A move that fails leaves the run parked under the owner it had, renewing again from its last confirmed
    // renewal, or checking the lease at once when none is known, so a failed resume costs the parked run nothing.
    const restoreParkedRenewal = () => {
      if (
        !renewing ||
        !heldOwner ||
        state.threadRunsById.get(runId) !== record ||
        !stillMovable() ||
        state.leaseRenewalTimers.has(runId)
      ) {
        return;
      }
      this.#startLeaseRenewal(
        resolvedPubSub,
        key,
        runId,
        heldOwner,
        false,
        confirmedSentAt ?? Date.now() - AGENT_THREAD_LEASE_TTL_MS,
      );
    };
    // A hand-back that commits after the refusal stopped waiting for it puts the lease under the parked owner when the
    // renewal restored meanwhile may already have stopped: it found the lease under the refused resume's owner. Without
    // this, nothing renews the handed-back lease. A resume of the run in flight stopped the renewal itself and is left
    // to settle the lease; so is a run that went on or a renewal that is running.
    const renewLateHandBack = (handBackSentAt: number): void => {
      // The restored renewal may be retaking the lease right now. A retake the backend answered before the hand-back
      // committed reports a refusal after it, and its handler then stops that renewal. So decide only once the retake
      // settled: its handlers were attached first and have run by then, and the renewal still running means it kept
      // the lease.
      const retake = state.leaseRetakes.get(runId);
      if (retake) {
        void retake.catch(() => false).then(() => renewLateHandBack(handBackSentAt));
        return;
      }
      if (
        !renewing ||
        !heldOwner ||
        state.threadRunsById.get(runId) !== record ||
        record.lifecycle !== 'suspended' ||
        state.activeThreadRunIds.get(key) !== runId ||
        state.leaseRenewalTimers.has(runId) ||
        state.parkedLeaseMoves.has(runId)
      ) {
        return;
      }
      this.#startLeaseRenewal(resolvedPubSub, key, runId, heldOwner, false, handBackSentAt);
    };
    let lease: { acquired: boolean; owner?: string };
    let askedAt = Date.now();
    try {
      // A retake of a lapsed lease may still hold it under its temporary token, which the transfer below would read
      // as another holder and refuse. With its renewal stopped the retake gives up within one renewal interval and
      // gives the token back, so wait for that first.
      await state.leaseRetakes.get(runId)?.catch(() => false);
      // The backend may commit the lease at any point of the call, so its TTL counts from when it was asked for. Renewal
      // is timed from then: a slow call that answers after the lease ran out is noticed at once and the lease taken
      // back, instead of the first renewal finding it gone and aborting the resumed run.
      askedAt = Date.now();
      // Same run, newer generation: the lease is transferred from the parked owner without the key going empty.
      const answered = await this.#acquireParkedLeaseInTime(
        resolvedPubSub,
        key,
        runId,
        owner,
        heldOwner,
        refused,
        renewLateHandBack,
      );
      if (!answered) {
        throw new Error(
          `The thread lease backend did not answer within ${PARKED_LEASE_MOVE_WAIT_MS} ms while resuming run ${runId}`,
        );
      }
      lease = answered;
    } catch (error) {
      lease = await this.#settleFailedParkedLeaseMove(
        resolvedPubSub,
        key,
        owner,
        heldOwner,
        error,
        restoreParkedRenewal,
      );
    }
    if (!lease.acquired) {
      // The owner a refused move reports can predate the refusal (a transfer reports the owner its acquire found), so
      // it is read again and settled like a failed call: the parked renewal comes back only for a lease the parked run
      // can still hold.
      lease = await this.#settleFailedParkedLeaseMove(
        resolvedPubSub,
        key,
        owner,
        heldOwner,
        new AgentThreadLeaseConflictError(runId, lease.owner ?? 'another owner'),
        restoreParkedRenewal,
      );
    }
    // A move that answered only after the lease it took could have run out may have lost the thread meanwhile, and
    // the resume must not dispatch beside a run that took it. Such a lease is not trusted; it is settled before this
    // returns.
    if (Date.now() >= askedAt + AGENT_THREAD_LEASE_TTL_MS) {
      askedAt = await this.#confirmLateParkedLeaseMove(
        resolvedPubSub,
        key,
        runId,
        owner,
        heldOwner,
        restoreParkedRenewal,
        refused,
        renewLateHandBack,
      );
    }
    // The run may have been aborted (and its record dropped) while the lease was being taken. Give back
    // only this lease; a newer registration of the run owns and renews its own.
    if (
      state.threadRunsById.get(runId) !== record ||
      (record.lifecycle !== 'suspended' && !stillMovable()) ||
      state.activeThreadRunIds.get(key) !== runId
    ) {
      if (!state.threadRunsById.has(runId)) {
        void this.#getLeaseProvider(resolvedPubSub)
          .releaseLease(key, owner)
          .catch(() => {});
      }
      return;
    }
    this.#startLeaseRenewal(resolvedPubSub, key, runId, owner, false, askedAt);
    record.leaseOwner = owner;
  }

  /**
   * Decide a parked lease move whose success reply arrived one TTL or more after it was asked for. A lease counts as
   * held only when its reply arrived within one TTL of its request by this process's clock: a later one may describe
   * a lease that had already expired and been taken by another run. Checking the owner after such a reply only moves
   * the doubt to that read, so the lease is asked for again under the same rule instead. Returns the time the
   * resume's renewal counts from.
   * - The owner is read once. Under another run: that lease is left alone and the resume is refused. The read decides
   *   nothing the next step would not: an acquire under another run's lease is refused too, with the same outcome. It
   *   only saves that acquire attempt.
   * - Otherwise the lease is asked for once more; a reply within one TTL of that request counts, and renewal counts
   *   from it.
   * - When that attempt fails or answers late too: the resume is refused and the run stays parked. A lease still under
   *   this resume's owner, or one the read cannot name, is handed back to the parked owner (or released). The parked
   *   renewal then comes back unless another run holds the lease.
   */
  async #confirmLateParkedLeaseMove(
    pubsub: PubSub,
    key: string,
    runId: string,
    owner: string,
    heldOwner: string | undefined,
    restoreParkedRenewal: () => void,
    refused: Promise<boolean>,
    renewLateHandBack: (handBackSentAt: number) => void,
  ): Promise<number> {
    const provider = this.#getLeaseProvider(pubsub);
    const current = await this.#readLeaseOwnerInTime(provider, key).catch(() => undefined);
    if (current !== undefined && threadLeaseRunId(current) !== runId) {
      throw new AgentThreadLeaseConflictError(runId, current);
    }
    const askedAt = Date.now();
    const lease = await this.#acquireParkedLeaseInTime(
      pubsub,
      key,
      runId,
      owner,
      heldOwner,
      refused,
      renewLateHandBack,
    ).catch(() => undefined);
    if (lease?.acquired && Date.now() < askedAt + AGENT_THREAD_LEASE_TTL_MS) return askedAt;
    const after = await this.#readLeaseOwnerInTime(provider, key).catch(() => null);
    // The lease may still be live under this resume's owner, which nothing renews once the resume is refused. An
    // unanswered read is handled the same way: the hand-back acts only on a lease under this owner.
    if (after === owner || after === null) {
      await this.#handParkedLeaseBack(pubsub, key, owner, heldOwner, renewLateHandBack);
    }
    if (after === owner || after === null || after === heldOwner || after === undefined) restoreParkedRenewal();
    throw new AgentThreadLeaseConflictError(runId, typeof after === 'string' ? after : 'another owner');
  }

  /**
   * Ask for the parked run's lease under the resume's `owner`, waiting at most two lease TTLs. The parked renewal is
   * stopped while this runs, so a backend that never answers would leave the resume pending while the parked lease
   * expires. A reply later than one TTL is not trusted anyway (see `#confirmLateParkedLeaseMove`); the second TTL
   * leaves a late reply that does arrive to that rule. Resolves `undefined` when the call did not answer in time;
   * rejects when it failed in time.
   * A call that answers after giving up may still have committed the lease. Giving up does not end the resume: a later
   * read can find the lease under `owner` and go on with it. So a late commit is handed back to the parked owner only
   * once the resume's lease move ended in a refusal (`refused`), and never while a resume that went on holds it.
   */
  async #acquireParkedLeaseInTime(
    pubsub: PubSub,
    key: string,
    runId: string,
    owner: string,
    heldOwner: string | undefined,
    refused: Promise<boolean>,
    renewLateHandBack: (handBackSentAt: number) => void,
  ): Promise<{ acquired: boolean; owner?: string } | undefined> {
    const attempt = this.#acquireThreadLease(pubsub, key, runId, owner);
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<undefined>(resolve => {
      giveUp = setTimeout(() => resolve(undefined), PARKED_LEASE_MOVE_WAIT_MS);
    });
    const lease = await Promise.race([attempt, gaveUp]).finally(() => clearTimeout(giveUp));
    if (lease === undefined) {
      void attempt.then(
        async late => {
          if (late.acquired && (await refused)) {
            void this.#handParkedLeaseBack(pubsub, key, owner, heldOwner, renewLateHandBack);
          }
        },
        () => {},
      );
    }
    return lease;
  }

  /**
   * Give a lease held under a refused resume's `owner` back to the parked run: transferred straight to the parked
   * `heldOwner`, or released when that is not possible. The owner names the resume's own claim generation, and both
   * calls act only on a lease under it, so another run's lease is never touched, however late they land. The caller
   * waits at most one renewal interval: a backend that never answers must not keep the refusal, and the parked
   * renewal restored after it, waiting. The calls go on in the background. A transfer that commits is reported to
   * `renewLateHandBack` with the time it was asked for, which counts as the lease's last confirmation: the parked
   * renewal restored before it landed may already have stopped, and nothing else renews the lease it hands back.
   */
  async #handParkedLeaseBack(
    pubsub: PubSub,
    key: string,
    owner: string,
    heldOwner: string | undefined,
    renewLateHandBack: (handBackSentAt: number) => void,
  ): Promise<void> {
    const provider = this.#getLeaseProvider(pubsub);
    const handBack = (async () => {
      const sentAt = Date.now();
      const handedBack =
        heldOwner !== undefined &&
        (await provider.transferLease(key, owner, heldOwner, AGENT_THREAD_LEASE_TTL_MS).catch(() => false));
      if (handedBack) renewLateHandBack(sentAt);
      else await provider.releaseLease(key, owner).catch(() => {});
    })();
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      handBack,
      new Promise<void>(resolve => (giveUp = setTimeout(resolve, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS))),
    ]).finally(() => clearTimeout(giveUp));
  }

  /**
   * Decide what a lease move that failed or was refused did. The backend may have committed the transfer and lost only
   * its reply, and a refusal may report an owner that has since changed, so the lease owner is read before anything is
   * restored: renewing the parked owner after a committed move would be refused on every tick and leave the lease to
   * expire, and renewing it against another holder's lease would be refused too.
   * - Under the resume's `owner`: the move happened, and the resume goes on with the lease.
   * - Under the parked `heldOwner`, free, or unreadable: the parked renewal is restored and `error` is thrown.
   * - Under anyone else: that holder's lease is left alone and `error` is thrown.
   */
  async #settleFailedParkedLeaseMove(
    pubsub: PubSub,
    key: string,
    owner: string,
    heldOwner: string | undefined,
    error: unknown,
    restoreParkedRenewal: () => void,
  ): Promise<{ acquired: boolean; owner?: string }> {
    const unreadable = Symbol('unreadable');
    const current = await this.#readLeaseOwnerInTime(this.#getLeaseProvider(pubsub), key).catch(() => unreadable);
    if (current === owner) return { acquired: true, owner };
    if (current === heldOwner || current === undefined || current === unreadable) restoreParkedRenewal();
    throw error;
  }

  closeRunContinuation<OUTPUT>(ownerOutput: MastraModelOutput<OUTPUT>, pubsub?: PubSub): boolean {
    const record = this.#getState(pubsub).threadRunsById.get(ownerOutput.runId);
    if (
      !record?.continuation ||
      (record.continuation.sourceOutput !== ownerOutput && record.currentSegmentOutput !== ownerOutput)
    ) {
      return false;
    }
    record.continuation = undefined;
    return true;
  }

  /**
   * End a stream whose registration failed after it replaced the run's parked record in this process. The run is still
   * parked (the resume dispatched nothing), so only the failed stream goes: the parked record takes its place again
   * with the run's suspension, which the registration left alone, and the lease renewal goes on under the owner the
   * resume moved the lease to. Followers get `run-discarded` for the failed stream, which leaves the parked one alone.
   * A newer registration of the run that replaced this one meanwhile keeps its place.
   */
  #restoreParkedRecord(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
    parked: AgentThreadRunRecord<any>,
    forgetUnregistered: () => void,
  ) {
    state.watchedThreadStreamIds.delete(record.streamId);
    if (state.threadRunsByStreamId.get(record.streamId) === record) state.threadRunsByStreamId.delete(record.streamId);
    if (state.threadRunsById.get(record.runId) === record) {
      state.threadRunsById.set(record.runId, parked);
      parked.leaseOwner = state.leaseOwners.get(record.runId) ?? parked.leaseOwner;
      if (state.activeThreadStreamIds.get(key) === record.streamId)
        state.activeThreadStreamIds.set(key, parked.streamId);
    }
    void Promise.resolve(record.broadcastFinished).then(() => {
      forgetUnregistered();
      void this.#publishTerminal(
        pubsub,
        key,
        { type: 'run-discarded', runId: record.runId, streamId: record.streamId },
        record.agent,
      );
    });
  }

  /** Clear the suspension a resume answers: the tool call it names, or the whole run's. */
  #clearResumedSuspension(state: AgentThreadRuntimeState, runId: string, streamOptions: AgentExecutionOptions<any>) {
    const resumedToolCallId = (streamOptions as AgentExecutionOptions<any> & { toolCallId?: string }).toolCallId;
    if (resumedToolCallId) this.#clearSuspendedToolCall(state, runId, resumedToolCallId);
    else this.#clearSuspendedRun(state, runId);
  }

  #attachInvocationOutput<OUTPUT>(
    state: AgentThreadRuntimeState,
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub: PubSub | undefined,
    threadId: string,
    resourceId: string | undefined,
    registrationOptions?: AgentThreadStrictRegistrationOptions | AgentThreadStreamRegistrationOptions,
    leaseOwner?: string,
  ) {
    const key = this.#threadKey(resourceId, threadId);
    const { streamId, streamSeq } = this.#nextStreamIdentity(state, output.runId);
    const broadcast = this.#withBroadcastStream(
      output,
      pubsub,
      key,
      streamId,
      streamSeq > 1 || registrationOptions?.resumes === true,
      () => record.generation,
      registrationOptions?.produced === true,
    );
    // A registration that may be discarded leaves the run's suspension until it succeeds: if it fails, the run is
    // still parked on it.
    if (!registrationOptions?.strict && !registrationOptions?.discardIfUnregistered) {
      this.#clearResumedSuspension(state, output.runId, streamOptions);
    }
    const record: AgentThreadRunRecord<OUTPUT> = {
      agent,
      signalsStore: registrationOptions?.signalsStore,
      resolveSignalsStore: registrationOptions?.signalsStore ? undefined : registrationOptions?.resolveSignalsStore,
      output: broadcast.output,
      currentSegmentOutput: output,
      runId: output.runId,
      streamId,
      streamSeq,
      generation: registrationOptions?.generation,
      ...(registrationOptions?.produced ? { produced: true } : {}),
      hold: registrationOptions?.hold ?? this.#holdWithoutStorage(agent, key, pubsub),
      threadRelease: registrationOptions?.threadRelease,
      ...(registrationOptions?.strict ? { supersedes: registrationOptions.generation !== undefined, leaseOwner } : {}),
      ownershipLost: registrationOptions?.ownershipLost,
      stepOwner: registrationOptions?.stepOwner,
      lifecycle: 'running',
      threadId,
      resourceId,
      streamOptions: streamOptions as AgentThreadRunRecord<OUTPUT>['streamOptions'],
      createSubscriberStream: broadcast.createSubscriberStream,
      suspensions: state.suspensionMetadataByRunId.get(output.runId),
      broadcastFinished: broadcast.broadcastFinished,
      failurePart: broadcast.failurePart,
      continuation:
        registrationOptions?.continuation === 'across-suspension'
          ? {
              sourceOutput: output,
              canContinue: broadcast.canContinueBroadcast,
              didPublishTerminal: broadcast.didPublishTerminal,
            }
          : undefined,
      // A resume of the run keeps another process's queued work waiting behind it.
      queuedInputElsewhere: state.threadRunsById.get(output.runId)?.queuedInputElsewhere,
    };
    return { record, streamId, streamSeq, ...broadcast };
  }

  /**
   * Open a new thread stream for `output` on the thread its options name. Resolves once `run-registered` is
   * published, with the new stream's id so a durable execution can record it on its claim. `undefined` when the
   * options name no thread.
   */
  registerRun<OUTPUT>(
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub: PubSub | undefined,
    registrationOptions: AgentThreadStrictRegistrationOptions,
  ): Promise<AgentThreadRunRegistration> | undefined;
  registerRun<OUTPUT>(
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub?: PubSub,
    registrationOptions?: AgentThreadStreamRegistrationOptions,
  ): Promise<AgentThreadRunRegistered> | undefined;
  registerRun<OUTPUT>(
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub?: PubSub,
    registrationOptions?: AgentThreadStrictRegistrationOptions | AgentThreadStreamRegistrationOptions,
  ): Promise<AgentThreadRunRegistered | AgentThreadRunRegistration> | undefined {
    const { threadId, resourceId } = this.#getThreadTarget(streamOptions);
    const preparedRun = streamOptions.abortSignal
      ? this.#preparedRunsByAbortSignal.get(streamOptions.abortSignal)
      : undefined;
    // Weak, so the threadless finalizer below can still collect an abandoned output.
    if (preparedRun) preparedRun.output = new WeakRef(output);
    if (!threadId) {
      if (registrationOptions?.strict) return;
      const state = this.#getState(pubsub);
      const runId = output.runId;
      const finalizerToken = {};
      if (preparedRun) {
        preparedRun.finalizerToken = finalizerToken;
        this.#threadlessRunFinalizer?.register(output, { state, runId, token: finalizerToken }, finalizerToken);
        void Promise.allSettled([output._waitUntilFinished()]).then(() => {
          this.#cleanupPreparedRun(state, runId, preparedRun);
        });
      }
      return;
    }

    if (registrationOptions?.strict) {
      return this.#registerRunStrict(agent, output, streamOptions, pubsub, threadId, resourceId, registrationOptions);
    }

    // A run without a lease sets no check of its own, so one a shutdown left would refuse its tools. On a pubsub
    // without leases, the old check stays.
    const oldFence = getRunLeaseFence(output.runId);
    const state = this.#getState(pubsub);
    this.#sweepStaleSuspendedRecords(state, pubsub);
    const key = this.#threadKey(resourceId, threadId);
    // A resume that registers a new record replaces the run's record under the same run id.
    const runOptions = keepRunAutoResume(streamOptions, state.threadRunsById.get(output.runId)?.streamOptions);
    const { record, streamId, streamSeq, startBroadcast, setSuspensionBoundaryHandler } = this.#attachInvocationOutput(
      state,
      agent,
      output,
      runOptions,
      pubsub,
      threadId,
      resourceId,
      registrationOptions,
    );

    // A run parked on a tool suspension keeps renewing the thread lease while it
    // waits. A run that starts on the thread anyway takes the thread over, so it
    // takes the lease too: otherwise, once it ends, every send loses the lease to
    // the parked run and is forwarded to a run nothing resumes. The parked run
    // keeps its record and stays resumable.
    const activeRunId = state.activeThreadRunIds.get(key);
    const isParkedHere =
      activeRunId !== undefined &&
      activeRunId !== output.runId &&
      state.threadKeysByRunId.get(activeRunId) === key &&
      this.#isParkedRun(state, activeRunId);
    const gaveThread = this.#runThatGaveThreadTo(state, output.runId);
    const takesLeaseFrom = isParkedHere ? activeRunId : gaveThread?.runId;
    // Only a run that doesn't start gives the thread back.
    if (gaveThread) gaveThread.gaveThreadTo = undefined;
    const replaced = state.threadRunsById.get(output.runId);
    if (registrationOptions?.discardIfUnregistered && replaced?.lifecycle === 'suspended') {
      record.replacedParkedRecord = replaced;
    }
    state.threadRunsById.set(output.runId, record);
    state.threadRunsByStreamId.set(streamId, record);
    state.registeredStreamIds.set(streamId, true);
    state.threadKeysByRunId.set(output.runId, key);

    const activeRecord = activeRunId === output.runId ? undefined : state.threadRunsById.get(activeRunId ?? '');
    const besideRunningRun = !!activeRecord && this.#isActivelyRunning(state, activeRecord);
    record.leavesThread = besideRunningRun && isReadOnlyCall(streamOptions.memory);
    if (!record.leavesThread) {
      state.activeThreadRunIds.set(key, output.runId);
      state.activeThreadStreamIds.set(key, streamId);
    }

    state.lostRunsByThread.delete(key);
    this.#takeQueuedSignalsAtRegistration(state, pubsub, key, record);
    if (takesLeaseFrom) this.#stopReadingDisplacedRun(state, takesLeaseFrom);
    const resolvedPubSub = this.#getPubSub(pubsub);
    const registered = (async () => {
      await this.#ensureThreadControlSubscription(state, resolvedPubSub, key).ready;
      // Every thread-bound run must hold the cross-process lease while it is
      // live: the liveness checks (markActiveIfLive / waitForRemoteRunToFinish)
      // treat a lease-less run as a ghost, so a plain `agent.stream()` run that
      // never acquired would let contending instances start competing runs
      // instead of serializing behind it. Acquire BEFORE publishing
      // `run-registered` so an observer that checks liveness on receipt finds
      // the lease held. Same-owner acquire is an idempotent TTL refresh, so
      // signal-woken runs that already hold the lease under this runId just
      // renew. Fail-open on loss or error (simultaneous-start race): proceed
      // and never roll back the local registration — matches pre-lease
      // semantics and sendSignal's documented fail-open rationale. A thrown
      // acquire (transient provider error) is treated as acquired so renewal
      // starts: if the acquire landed server-side but the response failed,
      // skipping renewal would let the lease expire mid-run; renewal
      // self-stops when we don't own the key.
      if (!record.hold.usesLease) {
        // Its wake took the lease if storage failed then.
        record.hold.giveBack(output.runId);
      } else if (record.leavesThread) {
        // The turn after the reply can need the lease while this run is still working.
        record.leaseNotAcquired = true;
      } else if (takesLeaseFrom) {
        // Starts the renewal under the owner it took the lease with.
        const taken = await this.acquireOrTransferThreadLease(resolvedPubSub, key, output.runId, takesLeaseFrom);
        if (taken.acquired) record.leaseOwner = state.leaseOwners.get(output.runId);
        else record.leaseNotAcquired = true;
      } else {
        const owner = this.#threadLeaseOwner(resolvedPubSub, output.runId, record.generation);
        const lease = await this.#acquireThreadLease(resolvedPubSub, key, output.runId, owner).catch(() => ({
          acquired: true as boolean,
        }));
        if (lease.acquired) {
          this.#startLeaseRenewal(resolvedPubSub, key, output.runId, owner);
          record.leaseOwner = owner;
        } else {
          record.leaseNotAcquired = true;
        }
      }
      await this.#publishAndWait(pubsub, key, {
        type: 'run-registered',
        runId: output.runId,
        streamId,
        streamSeq,
        sourceId: this.#getSourceId(),
        agentId: agent.id,
        generation: registrationOptions?.generation,
        ...(this.#isStorageBacked(record) ? { signalsStored: true } : {}),
        ...(record.produced ? { mode: 'produced' as const } : {}),
        ...(registrationOptions?.discardIfUnregistered ? { discardable: true } : {}),
      });
      // Registered: the resume answers the run's suspension now (see #attachInvocationOutput).
      if (registrationOptions?.discardIfUnregistered) this.#clearResumedSuspension(state, output.runId, runOptions);
      record.replacedParkedRecord = undefined;
      if (oldFence && !record.hold.usesLease) clearRunLeaseFence(output.runId, oldFence);
      return { streamId, threadId, ...(resourceId ? { resourceId } : {}) };
    })().catch(error => {
      // Any failure of the registration counts, the thread subscription's as much as the publish's. Marked before the
      // broadcast starts (it starts once this settles), so none of the stream's parts go out.
      if (registrationOptions?.discardIfUnregistered) state.unregisteredStreamIds.add(streamId);
      throw error;
    });
    // Always drive the run's stream to completion, even when no caller consumes
    // the returned output (e.g. a fire-and-forget schedule wake). The broadcast
    // tee buffers every part, so a later/external subscriber still replays the
    // full stream; without this pump the run never reaches a terminal state and
    // its active-run record + thread lease would never release, permanently
    // wedging the thread.
    if (record.continuation) {
      setSuspensionBoundaryHandler(() => this.#publishRunSuspended(pubsub, key, record));
    }
    void registered.then(startBroadcast, startBroadcast);
    this.#watchThreadRunCompletion(state, pubsub, key, record, registered);
    return registered;
  }

  async #registerRunStrict<OUTPUT>(
    agent: Agent<any, any, any, any>,
    output: MastraModelOutput<OUTPUT>,
    streamOptions: AgentExecutionOptions<OUTPUT>,
    pubsub: PubSub | undefined,
    threadId: string,
    resourceId: string | undefined,
    registrationOptions: AgentThreadStrictRegistrationOptions,
  ): Promise<AgentThreadRunRegistration> {
    // As in registerRun: cleared once this run is registered without a lease.
    const oldFence = getRunLeaseFence(output.runId);
    await registrationOptions.validate?.();

    const state = this.#getState(pubsub);
    this.#sweepStaleSuspendedRecords(state, pubsub);
    const key = this.#threadKey(resourceId, threadId);
    const activeRunId = state.activeThreadRunIds.get(key);
    const activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
    if (activeRecord && activeRecord.runId !== output.runId && this.#isThreadBlockingRun(state, activeRecord)) {
      throw new Error(`Cannot register run ${output.runId}: thread is already active with run ${activeRunId}`);
    }
    const resolvedPubSub = this.#getPubSub(pubsub);
    const owner = this.#threadLeaseOwner(resolvedPubSub, output.runId, registrationOptions.generation);
    const usesLease = registrationOptions.hold?.usesLease ?? true;
    const lease: { acquired: boolean; owner?: string } = usesLease
      ? await this.#acquireThreadLease(resolvedPubSub, key, output.runId, owner)
      : { acquired: true };
    if (!lease.acquired) {
      throw new AgentThreadLeaseConflictError(output.runId, lease.owner ?? 'another owner');
    }

    // A failed external-ownership validation means another recovery attempt may
    // already own this same runId. Do not release its indistinguishable thread
    // lease; its TTL or the successor registration will take over renewal.
    await registrationOptions.validate?.();

    if (usesLease) {
      this.#stopLeaseRenewal(resolvedPubSub, output.runId);
      this.#startLeaseRenewal(resolvedPubSub, key, output.runId, owner);
    }
    const { record, streamId, streamSeq, startBroadcast, cancelBroadcast, setSuspensionBoundaryHandler } =
      this.#attachInvocationOutput(
        state,
        agent,
        output,
        streamOptions,
        pubsub,
        threadId,
        resourceId,
        registrationOptions,
        owner,
      );

    let rolledBack = false;
    let registrationPublished = false;
    let completionWatcherDisabled = false;
    const rollback = async ({ releaseLease = true }: { releaseLease?: boolean } = {}) => {
      if (rolledBack) return;
      rolledBack = true;
      completionWatcherDisabled = true;
      await cancelBroadcast();

      const ownsCurrentRecord = state.threadRunsById.get(record.runId) === record;
      if (state.threadRunsByStreamId.get(record.streamId) === record) {
        state.threadRunsByStreamId.delete(record.streamId);
      }
      state.watchedThreadStreamIds.delete(record.streamId);
      if (ownsCurrentRecord) {
        state.threadRunsById.delete(record.runId);
        if (state.threadKeysByRunId.get(record.runId) === key) {
          state.threadKeysByRunId.delete(record.runId);
        }
      }
      if (
        state.activeThreadRunIds.get(key) === record.runId &&
        state.activeThreadStreamIds.get(key) === record.streamId
      ) {
        state.activeThreadRunIds.delete(key);
        state.activeThreadStreamIds.delete(key);
      }

      // Renewal is keyed by runId, so only the current record may stop or
      // release it; an older rollback must not disturb a newer registration.
      if (ownsCurrentRecord && usesLease) {
        this.#stopLeaseRenewal(resolvedPubSub, record.runId);
        if (releaseLease) {
          await this.#getLeaseProvider(resolvedPubSub)
            .releaseLease(key, owner)
            .catch(() => {});
        }
      }
      if (registrationPublished) await discardPublishedRegistration();
      this.#releaseUnusedThreadControlSubscription(state, key);
    };

    const discardPublishedRegistration = async () => {
      await this.#publishTerminal(
        pubsub,
        key,
        { type: 'run-discarded', runId: record.runId, streamId: record.streamId },
        record.agent,
      );
    };

    state.threadRunsById.set(output.runId, record);
    state.threadRunsByStreamId.set(streamId, record);
    state.registeredStreamIds.set(streamId, true);
    state.threadKeysByRunId.set(output.runId, key);
    state.activeThreadRunIds.set(key, output.runId);
    state.activeThreadStreamIds.set(key, streamId);
    this.#takeQueuedSignalsAtRegistration(state, pubsub, key, record);

    try {
      await this.#ensureThreadControlSubscription(state, resolvedPubSub, key).ready;
      await this.#publishAndWait(pubsub, key, {
        type: 'run-registered',
        runId: output.runId,
        streamId,
        streamSeq,
        sourceId: this.#getSourceId(),
        agentId: agent.id,
        generation: registrationOptions.generation,
        supersedes: record.supersedes,
        ...(this.#isStorageBacked(record) ? { signalsStored: true } : {}),
        ...(record.produced ? { mode: 'produced' as const } : {}),
      });
      registrationPublished = true;
      await registrationOptions.validate?.();
    } catch (error) {
      if (!rolledBack) {
        let releaseLease = true;
        try {
          await registrationOptions.validate?.();
        } catch {
          releaseLease = false;
        }
        await rollback({ releaseLease });
        // A durable backend may accept/deliver the registration and still fail
        // its acknowledgement. `rollback` compensates every confirmed publish;
        // an ambiguous acknowledgement also gets an idempotent discard here.
        if (!registrationPublished) await discardPublishedRegistration();
      }
      throw error;
    }
    // Adopt only once registered: a rolled-back registration leaves them for the run's next execution.
    state.lostRunsByThread.delete(key);
    if (oldFence && !usesLease) clearRunLeaseFence(output.runId, oldFence);

    const resumedToolCallId = (streamOptions as AgentExecutionOptions<OUTPUT> & { toolCallId?: string }).toolCallId;
    if (resumedToolCallId) {
      this.#clearSuspendedToolCall(state, output.runId, resumedToolCallId);
    } else {
      this.#clearSuspendedRun(state, output.runId);
    }
    if (record.continuation) {
      setSuspensionBoundaryHandler(() => this.#publishRunSuspended(pubsub, key, record));
    }
    this.#watchThreadRunCompletion(state, pubsub, key, record, undefined, () => completionWatcherDisabled);
    startBroadcast();
    return { rollback, streamId, threadId, ...(resourceId ? { resourceId } : {}) };
  }

  /**
   * @internal Publish one part of a produced stream to its thread, from the process that produced the part. Sanitized
   * and pinned as the relay does, so followers read a produced part as they read a relayed one. A user message is
   * announced as delivered first, as the relay announces it. Rejects when a publish fails, so the caller does not
   * publish the run-stream event the part belongs to.
   */
  async publishProducedPart(pubsub: PubSub, thread: ProducedThreadTarget, produced: ProducedThreadPart): Promise<void> {
    const key = this.#threadKey(thread.resourceId, thread.threadId);
    const part = sanitizeBroadcastPart(produced.part);
    const partType = (part as { type?: string } | null | undefined)?.type;
    const deliveredSignalId = userMessageSignalId(part);
    if (deliveredSignalId) {
      await this.#publishAndWait(pubsub, key, { type: 'user-message-delivered', signalId: deliveredSignalId });
    }
    await this.#publishAndWait(pubsub, key, {
      type: 'stream-part',
      runId: produced.runId,
      streamId: produced.streamId,
      part,
      sourceId: produced.sourceId,
      ...(produced.generation === undefined ? {} : { generation: produced.generation }),
      producedAt: produced.producedAt ?? getChunkProducedAt(produced.part) ?? Date.now(),
      // Kept until the whole run is trimmed, so a follower that joins mid-run still sees the run begin and its prompts.
      ...(partType === 'start' || partType === 'tool-call-approval' || partType === 'tool-call-suspended'
        ? { pinned: true }
        : {}),
    });
  }

  /** @internal Tell a produced stream's followers that the run parked, from the process that saved the suspension. */
  async publishProducedRunSuspended(
    pubsub: PubSub,
    thread: ProducedThreadTarget,
    run: { runId: string; streamId: string },
  ): Promise<void> {
    await this.#publishAndWait(pubsub, this.#threadKey(thread.resourceId, thread.threadId), {
      type: 'run-suspended',
      runId: run.runId,
      streamId: run.streamId,
    });
  }

  /** @internal Repeats `run-suspended` for waiting turns: the first one went out while the run still held its claim. */
  announceThreadAvailable(runId: string, pubsub?: PubSub): void {
    const record = this.#getState(pubsub).threadRunsById.get(runId);
    if (record?.lifecycle !== 'suspended' || record.hold.usesLease) return;
    const key = this.#threadKey(record.resourceId, record.threadId);
    const event = { type: 'run-suspended' as const, runId, streamId: record.streamId };
    void this.#publishAndWait(pubsub, key, event).catch(error => {
      // They look at the thread every 15 s anyway.
      record.agent.__getLogger?.()?.warn?.('Could not tell other servers that a thread is free', { runId, error });
    });
  }

  /**
   * @internal End a produced stream for its followers, from the process that ended the run, and trim the run's output
   * from the thread topic as the relay does when its run ends: at once when storage saved a successful run, otherwise
   * after the delay that lets live followers finish reading.
   * @param end.agent - The run's agent, whose memory decides whether a successful run's output is saved
   */
  async publishProducedEnd(
    pubsub: PubSub,
    thread: ProducedThreadTarget,
    end: {
      runId: string;
      streamId: string;
      status: string;
      failure?: unknown;
      agent?: Pick<Agent<any, any, any, any>, 'getMemory'>;
      requestContext?: RequestContext;
    },
  ): Promise<void> {
    const key = this.#threadKey(thread.resourceId, thread.threadId);
    await this.#publishAndWait(pubsub, key, {
      type: 'run-completed',
      runId: end.runId,
      streamId: end.streamId,
      persisted: end.status === 'success',
      status: end.status,
      ...(end.status === 'failed' && end.failure !== undefined ? { failure: sanitizeBroadcastPart(end.failure) } : {}),
    });
    if (end.status !== 'success') {
      this.#trimRunLater(pubsub, key, end.runId);
      return;
    }
    let memory: unknown;
    try {
      memory = await end.agent?.getMemory?.({ requestContext: end.requestContext });
    } catch {
      // Without a readable memory the output may be all live followers have; it goes after the delay instead.
    }
    if (memory) await this.#trimRun(pubsub, key, end.runId).catch(() => {});
    else this.#trimRunLater(pubsub, key, end.runId);
  }

  async #publishRunSuspended(
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
  ): Promise<void> {
    record.lifecycle = 'suspended';
    // Keep the record intact for resume routing while bounding how long a parked
    // run remains cached in this process.
    record.suspendedAt = Date.now();
    record.parkWaiters?.forEach(wake => wake());
    record.parkWaiters = undefined;
    const state = this.#getState(pubsub);
    // A suspended worker no longer renews the thread. Restore the parked runtime's
    // deadline and fence if the shared dispatch had put its timer in passive mode.
    const owner = state.leaseOwners.get(record.runId);
    if (owner && state.threadRunsById.get(record.runId) === record && !state.leaseDeadlines.has(record.runId)) {
      const resolvedPubSub = this.#getPubSub(pubsub);
      this.#stopLeaseRenewal(resolvedPubSub, record.runId);
      // No local deadline was tracked during dispatch. Verify the lease immediately.
      this.#startLeaseRenewal(
        resolvedPubSub,
        key,
        record.runId,
        owner,
        false,
        record.suspendedAt - AGENT_THREAD_LEASE_TTL_MS,
      );
    }
    // Shutdown announces the runs it hands back itself.
    if (state.shutdownStreams.has(record.streamId)) return;
    // The step that parked a produced run told followers already; this process keeps only its own bookkeeping.
    if (!record.produced) {
      const event = { type: 'run-suspended' as const, runId: record.runId, streamId: record.streamId };
      try {
        await this.#publishAndWait(pubsub, key, event);
      } catch (error) {
        this.#logTerminalPublishFailure(key, event, record.agent, error);
        throw error;
      }
    }
    // A message queued while the run was still working starts the next turn now.
    void this.#startQueuedTurnAfterParkedRun(this.#getState(pubsub), pubsub, key, record).catch(error =>
      this.#logParkedRunReleaseFailure(record, error),
    );
  }

  #watchThreadRunCompletion(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    record: AgentThreadRunRecord<any>,
    registered?: Promise<unknown>,
    isDisabled?: () => boolean,
  ) {
    if (state.watchedThreadStreamIds.has(record.streamId)) return;
    state.watchedThreadStreamIds.add(record.streamId);

    // Wait for BOTH the run to finish AND `run-registered` to be on the wire
    // before publishing the terminal event. A run that finishes faster than
    // the async lease-acquire that precedes the registration publish would
    // otherwise put `run-completed` on the wire before `run-registered`,
    // which subscribers cannot reconcile (and would release a lease that is
    // still being acquired).
    const finished = record.output._waitUntilFinished();
    // A stream kept off the thread is forgotten on every way out of this watcher, not only where its discard goes out.
    const forgetUnregistered = () => state.unregisteredStreamIds.delete(record.streamId);
    void Promise.allSettled(registered ? [finished, registered] : [finished]).then(async () => {
      if (isDisabled?.()) {
        state.watchedThreadStreamIds.delete(record.streamId);
        forgetUnregistered();
        return;
      }
      if (record.replacedParkedRecord && state.unregisteredStreamIds.has(record.streamId)) {
        this.#restoreParkedRecord(state, pubsub, key, record, record.replacedParkedRecord, forgetUnregistered);
        return;
      }
      this.#cleanupPreparedRun(state, record.runId);

      // The output settles ahead of the broadcast pump, which awaits one publish
      // per part. Only the pump marks the run suspended (when it reads the
      // approval/suspend part), so with pubsub latency the check below would
      // misread a suspended run as completed. Wait for the pump to drain; a
      // suspended stream has ended, so it settles. Continuation runs keep their
      // stream open across the suspension and publish `run-suspended` from the pump.
      // The stream stays marked as watched while waiting so no second watcher
      // can attach to this record and publish its terminal event again.
      if (record.output.status === 'suspended' && !record.continuation && !this.#isSuspendedRun(state, record.runId)) {
        await Promise.resolve(record.broadcastFinished);
      }
      state.watchedThreadStreamIds.delete(record.streamId);
      if (isDisabled?.()) {
        forgetUnregistered();
        return;
      }

      if (record.output.status === 'suspended' && this.#isSuspendedRun(state, record.runId)) {
        forgetUnregistered();
        void this.#publishRunSuspended(pubsub, key, record).catch(() => {});
        return;
      }

      // Before anyone hears of the end: a turn that waits on another server asks for the thread then, and not again
      // for 15 s.
      if (record.threadRelease) await record.threadRelease.release();
      record.lifecycle = 'completed';
      this.#clearSuspendedRun(state, record.runId);
      state.threadRunsByStreamId.delete(record.streamId);
      // The list keeps only the newest streams, so newer runs can push out a long run's stream before it ends. Listing
      // it again as it ends means it only has to stay listed until the worker puts the end on the thread.
      state.registeredStreamIds.delete(record.streamId);
      state.registeredStreamIds.set(record.streamId, true);
      // A same-instance resume leaves the run's suspended half registered under
      // its older streamId. Once the run ends both halves are saved, so drop it,
      // or a later subscriber is handed that half again as if it were new.
      if (state.threadRunsById.get(record.runId) === record) {
        for (const [streamId, other] of state.threadRunsByStreamId) {
          if (other.runId !== record.runId || other.lifecycle !== 'suspended') continue;
          state.threadRunsByStreamId.delete(streamId);
          state.watchedThreadStreamIds.delete(streamId);
        }
      }
      if (state.threadRunsById.get(record.runId) === record) {
        state.threadRunsById.delete(record.runId);
        state.threadKeysByRunId.delete(record.runId);
      }

      if (
        state.activeThreadRunIds.get(key) === record.runId &&
        state.activeThreadStreamIds.get(key) === record.streamId
      ) {
        state.activeThreadRunIds.delete(key);
        state.activeThreadStreamIds.delete(key);
      }

      // If queued follow-up work exists, keep the cross-process lease held by
      // handing it to the next run instead of releasing it: releasing here
      // would briefly empty the lease key, letting a racing process win it and
      // start a competing run on this thread. The drain runs under the
      // transferred lease and releases it only once every queue is empty. If
      // there's no pending work, release as usual so other processes can wake
      // the thread.
      // Wait for every stream-part broadcast publish to land before putting the
      // terminal event on the wire: `run-completed` overtaking in-flight parts
      // makes a deferred subscriber flush an empty buffer and drop the late
      // parts. The stream has already ended here (the run is terminal, not
      // suspended), so the broadcast pump is guaranteed to settle. Local state
      // cleanup above stays immediate.
      void Promise.resolve(record.broadcastFinished).then(() => {
        // A run shutdown hands back gets its terminal event and lease release from shutdown.
        if (isDisabled?.() || state.shutdownStreams.has(record.streamId)) {
          forgetUnregistered();
          return;
        }
        if (forgetUnregistered()) {
          // Followers never saw this stream start, and the run it belongs to may still be parked for another
          // resume. `run-discarded` ends the stream as one that never ran, and leaves the run's other streams alone.
          // Nothing of it was published, so there is nothing to trim.
          void this.#publishTerminal(
            pubsub,
            key,
            { type: 'run-discarded', runId: record.runId, streamId: record.streamId },
            record.agent,
          );
        } else if (record.produced) {
          // The process that ended the run ends a produced stream and trims it. This process ending its read is not
          // the run's end: a late reader here can trail the run, and the run may have ended while this process kept
          // reading. The lease hand-over below stays, and falls back to a fresh acquire when settle released it first.
        } else {
          // Suspended runs save their messages too, so their parts are backed by
          // storage; only a successful run leaves nothing actionable to trim.
          const persisted = record.output.status === 'success' || record.output.status === 'suspended';
          void this.#publishTerminal(
            pubsub,
            key,
            {
              type: 'run-completed',
              runId: record.runId,
              streamId: record.streamId,
              // Origin-side truth for replay filtering: only a successful run flushed
              // its messages to storage, so only its retained chunks are backed by a
              // persisted message and safe to replay to fresh subscribers.
              persisted,
              status: record.output.status,
              superseded: record.ownershipLost?.() || record.lateRetakeHandoff,
              ...(record.output.status === 'failed' && record.failurePart?.() ? { failure: record.failurePart() } : {}),
            },
            record.agent,
          )
            .then(published =>
              !published
                ? undefined
                : record.output.status === 'success'
                  ? this.#trimSavedRun(pubsub, key, record)
                  : record.output.status !== 'suspended'
                    ? this.#trimRunLater(pubsub, key, record.runId)
                    : undefined,
            )
            .catch(() => {});
        }
        if (record.ownershipLost?.()) {
          // The execution that took the run over holds its lease under the same
          // runId, so neither release it nor hand it to queued work here. Queued
          // follow-ups go to that execution instead. One in this process already
          // shares this thread's queues and the run's lease renewal.
          if (!state.threadRunsById.has(record.runId)) {
            this.#stopLeaseRenewal(this.#getPubSub(pubsub), record.runId);
            if (record.registeredElsewhere) {
              this.#handOffQueuedSignals(state, pubsub, key, record.runId, record.streamId);
            } else if (this.#hasPendingThreadWork(state, key)) {
              // It has not registered yet; its registration takes the queues.
              state.lostRunsByThread.set(key, record);
            }
            this.#releaseUnusedThreadControlSubscription(state, key);
          }
        } else if (record.lateRetakeHandoff) {
          // This record may no longer own the lease it holds the run id under: a handoff that landed after the
          // retake gave up installed that id on a lease nothing here renews, and a successor can hold it. Neither
          // release it nor drain through it — a drain transfers the lease from the run id to its own run. Mirror
          // the ownership-lost sibling and leave the lease to expire.
          if (!state.threadRunsById.has(record.runId)) {
            this.#stopLeaseRenewal(this.#getPubSub(pubsub), record.runId);
            if (record.registeredElsewhere) {
              this.#handOffQueuedSignals(state, pubsub, key, record.runId, record.streamId);
            } else if (this.#hasPendingThreadWork(state, key)) {
              // Nothing has taken the run yet; its registration takes the queues. Handing off now would publish
              // to a run id no execution holds and drop the local copies with it.
              state.lostRunsByThread.set(key, record);
            }
            this.#releaseUnusedThreadControlSubscription(state, key);
          }
        } else if (
          record.leaseNotAcquired &&
          (!this.#hasPendingThreadWork(state, key) ||
            [...state.threadRunsByStreamId.values()].some(other => other.runId === record.runId))
        ) {
          // A registration that never got the lease has no lease to release, and a drain transfers the lease to the
          // follow-up run, so it must not drain while the execution holding the lease is still live here; that
          // execution takes the queued work when it finishes. Once it has finished, this is the last execution that
          // can take the queue, and the drain moves the lease from the run's held owner or acquires it fresh.
          this.#releaseUnusedThreadControlSubscription(state, key);
        } else if (this.#keepsSignalsHere(record)) {
          void this.#startWaitingInput(state, pubsub, key, record);
        } else if (record.hold.usesLease && this.#hasPendingThreadWork(state, key)) {
          // Without a lease to hand on, the check of storage below also starts the queued work.
          // A produced run's workers still finish it under the thread lease after this process read its end, and a
          // drain moves that lease to the follow-up: the workers' last steps would lose the run and fail it. Any other
          // run drains at once, in this turn: the drain claims the queued work before anything else can.
          if (record.produced) {
            void this.#waitForProducedRunRelease(pubsub, key, record.runId).then(() =>
              this.#drainPendingSignals(state, pubsub, key, record),
            );
          } else {
            void this.#drainPendingSignals(state, pubsub, key, record);
          }
        } else if (this.#isStorageBacked(record)) {
          // A storage-backed run's leftovers are only known to the store. The lease is released first, as for
          // any run with nothing queued here, since a read can outlast this run's hold on it; a check that finds
          // leftovers takes the lease again. A produced run's worker may still be settling it under that lease, and
          // a follow-up taking the lease meanwhile makes it lose the run: the check waits until the run's claim is no
          // longer live. The release itself is harmless to the worker, which takes a free lease back.
          this.#releaseEndedStoredRun(state, pubsub, key, record);
          const check = () => void this.#drainPendingSignals(state, pubsub, key, record, { freshLease: true });
          if (record.produced) {
            void this.#waitForRunClaimRelease(record, this.#claimWaitWanted(pubsub, state, key, record)).then(go => {
              if (go) check();
            });
          } else check();
        } else {
          this.#releaseThreadLease(pubsub, key, record.runId, record.leaseOwner);
        }
        if (record.hold.usesLease) void this.#startTurnsStoredBehind(state, pubsub, key).catch(() => {});
      });
    });
  }

  /**
   * Re-publish the thread's queued signals for `runId` to its execution in
   * another process, which ignores ones it already admitted. Never awaited:
   * this can run inside a delivery of the thread topic it publishes to.
   */
  #handOffQueuedSignals(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    lostStreamId: string,
  ) {
    // Idle messages and continuations start new runs once the thread is idle,
    // so they stay here and start when that execution's run ends.
    if (state.pendingIdleSignalsByThread.get(key)?.length || state.pendingContinuationsByThread.get(key)?.length) {
      this.#ensureThreadControlSubscription(state, pubsub, key).successorRunIds.set(runId, lostStreamId);
    }
    state.signalQueues.handOff(key, (signal, preRun) => {
      void this.#publishAndWait(pubsub, key, {
        type: 'signal-enqueued',
        runId,
        signal: this.#serializeSignal(signal),
        sourceId: this.#getSourceId(),
        preRun,
      }).catch(() => {});
    });
  }

  /**
   * Delete a run's output while retaining outcomes and execution authority.
   * Matching by runId also removes output published before a restart,
   * including a resumed run's suspended half. Other runs' entries are never
   * touched.
   */
  async #trimRun(pubsub: PubSub | undefined, key: string, runId: string) {
    await this.#getPubSub(pubsub).trimTopic(this.#threadTopic(key), {
      runId,
      retainTerminalEvents: true,
    });
  }

  /**
   * Trim a run that finished successfully. With storage its output is saved,
   * so it goes now. Without storage the topic is the only copy live readers
   * have, so it goes after the same delay as an unsaved run.
   */
  async #trimSavedRun(
    pubsub: PubSub | undefined,
    key: string,
    record: Pick<AgentThreadRunRecord<any>, 'agent' | 'streamOptions' | 'runId'>,
  ) {
    const memory = await record.agent.getMemory?.({ requestContext: record.streamOptions.requestContext });
    if (memory) await this.#trimRun(pubsub, key, record.runId);
    else this.#trimRunLater(pubsub, key, record.runId);
  }

  /**
   * Delay trimming output that storage doesn't back (failed, canceled, or
   * aborted runs, and every run of an agent without storage) so live
   * subscribers can finish reading it. Keep compact terminal events and
   * execution authority metadata so opted-in reconnecting subscribers can
   * recover the outcome.
   */
  #trimRunLater(pubsub: PubSub | undefined, key: string, runId: string) {
    const timer = setTimeout(() => {
      this.#trimRun(pubsub, key, runId).catch(() => {});
    }, UNSAVED_RUN_TRIM_DELAY_MS);
    timer.unref?.();
  }

  async #drainPendingSignals(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    previousRun: EndedThreadRun,
    options?: { freshLease?: boolean },
  ) {
    const store = this.#signalsStoreOf(previousRun);
    if (store) {
      // Not awaited: a check can start work whose failure path checks the thread again, and that check waits
      // behind this one.
      void this.#checkStoredEndOfRun(state, pubsub, key, previousRun, store, options?.freshLease === true);
      return;
    }
    if (state.activeThreadRunIds.has(key)) {
      return;
    }

    // A run can finish before its first model request drained its pre-run
    // signals (e.g. it errored early). Don't strand them — fold them into the
    // follow-up queue so the next run still picks them up.
    state.signalQueues.foldPreRunIntoPending(key);

    let signal: CreatedAgentSignal | undefined;
    let nextRunId: string | undefined;
    let draining: { signal: CreatedAgentSignal; cancelled: boolean; handedOff: boolean } | undefined;
    try {
      signal = state.signalQueues.takeNextPending(key);
      if (signal) {
        this.#recordStartedSignals(state, key, [signal]);

        // Hand the lease from the finished run to this drained run before
        // streaming, so the lease key never goes empty during the handoff. If the
        // old owner already lost the lease (e.g. a pubsub blip let the TTL lapse
        // and another process took over), forward the signal to the new winner
        // instead of starting a competing run here.
        nextRunId = globalThis.crypto.randomUUID();
        const reservedRunId = nextRunId;
        state.activeThreadRunIds.set(key, reservedRunId);
        state.threadKeysByRunId.set(reservedRunId, key);
        this.#recordRunInput(state, key, reservedRunId, signal);
        draining = { signal, cancelled: false, handedOff: false };
        state.drainingPendingSignalsByThread.set(key, draining);
        const ownership = this.acquireOrTransferThreadLease(pubsub, key, reservedRunId, previousRun.runId);
        this.#trackPendingThreadAdmission(
          state,
          key,
          reservedRunId,
          previousRun.agent.id,
          ownership.then(lease => this.#threadAdmissionOutcome(reservedRunId, lease)),
        );
        const owns = await ownership;
        if (draining.cancelled) {
          if (state.activeThreadRunIds.get(key) === nextRunId) state.activeThreadRunIds.delete(key);
          state.threadKeysByRunId.delete(nextRunId);
          this.#cleanupPreparedRun(state, nextRunId);
          await this.#drainPendingSignals(state, pubsub, key, {
            ...previousRun,
            runId: owns.acquired ? nextRunId : previousRun.runId,
          });
          return;
        }
        // Selective cancellation ends here, but retain clear-on-abort intent through startup recovery.
        draining.handedOff = true;
        if (!owns.acquired) {
          if (state.activeThreadRunIds.get(key) === nextRunId) {
            state.activeThreadRunIds.delete(key);
          }
          state.threadKeysByRunId.delete(nextRunId);
          // Senders that joined this follow-up answer from its admission; no run registers to remove their waiters.
          state.storedSignals.settlePreRunWaiters(nextRunId);
          // Early follow-ups were already published as retained signal-enqueued
          // events, so only discard this runtime's local pre-run copies.
          state.signalQueues.discardPreRunQueue(key);
          // The signal starts no turn here: it is forwarded to the owner or requeued.
          this.#forgetStartedSignals(state, key, [signal]);
          if (owns.owner && !isRetakeLeaseOwner(owns.owner)) {
            const ownerRunId = threadLeaseRunId(owns.owner);
            // Forwarding is a handoff: the signal is no longer locally cancellable.
            // Echoes of the original enqueue stay suppressed, but the forwarded event must be
            // queued if this runtime later takes over the owner run.
            const ids = state.locallyQueuedSignalIdsByThread.get(key);
            if (ids?.has(signal.id)) ids.set(signal.id, ownerRunId);
            await this.#publishAndWait(pubsub, key, {
              type: 'signal-enqueued',
              runId: ownerRunId,
              signal: this.#serializeSignal(signal),
              sourceId: this.#getSourceId(),
            }).catch(() => {});
          } else {
            state.signalQueues.returnToFront(key, signal);
          }
          return;
        }

        // Every signal sent to the finished run belongs in one follow-up turn, so
        // fold the rest of the queue into this run's first model request instead
        // of starting one run per signal.
        const batched = state.signalQueues.batchPendingIntoPreRun(key);

        state.startingQueuedRunIds.add(nextRunId);
        const output = await previousRun.agent.stream(signal, {
          ...(previousRun.streamOptions as any),
          // Cancellation belongs to the finished run, not its queued follow-up.
          abortSignal: undefined,
          runId: nextRunId,
          memory: withThreadMemory(
            previousRun.streamOptions.memory,
            previousRun.resourceId ?? '',
            previousRun.threadId ?? '',
          ),
        });

        // If the follow-up stops before its first model request, its completion
        // must drain the batched signals left in the pre-run queue.
        if (batched.length > 0) {
          const nextRecord = state.threadRunsById.get(output.runId);
          if (nextRecord) {
            this.#watchThreadRunCompletion(state, pubsub, key, nextRecord);
          }
        }
        return;
      }
    } catch (err) {
      // Starting the follow-up run failed (e.g. a transient connection error
      // from `agent.stream`, or the lease transfer itself threw). Mirror the
      // `#startContinuation` failure path: clean up the failed run's state,
      // restore the signal so it is not lost, surface the failure, then hand
      // the lease to remaining queued work and only release once nothing is
      // left to drain. The restored signal is deliberately NOT re-drained here
      // (that would tight-loop against a still-broken upstream); it delivers on
      // the next natural drain trigger instead.
      const failedRunId = nextRunId ?? previousRun.runId;
      if (nextRunId) {
        state.threadKeysByRunId.delete(nextRunId);
        this.#cleanupPreparedRun(state, nextRunId);
        if (state.activeThreadRunIds.get(key) === nextRunId) {
          state.activeThreadRunIds.delete(key);
        }
      }
      state.signalQueues.restoreAfterFailedStart(key, draining?.cancelled ? undefined : signal);
      if (signal) this.#forgetStartedSignals(state, key, [signal]);
      void this.#publishTerminal(
        pubsub,
        key,
        {
          type: 'run-failed',
          runId: failedRunId,
          error: `failed to start follow-up run for queued message: ${getErrorFromUnknown(err).message}${draining?.cancelled ? '; the message was cancelled' : '; the message was requeued and will deliver on the next turn'}`,
        },
        previousRun.agent,
      );
      if (previousRun.runId !== failedRunId) {
        this.#trimRunLater(pubsub, key, failedRunId);
      }
      if (previousRun.runId !== failedRunId) {
        // A synchronous throw from the lease transfer leaves the lease still
        // owned by the finished previous run with its renewal timer alive,
        // which would hold the key forever. Release it unconditionally before
        // the handoff below: the handoff helpers can report work without
        // starting a local run (e.g. the idle drain's lease-lost branch), so
        // gating this release on their outcome would leak the lease. Releasing
        // is owner-guarded, so this is a no-op when the transfer completed and
        // the failed run owned the lease.
        this.#releaseThreadLease(pubsub, key, previousRun.runId);
      }
      if (draining?.cancelled) {
        await this.#drainPendingSignals(state, pubsub, key, { ...previousRun, runId: failedRunId });
        return;
      }
      void this.#drainPendingContinuations(state, pubsub, key, failedRunId).then(async started => {
        if (started) return;
        if (await this.#drainPendingIdleSignals(state, pubsub, key, failedRunId)) return;
        this.#releaseThreadLease(pubsub, key, failedRunId);
      });
      return;
    } finally {
      if (state.drainingPendingSignalsByThread.get(key) === draining) state.drainingPendingSignalsByThread.delete(key);
      if (nextRunId) state.startingQueuedRunIds.delete(nextRunId);
      this.#releaseUnusedThreadControlSubscription(state, key);
    }

    if (await this.#drainPendingContinuations(state, pubsub, key, previousRun.runId)) {
      return;
    }

    if (await this.#drainPendingIdleSignals(state, pubsub, key, previousRun.runId)) {
      return;
    }

    // Nothing left to drain: release the lease we kept held for the drain.
    this.#releaseThreadLease(pubsub, key, previousRun.runId);
  }

  /**
   * Starts what waited in this process for a run without a lease: one in memory, a read-only one, or one that never
   * started.
   */
  async #startWaitingInput(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    run: EndedThreadRun,
  ) {
    if (state.activeThreadRunIds.has(key)) return;

    state.signalQueues.foldPreRunIntoPending(key);
    const signal = state.signalQueues.takeNextPending(key);
    if (signal) {
      this.#recordStartedSignals(state, key, [signal]);
      state.signalQueues.batchPendingIntoPreRun(key);
      const draining = { signal, cancelled: false, handedOff: true };
      state.drainingPendingSignalsByThread.set(key, draining);
      const next = {
        agent: run.agent,
        messages: signal,
        runId: globalThis.crypto.randomUUID(),
        resourceId: run.resourceId ?? '',
        threadId: run.threadId,
        streamOptions: { ...run.streamOptions, abortSignal: undefined },
      };
      this.#startContinuation(state, pubsub, key, next, draining);
      return;
    }

    if (await this.#drainPendingContinuations(state, pubsub, key)) return;
    if (await this.#drainPendingIdleSignals(state, pubsub, key)) return;
    const { agent, hold } = run;
    if (hold.signalsStore) this.#startStoredTurns(state, pubsub, key, agent, hold, hold.signalsStore);
    else await this.#startTurnsStoredBehind(state, pubsub, key).catch(() => {});
    this.#releaseUnusedThreadControlSubscription(state, key);
  }

  /** Runs the end-of-run check of a storage-backed run after the thread's earlier checks in this process. */
  #checkStoredEndOfRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    endedRun: EndedThreadRun,
    store: SignalsStoreRef,
    freshLease: boolean,
  ): Promise<void> {
    return state.storedSignals.runEndOfRunCheck(
      key,
      () => this.#drainStoredLeftovers(state, pubsub, key, endedRun, store, freshLease),
      error => {
        endedRun.agent.__getLogger?.()?.warn?.('Could not check the thread for signals left by an ended run', {
          runId: endedRun.runId,
          error,
        });
      },
    );
  }

  /**
   * End-of-run check of a storage-backed run: start the thread's next turn
   * with its oldest pending row as input, else a queued continuation, else a
   * queued message, else release the lease. Rows are neither moved nor
   * deleted here: the follow-up's first model request claims every pending
   * row of the thread. A row still queued at this read, because the ended
   * run's close has not landed, is not delivered twice: saving the
   * follow-up's input under the row's id moves the row into the thread in
   * every store, and a follow-up that keeps its signals in storage counts the
   * id as consumed, so its claims never return it.
   *
   * `freshLease` is for a check that a late send triggered after the run's own
   * check: the ended run's lease may be gone, so it is acquired fresh, and
   * queued work is only taken under a lease this check acquired.
   */
  async #drainStoredLeftovers(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    previousRun: EndedThreadRun,
    storeRef: SignalsStoreRef,
    freshLease: boolean,
  ): Promise<void> {
    if (state.activeThreadRunIds.has(key)) return;
    // The read and the choice of input share one link of the thread's writes, so a cancel either deletes the row
    // before it is read or finds the follow-up it would start.
    const chosen = await state.storedSignals.runWrite(key, async () => {
      const store = storeRef instanceof Promise ? await storeRef : storeRef;
      if (store && !state.activeThreadRunIds.has(key)) {
        await this.#storeQueuedSignalsForThread(state, key, store, previousRun);
      }
      let rows: MastraDBMessage[] = [];
      try {
        if (!store) throw new Error(`The memory storage of ${describeThreadKey(key)} could not be resolved`);
        rows = await store.store.listPendingSignals({ threadId: store.threadId });
      } catch (error) {
        // The rows stay pending; the thread's next run takes them at its first model request.
        previousRun.agent.__getLogger?.()?.warn?.('Could not read the signals an ended run left', {
          runId: previousRun.runId,
          error,
        });
      }
      if (state.activeThreadRunIds.has(key)) return undefined;
      // A row this release can't read never starts a turn here; the thread's next run claims it.
      const leftovers = storedRowsToSignals(rows, (id, error) =>
        previousRun.agent.__getLogger?.()?.warn?.('Skipped a stored agent signal this version cannot read', {
          runId: previousRun.runId,
          signalId: id,
          error,
        }),
      );
      const turns = new Map(rows.map(row => [row.id, readQueuedTurn(row)]));
      const agentFor = (signalId: string) => this.#agentOfQueuedTurn(previousRun.agent, turns.get(signalId));
      // A message for an agent this server doesn't have waits for one that does.
      const queued = leftovers.filter(({ id }) => turns.get(id) && agentFor(id) !== undefined);
      // First what was sent to the ended run: after a queued turn, it would continue as that turn's sender.
      const sentToEndedRun = previousRun.startsQueuedTurnsOnly ? [] : leftovers.filter(({ id }) => !turns.get(id));
      const checkId = previousRun.checkId ?? previousRun.runId;
      const leftover = state.storedSignals.takeFollowUpInput(key, [...sentToEndedRun, ...queued], rows, checkId);
      if (!leftover || !store) return { next: undefined };
      const turn = turns.get(leftover.id);
      const live = turn && state.storedQueuedTurns.get(key)?.get(leftover.id);
      // The run id its sender was told, unless a run already used it.
      const runId = turn?.runId && !this.#isRunIdInUse(state, turn.runId) ? turn.runId : globalThis.crypto.randomUUID();
      const signal = turn ? withQueuedRunId(leftover, runId) : leftover;
      const takesRowOnEntry = !previousRun.hold.usesLease;
      const start = { signal, cancelled: false, handedOff: false, runId, store, takesRowOnEntry };
      const draining: typeof start & DrainingSignal = start;
      // Queued input runs as its sender. Other leftovers were sent to the ended run and continue as that run.
      const ownOptions = live?.streamOptions ?? (turn && queuedTurnOptions(turn));
      // Cancellation of the ended run is not for its follow-up, while a queued message keeps its sender's.
      const streamOptions = ownOptions ?? { ...previousRun.streamOptions, abortSignal: undefined };
      const agent = live?.agent ?? agentFor(signal.id)!;
      const isOwnTurn = turn !== undefined;
      const next = { runId, draining, store, streamOptions, agent, isOwnTurn, savedTurn: live ? undefined : turn };
      state.activeThreadRunIds.set(key, next.runId);
      state.threadKeysByRunId.set(next.runId, key);
      this.#recordRunInput(state, key, next.runId, next.draining.signal);
      state.drainingPendingSignalsByThread.set(key, next.draining);
      return { next };
    });
    if (!chosen) return;
    const { next } = chosen;
    if (!previousRun.hold.usesLease) {
      const started = next && (await this.#startStoredFollowUp(state, pubsub, key, previousRun, next));
      const continued = started || (await this.#drainPendingContinuations(state, pubsub, key));
      if (!continued) await this.#drainPendingIdleSignals(state, pubsub, key);
      return;
    }

    // The run id holding the lease this check hands on, if any.
    let leaseRunId: string | undefined = freshLease ? undefined : previousRun.runId;
    if (next) {
      const { runId: nextRunId, draining, store, agent, savedTurn } = next;
      const { signal } = draining;
      let owns: { acquired: boolean; owner?: string } | undefined;
      let startNext = false;
      try {
        // When the ended run is the thread's last run here, the lease is taken over from the exact owner it held,
        // whether or not its release landed: a transfer that finds the lease released acquires it, and a release
        // landing afterwards frees nothing the follow-up holds.
        const ended = state.storedSignals.endedRun(key);
        const from = leaseRunId
          ? { runId: leaseRunId, owner: previousRun.leaseOwner }
          : ended?.run.runId === previousRun.runId
            ? { runId: ended.run.runId, owner: ended.leaseOwner }
            : undefined;
        const ownership = this.acquireOrTransferThreadLease(pubsub, key, nextRunId, from?.runId, from?.owner).then(
          async lease => {
            // The ended run's worker can take its lease back under the same owner between the transfer and the
            // acquire, until it settles the run. Only that exact owner is taken over: a newer generation of the run
            // holding the lease took it over and keeps it.
            for (let attempt = 0; attempt < 3; attempt++) {
              if (lease.acquired || !from?.owner || lease.owner !== from.owner) break;
              lease = await this.acquireOrTransferThreadLease(pubsub, key, nextRunId, from.runId, from.owner);
            }
            return lease;
          },
        );
        this.#trackPendingThreadAdmission(
          state,
          key,
          nextRunId,
          agent.id,
          ownership.then(lease => this.#threadAdmissionOutcome(nextRunId, lease)),
        );
        owns = await ownership;
        if (owns.acquired) {
          leaseRunId = nextRunId;
          state.storedSignals.forgetEndedRunIfCurrent(key, ended);
        }
        if (draining.cancelled || !owns.acquired) {
          if (state.activeThreadRunIds.get(key) === nextRunId) state.activeThreadRunIds.delete(key);
          state.threadKeysByRunId.delete(nextRunId);
          this.#cleanupPreparedRun(state, nextRunId);
          if (!owns.acquired) {
            // The rows stay pending. A run holding the thread that reads this store claims them at its next model
            // request, or, past its last one, its own end-of-run check starts a follow-up with them; otherwise the
            // thread's next run that reads this store claims them. This follow-up never started.
            state.storedSignals.returnFollowUpInput(key, signal.id);
            return;
          }
          return this.#drainStoredLeftovers(
            state,
            pubsub,
            key,
            { ...previousRun, runId: nextRunId, leaseOwner: undefined },
            store,
            false,
          );
        }
        draining.handedOff = true;
        state.startingQueuedRunIds.add(nextRunId);
        const streamOptions = savedTurn
          ? await restoreQueuedTurnOptions(agent.getMastraInstance?.(), savedTurn, {
              runId: nextRunId,
              threadId: store.threadId,
              resourceId: store.resourceId,
              runContext: previousRun.streamOptions.requestContext,
            })
          : next.streamOptions;
        draining.hasSender = next.isOwnTurn && streamOptions.requestContext?.get('user') != null;
        const output = await agent.stream(signal, {
          ...(streamOptions as any),
          runId: nextRunId,
          memory: withThreadMemory(streamOptions.memory, previousRun.resourceId ?? '', previousRun.threadId ?? ''),
        });
        const nextRecord = state.threadRunsById.get(output.runId);
        if (nextRecord) this.#watchThreadRunCompletion(state, pubsub, key, nextRecord);
        return;
      } catch (err) {
        // The leftovers stay stored and deliver on the thread's next turn, with what was sent to the follow-up
        // while it started.
        if (state.activeThreadRunIds.get(key) === nextRunId) {
          void this.#moveQueuedSignalsToStore(
            state,
            pubsub,
            key,
            { ...previousRun, runId: nextRunId, leaseOwner: undefined },
            store,
          );
        }
        state.threadKeysByRunId.delete(nextRunId);
        this.#cleanupPreparedRun(state, nextRunId);
        if (state.activeThreadRunIds.get(key) === nextRunId) state.activeThreadRunIds.delete(key);
        const isRemoved = await this.#removeRefusedTurn(state, pubsub, key, store, draining, err);
        void this.#publishTerminal(
          pubsub,
          key,
          {
            type: 'run-failed',
            runId: nextRunId,
            error: `failed to start follow-up run for queued message: ${getErrorFromUnknown(err).message}${draining.cancelled || isRemoved ? '; the message was cancelled' : '; the message stays queued and will deliver on the next turn'}`,
          },
          agent,
        );
        this.#trimRunLater(pubsub, key, nextRunId);
        if (!owns?.acquired && leaseRunId) {
          // The lease call itself threw, so the ended run may still hold the lease under its own id. Queued work
          // below then acquires it fresh; releasing is owner-guarded.
          this.#releaseThreadLease(pubsub, key, leaseRunId);
        }
        leaseRunId = nextRunId;
        startNext = next.isOwnTurn && owns?.acquired === true;
      } finally {
        if (state.drainingPendingSignalsByThread.get(key) === draining)
          state.drainingPendingSignalsByThread.delete(key);
        state.startingQueuedRunIds.delete(nextRunId);
        this.#releaseUnusedThreadControlSubscription(state, key);
      }
      if (startNext) {
        // One sender's message that can't start must not hold up the messages of others.
        const checkId = previousRun.checkId ?? previousRun.runId;
        const handedOn = { ...previousRun, runId: nextRunId, leaseOwner: undefined, checkId };
        return this.#drainStoredLeftovers(state, pubsub, key, handedOn, store, false);
      }
    }
    if (!leaseRunId) return;
    if (await this.#drainPendingContinuations(state, pubsub, key, leaseRunId)) return;
    if (await this.#drainPendingIdleSignals(state, pubsub, key, leaseRunId)) return;
    if (leaseRunId === previousRun.runId) this.#releaseEndedStoredRun(state, pubsub, key, previousRun);
    else this.#releaseThreadLease(pubsub, key, leaseRunId);
  }

  /** `undefined` when this server doesn't have the agent the message was queued for. */
  #agentOfQueuedTurn(
    agent: Agent<any, any, any, any>,
    turn: QueuedTurn | undefined,
  ): Agent<any, any, any, any> | undefined {
    if (!turn) return agent;
    const isSame = turn.agentId === agent.id;
    try {
      // By id also for the same agent: the ended run can be of a draft version that the sender didn't ask for.
      return agent.getMastraInstance?.()?.getAgentById(turn.agentId) ?? (isSame ? agent : undefined);
    } catch {
      return isSame ? agent : undefined;
    }
  }

  /**
   * Removes a queued message whose sender may not run the agent, or it could still run long after they sent it. Not
   * when the sender wasn't found: a lookup can fail for a moment.
   */
  async #removeRefusedTurn(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    { store, threadId }: ThreadSignalsStore,
    { signal, hasSender }: DrainingSignal,
    error: unknown,
  ): Promise<boolean> {
    if (!hasSender || (error as Error | undefined)?.name !== 'FGADeniedError') return false;
    const ids = await state.storedSignals
      .runWrite(key, () => store.cancelPendingSignals({ threadId, ids: [signal.id] }))
      .catch(() => []);
    this.#publishCancelledUserMessages(pubsub, key, ids);
    this.#forgetStoredQueuedTurns(state, key, ids);
    return ids.length > 0;
  }

  /** Starts a stored signal's turn on a thread without a lease. Resolves `false` when queued work may start instead. */
  async #startStoredFollowUp(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    previousRun: EndedThreadRun,
    {
      runId,
      store,
      draining,
      streamOptions: ownOptions,
      agent,
      isOwnTurn,
      savedTurn,
    }: {
      runId: string;
      store: ThreadSignalsStore;
      draining: DrainingSignal;
      streamOptions: AgentExecutionOptions<any>;
      agent: Agent<any, any, any, any>;
      isOwnTurn: boolean;
      /** Set when this server only has what was saved with the message. */
      savedTurn?: QueuedTurn;
    },
  ): Promise<boolean> {
    const { resourceId = '', threadId } = previousRun;
    const nextRun = { ...previousRun, runId, leaseOwner: undefined };
    const forgetRun = () => {
      state.threadKeysByRunId.delete(runId);
      this.#cleanupPreparedRun(state, runId);
      if (state.activeThreadRunIds.get(key) === runId) state.activeThreadRunIds.delete(key);
    };

    try {
      if (draining.cancelled) {
        forgetRun();
        return this.#drainStoredLeftovers(state, pubsub, key, nextRun, store, false).then(() => true);
      }

      // Asked before the start, so that a message sent meanwhile is only answered once it is stored. Waiting for longer
      // would never end when the start itself sends one and waits for it.
      const picked = this.#startHold(agent, key, ownOptions, pubsub);
      const outcome = Promise.resolve(picked).then(() => ({ action: 'local' as const, runId }));
      this.#trackPendingThreadAdmission(state, key, runId, agent.id, outcome, true);
      await outcome;
      const streamOptions = savedTurn
        ? await restoreQueuedTurnOptions(agent.getMastraInstance?.(), savedTurn, {
            runId,
            threadId,
            resourceId,
            runContext: previousRun.streamOptions.requestContext,
          })
        : ownOptions;
      if (draining.cancelled) {
        forgetRun();
        return this.#drainStoredLeftovers(state, pubsub, key, nextRun, store, false).then(() => true);
      }

      draining.handedOff = true;
      draining.hasSender = isOwnTurn && streamOptions.requestContext?.get('user') != null;
      state.startingQueuedRunIds.add(runId);
      const output = await agent.stream(draining.signal, {
        ...(streamOptions as any),
        runId,
        memory: withThreadMemory(streamOptions.memory, resourceId, threadId),
      });
      this.#forgetStoredQueuedTurns(state, key, [draining.signal.id]);
      const nextRecord = state.threadRunsById.get(output.runId);
      if (nextRecord) this.#watchThreadRunCompletion(state, pubsub, key, nextRecord);
      return true;
    } catch (error) {
      // What was sent to the follow-up while it started waits for the thread's next turn.
      if (state.activeThreadRunIds.get(key) === runId) {
        void this.#moveQueuedSignalsToStore(state, pubsub, key, nextRun, store);
      }
      // Another server answers the message under this run id. Its run is live, so nothing here may end it.
      const isAnsweredElsewhere = isOwnTurn && (error as { id?: string }).id === EXECUTION_CONFLICT_ERROR_ID;
      if (isAnsweredElsewhere) draining.gone = true;
      forgetRun();
      if (isAnsweredElsewhere && state.remoteThreadKeysByRunId.get(runId) === key) {
        state.activeThreadRunIds.set(key, runId);
      }

      if (draining.deferred) return false;

      if (!draining.gone) {
        const { message } = getErrorFromUnknown(error);
        const isRemoved = await this.#removeRefusedTurn(state, pubsub, key, store, draining, error);
        const outcome =
          draining.cancelled || isRemoved ? 'was cancelled' : 'stays queued and will deliver on the next turn';
        void this.#publishTerminal(
          pubsub,
          key,
          {
            type: 'run-failed',
            runId,
            error: `failed to start follow-up run for queued message: ${message}; the message ${outcome}`,
          },
          agent,
        );
        this.#trimRunLater(pubsub, key, runId);
        if (!isOwnTurn) return false;
        agent.__getLogger?.()?.warn?.('Could not start the turn of a queued message', {
          runId,
          signalId: draining.signal.id,
          error,
        });
        // One sender's message that can't start must not hold up the messages of others.
        return this.#drainStoredLeftovers(state, pubsub, key, previousRun, store, false).then(() => true);
      }

      this.#forgetStoredQueuedTurns(state, key, [draining.signal.id]);
      // Another run took the signal first, or it was cancelled. A run on the thread takes the other stored signals too.
      const holderRunId = await previousRun.hold.activeRun();
      if (holderRunId) return false;

      return this.#drainStoredLeftovers(state, pubsub, key, previousRun, store, false).then(() => true);
    } finally {
      if (state.drainingPendingSignalsByThread.get(key) === draining) state.drainingPendingSignalsByThread.delete(key);
      state.startingQueuedRunIds.delete(runId);
      this.#releaseUnusedThreadControlSubscription(state, key);
    }
  }

  async #drainPendingContinuations(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    fromRunId?: string,
  ) {
    if (state.activeThreadRunIds.has(key)) {
      return false;
    }

    const queue = state.pendingContinuationsByThread.get(key);
    const pending = queue?.shift();
    if (!pending || !queue) {
      return false;
    }
    if (queue.length === 0) {
      state.pendingContinuationsByThread.delete(key);
    }

    // A continuation only ever drains in the process that owned the finished
    // run, so it always carries a `fromRunId` to hand the held lease to. If the
    // old owner already lost the lease, re-queue the continuation and let the
    // new lease owner take over rather than starting a competing run here.
    if (fromRunId) {
      state.activeThreadRunIds.set(key, pending.runId);
      state.threadKeysByRunId.set(pending.runId, key);
      const picked = this.#startHold(pending.agent, key, pending.streamOptions, pubsub);
      const ownership = this.#reserve(picked, pending.runId, fromRunId);
      this.#trackPendingThreadAdmission(
        state,
        key,
        pending.runId,
        pending.agent.id,
        ownership.then(lease => this.#threadAdmissionOutcome(pending.runId, lease)),
        this.#mayUseStorage(picked),
      );
      const owns = await ownership;
      if (!owns.acquired) {
        if (state.activeThreadRunIds.get(key) === pending.runId) {
          state.activeThreadRunIds.delete(key);
        }
        state.threadKeysByRunId.delete(pending.runId);
        state.signalQueues.discardPreRunQueue(key);
        const restored = state.pendingContinuationsByThread.get(key) ?? [];
        state.pendingContinuationsByThread.set(key, [pending, ...restored]);
        return false;
      }
    }

    this.#startContinuation(state, pubsub, key, pending);
    return true;
  }

  #startContinuation(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    pending: PendingContinuation<any>,
    /** The queued message this turn answers. It returns to the queue when the turn can't start. */
    draining?: DrainingSignal,
  ) {
    state.activeThreadRunIds.set(key, pending.runId);
    state.threadKeysByRunId.set(pending.runId, key);
    const settleDraining = () => {
      if (state.drainingPendingSignalsByThread.get(key) === draining) state.drainingPendingSignalsByThread.delete(key);
    };
    void pending.agent
      .stream(pending.messages, {
        ...(pending.streamOptions as any),
        runId: pending.runId,
        memory: withThreadMemory(pending.streamOptions?.memory, pending.resourceId, pending.threadId),
      })
      .then(output => {
        settleDraining();
        if ((state.pendingContinuationsByThread.get(key)?.length ?? 0) > 0) {
          const nextRecord = state.threadRunsById.get(output.runId);
          if (nextRecord) {
            this.#watchThreadRunCompletion(state, pubsub, key, nextRecord);
          }
        }
      })
      .catch(err => {
        state.threadKeysByRunId.delete(pending.runId);
        this.#cleanupPreparedRun(state, pending.runId);
        if (state.activeThreadRunIds.get(key) === pending.runId) {
          state.activeThreadRunIds.delete(key);
        }
        settleDraining();
        if (draining) {
          // Not started again here, or it would loop while storage is down.
          state.signalQueues.restoreAfterFailedStart(key, draining.cancelled ? undefined : draining.signal);
          this.#forgetStartedSignals(state, key, [draining.signal]);
        }
        const { message } = getErrorFromUnknown(err);
        const outcome = draining?.cancelled ? 'was cancelled' : 'was requeued and will deliver on the next turn';
        void this.#publishTerminal(
          pubsub,
          key,
          {
            type: 'run-failed',
            runId: pending.runId,
            error: draining
              ? `failed to start follow-up run for queued message: ${message}; the message ${outcome}`
              : message,
          },
          pending.agent,
        );
        this.#trimRunLater(pubsub, key, pending.runId);
        // Hand the lease to remaining queued work (transfer keeps the key from
        // going empty); only release once nothing is left to drain.
        void this.#drainPendingContinuations(state, pubsub, key, pending.runId).then(async started => {
          if (started) return;
          if (await this.#drainPendingIdleSignals(state, pubsub, key, pending.runId)) return;
          const picked = this.#startHold(pending.agent, key, pending.streamOptions, pubsub);
          const hold = picked instanceof Promise ? await picked : picked;
          hold.giveBack(pending.runId);
          await this.#startNextQueued(state, pubsub, key);
        });
      });
  }

  continueWithMessages<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    messages: MessageListInput,
    target: { resourceId: string; threadId: string; streamOptions?: AgentExecutionOptions<OUTPUT>; runId?: string },
    pubsub?: PubSub,
  ): { accepted: true; runId: string } {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(target.resourceId, target.threadId);
    const runId = target.runId ?? globalThis.crypto.randomUUID();
    const pending: PendingContinuation<OUTPUT> = {
      agent,
      messages,
      runId,
      resourceId: target.resourceId,
      threadId: target.threadId,
      streamOptions: target.streamOptions,
    };

    const activeRunId = state.activeThreadRunIds.get(key);
    const activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
    if (state.activeThreadRunIds.has(key)) {
      const queue = state.pendingContinuationsByThread.get(key) ?? [];
      queue.push(pending);
      state.pendingContinuationsByThread.set(key, queue);
      if (activeRecord) {
        this.#watchThreadRunCompletion(state, pubsub, key, activeRecord);
        // A run parked on a tool's suspend() never ends on its own; with auto-resume the continuation is its answer.
        void this.#startQueuedTurnAfterParkedRun(state, pubsub, key, activeRecord).catch(error =>
          this.#logParkedRunReleaseFailure(activeRecord, error),
        );
      }
      return { accepted: true, runId };
    }

    this.#startContinuation(state, pubsub, key, pending);
    return { accepted: true, runId };
  }

  /**
   * Queued work waits for the thread's run to end (#32093), and a run parked with auto-resume on counts as ended
   * (#30190). Only the process executing a run knows how it parked, so a runtime holding queued work behind a parked
   * run it doesn't execute asks that run's holder to let go of the thread. A holder whose run counts as ended releases
   * it and announces `parked-run-released`, and this runtime starts its queued work as after the run's end. The work
   * stays queued here meanwhile, with its own agent, options and queue owner, so it can still be cancelled here.
   */
  #requestParkedRunReleaseElsewhere(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    { executionChanged = false }: { executionChanged?: boolean } = {},
  ): void {
    const runId = state.activeThreadRunIds.get(key);
    if (!runId) return;
    const record = state.threadRunsById.get(runId);
    // A run this runtime executes is checked here; a record a resume elsewhere took over executes there.
    if (record && record.registeredElsewhere === undefined) return;
    // A new execution of the run doesn't know about this work yet, so it's told even while it runs: its holder keeps
    // the notice for when the run parks.
    if (!executionChanged && !this.#isSuspendedRun(state, runId) && record?.lifecycle !== 'suspended') return;
    if (!state.pendingIdleSignalsByThread.get(key)?.some(entry => entry.queued)) return;
    this.#ensureThreadControlSubscription(state, pubsub, key);
    this.#publish(pubsub, key, { type: 'queued-input-waiting', runId, sourceId: this.#getSourceId() });
  }

  async #drainPendingIdleSignals(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    fromRunId?: string,
  ): Promise<boolean> {
    if (state.activeThreadRunIds.has(key)) {
      return false;
    }

    const idleQueue = state.pendingIdleSignalsByThread.get(key);
    const pendingIdle = idleQueue?.shift();
    if (!pendingIdle || !idleQueue) {
      return false;
    }
    if (idleQueue.length === 0) {
      state.pendingIdleSignalsByThread.delete(key);
    }
    state.drainingIdleSignalsByThread.set(key, pendingIdle);

    // A retry can be admitted with a new run id after this copy was queued (for
    // example the accepted record was evicted by newer messages before the retry
    // arrived). The accepted record is authoritative, so drop the superseded copy
    // rather than start a second run for the same logical message.
    const drainedIdentity = this.#idleMessageIdentity(pendingIdle.agent.id, key, pendingIdle.signal);
    if (drainedIdentity) {
      const acceptedMessage = state.acceptedIdleMessagesByIdentity.get(drainedIdentity);
      if (acceptedMessage && acceptedMessage.runId !== pendingIdle.runId) {
        state.drainingIdleSignalsByThread.delete(key);
        this.#notifyThreadEvents(state);
        // Hand the finishing run's lease on to whatever drains next, and report
        // whether work actually started — the caller only keeps the lease if so.
        return await this.#drainPendingIdleSignals(state, pubsub, key, fromRunId);
      }
    }

    state.activeThreadRunIds.set(key, pendingIdle.runId);
    state.threadKeysByRunId.set(pendingIdle.runId, key);
    this.#recordRunInput(state, key, pendingIdle.runId, pendingIdle.signal);

    const picked = this.#startHold(pendingIdle.agent, key, pendingIdle.streamOptions, pubsub);
    const drainNext = async (): Promise<void> => {
      const hold = picked instanceof Promise ? await picked : picked;
      const { agent, runId, resourceId, threadId, streamOptions = {} } = pendingIdle;
      const run = { agent, runId, resourceId, threadId, streamOptions, hold };
      if (hold.usesLease) await this.#drainPendingSignals(state, pubsub, key, run);
      else await this.#startWaitingInput(state, pubsub, key, run);
    };

    // A queued idle signal may be draining either in the process that just
    // finished a run (it still holds the lease — hand it over) or in a
    // *different* process that observed the owner's run finish via pub/sub and
    // now wants to wake the thread (it holds no lease — it must win one). Either
    // way the run must only start if this process owns the cross-process lease,
    // otherwise two processes could each start a competing idle run.
    let owns: { acquired: boolean; owner?: string };
    try {
      const ownership = this.#reserve(picked, pendingIdle.runId, fromRunId);
      this.#trackPendingThreadAdmission(
        state,
        key,
        pendingIdle.runId,
        pendingIdle.agent.id,
        ownership.then(lease => this.#threadAdmissionOutcome(pendingIdle.runId, lease)),
        this.#mayUseStorage(picked),
      );
      owns = await ownership;
    } catch (err) {
      // No run started for this message and it will not be retried from the queue,
      // so the accepted identity must not keep claiming delivery — a sender retry
      // has to be free to route it again. Unless the signal was cancelled while the
      // lease was pending: that cancellation is the outcome a retry must observe, so
      // the tombstone has to outlive this failure instead of being cleared.
      if (
        !pendingIdle.cancelled &&
        drainedIdentity &&
        state.acceptedIdleMessagesByIdentity.get(drainedIdentity)?.runId === pendingIdle.runId
      ) {
        state.acceptedIdleMessagesByIdentity.delete(drainedIdentity);
      }
      state.drainingIdleSignalsByThread.delete(key);
      state.threadKeysByRunId.delete(pendingIdle.runId);
      if (state.activeThreadRunIds.get(key) === pendingIdle.runId) {
        state.activeThreadRunIds.delete(key);
      }
      this.#notifyThreadEvents(state);
      void this.#publishTerminal(
        pubsub,
        key,
        {
          type: 'run-failed',
          runId: pendingIdle.runId,
          error: getErrorFromUnknown(err).message,
        },
        pendingIdle.agent,
      );
      this.#trimRunLater(pubsub, key, pendingIdle.runId);
      if (!(await this.#drainPendingIdleSignals(state, pubsub, key, fromRunId))) {
        this.#releaseThreadLease(pubsub, key, fromRunId ?? pendingIdle.runId);
      }
      return true;
    }
    if (!owns.acquired) {
      // A cancellation during lease acquisition must not forward the signal.
      if (pendingIdle.cancelled) {
        state.drainingIdleSignalsByThread.delete(key);
        state.threadKeysByRunId.delete(pendingIdle.runId);
        if (state.activeThreadRunIds.get(key) === pendingIdle.runId) state.activeThreadRunIds.delete(key);
        this.#notifyThreadEvents(state);
        void this.#drainPendingIdleSignals(state, pubsub, key);
        return true;
      }
      // Roll back the optimistic local reservation. If another process owns the
      // lease, hand the already-accepted signal to that run.
      if (state.activeThreadRunIds.get(key) === pendingIdle.runId) {
        state.activeThreadRunIds.delete(key);
      }
      state.drainingIdleSignalsByThread.delete(key);
      state.threadKeysByRunId.delete(pendingIdle.runId);
      state.signalQueues.discardPreRunQueue(key);
      if (isRetakeLeaseOwner(owns.owner)) {
        // Keep the accepted input for the next natural drain trigger, rather
        // than forwarding to a token that no run can consume.
        const queue = state.pendingIdleSignalsByThread.get(key) ?? [];
        state.pendingIdleSignalsByThread.set(key, [pendingIdle, ...queue]);
        this.#notifyThreadEvents(state);
        return true;
      }
      const ownerRunId = owns.owner ? threadLeaseRunId(owns.owner) : undefined;
      // Only user messages have an admission the owner announces (`user-message-admitted`), so only
      // they can be held until admitted without risking a second delivery. Known limit: if the owner admits it
      // but that admission's publish fails, the held copy is queued again when the run ends and the message runs twice.
      // If the owner dies after admitting it but before running it, the held copy is already settled and the message is lost.
      // A forward to a run this runtime registered and then lost to a takeover is kept by the lost-segment guard in
      // the control subscription's terminal handler; that narrow window has no in-process test.
      if (owns.owner && ownerRunId && this.#pendingUserMessageChunk(ownerRunId, pendingIdle.signal, 'pending')) {
        const forwarded = state.forwardedIdleSignalsByThread.get(key) ?? new Map();
        // The owner presents it under the run ID it resolves the address to, which drops a legacy retake marker.
        forwarded.set(pendingIdle.signal.id, { pendingIdle, runId: forwardedSignalRunId(owns.owner) });
        state.forwardedIdleSignalsByThread.set(key, forwarded);
        this.#ensureThreadControlSubscription(state, pubsub, key);
        this.#watchForwardedIdleLease(state, pubsub, key);
      }
      // Only now is a held forward tracked, so the count never dips while the message moves to it.
      this.#notifyThreadEvents(state);
      if (ownerRunId) {
        // A run that closed first takes nothing, as an owner whose run ended drops a forward; a held user message
        // is queued again here once the lease stops naming that run.
        const handed = await this.#forwardToOwner(
          state,
          pubsub,
          key,
          pendingIdle.agent,
          ownerRunId,
          pendingIdle.signal,
          pendingIdle.queued === true,
          pendingIdle.streamOptions,
        ).catch(error => {
          pendingIdle.agent
            .__getLogger?.()
            ?.warn?.('Could not forward a queued message to the run holding its thread', {
              runId: ownerRunId,
              signalId: pendingIdle.signal.id,
              error,
            });
          return false;
        });
        if (!handed && !state.forwardedIdleSignalsByThread.get(key)?.has(pendingIdle.signal.id)) {
          // Nothing holds it for the run, so it waits at the front of the queue for the next drain trigger, as a
          // retake does.
          const queue = state.pendingIdleSignalsByThread.get(key) ?? [];
          state.pendingIdleSignalsByThread.set(key, [pendingIdle, ...queue]);
          this.#notifyThreadEvents(state);
          return true;
        }
      }
      const drained = await this.#drainPendingIdleSignals(
        state,
        pubsub,
        key,
        owns.acquired ? pendingIdle.runId : fromRunId,
      );
      if (owns.acquired && !drained) this.#releaseThreadLease(pubsub, key, pendingIdle.runId);
      return drained || owns.acquired;
    }

    if (pendingIdle.cancelled) {
      state.drainingIdleSignalsByThread.delete(key);
      state.threadKeysByRunId.delete(pendingIdle.runId);
      if (state.activeThreadRunIds.get(key) === pendingIdle.runId) {
        state.activeThreadRunIds.delete(key);
      }
      this.#notifyThreadEvents(state);
      // Input that joined this reservation was acknowledged as delivered, so it still needs a run. The pending
      // drain starts one for it (and then the next queued wake) under the lease this reservation holds, or
      // releases the lease when nothing is left.
      void drainNext();
      return true;
    }

    try {
      state.drainingIdleSignalsByThread.delete(key);
      this.#notifyThreadEvents(state);
      state.startingQueuedRunIds.add(pendingIdle.runId);
      const started = pendingIdle.agent.stream(pendingIdle.signal, {
        ...(pendingIdle.streamOptions as any),
        runId: pendingIdle.runId,
        memory: withThreadMemory(pendingIdle.streamOptions?.memory, pendingIdle.resourceId, pendingIdle.threadId),
      });
      this.#trackRunPreparation(
        state,
        pendingIdle.runId,
        started.then(() => ({ action: 'deliver', runId: pendingIdle.runId }), deliveredElsewhere),
      );
      const output = await started;

      if ((idleQueue?.length ?? 0) > 0) {
        const nextRecord = state.threadRunsById.get(output.runId);
        if (nextRecord) {
          this.#watchThreadRunCompletion(state, pubsub, key, nextRecord);
        }
      }
    } catch (err) {
      const message = getErrorFromUnknown(err).message;
      const answered = err instanceof SignalAlreadyAnsweredError;
      // As in the immediate-start path: the model never read the message, so a retry starts a new run.
      if (drainedIdentity && !answered) this.#releaseUnreadMessage(state, drainedIdentity, pendingIdle.runId);
      state.threadKeysByRunId.delete(pendingIdle.runId);
      this.#cleanupPreparedRun(state, pendingIdle.runId);
      if (state.activeThreadRunIds.get(key) === pendingIdle.runId) {
        state.activeThreadRunIds.delete(key);
      }
      if (!answered) {
        void this.#publishTerminal(
          pubsub,
          key,
          {
            type: 'run-failed',
            runId: pendingIdle.runId,
            error: message,
          },
          pendingIdle.agent,
        );
      }
      this.#trimRunLater(pubsub, key, pendingIdle.runId);
      // No completion watcher exists for a failed startup. Preserve pending-before-idle recovery here too.
      await drainNext();
    } finally {
      state.startingQueuedRunIds.delete(pendingIdle.runId);
    }
    return true;
  }

  /** @internal Listen only to input actually admitted to this process's owning run. */
  subscribePendingSignals(runId: string, listener: PendingSignalListener, pubsub?: PubSub): () => void {
    const state = this.#getState(pubsub);
    if (!state.threadKeysByRunId.has(runId)) return () => {};
    const listeners = state.pendingSignalListenersByRunId.get(runId) ?? new Set();
    listeners.add(listener);
    state.pendingSignalListenersByRunId.set(runId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && state.pendingSignalListenersByRunId.get(runId) === listeners) {
        state.pendingSignalListenersByRunId.delete(runId);
      }
    };
  }

  /**
   * `forRunId` is the run a stored signal was inserted for: an insert answers after its wait on the store, by when
   * the thread may hold another run, which must not hear of it.
   */
  #notifyPendingSignals(
    state: AgentThreadRuntimeState,
    key: string,
    signal: CreatedAgentSignal,
    forRunId?: string,
  ): void {
    const runId = state.activeThreadRunIds.get(key);
    if (
      !runId ||
      (forRunId !== undefined && runId !== forRunId) ||
      state.threadKeysByRunId.get(runId) !== key ||
      state.abortedRunIds.has(runId) ||
      state.preparedRunsById.get(runId)?.abortController.signal.aborted
    ) {
      return;
    }
    const listeners = [...(state.pendingSignalListenersByRunId.get(runId) ?? [])];
    if (listeners.length === 0) return;
    const signals = [signal.toDataPart().data];
    for (const listener of listeners) listener(signals);
  }

  /**
   * @internal Queues a signal that a run's own processor sent, if that run left its thread to a reply. Any other run
   * uses the thread's queue, and this returns `undefined`.
   */
  queueOwnSignal(runId: string, signalInput: AgentSignalInput, pubsub?: PubSub): CreatedAgentSignal | undefined {
    const state = this.#getState(pubsub);
    const record = state.threadRunsById.get(runId);
    if (!record?.leavesThread || !this.#isThreadBlockingRun(state, record)) return undefined;

    const signal = createSignal(signalInput);
    record.ownSignals ??= [];
    record.ownSignals.push(signal);

    const listeners = [...(state.pendingSignalListenersByRunId.get(runId) ?? [])];
    for (const listener of listeners) listener([signal.toDataPart().data]);
    return signal;
  }

  /**
   * Drains queued signals for a run.
   *
   * - `scope: 'pending'` (default) returns active-run follow-up signals — each
   *   becomes its own model turn via `signalDrainStep`.
   * - `scope: 'pre-run'` returns signals queued before the run's first model
   *   request — the first LLM step folds these into that request.
   */
  drainPendingSignals(runId: string, pubsub?: PubSub, scope: 'pending' | 'pre-run' = 'pending'): CreatedAgentSignal[] {
    const state = this.#getState(pubsub);
    // Leave queued input for the completion handler to deliver in a fresh run.
    if (state.abortedRunIds.has(runId) || state.preparedRunsById.get(runId)?.abortController.signal.aborted) {
      return [];
    }
    const record = state.threadRunsById.get(runId);
    const key = record ? this.#threadKey(record.resourceId, record.threadId) : state.threadKeysByRunId.get(runId);
    if (!key) return [];
    if (record?.leavesThread) return record.ownSignals?.splice(0) ?? [];

    const queue = state.signalQueues.take(scope, key);
    this.#recordStartedSignals(state, key, queue);
    for (const signal of queue) this.#recordRunInput(state, key, runId, signal);
    return queue;
  }

  /**
   * Resolves `'reserved'` when this call reserved the thread for `runId`; the
   * caller then owns the reservation. Resolves `'held'` when the thread is
   * already held under `runId` (a wake, a queued message, a follow-up or a
   * continuation reserved it for the run).
   */
  async waitForCrossAgentThreadRun(
    agent: Agent<any, any, any, any>,
    options: {
      memory?: AgentExecutionOptions<any>['memory'];
      requestContext?: RequestContext;
      runId?: string;
      /**
       * Also stop waiting once the run holding the thread parks on a prompt, and
       * wait out the lease of a parked run the TTL sweep dropped from memory.
       * Resolves `'suspended'` when it stopped because the run is parked.
       */
      untilSuspended?: boolean;
    },
    pubsub?: PubSub,
  ): Promise<'suspended' | 'reserved' | 'held' | undefined> {
    const { threadId, resourceId } = this.#getThreadTarget(options);
    if (!threadId) return;

    // Read-only runs never persist to the thread, so they cannot corrupt
    // message ordering and must not serialize (or reserve): structured-output's
    // `useAgent` path re-enters agent.stream() on the same thread mid-run and
    // would deadlock behind its own parent run.
    if (isReadOnlyCall(options.memory)) return;

    const state = this.#getState(pubsub);
    const key = this.#threadKey(resourceId, threadId);
    const control = this.#ensureThreadControlSubscription(state, pubsub, key);
    // Only picked when there is a run to wait for: it may call a memory function.
    const callMemory = new CallMemory(agent, options.requestContext);
    const pickHold = () => this.#pickHold(agent, key, callMemory, pubsub);
    control.references++;
    try {
      await control.ready;
      while (true) {
        const activeRunId = state.activeThreadRunIds.get(key);
        if (!activeRunId) {
          if (options.untilSuspended) {
            // A parked run the sweep dropped keeps its lease until it expires, and the
            // thread stays blocked until then. Nothing announces the expiry.
            const owner = await this.#getLeaseProvider(this.#getPubSub(pubsub))
              .getLeaseOwner(key)
              .catch(() => undefined);
            if (owner && !isRetakeLeaseOwner(owner) && this.#isSweptLeaseOwner(state, threadLeaseRunId(owner))) {
              await this.waitForRemoteRunToFinish(pubsub, key, threadLeaseRunId(owner));
              continue;
            }
          }
          // Reserve the thread for this run before returning so a concurrent
          // stream() on the same thread waits instead of racing us during the
          // window between this wait and registerRun. The reservation is
          // superseded by registerRun (same runId) or released by the caller
          // on failure.
          if (options.runId) {
            state.activeThreadRunIds.set(key, options.runId);
            state.threadKeysByRunId.set(options.runId, key);
            return 'reserved';
          }
          return;
        }

        // A caller that targets the active run (resumeStream, approval continuations) is a
        // continuation of that run, not a contender — never wait on ourselves.
        if (options.runId && options.runId === activeRunId) return 'held';

        const activeRecord = state.threadRunsById.get(activeRunId);
        if (activeRecord) {
          if (!this.#isThreadBlockingRun(state, activeRecord)) {
            await this.#untilThreadReleased(activeRecord);
            return;
          }

          // An output processor of the active run made this call. Waiting for that run could wait forever.
          const activeRun = state.preparedRunsById.get(activeRunId);
          if (activeRun && savingRuns.getStore()?.includes(activeRun)) return;

          // In storage, a parked run of any agent gives up the thread, except a plain agent's: there, other agents
          // wait for the approval, as they always did.
          let canTakeOverParked = false;
          if (!activeRecord.hold.usesLease && hasDurableExecution(activeRecord.agent)) {
            const hold = await pickHold();
            canTakeOverParked = hold.signalsStore !== undefined;
          }
          const endsAtPark = options.untilSuspended || activeRecord.agent.id === agent.id || canTakeOverParked;
          if (endsAtPark && !this.#isActivelyRunning(state, activeRecord)) {
            const mayTakeThread = options.runId && !options.untilSuspended && !activeRecord.hold.usesLease;
            const hold = mayTakeThread ? await pickHold() : undefined;
            const isInMemory = hold && !hold.usesLease && !hold.signalsStore;
            if (options.runId && isInMemory) {
              if (this.#reserveFromParkedRun(state, key, activeRecord, options.runId)) return 'reserved';
              continue;
            }

            // A suspended/suspending record waits on human input (resume/approval), so waiting
            // could block indefinitely. Same-agent callers keep the historical exemption; with
            // `untilSuspended`, any agent's parked run ends the wait.
            return 'suspended';
          }
          const finished = activeRecord.output._waitUntilFinished().catch(() => {});
          const doneWaiting = new AbortController();
          const waits = [finished, this.#untilStoppedWhileSaving(activeRun, doneWaiting.signal)];
          if (canTakeOverParked) waits.push(this.#untilParked(activeRecord));
          await Promise.race(waits);
          // This loop can come back every 10 ms, so each pass removes its own listener.
          doneWaiting.abort();
          // Awaiting a record that is already settled but still blocking (a persisted-signal
          // broadcast, a suspended run) does not yield the macrotask queue, so re-checking here would
          // spin on microtasks and starve the timers that end the wait. Force a macrotask whenever the
          // same run is still active after the await.
          if (state.activeThreadRunIds.get(key) === activeRunId) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          continue;
        }

        if (state.threadKeysByRunId.get(activeRunId) === key) {
          // A local run reserved the thread but has not registered yet (it is
          // between its own wait and registerRun). There is no record to await,
          // so yield briefly and re-check; the window ends when the run
          // registers or its caller releases the reservation.
          await new Promise(resolve => setTimeout(resolve, 10));
          continue;
        }

        if (options.untilSuspended && this.#isSuspendedRun(state, activeRunId)) return 'suspended';
        const { untilSuspended } = options;
        const picked = this.threadHold(agent, { threadId, resourceId }, callMemory, pubsub);
        const hold = picked instanceof Promise ? await picked.catch(() => undefined) : picked;
        // Without an answer from storage, the run's events and its claim still end the wait.
        const thread = { pubsub: this.#getPubSub(pubsub), key, threadId, resourceId };
        const waitWithoutStore = () =>
          new RemoteRunWait(
            { runtime: this, thread, agent, memory: callMemory },
            { runId: activeRunId, store: undefined, untilSuspended },
          ).finish();
        const outcome = await (hold ? hold.waitForRun(activeRunId, untilSuspended) : waitWithoutStore());
        if (options.untilSuspended && (outcome === 'suspended' || this.#isSuspendedRun(state, activeRunId))) {
          return 'suspended';
        }
      }
    } finally {
      control.references--;
      this.#releaseUnusedThreadControlSubscription(state, key);
    }
  }

  /**
   * Reserves a thread held in memory for `runId`. Without the thread's row, only this keeps two runs that waited from
   * starting together (#31494). Returns `false` when `parked` works again or another run was faster.
   */
  #reserveFromParkedRun(
    state: AgentThreadRuntimeState,
    key: string,
    parked: AgentThreadRunRecord<any>,
    runId: string,
  ): boolean {
    const isStillParked = state.activeThreadRunIds.get(key) === parked.runId && !this.#isActivelyRunning(state, parked);
    if (!isStillParked) return false;

    parked.gaveThreadTo = runId;
    state.activeThreadRunIds.set(key, runId);
    state.activeThreadStreamIds.delete(key);
    state.threadKeysByRunId.set(runId, key);
    return true;
  }

  /** For a run that ended here, while storage may not know yet. A call from inside the run can't wait for that. */
  async #untilThreadReleased({ runId, threadRelease }: AgentThreadRunRecord<any>): Promise<void> {
    const isInsideRun = currentRunGeneration(runId) !== undefined;
    if (threadRelease && !isInsideRun) await threadRelease.released;
  }

  /** Settles when the run parks. Its output stays open then, so it can't tell. */
  #untilParked(record: AgentThreadRunRecord<any>): Promise<void> {
    return new Promise(resolve => {
      const waiters = record.parkWaiters ?? [];
      waiters.push(resolve);
      record.parkWaiters = waiters;
    });
  }

  /** Settles when a stop frees the thread before the save is done. Stops listening once `doneWaiting` aborts. */
  #untilStoppedWhileSaving(run: PreparedThreadRun | undefined, doneWaiting: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const onStop = () => {
        if (run?.isSavingReply) resolve();
      };
      run?.abortController.signal.addEventListener('abort', onStop, { once: true, signal: doneWaiting });
    });
  }

  /** Whether a run that still has the thread made this call itself, for example from an output processor. */
  isInsideThreadRun(options: Pick<AgentExecutionOptions<any>, 'memory' | 'requestContext'>, pubsub?: PubSub): boolean {
    const state = this.#getState(pubsub);
    const { threadId, resourceId } = this.#getThreadTarget(options);
    const runId = threadId && state.activeThreadRunIds.get(this.#threadKey(resourceId, threadId));
    if (!runId || currentRunGeneration(runId) === undefined) return false;

    return !state.threadRunsById.get(runId)?.threadRelease?.isReleased;
  }

  /** This process's run on the thread, while it may not have the thread yet. */
  enteringRunOn(
    thread: AgentThreadIdentityOptions,
    pubsub?: PubSub,
  ): { runId: string; hold?: ThreadHold; waitsFor?: string } | undefined {
    const runId = this.getActiveThreadRunId(thread, pubsub);
    const entering = runId && this.#getState(pubsub).enteringRuns.get(runId);
    return entering ? { runId, ...entering } : undefined;
  }

  #runThatGaveThreadTo(state: AgentThreadRuntimeState, runId: string): AgentThreadRunRecord<any> | undefined {
    return [...state.threadRunsById.values()].find(record => record.gaveThreadTo === runId);
  }

  /** Undoes the reservation of a run that can't start. Returns the parked run that has the thread again, if any. */
  #returnThreadToParkedRun(state: AgentThreadRuntimeState, runId: string): AgentThreadRunRecord<any> | undefined {
    const parked = this.#runThatGaveThreadTo(state, runId);
    const hasStarted = state.threadRunsById.has(runId) && !this.#isParkedRun(state, runId);
    if (!parked || hasStarted) return undefined;

    parked.gaveThreadTo = undefined;
    const key = this.#threadKey(parked.resourceId, parked.threadId);
    if (state.activeThreadRunIds.get(key) !== runId || !this.#isParkedRun(state, parked.runId)) return undefined;

    state.activeThreadRunIds.set(key, parked.runId);
    state.activeThreadStreamIds.set(key, parked.streamId);
    // What joined the run waits behind the parked one, as if it had been sent to that.
    state.signalQueues.foldPreRunIntoPending(key);
    return parked;
  }

  /**
   * Releases a thread reservation made by `waitForCrossAgentThreadRun` when the
   * run fails before reaching `registerRun`. No-op once the run has registered
   * (registration owns cleanup from then on) or if the reservation was already
   * replaced.
   */
  releaseThreadRunReservation(
    runId: string,
    pubsub?: PubSub,
    {
      failedRun,
      expectedAbortSignal,
      unstartedRun,
    }: {
      failedRun?: Pick<AgentThreadRunRecord<any>, 'agent' | 'streamOptions'> &
        Partial<Pick<AgentThreadRunRecord<any>, 'hold' | 'signalsStore'>>;
      expectedAbortSignal?: AbortSignal;
      /** A run on a stored thread that never registered. Signals that joined it get their own turn. */
      unstartedRun?: Pick<AgentThreadRunRecord<any>, 'agent' | 'streamOptions'>;
    } = {},
  ) {
    const state = this.#getState(pubsub);
    const parked = this.#returnThreadToParkedRun(state, runId);
    if (parked) {
      const isResume = state.threadRunsById.has(runId);
      if (!isResume) state.threadKeysByRunId.delete(runId);
      this.#cleanupPreparedRun(state, runId);
      const parkedKey = this.#threadKey(parked.resourceId, parked.threadId);
      this.#startQueuedTurnAfterParkedRunLater(state, pubsub, parkedKey, parked);
      return;
    }
    // Queued startups have their own catch path, which must restore input before draining anything else.
    if (state.threadRunsById.has(runId) || state.startingQueuedRunIds.has(runId)) return;
    const preparedRun = state.preparedRunsById.get(runId);
    const expectedPreparedRun = expectedAbortSignal
      ? this.#preparedRunsByAbortSignal.get(expectedAbortSignal)
      : undefined;
    if (expectedAbortSignal && preparedRun !== expectedPreparedRun) {
      if (expectedPreparedRun) this.#cleanupPreparedRun(state, runId, expectedPreparedRun);
      return;
    }
    const key = state.threadKeysByRunId.get(runId) ?? preparedRun?.threadKey;
    if (!key) {
      this.#cleanupPreparedRun(state, runId, expectedPreparedRun);
      return;
    }
    try {
      state.threadKeysByRunId.delete(runId);
      const activeRunId = state.activeThreadRunIds.get(key);
      const wasAborted =
        state.abortedRunIds.has(runId) || state.preparedRunsById.get(runId)?.abortController.signal.aborted;
      if (activeRunId !== runId && (activeRunId || !wasAborted)) return;
      state.activeThreadRunIds.delete(key);
      const target = failedRun ? this.#getThreadTarget(failedRun.streamOptions) : undefined;
      if (wasAborted && failedRun && target?.threadId) {
        // Failed preparation never registers a completion watcher. Recover pending input before idle work.
        this.#cleanupPreparedRun(state, runId, expectedPreparedRun);
        void this.#drainPendingSignals(state, pubsub, key, {
          ...failedRun,
          threadId: target.threadId,
          resourceId: target.resourceId,
          runId,
          hold: failedRun.hold ?? this.#holdWithoutStorage(failedRun.agent, key, pubsub),
        });
      } else if (unstartedRun) {
        void this.#startAfterUnstartedRun(state, pubsub, key, runId, unstartedRun);
      } else {
        void this.#startNextQueued(state, pubsub, key);
      }
    } finally {
      this.#cleanupPreparedRun(state, runId, expectedPreparedRun);
      this.#releaseUnusedThreadControlSubscription(state, key);
    }
  }

  async #startAfterUnstartedRun(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    run: Pick<AgentThreadRunRecord<any>, 'agent' | 'streamOptions'>,
  ): Promise<void> {
    const picked = this.#startHold(run.agent, key, run.streamOptions, pubsub);
    // Not awaited when it is known: the caller drops an unused subscription right after this.
    const hold = picked instanceof Promise ? await picked : picked;

    if (hold.usesLease) await this.#drainPendingIdleSignals(state, pubsub, key);
    else await this.#startWaitingInput(state, pubsub, key, { ...run, ...this.#parseThreadKey(key), runId, hold });
  }

  /** @internal */
  async waitForRemoteRunToFinish(
    pubsub: PubSub | undefined,
    key: string,
    runId: string,
    untilSuspended = false,
  ): Promise<'ended' | 'suspended'> {
    const resolvedPubSub = this.#getPubSub(pubsub);
    const { provider, isFallback } = this.#resolveLeaseProvider(resolvedPubSub);
    const topic = this.#threadTopic(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscribed = false;
    let settled = false;
    // Another subscription records the park in `suspendedRunIds`, and a backend need not
    // run it before this one, so report a park seen here directly.
    let outcome: 'ended' | 'suspended' = 'ended';
    let resolveWait!: () => void;
    const wait = new Promise<void>(resolve => {
      resolveWait = resolve;
    });
    const clearRemoteActive = (streamId?: string) => {
      const state = this.#getState(resolvedPubSub);
      if (
        state.activeThreadRunIds.get(key) !== runId ||
        (streamId && state.activeThreadStreamIds.get(key) !== streamId)
      ) {
        return;
      }
      state.activeThreadRunIds.delete(key);
      state.activeThreadStreamIds.delete(key);
      if (state.remoteThreadKeysByRunId.get(runId) === key) {
        state.remoteThreadKeysByRunId.delete(runId);
        state.remoteAgentIdsByRunId.delete(runId);
        state.storedSignals.forgetRemoteRun(runId);
        state.unobservedRemoteRunIds.delete(runId);
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveWait();
    };
    const checkLease = async () => {
      if (settled) return;
      if (isFallback) return;
      const owner = await provider.getLeaseOwner(key).catch(() => undefined);
      if (settled) return;
      if (!owner || threadLeaseRunId(owner) !== runId || isRetakeLeaseOwner(owner)) {
        clearRemoteActive();
        finish();
        return;
      }
      timer = setTimeout(() => void checkLease(), AGENT_THREAD_LEASE_TTL_MS);
    };
    const onEvent: EventCallback = async (event, ack) => {
      const data = event.data as AgentThreadStreamRuntimeEvent | undefined;
      const isTerminal =
        (data?.type === 'run-completed' ||
          data?.type === 'run-aborted' ||
          data?.type === 'run-failed' ||
          data?.type === 'run-discarded') &&
        data.runId === runId;
      // Acknowledge every delivered event, not just the terminal one — this is a
      // private fan-out subscription, so anything left unacked stays pending on
      // the backend. The terminal ack completes before the waiter resolves so
      // the subsequent unsubscribe cannot race it.
      // A failing ack must never strand the waiter: the backend's ack deadline
      // will redeliver or expire the entry, but this run is still finished.
      try {
        await ack?.();
      } catch {}
      if (isTerminal) {
        clearRemoteActive(data.streamId);
        finish();
      } else if (untilSuspended && data?.type === 'run-suspended' && data.runId === runId) {
        outcome = 'suspended';
        finish();
      }
    };

    try {
      await resolvedPubSub.subscribe(topic, onEvent);
      subscribed = true;
      // It may have parked before this subscription could see it.
      if (untilSuspended && this.#isSuspendedRun(this.#getState(resolvedPubSub), runId)) {
        outcome = 'suspended';
        finish();
      }
      if (!isFallback) timer = setTimeout(() => void checkLease(), AGENT_THREAD_LEASE_TTL_MS);
      await wait;
    } catch {
      finish();
      await wait;
    } finally {
      if (timer) clearTimeout(timer);
      if (subscribed) await resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {});
    }
    return outcome;
  }

  async #loadThreadHistory(callMemory: CallMemory, options: AgentSubscribeToThreadOptions) {
    const memory = await callMemory.load();
    if (!memory) return { messages: [], hasMore: false };
    // The controller subscribes as soon as it creates a thread, before memory
    // may hold it; a thread that doesn't exist yet has no history.
    if (!(await memory.getThreadById({ threadId: options.threadId }))) return { messages: [], hasMore: false };
    const perPage =
      typeof options.withInitialHistory === 'object' && options.withInitialHistory.perPage !== undefined
        ? options.withInitialHistory.perPage
        : DEFAULT_INITIAL_HISTORY_PER_PAGE;
    const result = await memory.recall({
      threadId: options.threadId,
      resourceId: options.resourceId,
      perPage,
      page: 0,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      hideSignals: options.hideSignals,
    });
    // DESC selects the newest page; implementations differ in the order they
    // return it (Memory sorts chronologically, storage-backed mocks keep DESC).
    const messages = [...result.messages].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
    return { messages, hasMore: result.hasMore };
  }

  async subscribeToThread<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    options: AgentSubscribeToThreadOptions,
    pubsub?: PubSub,
  ): Promise<AgentThreadSubscription<OUTPUT, boolean, boolean>> {
    const { abortSignal } = options;
    abortSignal?.throwIfAborted();
    const resolvedPubSub = this.#getPubSub(pubsub);
    const { provider: leaseProvider, isFallback: hasFallbackLeaseProvider } =
      this.#resolveLeaseProvider(resolvedPubSub);
    const state = this.#getState(resolvedPubSub);
    const key = this.#threadKey(options.resourceId, options.threadId);
    const topic = this.#threadTopic(key);
    const memory = new CallMemory(agent, options.requestContext);
    // Picked again for each question: it may call a memory function, and storage can answer after a failure.
    const pickHold = () => this.#pickHold(agent, key, memory, pubsub);
    const seenStreamIds = new Set<string>();
    const pendingRuns: SubscribedRun[] = [];
    /** Outcomes to yield, a failed one after the error part its run ended with when the run itself won't replay. */
    const statuses: Array<{ chunk: ThreadRunStatusChunk; streamId: string; failure?: unknown }> = [];
    /** The error part a failed run ended with, kept to say why with its outcome unless the run replayed it. */
    const failurePartsByStreamId = new Map<string, unknown>();
    /** Runs whose own replay yielded their error part. */
    const failureYieldedStreamIds = new Set<string>();
    const settledRunIds = new Map<string, string>();
    const reportedSuspensions = new Set<string>();
    const reportedInterruptions = new Set<string>();
    const presentations: Array<UserMessagePendingChunk | UserMessageCancelledChunk> = [];
    const presentedSignalIds = new Set<string>();
    const settledSignalIds = new Set<string>();
    const waiters: Array<() => void> = [];
    const remoteRuns = new Map<
      string,
      {
        parts: unknown[];
        waiters: Array<() => void>;
        finishWaiters: Array<() => void>;
        done: boolean;
        stream: ReadableStream<unknown>;
      }
    >();
    let done = false;

    const wake = () => {
      while (waiters.length) waiters.shift()?.();
    };

    const activeRunId = () => {
      const runId = state.activeThreadRunIds.get(key);
      if (!runId) return null;
      const record = state.threadRunsById.get(runId);
      // No record yet means either a remote run (record never lives locally) or a local run
      // that sendSignal has reserved but has not yet registered via registerRun. Both are
      // in flight from the subscriber's perspective; treat them as active.
      if (!record) return runId;
      return this.#isThreadBlockingRun(state, record) ? runId : null;
    };

    const enqueueStatus = (runId: string, streamId: string, status: ThreadRunStatusChunk['payload']['status']) => {
      // The failure goes with this outcome or not at all: nothing keeps it past here.
      const failure = status === 'failed' ? failurePartsByStreamId.get(streamId) : undefined;
      failurePartsByStreamId.delete(streamId);
      if (supersededStreamIds.has(streamId) || isAnsweredHalf(runId, streamId) || settledRunIds.has(runId)) {
        failureYieldedStreamIds.delete(streamId);
        return;
      }
      if (status === 'suspended') {
        if (reportedSuspensions.has(streamId)) return;
        reportedSuspensions.add(streamId);
      } else if (status === 'interrupted') {
        if (reportedInterruptions.has(streamId)) return;
        reportedInterruptions.add(streamId);
      } else {
        settledRunIds.set(runId, streamId);
      }
      if (!options.withRunStatus) return;
      statuses.push({
        streamId,
        chunk: { type: 'thread-run-status', runId, from: ChunkFrom.AGENT, payload: { status } },
        ...(failure ? { failure: { ...(failure as object), runId } } : {}),
      });
      wake();
    };

    const enqueuePresentation = (chunk: UserMessagePendingChunk | UserMessageCancelledChunk) => {
      const id = chunk.data.id;
      if (chunk.type === 'data-user-message-cancelled') {
        if (settledSignalIds.has(id)) return;
        settledSignalIds.add(id);
      } else {
        if (settledSignalIds.has(id) || presentedSignalIds.has(id)) return;
        presentedSignalIds.add(id);
      }
      presentations.push(chunk);
      wake();
    };

    const enqueueRun = (record: SubscribedRun) => {
      if (done || seenStreamIds.has(record.streamId)) return;
      seenStreamIds.add(record.streamId);
      pendingRuns.push(record);
      // This run has to wait, and a run here drops saved parts that no open stream needs.
      if (readOnlyStreamIds.size > 0 && record.createSubscriberStream) {
        earlyStreams.set(record.streamId, record.createSubscriberStream());
      }
      wake();
    };

    /** Read-only runs of other servers that are being read. They never hold the thread. */
    const readOnlyStreamIds = new Set<string>();
    /** Streams of runs here that wait behind one of them. */
    const earlyStreams = new Map<string, ReadableStream<unknown>>();
    const closeEarlyStream = (streamId: string) => {
      const stream = earlyStreams.get(streamId);
      earlyStreams.delete(streamId);
      void stream?.cancel().catch(() => {});
    };
    const showReadOnlyRun = async (record: SubscribedRun): Promise<boolean> => {
      const { runId, streamId } = record;
      // One run is read at a time, so beside another run it stays buffered.
      if (state.activeThreadRunIds.has(key) || !threadOfKey(key)) return false;

      const agentId = remoteAgentIdsByRegisteredRunId.get(runId);
      const isReadOnly = generationsByStreamId.has(streamId) && !remoteStoredRegisteredRunIds.has(runId);
      if (!agentId || !isReadOnly) return false;

      const usesStorage = await agentUsesStorage(agentId, agent, memory);
      const claim = usesStorage ? await this.readRunClaimInTime({ agent, runId }) : undefined;
      if (claim !== 'live') return false;

      readOnlyStreamIds.add(streamId);
      deferredRunsByStreamId.delete(streamId);
      enqueueRun(record);
      return true;
    };

    const createRemoteRun = (runId: string, streamId: string, streamSeq: number): SubscribedRun => {
      const remoteRun = {
        parts: [] as unknown[],
        waiters: [] as Array<() => void>,
        finishWaiters: [] as Array<() => void>,
        done: false,
        stream: undefined as unknown as ReadableStream<unknown>,
        closed: false,
      };
      remoteRun.stream = new ReadableStream({
        pull(controller) {
          const drain = () => {
            if (remoteRun.closed) return;
            while (remoteRun.parts.length > 0) {
              controller.enqueue(remoteRun.parts.shift());
            }
            if (remoteRun.done) {
              remoteRun.closed = true;
              try {
                controller.close();
              } catch {}
            }
          };
          drain();
          if (!remoteRun.done && !remoteRun.closed) {
            remoteRun.waiters.push(drain);
          }
        },
        cancel() {
          remoteRun.done = true;
          remoteRun.closed = true;
          remoteRun.waiters.length = 0;
          while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
        },
      });
      remoteRuns.set(streamId, remoteRun);
      return {
        agent,
        output: {
          runId,
          status: 'running',
          fullStream: remoteRun.stream,
          _waitUntilFinished: async () => {
            if (remoteRun.done) return;
            await new Promise<void>(resolve => remoteRun.finishWaiters.push(resolve));
          },
        } as MastraModelOutput<any>,
        runId,
        streamId,
        streamSeq,
        lifecycle: 'running',
        threadId: options.threadId,
        resourceId: options.resourceId,
        streamOptions: {},
      };
    };

    const localStreamIds = new Set<string>();
    const replayedStreamIds = new Set<string>();
    /** Ended streams, and per open or parked remote stream which tool calls a reader shows; both bounded. */
    const remoteStreams = new RemoteStreamFilters();
    /** Record that `streamId` ended (completed, aborted, failed, discarded) or that a tripwire part closed it. */
    const endStream = (streamId: string) => {
      readOnlyStreamIds.delete(streamId);
      remoteStreams.end(streamId);
    };
    // Replayed runs whose origin no longer holds the thread lease (the run is
    // terminal or its process died). Their parts are buffered instead of being
    // yielded live: a retained backend replays every run's chunks to a fresh
    // subscriber, but a run that failed mid-stream never persisted a message,
    // so replaying it would surface a phantom partial message that hydrated
    // history can never reconcile. The run is only released to the subscriber
    // once its terminal control event proves it finished cleanly; failed,
    // aborted, or never-terminated (process crash) runs are dropped.
    const deferredRunsByStreamId = new Map<string, SubscribedRun>();
    // Earlier segments of a run retired by a newer live segment or a later
    // recovery generation (the original process died or lost the run and
    // recovery took over). Redeliveries for them are ignored.
    const supersededStreamIds = new Set<string>();
    const remoteRunLeaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const remoteRunLeaseWatchTokens = new Map<string, symbol>();
    const remoteRunSuspensionPrompts = new Set<string>();
    let currentReader: ReadableStreamDefaultReader<any> | null = null;
    let activeReaderRunId: string | null = null;
    let activeReaderStreamId: string | null = null;
    let currentRunRequestContext: RequestContext | undefined;
    let cancelledByAbort = false;
    /** Runs whose suspension or approval prompt this subscriber yielded. */
    const parkedPromptRunIds = new Set<string>();
    /** Parked runs aborted after their stream ended here, awaiting a synthetic abort. */
    const parkedAbortRunIds: string[] = [];
    // Queued streams of a run aborted before this subscriber read them.
    const abortedPendingStreamIds = new Set<string>();

    /** Owner agents of remote runs registered here, kept for runs whose lease check deferred them. */
    const remoteAgentIdsByRegisteredRunId = new Map<string, string>();
    /** Remote runs registered here whose latest registration said they keep their signals in storage. */
    const remoteStoredRegisteredRunIds = new Set<string>();
    const noteRemoteSignalsStored = (runId: string, signalsStored: boolean) =>
      state.storedSignals.noteRemoteRun(runId, signalsStored);
    const holdsThread = (runId: string, streamId: string) => {
      const run = {
        runId,
        agentId: remoteAgentIdsByRegisteredRunId.get(runId),
        hasClaim: generationsByStreamId.has(streamId),
        storesSignals: remoteStoredRegisteredRunIds.has(runId),
      };
      const picked = pickHold();
      return picked instanceof Promise ? picked.then(hold => hold.holdsThread(run)) : picked.holdsThread(run);
    };
    const markActiveIfLive = async (runId: string, streamId: string, local: boolean): Promise<boolean> => {
      if (!local) {
        const endedHere = state.registeredStreamIds.get(streamId);
        if (endedHere) return false;

        const usesLease = !generationsByStreamId.has(streamId);
        if (usesLease && this.#isHeldHereWithoutLease(state, key, runId)) return false;

        const holds = await holdsThread(runId, streamId);
        if (!holds) return false;

        const localRunId = this.#localActiveRunId(state, key);
        const tookOverParked = !usesLease && localRunId !== runId && localRunId && this.#isParkedRun(state, localRunId);
        if (tookOverParked) this.#stopReadingDisplacedRun(state, localRunId);
      }

      state.activeThreadRunIds.set(key, runId);
      state.activeThreadStreamIds.set(key, streamId);
      if (!local) {
        state.remoteThreadKeysByRunId.set(runId, key);
        const agentId = remoteAgentIdsByRegisteredRunId.get(runId);
        if (agentId) state.remoteAgentIdsByRunId.set(runId, agentId);
        noteRemoteSignalsStored(runId, remoteStoredRegisteredRunIds.has(runId));
        // The lease check awaited; only trust the run if someone still observes the thread.
        if (state.threadControlSubscriptions.get(key)?.observers) state.unobservedRemoteRunIds.delete(runId);
      }
      return true;
    };

    // A deferred run may be flushed only when its replayed chunks ended with a
    // clean `finish` — the origin publishes `run-completed` after the run's
    // messages were flushed to storage, so a clean finish implies a persisted
    // message backs the replay. An in-band `error` chunk, a finish with
    // `stepResult.reason: 'error'`, or a missing finish all mean nothing was
    // persisted for the run.
    const deferredRunEndedCleanly = (parts: unknown[]) => {
      let sawFinish = false;
      for (const part of parts) {
        const typed = part as { type?: string; payload?: { stepResult?: { reason?: string } } } | undefined;
        if (typed?.type === 'error' || typed?.type === 'abort') return false;
        if (typed?.type === 'finish') {
          if (typed.payload?.stepResult?.reason === 'error') return false;
          sawFinish = true;
        }
      }
      return sawFinish;
    };

    const discardDeferredRun = (streamId: string) => {
      deferredRunsByStreamId.delete(streamId);
      remoteRunSuspensionPrompts.delete(streamId);
      remoteRunLeaseWatchTokens.delete(streamId);
      const timer = remoteRunLeaseTimers.get(streamId);
      if (timer) clearTimeout(timer);
      remoteRunLeaseTimers.delete(streamId);
      const remoteRun = remoteRuns.get(streamId);
      if (!remoteRun) return;
      remoteRun.parts.length = 0;
      remoteRun.done = true;
      while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
      while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
      remoteRuns.delete(streamId);
    };

    const clearActiveIfCurrent = (runId: string, streamId?: string) => {
      // The run ended; a later registration of it says again whether it keeps its signals in storage.
      remoteStoredRegisteredRunIds.delete(runId);
      this.forgetRemoteRun({ pubsub: resolvedPubSub, key }, runId, streamId);
    };

    const stopRemoteRunLeaseWatch = (streamId: string) => {
      remoteRunLeaseWatchTokens.delete(streamId);
      const timer = remoteRunLeaseTimers.get(streamId);
      if (timer) clearTimeout(timer);
      remoteRunLeaseTimers.delete(streamId);
    };

    const startRemoteRunLeaseWatch = (runId: string, streamId: string) => {
      if (hasFallbackLeaseProvider || remoteRunLeaseWatchTokens.has(streamId)) return;

      const watchToken = Symbol(streamId);
      remoteRunLeaseWatchTokens.set(streamId, watchToken);
      const scheduleCheck = () => {
        if (remoteRunLeaseWatchTokens.get(streamId) !== watchToken) return;
        remoteRunLeaseTimers.set(
          streamId,
          setTimeout(() => void checkLease(), AGENT_THREAD_LEASE_TTL_MS),
        );
      };
      const checkLease = async () => {
        remoteRunLeaseTimers.delete(streamId);
        const remoteRun = remoteRuns.get(streamId);
        if (done || remoteRunLeaseWatchTokens.get(streamId) !== watchToken || !remoteRun || remoteRun.done) return;

        // A run with a claim can still be on the lease, if the subscriber's agent is.
        const hasClaim = generationsByStreamId.has(streamId);
        const claim = hasClaim ? await this.readRunClaimInTime({ agent, runId }) : undefined;
        let readsLease = !hasClaim;
        if (hasClaim && claim !== 'live') {
          const hold = await pickHold();
          readsLease = hold.usesLease;
        }

        let owner: string | undefined;
        try {
          if (readsLease) owner = await leaseProvider.getLeaseOwner(key);
        } catch {
          if (
            done ||
            remoteRunLeaseWatchTokens.get(streamId) !== watchToken ||
            remoteRuns.get(streamId) !== remoteRun ||
            remoteRun.done
          ) {
            return;
          }
          scheduleCheck();
          return;
        }
        if (
          done ||
          remoteRunLeaseWatchTokens.get(streamId) !== watchToken ||
          remoteRuns.get(streamId) !== remoteRun ||
          remoteRun.done
        ) {
          return;
        }
        const hasLease = owner !== undefined && threadLeaseRunId(owner) === runId && !isRetakeLeaseOwner(owner);
        // A run of this process ends with an event, so without a lease to lose there is nothing to check.
        const isOwn = registeredSeqsByRunId.get(runId)?.get(streamId)?.sourceId === this.#getSourceId();
        const isInMemoryHere =
          !hasClaim && isOwn && !agentTakesLease(remoteAgentIdsByRegisteredRunId.get(runId), agent);
        if (claim === 'live' || hasLease || isInMemoryHere) {
          scheduleCheck();
          return;
        }

        // The lease alone cannot tell a parked run from a dead producer: a run
        // suspended on approval releases its lease, and the prompt that would
        // tell us so may never have reached this subscriber. A stored suspended
        // row settles it; anything else keeps the prompt heuristic, since a
        // running regular-loop run has no row either.
        const storedStatus = await this.readStoredRunStatus(agent, runId);
        if (
          done ||
          remoteRunLeaseWatchTokens.get(streamId) !== watchToken ||
          remoteRuns.get(streamId) !== remoteRun ||
          remoteRun.done
        ) {
          return;
        }
        const storedParked = storedStatus === 'suspended' || storedStatus === 'waiting';
        const storedEnd =
          storedStatus !== undefined && storedStatus !== 'missing' && TERMINAL_WORKFLOW_RUN_STATUSES.has(storedStatus);
        // While the claim can't be read, as in a short outage, only a stored end or park says that the run stopped.
        if (claim === 'unknown' && !storedParked && !storedEnd) {
          scheduleCheck();
          return;
        }
        stopRemoteRunLeaseWatch(streamId);
        const promptSeen = remoteRunSuspensionPrompts.delete(streamId);
        const parked = storedParked || promptSeen;
        if (parked) {
          const deferredRecord = deferredRunsByStreamId.get(streamId);
          if (deferredRecord) {
            deferredRunsByStreamId.delete(streamId);
            enqueueRun(deferredRecord);
          }
          suspendedStreamIdsByRunId.set(runId, streamId);
          noteRunHalf(runId);
          state.suspendedRunIds.add(runId);
          const record = state.threadRunsByStreamId.get(streamId) ?? state.threadRunsById.get(runId);
          if (record) record.lifecycle = 'suspended';
        } else {
          clearActiveIfCurrent(runId, streamId);
          remoteRun.parts.push({
            type: 'error',
            payload: { error: new AgentThreadLeaseLostError(runId) },
          });
          // The stream ended here with no terminal event, so nothing else drops its tracker. A parked one keeps it.
          remoteStreams.forget(streamId);
          readOnlyStreamIds.delete(streamId);
        }
        remoteRun.done = true;
        while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
        while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
        remoteRuns.delete(streamId);
        seenStreamIds.delete(streamId);
        if (!parked) {
          await this.#drainPendingIdleSignals(state, resolvedPubSub, key, runId);
        }
        wake();
      };

      scheduleCheck();
    };

    const resolveTerminalEventStreamId = (
      runId: string,
      type: 'run-failed' | 'run-completed' | 'run-aborted' | 'run-suspended',
      streamId?: string,
    ) => {
      if (streamId) {
        terminalEventStreamIds.add(streamId);
        return streamId;
      }

      const registered = registeredSeqsByRunId.get(runId);
      let oldestUnmatched: { streamId: string; half: RunHalfRegistration } | undefined;
      let newestTracked: { streamId: string; half: RunHalfRegistration } | undefined;
      for (const [registeredStreamId, half] of registered ?? []) {
        if (terminalEventStreamIds.has(registeredStreamId)) continue;
        if (oldestUnmatched === undefined || isLaterHalf(oldestUnmatched.half, half)) {
          oldestUnmatched = { streamId: registeredStreamId, half };
        }
        const tracked =
          remoteRuns.has(registeredStreamId) ||
          deferredRunsByStreamId.has(registeredStreamId) ||
          remoteRunLeaseWatchTokens.has(registeredStreamId);
        if (tracked && (newestTracked === undefined || isLaterHalf(half, newestTracked.half))) {
          newestTracked = { streamId: registeredStreamId, half };
        }
      }
      const resolvedStreamId =
        (type === 'run-suspended' ? oldestUnmatched?.streamId : newestTracked?.streamId) ??
        oldestUnmatched?.streamId ??
        runId;
      terminalEventStreamIds.add(resolvedStreamId);
      return resolvedStreamId;
    };

    const discardStream = (runId: string, streamId: string) => {
      stopRemoteRunLeaseWatch(streamId);
      remoteRunSuspensionPrompts.delete(streamId);
      clearActiveIfCurrent(runId, streamId);
      localStreamIds.delete(streamId);
      replayedStreamIds.delete(streamId);
      for (let index = pendingRuns.length - 1; index >= 0; index--) {
        if (pendingRuns[index]?.streamId === streamId) pendingRuns.splice(index, 1);
      }
      closeEarlyStream(streamId);
      discardDeferredRun(streamId);
      const remoteRun = remoteRuns.get(streamId);
      if (remoteRun) {
        remoteRun.done = true;
        while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
        while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
        remoteRuns.delete(streamId);
      }
      seenStreamIds.delete(streamId);
      if (activeReaderRunId === runId && activeReaderStreamId === streamId && currentReader) {
        try {
          void currentReader.cancel();
        } catch {}
      }
      wake();
    };

    // A process recovering a durable run re-registers it under a later claim
    // generation. Streams of the run under an earlier generation belong to a
    // superseded execution: the original process may have died mid-stream (its
    // stream never terminates) or may still be relaying output it no longer owns.
    // A resume also claims a later generation, but its suspended half ended
    // cleanly and stays readable, so only a recovery registration supersedes.
    // A superseded stream's own terminal event (its abort, failure, or
    // completion once it notices the loss) must not end the recovered stream.
    const supersededBelowByRunId = new Map<string, number>();
    const generationsByStreamId = new Map<string, { runId: string; generation: number }>();
    const isSuperseded = (runId: string, generation: number | undefined) =>
      generation !== undefined && generation < (supersededBelowByRunId.get(runId) ?? -Infinity);
    const noteGeneration = (
      runId: string,
      streamId: string,
      generation: number | undefined,
      supersedes: boolean | undefined,
    ) => {
      if (generation === undefined) return;
      generationsByStreamId.set(streamId, { runId, generation });
      if (!supersedes || generation <= (supersededBelowByRunId.get(runId) ?? -Infinity)) return;
      supersededBelowByRunId.set(runId, generation);
      for (const [olderStreamId, older] of generationsByStreamId) {
        if (older.runId !== runId || older.generation >= generation) continue;
        generationsByStreamId.delete(olderStreamId);
        // streamSeq is per process, so a recovering process can register a lower one than the
        // stream it supersedes. Forget the superseded sequence so it can't mark the recovered
        // stream as an answered half and drop its outcome.
        registeredSeqsByRunId.get(runId)?.delete(olderStreamId);
        supersededStreamIds.add(olderStreamId);
        discardStream(runId, olderStreamId);
      }
    };

    // `olderOnly` keeps segments ordered after the given one: a resume's output can arrive after a later resume registered.
    const retireEarlierSegments = (runId: string, streamId: string, olderOnly = false) => {
      const registered = registeredSeqsByRunId.get(runId);
      const half = registered?.get(streamId);
      for (const [staleStreamId, staleHalf] of registered ?? []) {
        if (staleStreamId === streamId || terminalEventStreamIds.has(staleStreamId)) continue;
        if (olderOnly && (half === undefined || !isLaterHalf(half, staleHalf))) continue;
        const staleRun = remoteRuns.get(staleStreamId);
        if (!staleRun || staleRun.done) continue;
        supersededStreamIds.add(staleStreamId);
        if (deferredRunsByStreamId.has(staleStreamId)) {
          discardDeferredRun(staleStreamId);
          continue;
        }
        stopRemoteRunLeaseWatch(staleStreamId);
        remoteRunSuspensionPrompts.delete(staleStreamId);
        staleRun.done = true;
        while (staleRun.waiters.length) staleRun.waiters.shift()?.();
        while (staleRun.finishWaiters.length) staleRun.finishWaiters.shift()?.();
        remoteRuns.delete(staleStreamId);
      }
    };

    const handleEvent = async (event: Parameters<EventCallback>[0]) => {
      if (done) return;
      const data = event.data as AgentThreadStreamRuntimeEvent | undefined;
      if (!data) return;
      if (data.type === 'user-message-presentation') {
        enqueuePresentation(data.chunk);
        return;
      }
      if (data.type === 'user-message-delivered') {
        settledSignalIds.add(data.signalId);
        return;
      }
      if ('streamId' in data && data.streamId !== undefined && supersededStreamIds.has(data.streamId)) return;
      // Output or an end from a discardable registration's stream shows it ran: it answers the run's suspension now.
      if (
        (data.type === 'stream-part' ||
          data.type === 'run-completed' ||
          data.type === 'run-suspended' ||
          data.type === 'run-aborted' ||
          data.type === 'run-failed') &&
        data.streamId !== undefined &&
        registeredSeqsByRunId.get(data.runId)?.get(data.streamId)?.tentative
      ) {
        registeredSeqsByRunId.get(data.runId)!.get(data.streamId)!.tentative = false;
        noteRunHalf(data.runId);
        retireEarlierSegments(data.runId, data.streamId, true);
      }
      if (
        (data.type === 'run-completed' || data.type === 'run-aborted') &&
        data.superseded &&
        data.streamId !== undefined
      ) {
        supersededStreamIds.add(data.streamId);
        discardStream(data.runId, data.streamId);
        return;
      }
      if (data.type === 'run-registered') {
        if (isSuperseded(data.runId, data.generation)) return;
        noteGeneration(data.runId, data.streamId, data.generation, data.supersedes);
        const registrationRedelivery = handledRegistrationEventIds.has(event.id);
        handledRegistrationEventIds.add(event.id);
        const firstRegistration = !registeredSeqsByRunId.get(data.runId)?.has(data.streamId);
        noteRunHalf(data.runId, {
          streamId: data.streamId,
          streamSeq: data.streamSeq,
          sourceId: data.sourceId,
          generation: data.generation,
          tentative: data.discardable,
        });
        // A redelivered registration for a stream that already ended must not
        // restore the finished run as the thread's active run.
        if (registrationRedelivery && terminalEventStreamIds.has(data.streamId)) {
          discardDeferredRun(data.streamId);
          wake();
          return;
        }
        const localRecord = state.threadRunsByStreamId.get(data.streamId);
        if (localRecord) {
          localStreamIds.add(data.streamId);
        } else {
          replayedStreamIds.add(data.streamId);
        }
        const local = Boolean(localRecord);
        // This instance's own registration of a run its TTL sweep evicted is a
        // redelivery of the dead execution, however held its kept lease looks.
        // Restoring it as active would route sends to a run nothing consumes.
        // Another instance resuming the run registers under its own source id.
        const registeredAt = event.createdAt === undefined ? undefined : new Date(event.createdAt).getTime();
        if (!localRecord && this.#isSweptLeaseOwner(state, data.runId)) {
          if (data.sourceId === this.#getSourceId()) {
            discardDeferredRun(data.streamId);
            wake();
            return;
          }
          // Only a registration published after the sweep proves a live resume elsewhere;
          // an older or undated one may be a replay of an execution that has since ended.
          const sweptAt = state.sweptLeasedRunIds.get(data.runId)!;
          if (registeredAt !== undefined && registeredAt > sweptAt) state.sweptLeasedRunIds.delete(data.runId);
        }
        // Backlog can arrive inside subscribe(), before the history load starts.
        // Use the subscription boundary until the history read establishes its cutoff.
        const backlogCutoff = historyReadAt ?? (options.withInitialHistory ? subscribedAt : undefined);
        const backlog = backlogCutoff !== undefined && registeredAt !== undefined && registeredAt <= backlogCutoff;
        // A registration published by this very runtime instance is always a
        // live delivery — a restarted process gets a fresh source id, so a
        // matching id can never be a stale replay of a dead run. This also
        // covers runs that complete before the event is delivered in-process
        // (record cleaned up, lease released) where deferral would strand the
        // run because its terminal event was already processed.
        // A finished local record must not displace a different active run.
        // Without a record (already cleaned up), a redelivered registration
        // must not displace a different local run that still blocks the thread.
        const currentActiveRunId = state.activeThreadRunIds.get(key);
        const currentActiveRecord = currentActiveRunId ? state.threadRunsById.get(currentActiveRunId) : undefined;
        const displacesActiveRun =
          currentActiveRunId !== undefined &&
          currentActiveRunId !== data.runId &&
          (localRecord !== undefined ||
            (currentActiveRecord !== undefined && this.#isThreadBlockingRun(state, currentActiveRecord)));
        const sameSourceLive =
          !backlog && !displacesActiveRun && data.sourceId !== undefined && data.sourceId === this.#getSourceId();
        // Both before `live`, since `holdsThread` reads them.
        if (!local && data.agentId) remoteAgentIdsByRegisteredRunId.set(data.runId, data.agentId);
        // A later registration of the run (a recovery by another release) can say otherwise.
        if (!local && data.signalsStored === true) remoteStoredRegisteredRunIds.add(data.runId);
        else if (!local) remoteStoredRegisteredRunIds.delete(data.runId);
        // A nonblocking local record is never live via the lease: fallback lease
        // providers report every run as leased.
        const live =
          localRecord !== undefined
            ? this.#isThreadBlockingRun(state, localRecord) || sameSourceLive
            : !displacesActiveRun && (sameSourceLive || (await holdsThread(data.runId, data.streamId)));
        // A stream this process registered and no longer holds a record of ended here: the replay is still shown,
        // but the run takes no sends.
        const endedHere = !localRecord && state.registeredStreamIds.get(data.streamId) === true;
        if (live) {
          // Subscribers can receive a persisted signal without taking ownership from a running turn.
          // A read-only run that left the thread to another run doesn't take it later either, when that run has ended.
          const takesThread = !displacesActiveRun && !localRecord?.leavesThread;
          if (!endedHere && takesThread) {
            state.activeThreadRunIds.set(key, data.runId);
            state.activeThreadStreamIds.set(key, data.streamId);
          }
          if (!local && !endedHere) {
            state.remoteThreadKeysByRunId.set(data.runId, key);
            if (state.threadControlSubscriptions.get(key)?.observers) state.unobservedRemoteRunIds.delete(data.runId);
            if (data.agentId) state.remoteAgentIdsByRunId.set(data.runId, data.agentId);
            noteRemoteSignalsStored(data.runId, data.signalsStored === true);
          }
          // A live new segment of a run supersedes any earlier segment of the
          // same run that never saw a terminal event: that segment's process
          // died (e.g. recovery took the run over), and the lease now held
          // under the same runId would otherwise keep it looking alive and
          // queue the new segment behind it forever. Order by arrival, not
          // streamSeq: sequences restart at 1 in a recovering process, and
          // redeliveries of a segment never retire others. A discardable registration resumes a parked segment, which
          // did not die and may still be delivering its suspension; that segment stays if the resume is discarded.
          // It retires them once its own output shows it ran.
          if (firstRegistration && !data.discardable) retireEarlierSegments(data.runId, data.streamId);
        }
        // A stream-part that arrived first may have found the run live and enqueued its proxy already, and a broker
        // redelivers a registration of a stream still running. This subscriber already reads the stream: a new proxy
        // would take the stream's later parts and its end, and the one it reads would never finish.
        if (!localRecord && remoteRuns.has(data.streamId) && seenStreamIds.has(data.streamId)) {
          wake();
          return;
        }
        // Reuse a proxy that a stream-part-first delivery already created for
        // this stream — creating a fresh record here would orphan its
        // buffered parts.
        const record =
          localRecord ??
          deferredRunsByStreamId.get(data.streamId) ??
          createRemoteRun(data.runId, data.streamId, data.streamSeq);
        if (live) {
          deferredRunsByStreamId.delete(data.streamId);
          enqueueRun(record);
        } else {
          const isShown = !localRecord && (await showReadOnlyRun(record));
          // Replayed run from a retained backend with no live owner: buffer it
          // until its terminal event proves it completed cleanly.
          if (!isShown) deferredRunsByStreamId.set(data.streamId, record);
        }
        wake();
        return;
      }
      if (data.type === 'stream-part') {
        // A stream this process registered reaches its subscribers here through the local buffer. A produced stream's
        // parts also come back from the processes that produced them, named by their execution, not this runtime.
        if (localStreamIds.has(data.streamId) || state.threadRunsByStreamId.has(data.streamId)) return;
        // A stream that ended, or that a tripwire part closed, takes nothing more: a late part would start the run
        // again for this subscriber, and a reader shows nothing of a stream after its tripwire.
        if (remoteStreams.isEnded(data.streamId)) return;
        if (supersededStreamIds.has(data.streamId)) return;
        if (
          data.sourceId === this.#id &&
          (localStreamIds.has(data.streamId) || !replayedStreamIds.has(data.streamId))
        ) {
          return;
        }
        if (isSuperseded(data.runId, data.generation)) return;
        noteGeneration(data.runId, data.streamId, data.generation, false);
        const isActive =
          state.activeThreadRunIds.get(key) === data.runId && state.activeThreadStreamIds.get(key) === data.streamId;
        const isRead = isActive || readOnlyStreamIds.has(data.streamId);
        if (deferredRunsByStreamId.has(data.streamId) || !isRead) {
          // A run deferred because its lease read failed or timed out turns out to be live: stream it now
          // instead of buffering every part until its terminal event. The deferral is per subscriber, so
          // check it even when another subscriber in this process already marked the run active.
          const live = await markActiveIfLive(data.runId, data.streamId, false);
          const deferredRecord = deferredRunsByStreamId.get(data.streamId);
          if (live && deferredRecord) {
            deferredRunsByStreamId.delete(data.streamId);
            enqueueRun(deferredRecord);
          } else if (deferredRecord) {
            await showReadOnlyRun(deferredRecord);
          }
        }
        let remoteRun = remoteRuns.get(data.streamId);
        if (!remoteRun) {
          // A subscriber can attach after another runtime already broadcast run-registered.
          // Treat the first stream-part on this thread topic as proof of the remote run and
          // create the local proxy stream from that point forward.
          const record = createRemoteRun(data.runId, data.streamId, state.streamSeqByRunId.get(data.runId) ?? 1);
          if (await holdsThread(data.runId, data.streamId)) {
            enqueueRun(record);
          } else {
            deferredRunsByStreamId.set(data.streamId, record);
          }
          remoteRun = remoteRuns.get(data.streamId);
          if (!remoteRun) return;
        }
        // A produced stream reaches followers as each step published it, without the reader in between that shows a
        // tool call once: a redelivered or retried step repeats its calls. The reader's own rule drops them here. A
        // relayed stream is already filtered by it, and the rule changes nothing a second time.
        if (!remoteStreams.accept(data.streamId, data.part)) return;
        stampPartProducedAt(data.part, data.producedAt ?? new Date(event.createdAt ?? Date.now()).getTime());
        const typedPart = data.part as { type?: string } | undefined;
        if (typedPart?.type === 'tool-call-approval' || typedPart?.type === 'tool-call-suspended') {
          remoteRunSuspensionPrompts.add(data.streamId);
        } else {
          remoteRunSuspensionPrompts.delete(data.streamId);
        }
        if (typedPart?.type === 'tripwire') endStream(data.streamId);
        remoteRun.parts.push(data.part);
        while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
        return;
      }
      if (data.type === 'run-failed') {
        const eventStreamId = resolveTerminalEventStreamId(data.runId, data.type, data.streamId);
        endStream(eventStreamId);
        stopRemoteRunLeaseWatch(eventStreamId);
        remoteRunSuspensionPrompts.delete(eventStreamId);
        clearActiveIfCurrent(data.runId, data.streamId);
        if (deferredRunsByStreamId.has(eventStreamId)) {
          // Replayed failure of a run that never persisted anything — drop it.
          discardDeferredRun(eventStreamId);
          seenStreamIds.delete(eventStreamId);
          await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
          enqueueStatus(data.runId, eventStreamId, 'failed');
          wake();
          return;
        }
        let errorRun: SubscribedRun | undefined;
        let remoteRun = remoteRuns.get(eventStreamId);
        if (!remoteRun) {
          errorRun = createRemoteRun(data.runId, eventStreamId, state.streamSeqByRunId.get(data.runId) ?? 1);
          remoteRun = remoteRuns.get(eventStreamId);
        }
        if (remoteRun) {
          remoteRun.parts.push({ type: 'error', payload: { error: new Error(data.error) } });
          remoteRun.done = true;
          while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
          while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
          remoteRuns.delete(eventStreamId);
          seenStreamIds.delete(eventStreamId);
        }
        if (errorRun) enqueueRun(errorRun);
        await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
        enqueueStatus(data.runId, eventStreamId, 'failed');
        wake();
        return;
      }
      if (data.type === 'run-discarded') {
        endStream(data.streamId);
        discardStream(data.runId, data.streamId);
        // A discarded stream never ran, so it answered nothing: forget it, and recheck the parked half against the
        // run's remaining streams.
        if (registeredSeqsByRunId.get(data.runId)?.delete(data.streamId)) {
          const suspendedStreamId = suspendedStreamIdsByRunId.get(data.runId);
          if (suspendedStreamId !== undefined && !storedEndedStreamIds.has(suspendedStreamId)) {
            answeredStreamIds.delete(suspendedStreamId);
          }
          noteRunHalf(data.runId);
        }
        // A session that subscribed here while a resume's registration was pending was seeded with that resume's
        // stream, not the parked one it replaced. The failed registration restored the parked record before announcing
        // the discard, so read that record now: it carries the run's suspension and pending approval.
        const parked = state.threadRunsById.get(data.runId);
        if (
          parked &&
          parked.streamId !== data.streamId &&
          parked.lifecycle === 'suspended' &&
          state.activeThreadStreamIds.get(key) === parked.streamId
        ) {
          answeredStreamIds.delete(parked.streamId);
          localStreamIds.add(parked.streamId);
          enqueueRun(parked);
        }
        // The control-channel drain ran before discardStream released the run, so it found the thread busy.
        await this.#drainPendingIdleSignals(state, resolvedPubSub, key, data.runId);
        return;
      }
      if (data.type === 'run-completed' || data.type === 'run-aborted' || data.type === 'run-suspended') {
        const isLate = data.type === 'run-suspended' && this.#hasResumedHere(state, data.runId, data.streamId);
        if (isLate) return;

        const eventStreamId = resolveTerminalEventStreamId(data.runId, data.type, data.streamId);
        if (data.type !== 'run-suspended') endStream(eventStreamId);
        // The run's producers end or park a produced stream this process registered while it may still be reading it.
        // Only the outcome is kept, and yielded after the stream's parts; the thread's active run, its suspension and
        // queued work change when the local record ends or parks, as for a relayed run.
        const localLive = data.type !== 'run-aborted' && this.#isLiveLocalProducedStream(state, eventStreamId);
        stopRemoteRunLeaseWatch(eventStreamId);
        remoteRunSuspensionPrompts.delete(eventStreamId);
        const deferredRecord = deferredRunsByStreamId.get(eventStreamId);
        // Why a failed run failed goes with its outcome, even when its unsaved parts don't replay: a subscriber that
        // reopens after it can say so, as the live stream would have.
        // The run's output may be trimmed already (soon after it ends): its outcome then carries the error part.
        const failure =
          data.type === 'run-completed'
            ? (remoteRuns
                .get(eventStreamId)
                ?.parts.findLast(part => (part as { type?: unknown } | undefined)?.type === 'error') ?? data.failure)
            : undefined;
        if (failure && options.withRunStatus) failurePartsByStreamId.set(eventStreamId, failure);
        if (options.withInitialHistory && data.type === 'run-completed' && data.status === 'success') {
          // Judge by publish time, not delivery time: backends such as Redis
          // Streams deliver the backlog after subscribe() returns.
          const completedAt = event.createdAt === undefined ? undefined : new Date(event.createdAt).getTime();
          if (historyReadAt === undefined || (completedAt !== undefined && completedAt <= historyReadAt)) {
            // Finished successfully before history was read, so storage holds all of it.
            storedStreamIds.add(eventStreamId);
          }
        }
        // A replayed run-suspended can describe a run that has since resumed and
        // finished. Both loops persist the suspended row before publishing
        // run-suspended and delete it when the run finishes, so a readable store
        // without that row (or with a terminal one) means the run is no longer parked.
        // A missing row only counts for backlog suspensions (deferred, or
        // published before this subscription): a live suspension whose
        // persistence policy skips suspended rows is still parked.
        const storedStatus =
          data.type === 'run-suspended' ? await this.readStoredRunStatus(agent, data.runId) : undefined;
        const suspendedAt = event.createdAt === undefined ? undefined : new Date(event.createdAt).getTime();
        const historicalSuspension =
          deferredRecord !== undefined || (suspendedAt !== undefined && suspendedAt < subscribedAt);
        const suspendedRunEnded =
          (storedStatus === 'missing' && historicalSuspension) ||
          (storedStatus !== undefined &&
            storedStatus !== 'missing' &&
            TERMINAL_WORKFLOW_RUN_STATUSES.has(storedStatus));
        // Its prompt was answered; keep the history but drop the stale prompt.
        if (suspendedRunEnded) {
          answeredStreamIds.add(eventStreamId);
          storedEndedStreamIds.add(eventStreamId);
        }
        if (deferredRecord) {
          deferredRunsByStreamId.delete(eventStreamId);
          const bufferedRun = remoteRuns.get(eventStreamId);
          // Prefer the origin's explicit `persisted` verdict; fall back to the
          // clean-finish heuristic for events published by older origins.
          const flush =
            data.type === 'run-suspended' ||
            (data.type === 'run-completed' &&
              (data.persisted ?? (bufferedRun !== undefined && deferredRunEndedCleanly(bufferedRun.parts))));
          if (storedStreamIds.has(eventStreamId)) {
            discardDeferredRun(eventStreamId);
          } else if (flush) {
            enqueueRun(deferredRecord);
          } else {
            // Unpersisted terminal run (mid-stream failure surfaces as
            // `run-completed` on the wire, aborts as `run-aborted`): no stored
            // message backs its partial content, so it must not replay.
            discardDeferredRun(eventStreamId);
          }
        }
        if (data.type === 'run-suspended' && !suspendedRunEnded) {
          suspendedStreamIdsByRunId.set(data.runId, eventStreamId);
          noteRunHalf(data.runId);
          if (!localLive) {
            state.suspendedRunIds.add(data.runId);
            const record = state.threadRunsByStreamId.get(eventStreamId) ?? state.threadRunsById.get(data.runId);
            if (record) record.lifecycle = 'suspended';
            // Queued work held here for a run parked in another process may be what that run waits for. (#30190, #32093)
            this.#requestParkedRunReleaseElsewhere(state, resolvedPubSub, key);
          }
        } else if (!localLive) {
          clearActiveIfCurrent(data.runId, data.streamId);
        }
        if ((data.type !== 'run-suspended' || suspendedRunEnded) && !localLive) {
          this.#clearSuspendedRun(state, data.runId);
        }
        const remoteRun = remoteRuns.get(eventStreamId);
        if (remoteRun) {
          remoteRun.done = true;
          while (remoteRun.waiters.length) remoteRun.waiters.shift()?.();
          while (remoteRun.finishWaiters.length) remoteRun.finishWaiters.shift()?.();
          remoteRuns.delete(eventStreamId);
          seenStreamIds.delete(eventStreamId);
        }
        // When a run is aborted, cancel the current subscriber stream reader so
        // the generator's inner loop unblocks and can yield the synthetic abort.
        if (
          data.type === 'run-aborted' &&
          activeReaderRunId === data.runId &&
          (data.streamId === undefined || activeReaderStreamId === data.streamId) &&
          currentReader
        ) {
          cancelledByAbort = true;
          try {
            void currentReader.cancel();
          } catch {}
        } else if (data.type === 'run-aborted' && parkedPromptRunIds.has(data.runId)) {
          const abortedPending = pendingRuns.filter(
            pending =>
              pending.runId === data.runId && (data.streamId === undefined || pending.streamId === data.streamId),
          );
          if (abortedPending.length > 0) {
            // Not read yet: yield the abort once that stream ends without one.
            for (const pending of abortedPending) abortedPendingStreamIds.add(pending.streamId);
          } else if (activeReaderRunId !== data.runId) {
            // A run whose prompt this subscriber surfaced, aborted while parked:
            // its stream already ended here, so yield the abort without a reader.
            parkedAbortRunIds.push(data.runId);
          }
        }
        if (data.type !== 'run-suspended') parkedPromptRunIds.delete(data.runId);
        // An abort is not completion: the owner still needs to finish and drain
        // pending signals before idle messages can start.
        if (data.type === 'run-completed' && !localLive) {
          await this.#startNextQueued(state, resolvedPubSub, key, data.runId);
        }
        if (data.type !== 'run-suspended' || !suspendedRunEnded) {
          const status =
            data.type === 'run-aborted'
              ? 'aborted'
              : data.type === 'run-suspended' || data.status === 'suspended'
                ? 'suspended'
                : data.status === 'canceled'
                  ? 'aborted'
                  : data.status === 'interrupted'
                    ? 'interrupted'
                    : data.status === 'success' || (data.status === undefined && data.persisted !== false)
                      ? 'success'
                      : 'failed';
          enqueueStatus(data.runId, eventStreamId, status);
        }
        wake();
      }
    };

    let historyReadAt: number | undefined;
    /** Events published before this subscription started are backlog. */
    const subscribedAt = Date.now();
    const storedStreamIds = new Set<string>();
    const suspendedStreamIdsByRunId = new Map<string, string>();
    /** Each registered stream of a run, in the order this subscription learned of them. */
    const registeredSeqsByRunId = new Map<string, Map<string, RunHalfRegistration>>();
    let registrationOrder = 0;
    // Read lazily: creating the source id early changes this runtime's self-echo checks.
    const getLocalSourceId = () => this.#getSourceId();
    // Whether `a` is a later half of its run than `b`. `streamSeq` counts per process, so it
    // only orders streams from the same source. Across processes, storage ownership claims
    // order them by generation; pubsub leases carry no generation, so without both generations
    // fall back to the order the registrations reached this subscription.
    const isLaterHalf = (a: RunHalfRegistration, b: RunHalfRegistration) => {
      if (a.sourceId !== undefined && a.sourceId === b.sourceId) return a.streamSeq > b.streamSeq;
      if (a.generation !== undefined && b.generation !== undefined && a.generation !== b.generation) {
        return a.generation > b.generation;
      }
      return a.order > b.order;
    };
    /** Registered streams already matched to an explicit or legacy terminal event. */
    const terminalEventStreamIds = new Set<string>();
    /** Terminal deliveries whose lifecycle side effects completed successfully. */
    const handledTerminalEventIds = new Set<string>();
    /** Registration deliveries already handled by this subscription. */
    const handledRegistrationEventIds = new Set<string>();
    /** Suspended halves whose run has since resumed: their prompts are already answered. */
    const answeredStreamIds = new Set<string>();
    /** Suspensions storage reports as ended; a discard must not revive their prompt. */
    const storedEndedStreamIds = new Set<string>();
    // A run registering a later stream means its suspension was answered. A
    // lagging publisher can deliver that registration before the suspended
    // half's `run-suspended`, so check whichever arrives second. Only a later
    // stream answers: a resumed half that suspends again is still pending.
    function noteRunHalf(
      runId: string,
      registration?: {
        streamId: string;
        streamSeq: number;
        sourceId?: string;
        generation?: number;
        provisional?: boolean;
        tentative?: boolean;
      },
    ) {
      const registered = registeredSeqsByRunId.get(runId) ?? new Map<string, RunHalfRegistration>();
      if (registration) {
        const { streamId, streamSeq, sourceId, generation, provisional, tentative } = registration;
        // A stream's sequence never changes; a later sighting only fills in what an earlier one lacked,
        // and a registration replaces a placeholder sequence.
        const known = registered.get(streamId);
        const replacesPlaceholder = known?.provisional && !provisional;
        registered.set(
          streamId,
          known
            ? {
                ...known,
                streamSeq: replacesPlaceholder ? streamSeq : known.streamSeq,
                sourceId: known.sourceId ?? sourceId,
                generation: known.generation ?? generation,
                provisional: known.provisional && provisional,
                // Only a sighting that says whether the stream can still be discarded changes it.
                tentative: tentative === undefined ? known.tentative : known.tentative && tentative,
              }
            : { streamSeq, sourceId, generation, order: ++registrationOrder, provisional, tentative },
        );
        const settledStreamId = settledRunIds.get(runId);
        if (settledStreamId && settledStreamId !== registration.streamId) settledRunIds.delete(runId);
      }
      registeredSeqsByRunId.set(runId, registered);
      const suspendedStreamId = suspendedStreamIdsByRunId.get(runId);
      if (suspendedStreamId === undefined) return;
      const suspendedHalf = registered.get(suspendedStreamId);
      for (const [streamId, half] of registered) {
        if (streamId === suspendedStreamId || half.tentative) continue;
        if (suspendedHalf === undefined || isLaterHalf(half, suspendedHalf)) answeredStreamIds.add(suspendedStreamId);
      }
    }

    // The resumed half's registration can still be queued behind the suspended
    // half's parts; a local run already records which stream it moved to.
    const isAnsweredHalf = (runId: string, streamId: string) => {
      if (answeredStreamIds.has(streamId)) return true;
      // A run registers a later stream only after this one ended, so its
      // prompts were answered even if `run-suspended` hasn't arrived yet.
      const registered = registeredSeqsByRunId.get(runId);
      const half = registered?.get(streamId);
      if (half !== undefined && [...registered!.values()].some(other => !other.tentative && isLaterHalf(other, half))) {
        return true;
      }
      const current = state.threadRunsById.get(runId);
      // A local resume whose registration is still pending can be discarded, leaving this half parked.
      if (current?.replacedParkedRecord?.streamId === streamId) return false;
      return current !== undefined && current.streamId !== streamId && current.lifecycle !== 'suspended';
    };

    let eventTail = Promise.resolve();
    const onEvent: EventCallback = (event, ack) => {
      // Events are processed strictly in publish order, but each delivery is
      // acknowledged on its own outcome. Every delivered event is acked once it
      // has been inspected — including events this subscriber filters out —
      // because a persistent backend (Redis consumer groups) keeps unacked
      // deliveries pending for the lifetime of the subscription.
      const data = event.data as AgentThreadStreamRuntimeEvent | undefined;
      const terminal =
        data?.type === 'run-failed' ||
        data?.type === 'run-completed' ||
        data?.type === 'run-aborted' ||
        data?.type === 'run-suspended';
      const processed = eventTail.then(async () => {
        if (terminal && handledTerminalEventIds.has(event.id)) return;
        await handleEvent(event);
        if (terminal) handledTerminalEventIds.add(event.id);
      });
      // The tail must survive a failed event so later events still run.
      eventTail = processed.then(
        () => {},
        () => {},
      );
      // Returned rejection lets the backend nack and redeliver.
      return processed.then(() => ack?.());
    };

    const control = this.#ensureThreadControlSubscription(state, resolvedPubSub, key);
    control.references++;
    control.observers++;
    try {
      await control.ready;
      // Initial history can't cover a remote run's unsaved output, so read it
      // back from the event cache; history filtering drops what storage holds.
      if (options.withInitialHistory) await resolvedPubSub.subscribeWithReplay(topic, onEvent);
      else await resolvedPubSub.subscribe(topic, onEvent);
    } catch (error) {
      control.references--;
      control.observers--;
      this.#releaseUnusedThreadControlSubscription(state, key);
      throw error;
    }

    const unsubscribe = () => {
      if (done) return;
      done = true;
      abortSignal?.removeEventListener('abort', unsubscribe);
      for (const timer of remoteRunLeaseTimers.values()) clearTimeout(timer);
      remoteRunLeaseTimers.clear();
      remoteRunLeaseWatchTokens.clear();
      remoteRunSuspensionPrompts.clear();
      control.references--;
      control.observers--;
      // With no observer left, remote terminal events go unseen: stop trusting
      // these runs as signal targets until a live registration confirms them.
      if (!control.observers) {
        for (const [runId, runKey] of state.remoteThreadKeysByRunId) {
          if (runKey === key) state.unobservedRemoteRunIds.add(runId);
        }
      }
      this.#releaseUnusedThreadControlSubscription(state, key);
      void resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {});
      for (const stream of earlyStreams.values()) void stream.cancel().catch(() => {});
      // Cancel current reader so the generator's inner loop breaks.
      if (currentReader) {
        try {
          void currentReader.cancel();
        } catch {}
      }
      wake();
    };

    // From here the listeners are attached, so an abort must detach them even while setup waits on storage.
    abortSignal?.addEventListener('abort', unsubscribe, { once: true });
    if (abortSignal?.aborted) unsubscribe();

    // Subscribe first, then load: parts published while history loads are held
    // by the subscription and filtered against it, so nothing falls in the gap.
    let historyChunk: ThreadHistoryChunk | undefined;
    let historyFilter: ((part: unknown, runId: string) => boolean) | undefined;
    if (options.withInitialHistory) {
      // Events already processed were published before this read, so any run
      // they completed is in storage.
      await raceAbort(eventTail, abortSignal);
      historyReadAt = Date.now();
      try {
        const history = await raceAbort(this.#loadThreadHistory(memory, options), abortSignal);
        // Read after the history, or a turn that starts while it loads would not show as active.
        const hold = await raceAbort(Promise.resolve(pickHold()), abortSignal);
        const storedRunId = hold.usesLease ? undefined : await raceAbort(hold.activeRun(), abortSignal);
        // Only activeRunId depends on the lease backend, so it must not decide whether the subscription opens.
        // All reads share one renewal interval; a stalled or failing backend falls back to this process's view.
        const unreachable = Symbol('unreachable');
        let giveUp: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        const deadline = new Promise<typeof unreachable>(
          resolve =>
            (giveUp = setTimeout(() => {
              expired = true;
              resolve(unreachable);
            }, AGENT_THREAD_LEASE_RENEW_INTERVAL_MS)),
        );
        let leaseError: unknown;
        const readOwner = async (): Promise<string | null | undefined | typeof unreachable> => {
          if (hasFallbackLeaseProvider) return activeRunId();
          if (this.#isLeaseReadStalled(leaseProvider, key)) return unreachable;
          const read = leaseProvider.getLeaseOwner(key);
          let settled = false;
          let reply: { owner: string | null | undefined } | undefined;
          void read.then(
            owner => {
              settled = true;
              reply = { owner };
            },
            () => (settled = true),
          );
          const owner = await Promise.race([
            read.catch((error): typeof unreachable => {
              leaseError = error;
              return unreachable;
            }),
            deadline.then((timedOut): typeof unreachable => {
              if (!settled) this.#noteStalledLeaseRead(leaseProvider, key, read);
              return timedOut;
            }),
          ]);
          // A read that answered by the time the deadline fired still wins, even when the deadline settles the race.
          return owner === unreachable && reply ? reply.owner : owner;
        };
        let leaseOwner: string | null | undefined | typeof unreachable;
        let localOwner = false;
        try {
          leaseOwner = hold.usesLease ? await readOwner() : storedRunId;
          for (let attempt = 0; attempt < 3 && hold.usesLease && leaseOwner !== unreachable; attempt++) {
            const tail = eventTail;
            await tail;
            // The deadline passed while earlier events were processed: keep the last answer rather than
            // issue a read that would get no time and be noted as a stall on a healthy backend.
            if (expired) break;
            const nextOwner = await readOwner();
            // A re-read that got no answer in the time left keeps the answer the backend already gave.
            if (nextOwner === unreachable) break;
            const stable = nextOwner === leaseOwner && tail === eventTail;
            leaseOwner = nextOwner;
            if (stable) break;
          }
        } finally {
          clearTimeout(giveUp);
        }
        if (leaseOwner === unreachable) {
          agent.__getLogger?.()?.warn('Could not read the thread lease owner for initial history; using local state', {
            threadId: options.threadId,
            resourceId: options.resourceId,
            error: leaseError ?? `no answer within ${AGENT_THREAD_LEASE_RENEW_INTERVAL_MS}ms`,
          });
          leaseOwner = activeRunId();
          localOwner = true;
        }
        // Only an owner read from the lease backend is encoded; a local run id round-trips unchanged.
        let ownerRunId =
          leaseOwner && !hasFallbackLeaseProvider && !localOwner ? threadLeaseRunId(leaseOwner) : leaseOwner;
        // Neither read sees a run of another agent that holds the thread in the other way. Its registration does.
        const active = ownerRunId ? null : activeRunId();
        if (active) {
          const record = state.threadRunsById.get(active);
          const streamId = state.activeThreadStreamIds.get(key);
          let holds = false;
          const isInMemory = record && !record.hold.usesLease && !record.hold.signalsStore;
          if (record && hold.usesLease) holds = isInMemory || this.#isStorageBacked(record);
          else if (record) holds = record.hold.usesLease;
          else if (streamId) holds = await raceAbort(holdsThread(active, streamId), abortSignal);
          if (holds) ownerRunId = active;
        }
        const snapshotRunId = ownerRunId && !settledRunIds.has(ownerRunId) ? ownerRunId : null;
        historyChunk = {
          type: 'thread-history',
          runId: '',
          from: ChunkFrom.AGENT,
          payload: { ...history, activeRunId: snapshotRunId },
        };
        historyFilter = createThreadHistoryFilter(history.messages);
        for (const message of history.messages) settledSignalIds.add(message.id);
      } catch (error) {
        if (done) throw error;
        done = true;
        abortSignal?.removeEventListener('abort', unsubscribe);
        control.references--;
        control.observers--;
        this.#releaseUnusedThreadControlSubscription(state, key);
        await resolvedPubSub.unsubscribe(topic, onEvent).catch(() => {});
        throw error;
      }
    }

    const resolvingStore = this.#threadSignalsStore(state, key, agent);
    const signalsStore =
      resolvingStore instanceof Promise ? await raceAbort(resolvingStore, abortSignal) : resolvingStore;
    let storedPending: CreatedAgentSignal[] = [];
    if (signalsStore) {
      try {
        const rows = await raceAbort(
          signalsStore.store.listPendingSignals({ threadId: signalsStore.threadId }),
          abortSignal,
        );
        storedPending = storedRowsToSignals(rows, (id, error) =>
          agent.__getLogger?.()?.warn('Skipped a stored agent signal this version cannot read', {
            threadId: options.threadId,
            resourceId: options.resourceId,
            signalId: id,
            error,
          }),
        );
      } catch (error) {
        agent.__getLogger?.()?.warn('Could not read the pending input of the thread for its history', {
          threadId: options.threadId,
          resourceId: options.resourceId,
          error,
        });
      }
    }
    abortSignal?.throwIfAborted();
    const currentRunId = activeRunId();
    // Pending input is not in saved history or a finished-step stream buffer.
    // A storage-backed thread's pending input is its stored rows, plus what was sent while its run was only reserved.
    const pendingInput = signalsStore
      ? [...storedPending, ...state.signalQueues.queued(key)]
      : state.signalQueues.queued(key);
    for (const signal of pendingInput) {
      const chunk = this.#pendingUserMessageChunk(currentRunId ?? '', signal, 'pending');
      if (chunk) enqueuePresentation(chunk);
    }
    for (const pending of state.pendingIdleSignalsByThread.get(key) ?? []) {
      const chunk = this.#pendingUserMessageChunk(currentRunId ?? pending.runId, pending.signal, 'queued');
      if (chunk) enqueuePresentation(chunk);
    }
    // An aborted run stays active until it terminalizes, but its lifecycle already
    // ended for earlier subscribers. Seeding it here would replay that run.
    const currentRecord =
      currentRunId && !state.abortedRunIds.has(currentRunId) ? state.threadRunsById.get(currentRunId) : undefined;
    if (currentRecord) {
      localStreamIds.add(currentRecord.streamId);
      enqueueRun(currentRecord);
    }

    function* takePresentations() {
      while (presentations.length) {
        const chunk = presentations.shift()!;
        if (chunk.type === 'data-user-message-pending' && settledSignalIds.has(chunk.data.id)) continue;
        if (!isSignalChunkExcluded(chunk, options.hideSignals)) yield chunk;
      }
    }

    return {
      activeRunId,
      __getCurrentRunRequestContext: () => {
        const record = activeReaderStreamId ? state.threadRunsByStreamId.get(activeReaderStreamId) : undefined;
        return record ? record.streamOptions.requestContext : currentRunRequestContext;
      },
      abort: abortOptions => {
        const abort = { ...options, ...abortOptions };
        // The run to stop may be on another server, and only an agent reaches it there.
        if (this.enteringRunOn(abort, resolvedPubSub)) return agent.abortThreadStream(abort);
        const parked = this.#parkedRunToStop(abort, resolvedPubSub);
        if (parked) return parked.agent.abortThreadStream(abort);

        // A parked storage-backed run is closed as the agent's own abort closes it.
        return this.abortThread(
          abort,
          resolvedPubSub,
          abort.localOnly
            ? undefined
            : runId => state.threadRunsById.get(runId)?.agent.__closeParkedRunSignals?.(runId),
        );
      },
      unsubscribe,
      stream: (async function* () {
        try {
          if (historyChunk) yield historyChunk;
          while (!done || pendingRuns.length > 0 || presentations.length > 0 || statuses.length > 0) {
            for (let i = 0; i < statuses.length;) {
              const status = statuses[i]!;
              if (pendingRuns.some(run => run.streamId === status.streamId)) {
                i++;
                continue;
              }
              statuses.splice(i, 1);
              const failureYielded = failureYieldedStreamIds.delete(status.streamId);
              if (supersededStreamIds.has(status.streamId)) continue;
              if (status.chunk.payload.status === 'suspended' && isAnsweredHalf(status.chunk.runId, status.streamId))
                continue;
              if (status.failure && !failureYielded) yield status.failure as ChunkType<OUTPUT>;
              yield status.chunk;
            }
            yield* takePresentations();
            const parkedAbortRunId = parkedAbortRunIds.shift();
            if (parkedAbortRunId !== undefined) {
              yield { type: 'abort', runId: parkedAbortRunId } as any;
              continue;
            }
            if (pendingRuns.length === 0) {
              // Presentation draining can yield while a terminal event wakes us.
              if (statuses.length > 0 || presentations.length > 0 || done) continue;
              await new Promise<void>(resolve => waiters.push(resolve));
              continue;
            }
            let run = pendingRuns.shift();
            if (!run) continue;
            const displaced = state.displacedRecords.get(run);
            if (isSuperseded(run.runId, run.generation) || displaced) {
              abortedPendingStreamIds.delete(run.streamId);
              closeEarlyStream(run.streamId);
              if (displaced === 'aborted' && !isSuperseded(run.runId, run.generation)) {
                yield { type: 'abort', runId: run.runId } as any;
              }
              run = undefined;
              continue;
            }
            // A local run can be read before its `run-registered` event arrives.
            noteGeneration(run.runId, run.streamId, run.generation, run.supersedes);
            noteRunHalf(run.runId, {
              streamId: run.streamId,
              streamSeq: run.streamSeq,
              // Remote runs pass through here too; only a local run is this process's own stream.
              sourceId: run.createSubscriberStream ? getLocalSourceId() : undefined,
              generation: run.generation,
              // A remote run seen before its registration carries a placeholder sequence.
              provisional: !run.createSubscriberStream,
              // A local resume whose registration is still pending can be discarded. Reading a remote run says nothing
              // about whether it ran; its own parts and end events do.
              tentative: run.createSubscriberStream ? run.replacedParkedRecord !== undefined : undefined,
            });
            // Local registered runs expose createSubscriberStream, while remote runs are
            // already per-subscription streams. Do not silently skip locked streams here:
            // a locked fallback stream means a caller is sharing a non-multicast stream.
            const subscriberStream =
              earlyStreams.get(run.streamId) ?? run.createSubscriberStream?.() ?? run.output.fullStream;
            earlyStreams.delete(run.streamId);
            const reader = subscriberStream.getReader();
            currentReader = reader as ReadableStreamDefaultReader<any>;
            activeReaderRunId = run.runId;
            activeReaderStreamId = run.streamId;
            const stopReading = {
              streamId: run.streamId,
              stop: () => {
                try {
                  void reader.cancel();
                } catch {}
              },
            };
            const readers = state.runStreamReaders.get(run.runId) ?? new Set();
            readers.add(stopReading);
            state.runStreamReaders.set(run.runId, readers);
            currentRunRequestContext = run.streamOptions.requestContext;
            if (remoteRuns.has(run.streamId)) startRemoteRunLeaseWatch(run.runId, run.streamId);
            let readerReleased = false;
            // A `start` covered by stored history is held back and sent before the
            // first live part of this stream, so a mid-run joiner sees the run begin.
            let heldStart: unknown;
            let pendingRead: ReturnType<typeof reader.read> | undefined;
            try {
              while (true) {
                yield* takePresentations();
                if (done) break;
                pendingRead ??= reader.read();
                let notify!: () => void;
                const awakened = new Promise<void>(resolve => {
                  notify = resolve;
                  waiters.push(notify);
                });
                const next = await Promise.race([
                  pendingRead.then(value => ({ kind: 'part' as const, value })),
                  awakened.then(() => ({ kind: 'wake' as const })),
                ]);
                const waiterIndex = waiters.indexOf(notify);
                if (waiterIndex !== -1) waiters.splice(waiterIndex, 1);
                if (next.kind === 'wake') continue;
                pendingRead = undefined;
                const { value: part, done: streamDone } = next.value;
                const deliveredSignalId = userMessageSignalId(part);
                if (deliveredSignalId) settledSignalIds.add(deliveredSignalId);
                if (streamDone) {
                  break;
                }
                const typedPart = part as any;
                const partWithRunId =
                  typedPart && typeof typedPart === 'object' && !('runId' in typedPart)
                    ? { ...typedPart, runId: run.runId }
                    : typedPart;
                if (
                  !isSignalChunkExcluded(partWithRunId, options.hideSignals) &&
                  !storedStreamIds.has(run.streamId) &&
                  !(
                    (typedPart?.type === 'tool-call-approval' || typedPart?.type === 'tool-call-suspended') &&
                    isAnsweredHalf(run.runId, run.streamId)
                  ) &&
                  (!historyFilter || historyFilter(typedPart, run.runId))
                ) {
                  const isPrompt =
                    typedPart?.type === 'tool-call-approval' || typedPart?.type === 'tool-call-suspended';
                  if (heldStart !== undefined && typedPart?.type !== 'start' && !isPrompt) {
                    yield heldStart;
                  }
                  if (!isPrompt) heldStart = undefined;
                  else parkedPromptRunIds.add(run.runId);
                  if (typedPart?.type === 'error' && options.withRunStatus) failureYieldedStreamIds.add(run.streamId);
                  yield partWithRunId;
                } else if (typedPart?.type === 'start' && historyFilter && !storedStreamIds.has(run.streamId)) {
                  heldStart = partWithRunId;
                }
                if (done) break;
                const finishReason = typedPart.finishReason ?? typedPart.payload?.finishReason;
                const terminalBoundary =
                  typedPart.type === 'error' ||
                  typedPart.type === 'abort' ||
                  typedPart.type === 'tripwire' ||
                  (typedPart.type === 'finish' && finishReason !== 'tool-calls');
                if (typedPart.type === 'error' || typedPart.type === 'abort' || typedPart.type === 'tripwire') {
                  parkedPromptRunIds.delete(run.runId);
                }
                if (terminalBoundary) {
                  // After a final terminal chunk, drain any non-visible trailing
                  // data in the background to prevent upstream backpressure while
                  // allowing the generator to immediately serve subsequent runs.
                  readerReleased = true;
                  void (async () => {
                    try {
                      while (true) {
                        const { done: d } = await reader.read();
                        if (d) break;
                      }
                    } catch {}
                    reader.releaseLock();
                  })();
                  break;
                }
              }
              // If the stream closed because we cancelled the reader after a
              // run-aborted event, yield a synthetic abort so subscribers
              // finalize the run.
              const abortedWhilePending = abortedPendingStreamIds.delete(run.streamId);
              if (!readerReleased && !done && (cancelledByAbort || abortedWhilePending)) {
                yield { type: 'abort', runId: run.runId } as any;
                cancelledByAbort = false;
              }
            } finally {
              readers.delete(stopReading);
              if (readers.size === 0 && state.runStreamReaders.get(run.runId) === readers) {
                state.runStreamReaders.delete(run.runId);
              }
              stopRemoteRunLeaseWatch(run.streamId);
              currentReader = null;
              activeReaderRunId = null;
              activeReaderStreamId = null;
              currentRunRequestContext = undefined;
              if (!readerReleased) {
                reader.releaseLock();
              }
              // The suspended generator otherwise retains the finished record while idle.
              run = undefined;
            }
          }
        } finally {
          unsubscribe();
        }
      })(),
    };
  }

  sendMessage<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    message: AgentMessageInput,
    target: SendAgentMessageOptions<OUTPUT>,
    pubsub?: PubSub,
  ): SendAgentMessageResult<OUTPUT> {
    return this.sendSignal<OUTPUT>(agent, this.#createMessageSignalInput(message), target, pubsub);
  }

  subscribeThreadEvents(
    agent: Agent<any, any, any, any>,
    scope: SubscribeAgentThreadEventsOptions,
    listener: AgentThreadEventListener,
    pubsub?: PubSub,
  ): () => void {
    const state = this.#getState(pubsub);
    const registration: ThreadEventListenerRegistration = { ...scope, agent, listener, lastCount: 0 };
    const count = this.#queuedMessageCount(state, registration);
    registration.lastCount = count;
    state.threadEventListeners.add(registration);
    try {
      listener({ type: 'queue-count-changed', count });
    } catch {}
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      state.threadEventListeners.delete(registration);
    };
  }

  /**
   * Cancel queued input of a thread. Resolves once the stored part, if any,
   * answered: a signal a run already took into its transcript is not
   * cancelled.
   */
  async cancelQueuedMessages(
    agent: Agent<any, any, any, any>,
    target: CancelQueuedAgentMessagesOptions,
    pubsub?: PubSub,
  ): Promise<CancelQueuedAgentMessagesResult> {
    const state = this.#getState(pubsub);
    const key = this.#threadKey(target.resourceId, target.threadId);
    const hasSignalIds = Array.isArray((target as { signalIds?: unknown }).signalIds);
    const hasQueueOwnerId = typeof (target as { queueOwnerId?: unknown }).queueOwnerId === 'string';
    if (hasSignalIds === hasQueueOwnerId) {
      throw new Error('cancelQueuedMessages requires exactly one of signalIds or queueOwnerId');
    }
    if (hasSignalIds) {
      const signalIds = new Set(target.signalIds);
      const { cancelledSignalIds, stored } = this.#cancelPendingSignals(
        state,
        key,
        signalIds,
        pubsub,
        this.#threadSignalsStore(state, key, agent),
      );
      if (!stored) {
        this.#publish(pubsub, key, { type: 'signals-cancelled', signalIds: [...signalIds] });
        if (cancelledSignalIds.length) {
          this.#notifyThreadEvents(state);
        }
        return { cancelledSignalIds };
      }
      if (cancelledSignalIds.length) this.#notifyThreadEvents(state);
      // The rows are cancelled here before the process holding the run hears of it, so the ids this call
      // cancelled are the ones it lists; that process then finds nothing left to cancel in the store.
      let storeIds: string[];
      try {
        storeIds = await stored;
      } finally {
        this.#publish(pubsub, key, { type: 'signals-cancelled', signalIds: [...signalIds] });
      }
      return {
        cancelledSignalIds: [...cancelledSignalIds, ...storeIds.filter(id => !cancelledSignalIds.includes(id))],
      };
    }
    const matches = (pending: PendingIdleSignal<any>) =>
      pending.agent === agent && pending.queueOwnerId === target.queueOwnerId;
    const forwardedIds = [...(state.forwardedIdleSignalsByThread.get(key) ?? [])]
      .filter(([, entry]) => matches(entry.pendingIdle))
      .map(([signalId]) => signalId);
    const cancelledSignalIds = this.#cancelIdleSignals(state, key, matches);
    this.#publishCancelledUserMessages(pubsub, key, cancelledSignalIds);
    // The owner may hold a forwarded copy in its own queue.
    if (forwardedIds.length) this.#publish(pubsub, key, { type: 'signals-cancelled', signalIds: forwardedIds });
    if (cancelledSignalIds.length > 0) this.#notifyThreadEvents(state);

    const storedIds = [...(state.storedQueuedTurns.get(key)?.values() ?? [])]
      .filter(matches)
      .map(({ signal }) => signal.id);
    if (storedIds.length === 0) return { cancelledSignalIds };
    const stored = await this.cancelQueuedMessages(
      agent,
      { resourceId: target.resourceId, threadId: target.threadId, signalIds: storedIds },
      pubsub,
    );
    return { cancelledSignalIds: [...cancelledSignalIds, ...stored.cancelledSignalIds] };
  }

  #cancelIdleSignals(
    state: AgentThreadRuntimeState,
    key: string,
    matches: (pending: PendingIdleSignal<any>) => boolean,
  ): string[] {
    const cancelledSignalIds: string[] = [];
    const queue = state.pendingIdleSignalsByThread.get(key);
    if (queue) {
      const remaining = queue.filter(pending => {
        if (!matches(pending)) return true;
        cancelledSignalIds.push(pending.signal.id);
        this.#markIdleMessageCancelled(state, key, pending);
        return false;
      });
      if (remaining.length === 0) state.pendingIdleSignalsByThread.delete(key);
      else state.pendingIdleSignalsByThread.set(key, remaining);
    }

    const draining = state.drainingIdleSignalsByThread.get(key);
    if (draining && matches(draining) && !draining.cancelled) {
      draining.cancelled = true;
      cancelledSignalIds.push(draining.signal.id);
      this.#markIdleMessageCancelled(state, key, draining);
    }

    for (const [signalId, entry] of state.forwardedIdleSignalsByThread.get(key) ?? []) {
      if (!matches(entry.pendingIdle)) continue;
      this.#settleForwardedIdleSignal(state, key, signalId);
      entry.pendingIdle.cancelled = true;
      cancelledSignalIds.push(signalId);
      this.#markIdleMessageCancelled(state, key, entry.pendingIdle);
    }
    return cancelledSignalIds;
  }

  #cancelPendingSignals(
    state: AgentThreadRuntimeState,
    key: string,
    signalIds?: ReadonlySet<string>,
    pubsub?: PubSub,
    store?: ThreadSignalsStore | Promise<ThreadSignalsStore | undefined>,
    /** The run the cancel acts for: the store deletes nothing once the thread's signal run is another run. */
    forRunId?: string,
  ): { cancelledSignalIds: string[]; stored?: Promise<string[]> } {
    const matches = (signal: CreatedAgentSignal) => signalIds === undefined || signalIds.has(signal.id);
    const cancelled = new Set<string>();
    for (const id of state.signalQueues.cancel(key, matches)) cancelled.add(id);
    const draining = state.drainingPendingSignalsByThread.get(key);
    const stored = store
      ? this.#cancelStoredPendingSignals(state, key, store, signalIds, draining, pubsub, forRunId)
      : undefined;
    if (
      draining &&
      !draining.cancelled &&
      matches(draining.signal) &&
      (!draining.handedOff || signalIds === undefined)
    ) {
      draining.cancelled = true;
      if (!draining.handedOff) cancelled.add(draining.signal.id);
    }
    // A claimed-owner message joined a run in flight: a retry must learn it was cancelled.
    for (const id of cancelled) {
      state.activeThreadRunIds.forgetInput(key, id);
      const queued = state.claimedQueuedMessages.get(claimedQueuedMessageKey(key, id));
      if (!queued) continue;
      queued.cancelled = true;
      if (queued.identity && queued.runId) this.#markAcceptedMessageCancelled(state, queued.identity, queued.runId);
    }
    for (const id of this.#cancelIdleSignals(state, key, pending => matches(pending.signal))) cancelled.add(id);
    const control = state.threadControlSubscriptions.get(key);
    for (const id of cancelled) control?.admittedSignalIds.add(id);
    this.#publishCancelledUserMessages(pubsub, key, [...cancelled]);
    // Callers that don't wait for the store must not see a failed store call as an unhandled rejection.
    void stored?.catch(() => {});
    return { cancelledSignalIds: [...cancelled], stored };
  }

  /**
   * The stored part of a cancellation: delete what no run has taken yet,
   * behind this process's earlier writes for the thread, and announce only
   * what the store deleted. A follow-up already started with a signal as its
   * input keeps it, unless it still waits for the thread.
   */
  async #cancelStoredPendingSignals(
    state: AgentThreadRuntimeState,
    key: string,
    resolving: ThreadSignalsStore | Promise<ThreadSignalsStore | undefined>,
    signalIds: ReadonlySet<string> | undefined,
    draining: { signal: CreatedAgentSignal; handedOff: boolean } | undefined,
    pubsub: PubSub | undefined,
    forRunId: string | undefined,
  ): Promise<string[]> {
    // Joins the thread's writes before anything is awaited, so a send made after this call is never deleted by it.
    const deleted = await state.storedSignals.runWrite(key, async () => {
      const store = await resolving;
      if (!store) return [];
      // An end-of-run check may have chosen its follow-up's input since this call: that choice is made in the
      // link before this one, so it is visible here.
      const current = state.drainingPendingSignalsByThread.get(key);
      if (
        current &&
        current !== draining &&
        !current.handedOff &&
        !current.cancelled &&
        (signalIds === undefined || signalIds.has(current.signal.id))
      ) {
        current.cancelled = true;
      }
      const started = current?.handedOff && !current.takesRowOnEntry ? current.signal.id : undefined;
      const ids = signalIds
        ? [...signalIds]
        : (await store.store.listPendingSignals({ threadId: store.threadId })).map(row => row.id);
      const cancellable = ids.filter(id => id !== started);
      return cancellable.length
        ? store.store.cancelPendingSignals({ threadId: store.threadId, ids: cancellable, forRunId })
        : [];
    });
    // A follow-up that had not started when this was called is cancelled synchronously; its row is only deleted here.
    const fresh = deleted.filter(id => id !== draining?.signal.id || draining.handedOff);
    for (const id of fresh) {
      const queued = state.claimedQueuedMessages.get(claimedQueuedMessageKey(key, id));
      if (queued) {
        queued.cancelled = true;
        if (queued.identity && queued.runId) this.#markAcceptedMessageCancelled(state, queued.identity, queued.runId);
      }
      state.threadControlSubscriptions.get(key)?.admittedSignalIds.add(id);
    }
    this.#publishCancelledUserMessages(pubsub, key, fresh);
    this.#forgetStoredQueuedTurns(state, key, deleted);
    if (fresh.length) this.#notifyThreadEvents(state);
    return deleted;
  }

  queueMessage<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    message: AgentMessageInput,
    target: QueueAgentMessageOptions<OUTPUT>,
    pubsub?: PubSub,
  ): QueueAgentMessageResult<OUTPUT> {
    return this.queueSignal<OUTPUT>(agent, this.#createMessageSignalInput(message), target, pubsub);
  }

  /**
   * Queues a signal to start a new run after the active thread run completes, or wakes the
   * thread immediately when it is idle. Unlike `sendSignal`, it never joins the active run.
   */
  queueSignal<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    signalInput: AgentSignal,
    target: QueueAgentSignalOptions<OUTPUT>,
    pubsub?: PubSub,
  ): QueueAgentSignalResult<OUTPUT> {
    const freed = this.#freeThread(agent, target, pubsub);
    if (!freed) return this.#queueSignal(agent, signalInput, target, pubsub);

    return this.#sendOnceFreed(freed, agent, signalInput, target, signal =>
      this.#queueSignal<OUTPUT>(agent, signal, target, pubsub),
    );
  }

  #queueSignal<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    signalInput: AgentSignal,
    target: QueueAgentSignalOptions<OUTPUT>,
    pubsub?: PubSub,
  ): QueueAgentSignalResult<OUTPUT> {
    const state = this.#getState(pubsub);
    const acceptedAt = new Date();
    let key: string | undefined;
    let runId = target.runId;
    let activeRecord: AgentThreadRunRecord<any> | undefined;

    if (target.resourceId && target.threadId) {
      key = this.#threadKey(target.resourceId, target.threadId);
      let activeRunId = state.activeThreadRunIds.get(key);
      activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
      if (activeRecord && !this.#isThreadBlockingRun(state, activeRecord)) {
        state.activeThreadRunIds.delete(key);
        activeRecord = undefined;
      }
      if (activeRunId && !activeRecord && this.#isSweptLeaseOwner(state, activeRunId)) {
        // A run the TTL sweep evicted never completes here to drain the idle queue;
        // let sendSignal decide from the lease instead.
        state.activeThreadRunIds.delete(key);
        state.activeThreadStreamIds.delete(key);
        activeRunId = undefined;
      }
      runId ??= activeRunId;
    }

    if (runId) {
      activeRecord ??= state.threadRunsById.get(runId);
      if (activeRecord) {
        key ??= this.#threadKey(activeRecord.resourceId, activeRecord.threadId);
      }
    }

    this.#assertRunTargetOwner(state, target);
    const resourceId = target.resourceId ?? activeRecord?.resourceId;
    const threadId = target.threadId ?? activeRecord?.threadId;
    if (!resourceId || !threadId) {
      throw new Error('resourceId and threadId are required to queue a message');
    }

    key ??= this.#threadKey(resourceId, threadId);
    const mayBeRetry = signalInput.id !== undefined;
    const signal = createSignal({
      ...signalInput,
      id: signalInput.id ?? this.#generateSignalMessageId(agent, { resourceId, threadId }),
      acceptedAt,
    });
    // Preserve explicit cancellation, but don't inherit the active run's signal.
    const baseQueuedStreamOptions = target.ifIdle?.streamOptions ?? {
      ...activeRecord?.streamOptions,
      abortSignal: undefined,
    };
    const queuedScopes = resolveThreadTargetScopes(target, { resourceId, threadId }, agent.getMastraInstance?.());
    // A queued run naming scopes holds exactly those (they already include
    // `ifIdle.streamOptions.scopes`), never the active run's it would otherwise fall back to.
    // Falling back to the active run's options, drop what pins them to that run's scopes:
    // its request context carries them, and a durable agent skips re-resolving options
    // carrying its (symbol-keyed) resolved marker.
    const inherited = target.ifIdle?.streamOptions ? undefined : baseQueuedStreamOptions;
    const queuedStreamOptions = queuedScopes
      ? {
          ...(inherited ? Object.fromEntries(Object.entries(inherited)) : baseQueuedStreamOptions),
          scopes: queuedScopes,
          ...(inherited?.requestContext
            ? { requestContext: deriveAgentRunRequestContext(inherited.requestContext, []) }
            : {}),
        }
      : baseQueuedStreamOptions;

    if (activeRecord || state.activeThreadRunIds.has(key)) {
      const repeated = this.#repeatedSignal(state, key, agent.id, signal);
      if (repeated) {
        void repeated.catch(() => {});
        return { signal, accepted: repeated };
      }
      // The queued run starts once the thread is idle, so idle delivery attributes apply.
      const queuedSignal = resolveDeliveryAttributes(signal, target.ifIdle?.attributes);
      const queued = this.#idleStartRunId(state, target.ifIdle?.streamOptions?.runId, signal.id);
      if (queued.refused) {
        return { signal: queuedSignal, accepted: queued.refused };
      }
      const queuedRunId = queued.runId;
      const pending: PendingIdleSignal<any> = {
        agent,
        signal: queuedSignal,
        runId: queuedRunId,
        resourceId,
        threadId,
        streamOptions: queuedStreamOptions,
        queueOwnerId: target.queueOwnerId,
        queued: true,
        mayBeRetry,
      };
      const accepted = { action: 'deliver' as const, runId: queuedRunId };
      const threadKey = key;
      const behindRunId = runId ?? queuedRunId;
      const queueHere = () => {
        const idleQueue = state.pendingIdleSignalsByThread.get(threadKey) ?? [];
        idleQueue.push(pending);
        state.pendingIdleSignalsByThread.set(threadKey, idleQueue);
        const control = this.#ensureThreadControlSubscription(state, pubsub, threadKey);
        this.#publishPendingUserMessage(pubsub, threadKey, behindRunId, queuedSignal, 'queued');
        this.#notifyThreadEvents(state);
        if (activeRecord) {
          this.#watchThreadRunCompletion(state, pubsub, threadKey, activeRecord);
          // A run parked with auto-resume on has ended for queued work: this is its next message. (#30190)
          this.#startQueuedTurnAfterParkedRunLater(state, pubsub, threadKey, activeRecord);
        }
        this.#requestParkedRunReleaseElsewhere(state, pubsub, threadKey);
        return control.ready.then(() => accepted);
      };

      // Rejects when storage can't be asked. Kept here instead, the message could be lost, or run with the options of
      // the run it waits for.
      const callMemory = new CallMemory(agent, target.ifIdle?.streamOptions?.requestContext ?? new RequestContext());
      const picked = this.threadHold(agent, { resourceId, threadId }, callMemory, pubsub);
      if (!(picked instanceof Promise) && !picked.signalsStore) return { signal: queuedSignal, accepted: queueHere() };

      const storing = (async () => {
        const hold = await picked;
        if (!hold.signalsStore) return queueHere();
        // Never the options of the run it waits for: those belong to whoever started or approved that run.
        const runContext = activeRecord?.streamOptions.requestContext;
        const session = { agentId: agent.id, threadId, resourceId };
        const ownOptions = target.ifIdle?.streamOptions ?? (await controllerSessionOptions(runContext, session));
        const streamOptions = { ...ownOptions, ...(queuedScopes ? { scopes: queuedScopes } : {}) };
        const stored: PendingIdleSignal<any> = { ...pending, streamOptions: streamOptions as any };
        const { signalsStore } = hold;
        const answeredBy = await this.#storeQueuedTurn(
          state,
          pubsub,
          threadKey,
          hold,
          signalsStore,
          stored,
          behindRunId,
        );
        return { ...accepted, runId: answeredBy };
      })();
      void storing.catch(() => {});
      return { signal: queuedSignal, accepted: storing };
    }

    return this.#sendSignal<OUTPUT>(
      agent,
      signal,
      { ...target, runId, resourceId, threadId, ifIdle: { ...target.ifIdle, behavior: 'wake' } },
      pubsub,
      true,
      mayBeRetry,
    );
  }

  /** What storage knows of a message queued before under this id, waiting or saved. `queuedRunId` is the run its sender was told. */
  async #queuedBefore(
    { store, threadId }: ThreadSignalsStore,
    signal: CreatedAgentSignal,
  ): Promise<{ queuedRunId?: string } | undefined> {
    const { messages } = await store.listMessagesById({ messageIds: [signal.id] });
    const message = messages.find(({ id }) => id === signal.id);
    if (!message) return undefined;

    const isSaved = message.threadId === threadId;
    const waitsFor = [queuedQueueThreadId, pendingQueueThreadId, takenQueueThreadId].map(idOf => idOf(threadId));
    // Through storage, as the first copy went: files change form there. A processor may have changed a saved one.
    const contentOf = (row: MastraDBMessage) => signalContentKey(mastraDBMessageToSignal(row));
    const isSame =
      isSaved || (waitsFor.includes(message.threadId ?? '') && contentOf(message) === contentOf(signal.toDBMessage()));
    if (!isSame) throw signalIdInUse(signal.id);

    const { queuedRunId } = message.role === 'signal' ? mastraDBMessageToSignal(message) : {};
    return { queuedRunId };
  }

  /**
   * Stores a queued message with what its turn needs, so that any server can answer it. Resolves with the run that
   * answers it: a sender who retries gets the run of the first attempt. Rejects when it wasn't stored.
   */
  async #storeQueuedTurn(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    hold: ThreadHold,
    store: ThreadSignalsStore,
    pending: PendingIdleSignal<any>,
    behindRunId: string,
  ): Promise<string> {
    const { agent, runId, streamOptions, mayBeRetry } = pending;
    const signal = withQueuedRunId(pending.signal, runId);
    // Its turn may start on the server of the run it waits for, which never saw this request.
    const startsHere = state.threadKeysByRunId.get(state.activeThreadRunIds.get(key) ?? '') === key;
    // The memory its turn runs with, so that both checks see the same resource.
    const memory = withThreadMemory(streamOptions?.memory, store.resourceId, store.threadId);
    await agent.__authorizeQueuedTurn?.({ ...streamOptions, memory }, { startsHere });
    const turn = { ...createQueuedTurn(agent, streamOptions), runId };
    await this.#ensureThreadControlSubscription(state, pubsub, key).ready;
    // Remembered in the same write, so nothing finds one without the other.
    const answeringRunId = await state.storedSignals.runWrite(key, async () => {
      const before = mayBeRetry ? await this.#queuedBefore(store, signal) : undefined;
      if (before) {
        // Sent to a run instead of queued. The store keeps one message per id, so this one would be lost.
        if (!before.queuedRunId) throw signalIdInUse(signal.id);
        return before.queuedRunId;
      }

      await this.#insertStoredSignal(state, key, store, signal, undefined, true, turn);
      // Another server may have stored a message under this id since the read above. The store kept only the first.
      if (mayBeRetry) {
        const first = await this.#queuedBefore(store, signal).catch(error => {
          if (error?.id === SIGNAL_ID_IN_USE_ERROR_ID) throw error;
          // This one is stored now, so a failed read must not tell the sender otherwise.
          return undefined;
        });
        if (first?.queuedRunId && first.queuedRunId !== runId) return first.queuedRunId;
      }

      const waiting = state.storedQueuedTurns.get(key) ?? new Map<string, PendingIdleSignal<any>>();
      waiting.set(signal.id, { ...pending, signal });
      state.storedQueuedTurns.set(key, waiting);
      return runId;
    });
    if (answeringRunId === runId && state.storedQueuedTurns.get(key)?.has(signal.id)) {
      this.#publishPendingUserMessage(pubsub, key, behindRunId, signal, 'queued');
      this.#notifyThreadEvents(state);
    }
    // Also for a retry: the first attempt can still wait, on a thread where nothing else starts it.
    void this.#startStoredTurnsOnceFree(state, pubsub, key, agent, hold, store).catch(error => {
      agent.__getLogger?.()?.warn?.('Could not check whether a queued message can be answered now', {
        signalId: signal.id,
        error,
      });
    });
    return answeringRunId;
  }

  /**
   * The end of the run on the thread starts the stored messages, on the server where it ends. This starts them when
   * that run ended before the message was stored.
   */
  async #startStoredTurnsOnceFree(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    agent: Agent<any, any, any, any>,
    hold: ThreadHold,
    store: ThreadSignalsStore,
  ): Promise<void> {
    const localRunId = state.activeThreadRunIds.get(key);
    const local = localRunId ? state.threadRunsById.get(localRunId) : undefined;
    if (local) {
      this.#watchThreadRunCompletion(state, pubsub, key, local);
      // A run parked with auto-resume on has ended for queued work: this is its next message. (#30190)
      this.#startQueuedTurnAfterParkedRunLater(state, pubsub, key, local);
    } else if (!(await hold.runAhead())) {
      // The store says the thread is free, so a run of another server still noted here ended without a word, unless it
      // holds the thread with a lease. Then its end starts the stored messages.
      const notedRunId = state.activeThreadRunIds.get(key);
      const isElsewhere = notedRunId !== undefined && state.threadKeysByRunId.get(notedRunId) !== key;
      if (isElsewhere && (await this.getThreadLeaseOwnerRunId(pubsub, store)) === notedRunId) return;
      if (isElsewhere) this.forgetRemoteRun({ pubsub: this.#getPubSub(pubsub), key }, notedRunId);
      this.#startStoredTurns(state, pubsub, key, agent, hold, store);
    }
  }

  async #hasStoredTurns({ store, threadId }: ThreadSignalsStore): Promise<boolean> {
    const rows = await store.listPendingSignals({ threadId }).catch(() => []);
    return rows.some(row => readQueuedTurn(row));
  }

  #startStoredTurns(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    agent: Agent<any, any, any, any>,
    hold: ThreadHold,
    store: ThreadSignalsStore,
  ): void {
    const { threadId, resourceId } = store;
    const run = { agent, hold, threadId, resourceId, signalsStore: store, streamOptions: {} };
    // No run ended here, so the check gets an id of its own.
    const checked = { ...run, runId: globalThis.crypto.randomUUID(), startsQueuedTurnsOnly: true };
    void this.#checkStoredEndOfRun(state, pubsub, key, checked, store, false);
  }

  /**
   * Starts the next queued message on a thread that a run let go of outside of an end-of-run check, wherever that
   * message waits. Not for the checks themselves: a message that can never start would be tried forever.
   */
  async #startNextQueued(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
    fromRunId?: string,
  ): Promise<boolean> {
    if (await this.#drainPendingIdleSignals(state, pubsub, key, fromRunId)) return true;
    await this.#startTurnsStoredBehind(state, pubsub, key).catch(() => {});
    return false;
  }

  /** After a run that has nothing to do with storage, such as a plain agent's, let go of the thread. */
  async #startTurnsStoredBehind(
    state: AgentThreadRuntimeState,
    pubsub: PubSub | undefined,
    key: string,
  ): Promise<void> {
    const [first] = state.storedQueuedTurns.get(key)?.values() ?? [];
    if (!first) return;
    const hold = await this.#startHold(first.agent, key, first.streamOptions, pubsub);
    if (hold.signalsStore) this.#startStoredTurns(state, pubsub, key, first.agent, hold, hold.signalsStore);
  }

  #forgetStoredQueuedTurns(state: AgentThreadRuntimeState, key: string, signalIds: Iterable<string>): void {
    const waiting = state.storedQueuedTurns.get(key);
    if (!waiting) return;
    for (const id of signalIds) waiting.delete(id);
    if (waiting.size === 0) state.storedQueuedTurns.delete(key);
    this.#notifyThreadEvents(state);
  }

  /** Another server's run may have started with a message queued here. */
  async #forgetTurnsStartedElsewhere(state: AgentThreadRuntimeState, key: string): Promise<void> {
    const [first] = state.storedQueuedTurns.get(key)?.values() ?? [];
    if (!first) return;

    const hold = await this.#startHold(first.agent, key, first.streamOptions, first.agent.getPubSub());
    const store = hold.signalsStore;
    if (!store) return;
    await state.storedSignals.runWrite(key, async () => {
      const ids = [...(state.storedQueuedTurns.get(key)?.keys() ?? [])];
      const rows = await store.store.listPendingSignals({ threadId: store.threadId });
      const stillWaiting = new Set(rows.map(row => row.id));
      this.#forgetStoredQueuedTurns(
        state,
        key,
        ids.filter(id => !stillWaiting.has(id)),
      );
    });
  }

  async sendStateSignal<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    stateInput: AgentStateSignalInput,
    target: SendAgentStateSignalOptions<OUTPUT>,
    pubsub?: PubSub,
  ): Promise<SendAgentStateSignalResult<OUTPUT>> {
    if (!target.resourceId || !target.threadId) {
      throw new Error('resourceId and threadId are required to send a state signal');
    }
    const resourceId = target.resourceId;
    const threadId = target.threadId;

    const requestContext = target.ifIdle?.streamOptions?.requestContext;
    const memoryContext = parseMemoryRequestContext(requestContext);
    const memory = await agent.getMemory({ requestContext });
    if (!memory) {
      throw new Error('sendStateSignal requires Mastra memory');
    }

    const loadedThread = (await memory.getThreadById({ threadId })) ?? memoryContext?.thread;
    if (!loadedThread) {
      throw new Error(`sendStateSignal could not load thread ${threadId}`);
    }

    const thread = {
      ...loadedThread,
      id: threadId,
      resourceId: loadedThread.resourceId ?? resourceId,
      createdAt: loadedThread.createdAt ?? new Date(),
      updatedAt: loadedThread.updatedAt ?? new Date(),
      metadata: loadedThread.metadata,
    };

    const applied = await applyStateSignal({
      input: stateInput,
      memory,
      thread,
      resourceId,
      threadId,
      memoryConfig: memoryContext?.memoryConfig,
      acceptedAt: new Date(),
    });

    if (applied.skipped) {
      return { skipped: true, reason: 'unchanged' };
    }

    return this.sendSignal<OUTPUT>(agent, applied.signal, target, pubsub);
  }

  /**
   * Routes a signal to an agent thread.
   *
   * Signals can land in three places:
   * - an active same-agent run, where they are queued for the execution loop to drain;
   * - a reserved thread run that has not registered its stream record yet;
   * - a new idle-started run, when the caller opts into `ifIdle`.
   *
   * Cross-agent active runs are intentionally not interrupted here. They either finish first
   * through `waitForCrossAgentThreadRun()` on the stream path, or this method falls through to
   * the idle-start path when the caller provided a resource/thread target and `ifIdle` options.
   */
  sendSignal<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    signalInput: AgentSignal,
    inputTarget: SendAgentSignalOptions<OUTPUT>,
    pubsub?: PubSub,
  ): SendAgentSignalResult<OUTPUT> {
    const ifActive = inputTarget.ifActive?.behavior ?? 'deliver';
    const ifIdle = inputTarget.ifIdle?.behavior ?? 'wake';
    const mayStartTurn = ifActive === 'deliver' && ifIdle === 'wake';
    const freed = mayStartTurn ? this.#freeThread(agent, inputTarget, pubsub) : undefined;
    if (!freed) return this.#sendSignal(agent, signalInput, inputTarget, pubsub, false);

    return this.#sendOnceFreed(freed, agent, signalInput, inputTarget, signal =>
      this.#sendSignal<OUTPUT>(agent, signal, inputTarget, pubsub, false),
    );
  }

  /**
   * Frees the thread here if its run waits for the next message in another process, which may be gone. Also waits for a
   * stop of a parked plain run, so that the message doesn't join the stopped run.
   */
  #freeThread(
    agent: Agent<any, any, any, any>,
    target: QueueAgentSignalOptions<any>,
    pubsub: PubSub | undefined,
  ): Promise<void> | undefined {
    if (target.runId || !target.resourceId || !target.threadId) return undefined;

    const state = this.#getState(pubsub);
    const key = this.#threadKey(target.resourceId, target.threadId);
    const runId = state.activeThreadRunIds.get(key);
    const record = runId ? state.threadRunsById.get(runId) : undefined;
    if (record?.threadRelease && record.pendingStop) return record.pendingStop.then(() => {});
    if (!runId || !state.suspendedRunIds.has(runId)) return undefined;
    if (this.#isApprovalSuspendedRun(state, runId)) return undefined;

    const isLocal = record ? record.registeredElsewhere === undefined : state.threadKeysByRunId.get(runId) === key;
    if (isLocal) return undefined;

    const picked = this.#startHold(agent, key, target.ifIdle?.streamOptions, pubsub);
    // A parked run keeps its lease.
    if (!this.#mayUseStorage(picked)) return undefined;

    return this.#freeThreadOfParkedRun(state, key, runId, agent, picked);
  }

  async #freeThreadOfParkedRun(
    state: AgentThreadRuntimeState,
    key: string,
    runId: string,
    agent: Agent<any, any, any, any>,
    picked: PickedThreadHold,
  ): Promise<void> {
    const hold = await picked;
    if (!hold.signalsStore) return;

    const waitsForMessage = await resumesWithNextMessage(agent, runId).catch(() => false);
    const stillParked = state.activeThreadRunIds.get(key) === runId && this.#isSuspendedRun(state, runId);
    if (!waitsForMessage || !stillParked) return;

    state.activeThreadRunIds.delete(key);
    state.activeThreadStreamIds.delete(key);
  }

  /** Returns the signal now, and sends it under the same id once `freed` settles. */
  #sendOnceFreed<A>(
    freed: Promise<void>,
    agent: Agent<any, any, any, any>,
    signalInput: AgentSignal,
    { resourceId, threadId, ifIdle }: Pick<QueueAgentSignalOptions<any>, 'resourceId' | 'threadId' | 'ifIdle'>,
    send: (input: CreatedAgentSignal) => { accepted: Promise<A> },
  ): { signal: CreatedAgentSignal; accepted: Promise<A> } {
    const id = signalInput.id ?? this.#generateSignalMessageId(agent, { resourceId, threadId });
    const input = createSignal({ ...signalInput, id, acceptedAt: new Date() });
    const accepted = freed.then(() => send(input).accepted);
    void accepted.catch(() => {});
    return { signal: resolveDeliveryAttributes(input, ifIdle?.attributes), accepted };
  }

  /** `waitForIdle` keeps queued input out of a run in flight at a claimed owner in another process. */
  #sendSignal<OUTPUT = unknown>(
    agent: Agent<any, any, any, any>,
    signalInput: AgentSignal,
    inputTarget: SendAgentSignalOptions<OUTPUT>,
    pubsub: PubSub | undefined,
    waitForIdle: boolean,
    mayBeRetry = true,
  ): SendAgentSignalResult<OUTPUT> {
    const target = withThreadTargetScopes(inputTarget, agent.getMastraInstance?.());
    const state = this.#getState(pubsub);
    // A run's scopes are fixed when it starts. A thread-targeted signal that names its
    // scopes joins an active run only when that run holds exactly those scopes; otherwise
    // it is refused with `scope-mismatch`, and the sender waits for that run to end and
    // sends again so the signal starts its own run.
    const messageScopes = inputTarget.resourceId && inputTarget.threadId ? inputTarget.scopes : undefined;
    const scopeMismatch = (activeRunId: string) =>
      messageScopes !== undefined && !this.#runHoldsScopes(state, activeRunId, messageScopes);
    const refuseScopes = (activeRunId: string) => ({
      signal,
      accepted: Promise.resolve({ action: 'blocked' as const, reason: 'scope-mismatch' as const, runId: activeRunId }),
    });
    let key: string | undefined;
    let runId = target.runId;
    const activeBehavior = target.ifActive?.behavior ?? 'deliver';
    const idleBehavior = target.ifIdle?.behavior ?? 'wake';

    let activeRecord: AgentThreadRunRecord<any> | undefined;
    let finishedStoredRecord: AgentThreadRunRecord<any> | undefined;
    let remoteCrossAgent = false;
    if (target.resourceId && target.threadId) {
      key = this.#threadKey(target.resourceId, target.threadId);
      const activeRunId = state.activeThreadRunIds.get(key);
      activeRecord = activeRunId ? state.threadRunsById.get(activeRunId) : undefined;
      if (activeRecord && !this.#isThreadBlockingRun(state, activeRecord)) {
        // A storage-backed run of this agent that finished here before this runtime handled its end. Usually it
        // is closed in the store already, but another process may have taken it over under the same run id.
        // A plain run is over by now. The message starts its own turn, which waits for the row.
        const mayStillWork = !activeRecord.threadRelease;
        if (mayStillWork && this.#isStorageBacked(activeRecord) && activeRecord.agent.id === agent.id) {
          finishedStoredRecord = activeRecord;
        }
        state.activeThreadRunIds.delete(key);
        activeRecord = undefined;
      }

      // Prefer the active same-agent run for thread-targeted signals. This is the normal
      // follow-up path used by clients that know the thread/resource but not the run id.
      if (activeRecord && activeRecord.agent.id === agent.id) {
        runId = activeRecord.runId;
      } else if (activeRunId && !activeRecord) {
        if (
          // A run the TTL sweep evicted consumes nothing, whatever restored it as active.
          !this.#isSweptLeaseOwner(state, activeRunId) &&
          (state.threadKeysByRunId.get(activeRunId) === key ||
            (state.remoteThreadKeysByRunId.get(activeRunId) === key && !state.unobservedRemoteRunIds.has(activeRunId)))
        ) {
          // A remote run whose owner agent is unknown (e.g. seen via a stream part
          // before its registration) is not a safe target for this agent.
          remoteCrossAgent =
            state.threadKeysByRunId.get(activeRunId) !== key &&
            state.remoteAgentIdsByRunId.get(activeRunId) !== agent.id;
          // A run can be reserved before its stream record is registered. Keep the reserved
          // id so early follow-ups still attach to the run that is starting.
          runId = activeRunId;
        } else {
          // Stale cross-pod entry. Clean it up from the local map, then let the lease decide.
          state.activeThreadRunIds.delete(key);
          state.activeThreadStreamIds.delete(key);
        }
      }
    }

    if (runId) {
      activeRecord ??= state.threadRunsById.get(runId);
      if (activeRecord) {
        key ??= this.#threadKey(activeRecord.resourceId, activeRecord.threadId);
      }
    }

    this.#assertRunTargetOwner(state, target);
    const resourceId = target.resourceId ?? activeRecord?.resourceId;
    const threadId = target.threadId ?? activeRecord?.threadId;
    if (!resourceId || !threadId) {
      throw new Error('No active agent run found for signal target');
    }

    // The model is done, so a signal the run takes now starts a new turn. One that must not do that finds an idle
    // thread instead.
    const mayWake = idleBehavior === 'wake';
    if (runId && !mayWake && this.#isSavingReply(state, runId)) {
      runId = undefined;
      activeRecord = undefined;
    }

    const isActiveTarget = Boolean(
      runId && (activeRecord?.output.status === 'running' || (key && state.activeThreadRunIds.get(key) === runId)),
    );
    let signal = createSignal({
      ...signalInput,
      id: signalInput.id ?? this.#generateSignalMessageId(agent, { resourceId, threadId }),
      acceptedAt: new Date(),
    });

    // A claimed owner in another process may hand idle-routed input to a run this process can't see. It gets
    // the input as it would arrive at an active run too, and uses that copy if it joins a run.
    const joinSignal =
      !isActiveTarget && (target.ifActive?.attributes || target.ifIdle?.attributes)
        ? resolveDeliveryAttributes(signal, target.ifActive?.attributes)
        : undefined;
    // Resolve conditional delivery attributes now that we know the delivery path.
    signal = resolveDeliveryAttributes(
      signal,
      isActiveTarget ? target.ifActive?.attributes : target.ifIdle?.attributes,
    );

    if (remoteCrossAgent) {
      return {
        signal,
        accepted: Promise.resolve({ action: 'blocked' as const, reason: 'thread-blocked' as const, runId: runId! }),
      };
    }

    // A target runId is a precondition: a signal meant for one run never lands in another run on the thread.
    const isForOtherRun = isActiveTarget && target.runId && runId !== target.runId;
    if (isForOtherRun || activeRecord?.leavesThread) {
      return {
        signal,
        accepted: Promise.resolve({ action: 'discard' as const }),
      };
    }

    if (isActiveTarget && activeBehavior !== 'deliver') {
      if (activeBehavior === 'persist') {
        if (!resourceId || !threadId) {
          throw new Error('resourceId and threadId are required to persist an active signal');
        }
        // Transient signals are never saved as messages, so a `persist` behavior has nothing
        // to do with them — report the drop honestly as `discard` instead of `persist`.
        if (signal.transient) {
          return {
            signal,
            accepted: Promise.resolve({ action: 'discard' as const }),
          };
        }
        const memory = new CallMemory(agent, target.ifIdle?.streamOptions?.requestContext);
        const persisted = this.#persistSignal({ signal, resourceId, threadId, memory });
        void persisted.catch(() => {});
        return {
          signal,
          persisted,
          accepted: Promise.resolve({ action: 'persist' as const }),
        };
      }
      return {
        signal,
        accepted: Promise.resolve({ action: 'discard' as const }),
      };
    }

    if (key && (isActiveTarget || idleBehavior === 'wake')) {
      const repeated = this.#repeatedSignal(state, key, agent.id, signal);
      if (repeated) {
        void repeated.catch(() => {});
        return { signal, accepted: repeated };
      }
    }

    if (runId) {
      // A run is "blocking" while it is running or suspended awaiting tool approval. Both
      // states mean the run has already made model requests, so a follow-up signal must be
      // queued as a pending (next-turn) signal rather than folded into a not-yet-started
      // first request via the pre-run path below.
      if (activeRecord && this.#isThreadBlockingRun(state, activeRecord)) {
        key ??= this.#threadKey(activeRecord.resourceId, activeRecord.threadId);
        if (activeRecord.agent.id === agent.id) {
          if (scopeMismatch(runId)) return refuseScopes(runId);
          const store = this.#signalsStoreOf(activeRecord);
          if (store) {
            const deliveredTo = runId;
            const accepted = this.#queueForStoredRun(state, pubsub, key, activeRecord, signal, store).then(() => ({
              action: 'deliver' as const,
              runId: deliveredTo,
            }));
            void accepted.catch(() => {});
            return { signal, accepted };
          }
          this.#queueForActiveRun(state, pubsub, key, activeRecord, signal);
          return {
            signal,
            accepted: Promise.resolve({ action: 'deliver' as const, runId }),
          };
        }

        return {
          signal,
          accepted: Promise.resolve({
            action: 'blocked' as const,
            reason: 'thread-blocked' as const,
            runId: activeRecord.runId,
          }),
        };
      }

      if (key && state.activeThreadRunIds.get(key) === runId) {
        // A local reserved run has not registered its stream record yet, so it
        // has not made its first model request — queue the signal as a pre-run
        // signal so the first LLM step folds it into that request. A run owned
        // by another runtime instance is reached only via PubSub; treat it as a
        // follow-up, since the sender cannot see the owner's request state.
        const isLocalReservedRun = state.threadKeysByRunId.get(runId) === key;
        const pendingAdmission = isLocalReservedRun ? state.pendingThreadAdmissions.get(key) : undefined;
        // Scopes of a reserved run owned by another process are unknown here, so a
        // signal naming scopes never joins one.
        if (scopeMismatch(runId)) return refuseScopes(runId);
        if (pendingAdmission?.runId === runId) {
          const pendingKey = key;
          state.signalQueues.enqueue('pre-run', key, signal);
          this.#recordRunInput(state, key, runId, signal);
          this.#recordLocallyQueuedSignal(state, key, signal.id);
          if (pendingAdmission.mayUseStorage) this.#publishPendingUserMessage(pubsub, key, runId, signal, 'pending');
          this.#notifyPendingSignals(state, key, signal);
          // A run that keeps its signals in storage moves this one there before its first model request; that
          // insert answers this send. A thread without a resource never has a storage-backed run.
          const inserted =
            maySignalsBeStored(agent) && threadOfKey(key)
              ? this.#preRunInsertWaiter(state, pendingAdmission.runId, signal.id)
              : undefined;
          const accepted = pendingAdmission.outcome.then(async admission => {
            if (admission.action === 'local') {
              // The reserved run owns the lease and takes this signal from the pre-run queue.
              if (inserted) await inserted;
              return { action: 'deliver' as const, runId: admission.runId };
            }
            // This attempt never consumed the signal locally, so this caller drops
            // its own copy before acknowledging: the queue may now belong to a newer
            // reservation whose slot guard keeps the losing rollback from cleaning
            // it, and a later run there must not replay acknowledged input.
            this.#discardQueuedPreRunSignal(state, pendingKey, signal.id);
            if (admission.action === 'released') {
              if (target.runId) return { action: 'discard' as const };
              return this.#sendSignal<OUTPUT>(agent, { ...signalInput, id: signal.id }, target, pubsub, false).accepted;
            }
            if (admission.action === 'remote') {
              // A joiner pinned to the reserved run never follows the lease into a different run.
              if (
                target.runId &&
                target.runId !== admission.runId &&
                forwardedSignalRunId(admission.runId) !== target.runId
              ) {
                return { action: 'discard' as const };
              }
              // The real owner's scopes are unknown here, so a signal naming scopes waits for it.
              if (messageScopes !== undefined) {
                return { action: 'blocked' as const, reason: 'scope-mismatch' as const, runId: admission.runId };
              }
              // The reservation lost its lease; hand this signal to the same real
              // owner before acknowledging it.
              const picked = this.#startHold(agent, pendingKey, target.ifIdle?.streamOptions, pubsub);
              const hold = picked instanceof Promise ? await picked : picked;
              const holderRunId = admission.runId;
              const asking = hold.sendToHolder({ signal, ifActive: 'deliver', holderRunId });
              const answer = asking && (await asking);
              if (answer) return answer.accepted;

              await this.#publishAndWait(pubsub, pendingKey, {
                type: 'signal-enqueued',
                runId: admission.runId,
                signal: this.#serializeSignal(signal),
                sourceId: this.#getSourceId(),
              }).catch(() => {});
              return { action: 'deliver' as const, runId: admission.runId };
            }
            return { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: admission.runId };
          });
          void accepted.catch(() => {
            // No outcome was produced, so nothing acknowledged this signal; drop
            // its copy so a later run cannot replay input the caller must retry.
            this.#discardQueuedPreRunSignal(state, pendingKey, signal.id);
          });
          return { signal, accepted };
        }
        const claimedOwnerDiscovery = isLocalReservedRun ? state.claimedThreadOwnerDiscoveries.get(key) : undefined;
        if (claimedOwnerDiscovery) {
          if (messageScopes !== undefined) {
            // Discovered owners are in another process; the request carries no scopes.
            const refused = Promise.reject(
              new Error(
                `A message with scopes can't be sent to the owner of ${describeThreadKey(key)} in another process: scopes don't cross processes.`,
              ),
            );
            void refused.catch(() => {});
            return { signal, accepted: refused };
          }
          const accepted = this.#deliverAfterClaimedOwnerDiscovery<OUTPUT>(
            this.#getPubSub(pubsub),
            key,
            globalThis.crypto.randomUUID(),
            signal,
            claimedOwnerDiscovery,
            false,
            undefined,
            target.ifIdle?.streamOptions?.requestContext,
          );
          void accepted.catch(() => {});
          return { signal, accepted };
        }
        // A run another process holds that announced it keeps its signals in storage this sender may write gets
        // the row from here; any other run held elsewhere is reached through its holder.
        if (!isLocalReservedRun && this.#mayStoreForRunHeldElsewhere(state, agent, forwardedSignalRunId(runId))) {
          const heldRunId = runId;
          const accepted = this.#forwardSignal(state, pubsub, key, agent, runId, signal).then(forwarded =>
            forwarded
              ? { action: 'deliver' as const, runId: heldRunId }
              : { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: heldRunId },
          );
          void accepted.catch(() => {});
          return { signal, accepted };
        }
        if (isLocalReservedRun) {
          // Answered before it is stored: the reserved run is not yet the thread's signal run and names its store
          // only when it registers, which then stores the signal (`#moveQueuedSignalsToStore`). An insert that
          // fails there keeps the signal queued in this process for the thread's next run.
          state.signalQueues.enqueue('pre-run', key, signal);
          this.#recordRunInput(state, key, runId, signal);
          this.#recordLocallyQueuedSignal(state, key, signal.id);
          this.#publishPendingUserMessage(pubsub, key, runId, signal, 'pending');
          this.#notifyPendingSignals(state, key, signal);
        }
        this.#publish(pubsub, key, {
          type: 'signal-enqueued',
          runId,
          signal: this.#serializeSignal(signal),
          sourceId: this.#getSourceId(),
          preRun: isLocalReservedRun,
        });
        return {
          signal,
          accepted: Promise.resolve({ action: 'deliver' as const, runId }),
        };
      }
    }

    const idleStart = this.#idleStartRunId(state, target.ifIdle?.streamOptions?.runId, signal.id);
    if (idleStart.refused) {
      return { signal, accepted: idleStart.refused };
    }
    runId = idleStart.runId;
    key ??= this.#threadKey(resourceId, threadId);
    const reservedKey = key;
    // For a run that is already on the thread. Queued input never joins it, so `ifActive` doesn't apply then.
    const message: ThreadMessage = {
      signal: waitForIdle ? signal : (joinSignal ?? signal),
      scopes: messageScopes,
      onlyRunId: target.runId,
      ifActive: waitForIdle ? 'deliver' : activeBehavior,
    };
    const memory = new CallMemory(agent, target.ifIdle?.streamOptions?.requestContext ?? new RequestContext());
    const pickHold = () => this.#pickHold(agent, reservedKey, memory, pubsub);
    if (idleBehavior !== 'wake') {
      const save = { agent, signal, resourceId, threadId, memory, pickHold };
      return this.#sendWithoutWaking(state, pubsub, key, runId, { save, message, idleBehavior });
    }

    if (state.activeThreadRunIds.has(key)) {
      const blockingRunId = state.activeThreadRunIds.get(key)!;
      const blockingRecord = activeRecord ?? state.threadRunsById.get(blockingRunId);
      if (
        this.#isSuspendedRun(state, blockingRunId) ||
        blockingRecord?.output.status === 'suspended' ||
        blockingRecord?.lifecycle === 'suspended'
      ) {
        return {
          signal,
          accepted: Promise.resolve({
            action: 'blocked' as const,
            reason: 'thread-blocked' as const,
            runId: blockingRunId,
          }),
        };
      }

      // Another run owns the thread. Queue this idle-start request and let the watcher
      // launch it only after the active run clears the thread reservation.
      const idleQueue = state.pendingIdleSignalsByThread.get(key) ?? [];
      idleQueue.push({
        agent,
        signal,
        runId,
        resourceId,
        threadId,
        streamOptions: target.ifIdle?.streamOptions,
        ...(waitForIdle ? { queued: true } : {}),
      });
      state.pendingIdleSignalsByThread.set(key, idleQueue);
      if (activeRecord) {
        this.#watchThreadRunCompletion(state, pubsub, key, activeRecord);
      }
      return {
        signal,
        accepted: Promise.resolve({ action: 'deliver' as const, runId }),
      };
    }

    // The finished run still holds the thread's lease until this runtime handles its end, and a map-backed run's
    // end-of-run drain takes input sent meanwhile. A signal naming scopes, or one a claimed owner routes, starts
    // its own run instead. The signal is stored for that run, which takes it if it still runs in another process;
    // only a run the store reports closed hands it to the thread's next turn.
    const finishedStore =
      finishedStoredRecord &&
      messageScopes === undefined &&
      !target.ifIdle?.requireClaimedOwner &&
      !state.claimedThreadOwners.has(key)
        ? this.#signalsStoreOf(finishedStoredRecord)
        : undefined;
    if (finishedStoredRecord && finishedStore) {
      const finishedRunId = finishedStoredRecord.runId;
      const accepted = this.#queueForStoredRun(state, pubsub, key, finishedStoredRecord, signal, finishedStore).then(
        () => ({ action: 'deliver' as const, runId: finishedRunId }),
      );
      void accepted.catch(() => {});
      return { signal, accepted };
    }

    // No active same-agent run accepted the signal. Reserve the thread before starting
    // the idle stream so concurrent callers do not launch duplicate runs.
    const picked = pickHold();
    const mayUseStorage = this.#mayUseStorage(picked);
    state.activeThreadRunIds.set(key, runId);
    state.threadKeysByRunId.set(runId, key);
    state.reservedRunScopes.set(runId, target.ifIdle?.streamOptions?.scopes);
    this.#recordRunInput(state, key, runId, signal);
    const reservedRunId = runId;
    const resolvedPubSub = this.#getPubSub(pubsub);
    const leaseProvider = this.#getLeaseProvider(resolvedPubSub);
    // First acquire the cross-process lease via pubsub; on win, kick off the stream and
    // resolve a `wake` accepted result carrying the owned stream. On loss, hand the user
    // signal off to the winning process via signal-enqueued and resolve a `deliver` result
    // (the signal was queued onto the winning run, not run locally).
    const localClaimedOwner = state.claimedThreadOwners.get(reservedKey);
    const sharePendingAdmission = !localClaimedOwner && !target.ifIdle?.requireClaimedOwner;
    // Set when only this signal must not join the thread's run. Signals that joined this reservation still go there.
    let keptFromRunId: string | undefined;
    // Set when the thread was free, but this signal had its answer already or lined up behind others.
    let startsNoRun = false;
    const accepted: Promise<SendAgentSignalAccepted<OUTPUT>> = (async () => {
      if (localClaimedOwner) {
        if (state.activeThreadRunIds.get(reservedKey) === reservedRunId) {
          state.activeThreadRunIds.delete(reservedKey);
        }
        state.threadKeysByRunId.delete(reservedRunId);
        const localAcceptance = await this.#startClaimedIdleRun(
          state,
          resolvedPubSub,
          reservedKey,
          localClaimedOwner,
          reservedRunId,
          signal,
          Date.now() + AGENT_THREAD_OWNER_ACCEPTANCE_TIMEOUT_MS,
          () => state.claimedThreadOwners.get(reservedKey)?.unsubscribe === localClaimedOwner.unsubscribe,
          target.ifIdle?.streamOptions,
          waitForIdle,
          joinSignal,
          messageScopes,
        );
        if (!localAcceptance) {
          throw new Error(
            `Claimed thread owner could not acquire the execution lease for ${describeThreadKey(reservedKey)}`,
          );
        }
        if (localAcceptance.blocked) {
          return { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: localAcceptance.runId };
        }
        if (localAcceptance.error) throw new Error(localAcceptance.error);
        if (!localAcceptance.output) {
          // The signal joined a run that was still in flight, so nothing ran here.
          return { action: 'deliver' as const, runId: localAcceptance.runId };
        }
        // This owner ran the turn. Reporting `deliver` would claim no run started,
        // leaving the caller waiting on a delivery that already happened and
        // re-sending into a run it believes is still in flight.
        return { action: 'wake' as const, runId: localAcceptance.runId, output: localAcceptance.output };
      }

      if (target.ifIdle?.requireClaimedOwner) {
        if (messageScopes !== undefined) {
          if (state.activeThreadRunIds.get(reservedKey) === reservedRunId) {
            state.activeThreadRunIds.delete(reservedKey);
          }
          state.threadKeysByRunId.delete(reservedRunId);
          // The request to a claimed owner in another process carries no scopes, so the
          // owner would join or start a run without them. Refuse rather than drop them.
          throw new Error(
            `A message with scopes can't be sent to the owner of ${describeThreadKey(reservedKey)} in another process: scopes don't cross processes.`,
          );
        }
        const discovery = this.#findClaimedThreadOwnerWithRetry(resolvedPubSub, reservedKey);
        state.claimedThreadOwnerDiscoveries.set(reservedKey, discovery);
        try {
          return await this.#deliverAfterClaimedOwnerDiscovery<OUTPUT>(
            resolvedPubSub,
            reservedKey,
            reservedRunId,
            signal,
            discovery,
            waitForIdle,
            joinSignal,
            target.ifIdle?.streamOptions?.requestContext,
            target.runId,
          );
        } finally {
          if (state.claimedThreadOwnerDiscoveries.get(reservedKey) === discovery) {
            state.claimedThreadOwnerDiscoveries.delete(reservedKey);
          }
          if (state.activeThreadRunIds.get(reservedKey) === reservedRunId) {
            state.activeThreadRunIds.delete(reservedKey);
          }
          state.threadKeysByRunId.delete(reservedRunId);
        }
      }

      try {
        await this.#ensureThreadControlSubscription(state, resolvedPubSub, reservedKey).ready;
      } catch (error) {
        this.releaseThreadRunReservation(reservedRunId, resolvedPubSub);
        throw error;
      }

      const hold = picked instanceof Promise ? await picked : picked;
      const { signalsStore } = hold;
      const queueInStorage = async (store: ThreadSignalsStore) => {
        const [holderRunId, hasWaiting] = await Promise.all([hold.runAhead(), this.#hasStoredTurns(store)]);
        // On a free thread, the messages that wait already come first.
        if (holderRunId || hasWaiting) {
          this.#dropReservation(state, reservedKey, reservedRunId);
          keptFromRunId = holderRunId;
          startsNoRun = !holderRunId;
          if (holderRunId && target.runId && target.runId !== holderRunId) return { action: 'discard' as const };

          const { streamOptions } = target.ifIdle ?? {};
          const { queueOwnerId } = target as QueueAgentSignalOptions<OUTPUT>;
          const queued = { agent, signal, runId: reservedRunId, resourceId, threadId, queueOwnerId, mayBeRetry };
          const pending: PendingIdleSignal<any> = { ...queued, streamOptions: streamOptions as any };
          const behindRunId = holderRunId ?? reservedRunId;
          const answeredBy = await this.#storeQueuedTurn(state, pubsub, reservedKey, hold, store, pending, behindRunId);
          return { action: 'deliver' as const, runId: answeredBy };
        }

        if (!mayBeRetry) return undefined;
        // The sender retries. Their id stands for the run it started, also when that run failed.
        const before = await this.#queuedBefore(store, signal);
        if (!before?.queuedRunId) return undefined;
        // Unless it neither ended nor parked: a crashed run still has the thread in storage. This one takes over.
        const isCutOff =
          (await store.store.getSignalRun({ threadId })) === before.queuedRunId && !(await hold.activeRun());
        if (isCutOff) return undefined;
        this.#dropReservation(state, reservedKey, reservedRunId);
        startsNoRun = true;
        return { action: 'deliver' as const, runId: before.queuedRunId };
      };
      if (waitForIdle && signalsStore) {
        try {
          const queued = await queueInStorage(signalsStore);
          if (queued) return queued;
        } catch (error) {
          this.#dropReservation(state, reservedKey, reservedRunId);
          startsNoRun = true;
          throw error;
        }
      }

      // Queued input that got here starts its own run. When another run takes the thread first, that run waits for it.
      const asking = waitForIdle && signalsStore ? undefined : hold.sendToHolder(message);
      let answer = asking && (await asking);
      const blockedBy = answer?.accepted.action === 'blocked' && state.threadRunsById.get(answer.holderRunId);
      if (blockedBy && blockedBy.threadRelease && !this.#isThreadBlockingRun(state, blockedBy)) {
        await this.#untilThreadReleased(blockedBy);
        answer = await hold.sendToHolder(message);
      }
      if (answer) {
        this.#dropReservation(state, reservedKey, reservedRunId);

        const { action } = answer.accepted;
        if (action === 'discard' || action === 'persist') keptFromRunId = answer.holderRunId;
        return answer.accepted;
      }

      // Fail-open on pubsub errors: if the lease backend is unreachable we treat the
      // call as "acquired" so the caller still gets a response. The tradeoff is that
      // if multiple processes hit the same pubsub failure simultaneously they can each
      // start a stream for the same thread (the bug this lease is supposed to prevent),
      // but failing closed would silently drop user messages on any Redis blip which
      // is the worse failure mode. Lease TTL + renewal still bound the duplicate
      // window to a single run, and the next clean acquireLease re-serializes callers.
      // Without a lease, the run takes the thread when it enters it.
      let lease: { acquired: boolean; owner?: string } = { acquired: true };
      if (hold.usesLease) {
        const releasing = this.#pendingLeaseRelease(leaseProvider, reservedKey);
        if (releasing) await releasing;
        lease = await this.#waitForRetakeOwner(
          leaseProvider,
          reservedKey,
          await leaseProvider
            .acquireLease(reservedKey, threadLeaseOwner(reservedRunId), AGENT_THREAD_LEASE_TTL_MS)
            .catch(() => ({ acquired: true as boolean, owner: reservedRunId as string | undefined })),
        );
      }
      // A run that ended here can hold the lease until its worker settles it. The message is for the next turn, so
      // take the lease over from the ended run's exact owner and start that turn, rather than acknowledge delivery to
      // a run that has ended (COR-1676). The worker's later owner-conditional release then frees nothing. A newer
      // generation of the run holding the lease took the run over, and keeps it.
      const endedOwner = state.storedSignals.endedRun(reservedKey)?.leaseOwner;
      if (!lease.acquired && lease.owner && lease.owner === endedOwner) {
        const taken = await leaseProvider
          .transferLease(reservedKey, lease.owner, threadLeaseOwner(reservedRunId), AGENT_THREAD_LEASE_TTL_MS)
          .catch(() => false);
        // The worker may have released the lease since the first attempt; then the lease is free to take.
        lease = taken
          ? { acquired: true, owner: reservedRunId }
          : await leaseProvider
              .acquireLease(reservedKey, threadLeaseOwner(reservedRunId), AGENT_THREAD_LEASE_TTL_MS)
              .catch(() => ({ acquired: true as boolean, owner: reservedRunId as string | undefined }));
      }

      if (!lease.acquired) {
        // Lost the wake race to another process. Roll back our optimistic local reservation
        // so we don't trip our own activeThreadRunIds check on a follow-up.
        if (state.activeThreadRunIds.get(reservedKey) === reservedRunId) {
          state.activeThreadRunIds.delete(reservedKey);
          // Only discard the queue while this reservation still owns the slot —
          // a newer reservation's queued input must survive, and this attempt's
          // own senders discard their copies per signal when it settles.
          state.signalQueues.discardPreRunQueue(reservedKey);
        }
        state.threadKeysByRunId.delete(reservedRunId);
        // Senders that joined this reservation answer from its outcome; no run registers to remove their waiters.
        state.storedSignals.settlePreRunWaiters(reservedRunId);

        // No holder to forward to, and no run started: the message was not taken.
        if (!lease.owner)
          return { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: reservedRunId };
        const winnerRunId = threadLeaseRunId(lease.owner);
        if (isRetakeLeaseOwner(lease.owner)) {
          return {
            action: 'blocked' as const,
            reason: 'thread-blocked' as const,
            runId: winnerRunId!,
          };
        }
        if (winnerRunId && this.#isSweptLeaseOwner(state, winnerRunId)) {
          // The lease still belongs to a suspended run the TTL sweep evicted. Nothing
          // consumes a signal forwarded to it, so report the thread blocked rather
          // than acknowledge a delivery that never happens.
          return { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: winnerRunId };
        }

        // A signal pinned to a run is never delivered into a different run.
        // A legacy retake token still names the run it hands over to.
        if (
          winnerRunId &&
          target.runId &&
          winnerRunId !== target.runId &&
          forwardedSignalRunId(lease.owner) !== target.runId
        ) {
          keptFromRunId = winnerRunId;
          return { action: 'discard' as const };
        }
        // The winner's scopes are unknown here, so a signal naming scopes waits for it.
        if (winnerRunId && messageScopes !== undefined) {
          return { action: 'blocked' as const, reason: 'scope-mismatch' as const, runId: winnerRunId };
        }
        // Forward the user signal to the winning runId so the message is not dropped.
        // Await the publish so that callers using `accepted` resolution as their
        // "safe to exit" boundary (e.g. a serverless Lambda holding the request open
        // via waitUntil) don't tear down before the enqueue lands on the broker.
        // A pin matched only through a legacy retake token is addressed to the pinned run, so a receiver
        // whose literal run ID merely looks like that token never takes it. A pinned ID that itself holds the
        // marker keeps the owner token: a receiver would strip the marker from it and resolve a different run.
        const forwardRunId =
          target.runId && winnerRunId && !target.runId.includes(LEGACY_RETAKE_LEASE_MARKER)
            ? target.runId
            : winnerRunId;
        const forwarded =
          !forwardRunId ||
          (await this.#forwardToOwner(
            state,
            pubsub,
            reservedKey,
            agent,
            forwardRunId,
            signal,
            waitForIdle,
            target.ifIdle?.streamOptions,
          ));
        if (!forwarded) {
          return { action: 'blocked' as const, reason: 'thread-blocked' as const, runId: winnerRunId };
        }
        return { action: 'deliver' as const, runId: winnerRunId ?? reservedRunId };
      }

      // We own the lease. Start the renewal timer so it survives runs
      // that outlive the TTL, then kick off the stream.
      if (hold.usesLease) {
        this.#startLeaseRenewal(resolvedPubSub, reservedKey, reservedRunId, threadLeaseOwner(reservedRunId));
      }
      try {
        const output = toModelOutput<OUTPUT>(
          await agent.stream(waitForIdle ? withQueuedRunId(signal, reservedRunId) : signal, {
            // The woken run stays open until its background tasks finish, unless the app sets
            // `backgroundTasks.wokenRunsEndAfterTurn`; its deferred tasks then report back through
            // a `background-task` signal. The signal's own `untilIdle` wins either way.
            // TODO(v2): make ending after the turn the default and remove `wokenRunsEndAfterTurn`.
            untilIdle: !agent.getMastraInstance?.()?.backgroundTaskManager?.config.wokenRunsEndAfterTurn,
            ...(target.ifIdle?.streamOptions as any),
            runId: reservedRunId,
            memory: withThreadMemory(target.ifIdle?.streamOptions?.memory, resourceId, threadId),
          }),
        );
        return { action: 'wake' as const, runId: reservedRunId, output };
      } catch (error) {
        state.threadKeysByRunId.delete(reservedRunId);
        this.#cleanupPreparedRun(state, reservedRunId);
        if (state.activeThreadRunIds.get(reservedKey) === reservedRunId) {
          state.activeThreadRunIds.delete(reservedKey);
        }
        hold.giveBack(reservedRunId);
        const answered = error instanceof SignalAlreadyAnsweredError ? error : undefined;
        if (!answered) {
          void this.#publishTerminal(
            pubsub,
            reservedKey,
            {
              type: 'run-failed',
              runId: reservedRunId,
              error: getErrorFromUnknown(error).message,
            },
            agent,
          );
        }
        this.#trimRunLater(pubsub, reservedKey, reservedRunId);
        void this.#startNextQueued(state, pubsub, reservedKey);
        if (answered) return { action: 'deliver' as const, runId: answered.answeredBy };
        throw error;
      }
    })();
    this.#trackRunPreparation(
      state,
      reservedRunId,
      accepted.then(first =>
        first.action === 'wake' || first.action === 'deliver'
          ? { action: 'deliver', runId: first.runId }
          : { action: 'blocked', runId: 'runId' in first && first.runId ? first.runId : reservedRunId },
      ),
    );
    if (sharePendingAdmission) {
      const released = { action: 'released' as const, runId: reservedRunId };
      this.#trackPendingThreadAdmission(
        state,
        reservedKey,
        reservedRunId,
        agent.id,
        accepted.then(
          admission => {
            if (admission.action === 'wake') return { action: 'local' as const, runId: admission.runId };
            if (startsNoRun) return released;
            // A queued signal is told its own run id, while signals that joined this reservation go to the run ahead.
            if (admission.action === 'deliver') {
              return { action: 'remote' as const, runId: keptFromRunId ?? admission.runId };
            }
            // This signal's scopes kept it from the run that won the lease; signals queued
            // behind this reservation still go to that run.
            if (admission.action === 'blocked' && admission.reason === 'scope-mismatch') {
              return { action: 'remote' as const, runId: admission.runId };
            }
            if (admission.action === 'blocked') return { action: 'blocked' as const, runId: admission.runId };
            if (keptFromRunId) return { action: 'remote' as const, runId: keptFromRunId };
            throw new Error(`Unexpected ${admission.action} result while reserving ${describeThreadKey(reservedKey)}`);
          },
          error => {
            // This sender's own failure is not one for the signals that joined the reservation.
            if (startsNoRun) return released;
            throw error;
          },
        ),
      );
    }
    void accepted.then(
      () => state.reservedRunScopes.delete(reservedRunId),
      () => state.reservedRunScopes.delete(reservedRunId),
    );
    if (mayUseStorage) {
      // A shutdown that starts now waits for the wake, then drains the run it registered. (#31622)
      const release = agent.getMastraInstance?.()?.__trackEventedRun(accepted) ?? (() => {});
      void accepted.then(release, release);
    }
    // Attach a detached no-op catch so that if stream setup throws (a misconfigured
    // agent: no/unsupported model, FGA denial) and the caller never awaits
    // `result.accepted`, the rejection does not surface as an unhandled rejection.
    // Callers that opt in to `accepted` still see the rejection via their own
    // await/catch — `accepted` itself remains rejectable; only this detached branch is
    // swallowed.
    void accepted.finally(() => this.#releaseUnusedThreadControlSubscription(state, reservedKey)).catch(() => {});

    if (mayUseStorage && message.ifActive === 'persist' && !signal.transient) {
      const persisted = this.#persistIfAnswered(accepted, { signal: message.signal, resourceId, threadId, memory });
      return { signal, accepted, persisted };
    }
    return {
      signal,
      accepted,
    };
  }
}

export const agentThreadStreamRuntime = new AgentThreadStreamRuntime();
