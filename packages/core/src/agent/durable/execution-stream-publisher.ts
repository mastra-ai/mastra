import type { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import type { Mastra } from '../../mastra';
import { createRunScope, createRunScopeKey } from '../../mastra/run-scope';
import { RequestContext } from '../../request-context';
import { keepsRunLogsInProcess } from '../../workflows/evented/setup-warning';
import type { Agent } from '../agent';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../streams/constants';
import type { AgentStreamProducer, AgentStreamPublisher } from '../streams/publisher';
import { AGENT_RUN_RECORD_TTL_MS, durableReplayOwnerKey, readAgentRunRecord } from '../streams/run-records';
import type { AgentStreamEvent } from '../streams/types';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { DurableStepIds } from './constants';
import {
  assertExecutionGenerationCurrent,
  assertExecutionNotSuperseded,
  DurableExecutionFenceError,
  EXECUTION_SUPERSEDED_ERROR_ID,
  EXECUTION_UNVERIFIED_ERROR_ID,
  getExecutionClaim,
  isExecutionFenceError,
  producedThreadStream,
  setExecutionClaim,
} from './execution-fence';
import type { DurableExecutionClaim } from './execution-fence';
import { deleteRunRegistryEntry, getRunRegistryEntry, setRunRegistryEntry } from './run-registry';
import { getRunStreamPublisher } from './run-stream-publisher';
import { producedAtOfEvent, threadPartsOfEvent } from './stream-parts';
import type { RunRegistryEntry } from './types';

type StreamOwner = Pick<Agent, '__getStreamBus' | '__getRunOwner' | '__usesSharedRunLog' | 'getPubSub'>;

const streamOwnerKey = createRunScopeKey<StreamOwner>('execution-stream-owner');
// Proxies must forward this transport while retaining their fences, without re-entering a publisher's queue.
export const executionTransport = Symbol('execution-stream-publisher-transport');
/**
 * A fenced or producer-wrapped bus answers this with whether its execution or step lost the run, combined with what
 * the bus it wraps answers. A producer that rewraps such a bus reads it, so its thread writes stop with the fence
 * however many times the bus is wrapped.
 */
export const executionLost = Symbol('execution-stream-publisher-lost');

/** The lost check `pubsub` carries, if it is a fenced or producer-wrapped bus. */
export function lostCheckOf(pubsub: PubSub): (() => boolean) | undefined {
  return Reflect.get(pubsub, executionLost) as (() => boolean) | undefined;
}

interface ExecutionPublisherOptions {
  runId: string;
  agentId: string;
  mastra?: Mastra;
  agent?: StreamOwner;
  claim?: DurableExecutionClaim;
  entry?: RunRegistryEntry;
}

function resolveExecutionPublisher({
  runId,
  mastra,
  agentId,
  agent,
  claim,
  entry = getRunRegistryEntry(runId, mastra),
}: ExecutionPublisherOptions) {
  // Workers can attach with a claim before a local reader registers the run.
  if (!entry && !claim) return;
  let createdPlaceholder = false;
  if (!entry) {
    entry = { isPlaceholder: true } as RunRegistryEntry;
    setRunRegistryEntry(runId, entry, mastra);
    createdPlaceholder = true;
  }

  // Keep the captured wrapper ahead of registry lookups: the same agent ID can use another bus.
  const scope = (entry.runScope ??= createRunScope());
  if (agent) scope.set(streamOwnerKey, agent);
  const owner = agent ?? scope.get(streamOwnerKey) ?? mastra?.getAgentById(agentId) ?? entry.agent;
  const bus = owner?.__getStreamBus();
  if (!owner || !bus) return;

  const usesSharedRunLog = owner.__usesSharedRunLog();
  const runBus = bus.forRun(usesSharedRunLog);
  const executionClaim = claim ?? entry.executionFence?.claim;
  if (!executionClaim) return;

  const requestContext = new RequestContext();
  setExecutionClaim(requestContext, runId, executionClaim);
  const publisherId = executionClaim.executionId;
  const memoryInfo = owner.__getRunOwner(runId);

  const publisher = getRunStreamPublisher(runId, entry, mastra);
  return {
    publisher,
    publisherId,
    runBus,
    bus,
    usesSharedRunLog,
    executionClaim,
    requestContext,
    memoryInfo,
    entry,
    createdPlaceholder,
  };
}

/** Worker output keeps its captured execution authority and cannot settle or clean up the run. */
export function getExecutionStreamProducer(options: ExecutionPublisherOptions): AgentStreamProducer | undefined {
  const context = resolveExecutionPublisher(options);
  if (!context) return;
  const { publisher, publisherId, runBus, requestContext, entry, createdPlaceholder } = context;
  const { runId, agentId, mastra } = options;
  const producer = publisher.attachEventProducer({
    publisherId,
    pubsub: runBus.pubsub,
    assertOwnership: () => assertExecutionNotSuperseded({ runId, agentId, mastra, requestContext }),
  });
  if (!createdPlaceholder) return producer;
  return {
    async publishEvent(event, transport, publishOptions, beforePublish) {
      try {
        return await producer.publishEvent(event, transport, publishOptions, beforePublish);
      } catch (error) {
        // This resolution registered a placeholder entry so the claim's
        // publisher had somewhere to live. A publish refused for lost
        // ownership proves the claim is superseded: retract the placeholder,
        // or a late publish after run cleanup re-registers the run.
        //
        // Identity alone is not enough to retract. A sibling execution adopts
        // a placeholder by filling it in *in place* (see resolve-runtime's
        // `Object.assign(globalEntry, rebuilt)`), so the registry can still
        // hold this very object while it now carries another execution's live
        // tools, model and cleanup. Only an entry that is still an unadopted
        // placeholder is ours to delete; anything else is bounded by the
        // registry's own sliding TTL and entry cap.
        const current = getRunRegistryEntry(runId, mastra);
        if (isExecutionFenceError(error) && current === entry && entry.isPlaceholder === true) {
          deleteRunRegistryEntry(runId, mastra);
        }
        throw error;
      }
    },
    detach: () => producer.detach(),
  };
}

/** Owning readers settle and clean up using the authority of their captured execution. */
export function getExecutionStreamOwner(options: ExecutionPublisherOptions): AgentStreamPublisher | undefined {
  const context = resolveExecutionPublisher(options);
  if (!context) return;
  const { publisher, publisherId, runBus, bus, usesSharedRunLog, executionClaim, requestContext, memoryInfo, entry } =
    context;
  const { runId, agentId, mastra } = options;
  const fence = entry.executionFence;
  return publisher.attachOwner({
    pubsub: runBus.pubsub,
    publisherId,
    cleanupTimeoutMs: bus.cleanupTimeoutMs,
    logger: mastra?.getLogger(),
    abortSignal: entry.abortSignal,
    // ensureRemoteAbortListener owns the single execution-scoped listener on this worker.
    listenForAbort: false,
    assertOwnership: async () => {
      if (fence?.executionId === publisherId) {
        fence.throwIfLost();
        if (fence.settlement !== undefined && fence.settlement !== 'owned') {
          throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, {
            runId,
            agentId,
            executionId: publisherId,
          });
        }
      }
      // Check generation without poisoning a fence releasing its own lease.
      await assertExecutionGenerationCurrent({ runId, agentId, mastra, claim: executionClaim });
    },
    assertRecordOwnership: async () => {
      if (fence?.executionId !== publisherId || fence.settlement !== 'owned') return;
      let current;
      try {
        current = await readAgentRunRecord(
          bus.getRunRecordCache(usesSharedRunLog),
          agentId,
          runId,
          durableReplayOwnerKey(agentId, runId),
        );
      } catch {
        throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, {
          runId,
          agentId,
          executionId: publisherId,
        });
      }
      // Releasing a successor's lease does not give an older reader its record back.
      if (current?.publisherId && current.publisherId !== publisherId) {
        throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, {
          runId,
          agentId,
          executionId: publisherId,
        });
      }
    },
    assertCleanupOwnership: async () => {
      // Owned deadline settlement revokes execution writes but keeps the run's topics.
      if (fence?.executionId === publisherId && fence.ownsRunTopics()) return;
      await assertExecutionNotSuperseded({ runId, agentId, mastra, requestContext });
    },
    record: {
      cache: bus.getRunRecordCache(usesSharedRunLog),
      key: durableReplayOwnerKey(agentId, runId),
      agentId,
      resourceId: executionClaim.resourceId ?? memoryInfo?.resourceId,
      threadId: executionClaim.threadId ?? memoryInfo?.threadId,
    },
  });
}

