import { currentDeliveryOwnership } from '../../events/delivery-ownership';
import type { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import { createRunScope, createRunScopeKey } from '../../mastra/run-scope';
import { RequestContext } from '../../request-context';
import type { Agent } from '../agent';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../streams/constants';
import type { AgentStreamProducer, AgentStreamPublisher } from '../streams/publisher';
import {
  durableReplayOwnerKey,
  durableReplayProducerKey,
  readAgentRunRecord,
  writeDurableReplayProducer,
} from '../streams/run-records';
import type { AgentStreamEvent } from '../streams/types';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import {
  assertExecutionGenerationCurrent,
  assertExecutionNotSuperseded,
  DurableExecutionFenceError,
  EXECUTION_SUPERSEDED_ERROR_ID,
  EXECUTION_UNVERIFIED_ERROR_ID,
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

type ResolvedExecutionPublisher = NonNullable<ReturnType<typeof resolveExecutionPublisher>>;

/** Each shared producer's recording wrapper, so every resolution of a run's producer returns the same handle. */
const recordingProducers = new WeakMap<AgentStreamProducer, AgentStreamProducer>();

/**
 * Before a worker's first frame of a run lands in its cache, record who may replay it there. With per-process caches
 * the starting process's owner record never reaches this cache, and storage v2 deletes the workflow rows a reader
 * could fall back to once the run finishes, so without it the frames this process holds cannot be replayed (COR-1732).
 */
function recordingProducer(
  attached: AgentStreamProducer,
  context: ResolvedExecutionPublisher,
  runId: string,
  agentId: string,
  logger: IMastraLogger | undefined,
): AgentStreamProducer {
  const existing = recordingProducers.get(attached);
  if (existing) return existing;
  // Only the run's owner identity may authorize replay. A claim without it (resume, recovery, unfenced runs) must
  // not leave a record that skips the resource and thread checks, so such workers write nothing.
  const owner = context.executionClaim.resourceId ? context.executionClaim : context.memoryInfo;
  if (!owner?.resourceId) {
    recordingProducers.set(attached, attached);
    return attached;
  }
  const cache = context.bus.getRunRecordCache(context.usesSharedRunLog);
  let recorded = false;
  const producer: AgentStreamProducer = {
    publishEvent: (event, transport, publishOptions, beforePublish) =>
      attached.publishEvent(event, transport, publishOptions, async () => {
        await beforePublish?.();
        if (recorded) return;
        // The thread part is already written, so a failed write must not hold back the event; the next frame retries.
        try {
          await writeDurableReplayProducer(cache, {
            agentId,
            runId,
            resourceId: owner.resourceId,
            threadId: owner.threadId,
          });
          recorded = true;
        } catch (error) {
          logger?.warn?.(`[AgentStream:${runId}] failed to record the replay owner`, { error });
        }
      }),
    detach: () => attached.detach(),
  };
  recordingProducers.set(attached, producer);
  return producer;
}

/** Worker output keeps its captured execution authority and cannot settle or clean up the run. */
export function getExecutionStreamProducer(options: ExecutionPublisherOptions): AgentStreamProducer | undefined {
  const context = resolveExecutionPublisher(options);
  if (!context) return;
  const { publisher, publisherId, runBus, requestContext, entry, createdPlaceholder } = context;
  const { runId, agentId, mastra } = options;
  const attached = publisher.attachEventProducer({
    publisherId,
    pubsub: runBus.pubsub,
    assertOwnership: () => assertExecutionNotSuperseded({ runId, agentId, mastra, requestContext }),
  });
  const producer = recordingProducer(attached, context, runId, agentId, mastra?.getLogger());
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
      replayKeys: [durableReplayProducerKey(agentId, runId)],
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
  for (const part of threadPartsOfEvent({ ...streamEvent, runId: write.runId })) {
    await agentThreadStreamRuntime.publishProducedPart(write.bus, stream, {
      runId: write.runId,
      streamId: stream.streamId,
      part,
      sourceId: `exec:${write.claim.executionId}`,
      generation: streamEvent.generation ?? write.claim.generation,
      producedAt: producedAtOfEvent(streamEvent),
    });
    if ((part as { type?: string } | null)?.type === 'tripwire' && write.state) {
      write.state.closed = true;
      return;
    }
  }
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
  /** Write the thread part of `event` unless the step's guard, or a fence of the bus it wraps, was lost. */
  const writeThread = (thread: ProducedThreadWrite, event: Omit<Event, 'id' | 'createdAt'>) =>
    isLost() ? Promise.resolve() : writeProducedThreadParts(thread, event);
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
            // A worker whose step delivery the broker gave to another consumer, for example after this process was
            // paused, publishes nothing more: the new consumer reruns the step under the same execution claim, so no
            // claim check tells the two apart (COR-1697).
            const delivery = currentDeliveryOwnership();
            const deliveryLost = () =>
              new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, {
                runId: options.runId,
                agentId: options.agentId,
                executionId:
                  options.claim?.executionId ??
                  getRunRegistryEntry(options.runId, options.mastra)?.executionFence?.claim.executionId ??
                  '',
              });
            const producer = getExecutionStreamProducer(options);
            if (producer) {
              try {
                // Keep each step's fence and cache policy without chaining publishers or splitting their queue.
                return await producer.publishEvent(
                  event,
                  transport,
                  publishOptions,
                  delivery || thread
                    ? async () => {
                        if (delivery && !(await delivery.verify())) throw deliveryLost();
                        if (thread) await writeThread(thread, event);
                      }
                    : undefined,
                );
              } catch (error) {
                // Like fencePubSub, a worker that lost ownership stops publishing without failing the run.
                if (isExecutionFenceError(error)) return;
                throw error;
              }
            }
            if (delivery && !(await delivery.verify())) return;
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