/**
 * Whether the thread of a produced stream takes no more parts from this writer: set once a `tripwire` part went out,
 * since a reader stops at the first `tripwire` chunk and shows nothing of that stream after it. Seeded from the run's
 * iteration state, which carries the fact to steps that run in other processes.
 */
export type ProducedThreadState = { closed: boolean };

/** What a producer needs to write a produced stream's parts to its thread. */
export interface ProducedThreadWrite {
  runId: string;
  claim: DurableExecutionClaim;
  /** The owner agent's bus, which carries the thread topic; the step's bus may be a run-log cache over another. */
  bus: PubSub;
  state?: ProducedThreadState;
}

/**
 * The thread write of a run-stream event, for a claim whose stream is produced: `undefined` for a relayed stream.
 * Resolved per publish from the claim the publish carries, never from the fence's claim, which has no thread stream.
 */
export function producedThreadWrite(options: {
  runId: string;
  agentId: string;
  mastra?: Mastra;
  agent?: StreamOwner;
  claim?: DurableExecutionClaim;
  state?: ProducedThreadState;
}): ProducedThreadWrite | undefined {
  const { runId, agentId, mastra, claim } = options;
  if (!claim || !producedThreadStream(claim)) return undefined;
  const scope = getRunRegistryEntry(runId, mastra)?.runScope;
  const owner = options.agent ?? scope?.get(streamOwnerKey) ?? mastra?.getAgentById(agentId);
  const bus = owner?.getPubSub() ?? mastra?.pubsub;
  if (!bus) return undefined;
  return { runId, claim, bus, state: options.state };
}

/**
 * Write the thread parts of `event` to its produced stream, before the event itself is published. A rejection
 * leaves the event unpublished, so readers of the run stream and followers of the thread miss the same chunk, and the
 * emit site handles it as it handles a failed run-stream publish.
 */
export async function writeProducedThreadParts(
  write: ProducedThreadWrite,
  event: Omit<Event, 'id' | 'createdAt'>,
  /** The event's index in the run's log, for a held part written after the save; see `heldPartKey`. */
  heldLogIndex?: number,
): Promise<void> {
  const stream = producedThreadStream(write.claim);
  if (!stream) return;
  const streamEvent = event as unknown as AgentStreamEvent;
  // The step that parks the run tells followers, where the starting process's relay used to once its reader got here.
  // It is the stream's state, not a part, so it goes out after a tripwire too.
  if (streamEvent.type === AgentStreamEventTypes.SUSPENDED) {
    await agentThreadStreamRuntime.publishProducedRunSuspended(write.bus, stream, {
      runId: write.runId,
      streamId: stream.streamId,
    });
    return;
  }
  if (write.state?.closed) return;
  // A chunk its producer could not finish (a background completion published after the run parked or ended, or for
  // another run) is one the plain engine drops: it never reaches the thread.
  if (streamEvent.notForThread) return;
  let ordinal = 0;
  for (const part of threadPartsOfEvent({ ...streamEvent, runId: write.runId })) {
    const heldPartKey = heldLogIndex === undefined ? undefined : `${heldLogIndex}:${ordinal++}`;
    await agentThreadStreamRuntime.publishProducedPart(write.bus, stream, {
      runId: write.runId,
      streamId: stream.streamId,
      part,
      sourceId: `exec:${write.claim.executionId}`,
      generation: streamEvent.generation ?? write.claim.generation,
      producedAt: producedAtOfEvent(streamEvent),
      ...(heldPartKey === undefined ? {} : { heldPartKey }),
    });
    if ((part as { type?: string } | null)?.type === 'tripwire' && write.state) {
      write.state.closed = true;
      return;
    }
  }
}

/**
 * Whether the thread parts of a suspension can wait for its save (COR-1627). They are released by the worker that saves
 * the suspension, which reads them back from the run's log, so that log must be shared. With a process-local cache
 * that worker may not hold them, and the parts go out as the step publishes them, as before.
 */
function holdsThreadPartsUntilPersisted(mastra: Mastra | undefined): boolean {
  return !!mastra?.serverCache && !keepsRunLogsInProcess(mastra.pubsub, mastra.serverCache);
}

/** The run-log index the run's last thread release reached, so the next one reads only what came after. */
const releasedThreadPartsKey = (runId: string) => `agent.stream.suspension-released.${runId}`;

/**
 * The events of `runId`'s log a suspension held back from its thread and no release wrote yet: those marked
 * `awaitsPersist` after the last release and the last `suspension-persisted` marker, of the claim's generation.
 */
async function unreleasedHeldEvents(
  pubsub: PubSub,
  cache: NonNullable<Mastra['serverCache']>,
  runId: string,
  claim: DurableExecutionClaim,
): Promise<{ held: AgentStreamEvent[]; readTo?: number }> {
  const released = await cache.get(releasedThreadPartsKey(runId));
  const from = typeof released === 'number' ? released : 0;
  const history = (await pubsub.getHistory(AGENT_STREAM_TOPIC(runId), from)) as unknown as AgentStreamEvent[];
  let start = 0;
  let readTo: number | undefined;
  history.forEach((event, index) => {
    if (event.type === AgentStreamEventTypes.SUSPENSION_PERSISTED) start = index + 1;
    if (typeof event.index === 'number') readTo = Math.max(readTo ?? 0, event.index + 1);
  });
  const held = history
    .slice(start)
    .filter(
      event =>
        event.awaitsPersist &&
        (claim.generation === undefined || event.generation === undefined || event.generation === claim.generation),
    );
  return { held, readTo };
}

/**
 * Write the thread parts a native evented step held back while its suspension was unsaved. Called by the worker that
 * saved the suspension, before it publishes the `suspension-persisted` marker, so followers of the thread see a prompt
 * only once it can be answered; and by the step's own worker if no release came (see {@link releaseIfNoOneDid}).
 *
 * Each part carries its place in the log, so a release that runs again (a redelivered save, or both workers) is shown
 * once. The log index read is recorded, so the next suspension reads only the log after it.
 */
export async function releaseHeldThreadParts(options: {
  runId: string;
  pubsub: PubSub;
  requestContext?: Parameters<typeof getExecutionClaim>[0];
  claim?: DurableExecutionClaim;
  mastra?: Mastra;
}): Promise<void> {
  const { runId, pubsub, mastra } = options;
  if (!holdsThreadPartsUntilPersisted(mastra)) return;
  const cache = mastra!.serverCache!;
  const claim = options.claim ?? getExecutionClaim(options.requestContext, runId);
  if (!claim?.agentId) return;
  const write = producedThreadWrite({ runId, agentId: claim.agentId, mastra, claim });
  if (!write) return;
  const { held, readTo } = await unreleasedHeldEvents(pubsub, cache, runId, claim);
  for (const event of held) {
    await writeProducedThreadParts(write, event as unknown as Omit<Event, 'id' | 'createdAt'>, event.index);
  }
  if (readTo !== undefined) await cache.set(releasedThreadPartsKey(runId), readTo, AGENT_RUN_RECORD_TTL_MS);
}

/** How long a step that held back thread parts waits before checking that a release wrote them. */
export const HELD_THREAD_PARTS_CHECK_MS = 5_000;
const HELD_THREAD_PARTS_CHECK_MAX_MS = 30_000;
const HELD_THREAD_PARTS_GIVE_UP_MS = 5 * 60_000;

/**
 * Release a suspension's thread parts from the worker whose step held them back, in case the worker that saved the
 * suspension did not: it predates the release (a rolling deploy), or crashed in between. Waits, then writes whatever
 * is still unreleased once storage has the run parked; stops when nothing is left, the run went on, or after a while.
 */
function releaseIfNoOneDid(options: { runId: string; pubsub: PubSub; claim: DurableExecutionClaim; mastra: Mastra }) {
  const { runId, pubsub, claim, mastra } = options;
  const cache = mastra.serverCache!;
  const giveUpAt = Date.now() + HELD_THREAD_PARTS_GIVE_UP_MS;
  const check = (delayMs: number) => {
    const timer = setTimeout(async () => {
      try {
        if ((await unreleasedHeldEvents(pubsub, cache, runId, claim)).held.length === 0) return;
        const store = await mastra.getStorage()?.getStore('workflows');
        const status = await store?.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
        if (status === 'suspended') return await releaseHeldThreadParts({ runId, pubsub, claim, mastra });
        // Still being saved, or saving failed and the run's end tells followers.
        if (status && status !== 'running' && status !== 'pending') return;
      } catch (error) {
        mastra.getLogger?.()?.warn?.(`Couldn't check the held thread parts of run ${runId}`, { error });
      }
      if (Date.now() < giveUpAt) check(Math.min(delayMs * 2, HELD_THREAD_PARTS_CHECK_MAX_MS));
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };
  check(HELD_THREAD_PARTS_CHECK_MS);
}

type HeldInProcess = {
  parts: Array<{ thread: ProducedThreadWrite; event: Omit<Event, 'id' | 'createdAt'> }>;
  /** Write or drop the held parts, then stop watching. Settles once. */
  settle: (write: boolean) => Promise<void>;
};
/** Thread parts held in the process that produced them, per run; see {@link holdInProcess}. */
const heldInProcess = new Map<string, HeldInProcess>();

/**
 * Hold a suspension's thread part in this process until the run's `suspension-persisted` marker reaches it, where the
 * worker that saves the suspension cannot read the run's log to release it: the server cache keeps run logs in one
 * process while the bus reaches others, or there is none. Written on the marker, or once storage has the run parked if
 * none comes; dropped if the run ends unsaved. A process that exits first loses them, as it loses its run logs.
 */
function holdInProcess(options: {
  runId: string;
  thread: ProducedThreadWrite;
  event: Omit<Event, 'id' | 'createdAt'>;
  mastra?: Mastra;
}): void {
  const { runId, thread, mastra } = options;
  // The owner's bus, which the run's marker crosses processes on (a produced run shares it with Mastra's).
  const transport = thread.bus;
  const existing = heldInProcess.get(runId);
  if (existing) {
    existing.parts.push({ thread, event: options.event });
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled: Promise<void> | undefined;
  const generation = thread.claim.generation;
  const watch = (event: Event) => {
    const { type, generation: eventGeneration } = event as unknown as AgentStreamEvent;
    if (type === AgentStreamEventTypes.SUSPENSION_PERSISTED) {
      if (generation !== undefined && eventGeneration !== undefined && eventGeneration < generation) return;
      void held.settle(true);
    } else if (
      type === AgentStreamEventTypes.ERROR ||
      type === AgentStreamEventTypes.FINISH ||
      type === AgentStreamEventTypes.ABORT
    ) {
      void held.settle(false);
    }
  };
  const held: HeldInProcess = {
    parts: [{ thread, event: options.event }],
    settle: write =>
      (settled ??= (async () => {
        if (timer) clearTimeout(timer);
        heldInProcess.delete(runId);
        await transport.unsubscribe(AGENT_STREAM_TOPIC(runId), watch).catch(() => {});
        if (!write) return;
        for (const part of held.parts) {
          await writeProducedThreadParts(part.thread, part.event).catch(error =>
            mastra?.getLogger?.()?.warn?.(`Couldn't write a held thread part of run ${runId}`, { error }),
          );
        }
      })()),
  };
  heldInProcess.set(runId, held);
  void transport.subscribe(AGENT_STREAM_TOPIC(runId), watch).catch(() => {});
  const giveUpAt = Date.now() + HELD_THREAD_PARTS_GIVE_UP_MS;
  const check = (delayMs: number) => {
    timer = setTimeout(async () => {
      try {
        const store = await mastra?.getStorage()?.getStore('workflows');
        const status = await store?.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
        if (status === 'suspended') return void held.settle(true);
        if (status && status !== 'running' && status !== 'pending') return void held.settle(false);
      } catch (error) {
        mastra?.getLogger?.()?.warn?.(`Couldn't check the held thread parts of run ${runId}`, { error });
      }
      if (Date.now() < giveUpAt) check(Math.min(delayMs * 2, HELD_THREAD_PARTS_CHECK_MAX_MS));
      else void held.settle(false);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };
  check(HELD_THREAD_PARTS_CHECK_MS);
}

/**
 * How long a terminal thread write outside the producer queue may take before its caller goes on. Settle has the
 * snapshot delete and the claim and lease releases after it, and the agent its own run-stream terminal, which its
 * caller's stream waits for.
 */
export const PRODUCED_THREAD_WRITE_TIMEOUT_MS = 5_000;

/**
 * Run a thread write of a terminal outside the producer queue, waiting at most
 * {@link PRODUCED_THREAD_WRITE_TIMEOUT_MS}. A failed or late write only logs: what follows it (a run-stream terminal
 * the caller's own stream waits for, a lease release) must happen either way, and followers that miss the write still
 * have their lease check.
 */
export async function boundedThreadWrite(
  write: () => Promise<void>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  const writing = write();
  writing.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`A thread write took over ${PRODUCED_THREAD_WRITE_TIMEOUT_MS}ms`)),
      PRODUCED_THREAD_WRITE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([writing, timedOut]);
  } catch (error) {
    onFailure(error);
  } finally {
    clearTimeout(timer);
  }
}

/** Route this run's stream events through its execution-bound producer; other topics pass through unchanged. */
export function withExecutionStreamProducer(
  pubsub: PubSub,
  options: {
    runId: string;
    agentId: string;
    mastra?: Mastra;
    claim?: DurableExecutionClaim;
    /** Shared by the publishes of one step, so a tripwire it writes closes the thread for its later parts. */
    threadState?: ProducedThreadState;
    /**
     * Whether the step's guard was lost. `pubsub` already drops the run-stream event then; the thread part, written on
     * the owner's own bus, is skipped with it, so a worker that lost its step puts nothing on either stream. Combined
     * with the check the wrapped bus carries (see {@link executionLost}), so a rewrap keeps every fence below it.
     */
    isLost?: () => boolean;
  },
): PubSub {
  const transport: PubSub = Reflect.get(pubsub, executionTransport) ?? pubsub;
  const threadState = options.threadState ?? { closed: false };
  const innerLost = lostCheckOf(pubsub);
  const isLost = () => options.isLost?.() === true || innerLost?.() === true;
  let checkingRelease = false;
  /** Write the thread part of `event` unless the step's guard, or a fence of the bus it wraps, was lost. */
  const writeThread = (thread: ProducedThreadWrite, event: Omit<Event, 'id' | 'createdAt'>) => {
    if (isLost()) return Promise.resolve();
    if ((event as { awaitsPersist?: boolean }).awaitsPersist) {
      if (!holdsThreadPartsUntilPersisted(options.mastra)) {
        holdInProcess({ runId: options.runId, thread, event, mastra: options.mastra });
        return Promise.resolve();
      }
      // Released by the worker that saves the suspension; see releaseHeldThreadParts.
      if (!checkingRelease) {
        checkingRelease = true;
        releaseIfNoOneDid({ runId: options.runId, pubsub, claim: thread.claim, mastra: options.mastra! });
      }
      return Promise.resolve();
    }
    return writeProducedThreadParts(thread, event);
  };
  return new Proxy(pubsub, {
    get(target, property) {
      if (property === executionTransport) return transport;
      if (property === executionLost) return isLost;
      if (property === 'publish') {
        return async (
          topic: string,
          event: Omit<Event, 'id' | 'createdAt'>,
          publishOptions?: { localOnly?: boolean },
        ) => {
          if (topic === AGENT_STREAM_TOPIC(options.runId)) {
            const thread = producedThreadWrite({ ...options, state: threadState });
            const producer = getExecutionStreamProducer(options);
            if (producer) {
              try {
                // Keep each step's fence and cache policy without chaining publishers or splitting their queue.
                return await producer.publishEvent(
                  event,
                  transport,
                  publishOptions,
                  thread && (() => writeThread(thread, event)),
                );
              } catch (error) {
                // Like fencePubSub, a worker that lost ownership stops publishing without failing the run.
                if (isExecutionFenceError(error)) return;
                throw error;
              }
            }
            // No producer to queue behind: the thread part still goes first. The event then goes on the transport,
            // which keeps the fences below; a wrapped producer would write the thread part again.
            if (thread) await writeThread(thread, event);
            return transport.publish(topic, event, publishOptions);
          }
          return target.publish(topic, event, publishOptions);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
