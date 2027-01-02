import { serializeError } from '../../events/codec/error';
import type { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import type { IMastraLogger } from '../../logger';
import { getChunkProducedAt, stampChunkProducedAt } from '../../stream/base/produced-at';
import { slimNestedAgentChunks } from '../../stream/strip-model-snapshots';
import type { ChunkType } from '../../stream/types';
import { createRunAbortController } from '../durable/run-abort';
import type { AgentSuspendedEventData } from '../durable/types';
import type { MessageList } from '../message-list';
import { whenRunStepsSettle } from '../run-lease-fence';
import { abortAckTopic, subscribeToAbortRequests } from './abort-transport';
import { scheduleStreamCleanup } from './bus';
import { AGENT_CONTROL_TOPIC, AGENT_STREAM_TOPIC } from './constants';
import { emitChunkEvent, emitErrorEvent, emitFinishEvent, emitStepStartEvent, emitSuspendedEvent } from './events';
import { diffResponseMessages } from './response-messages';
import type { ResponseMessagesCursor, ResponseMessagesDiff } from './response-messages';
import type { AgentRunRecordTarget } from './run-records';
import { deleteAgentRunRecord, readAgentRunRecord, writeAgentRunRecord } from './run-records';
import { toStreamFinish, toStreamStepFinish, toStreamStepStart } from './wire';

/**
 * Publishes a run's chunks on its stream topic as the loop produces them, so
 * readers other than the caller (`Agent.observe()`, a reconnecting client) can
 * follow the run. Publishing never blocks or fails the run: events are queued
 * in order and publish errors are logged.
 */
export interface AgentStreamPublisher {
  readonly runId: string;
  /**
   * Aborts when the caller's signal does, or when an abort request for this
   * run arrives on its control topic (from `observe().abort()` or
   * `abortRunStream()` in any process sharing the bus). Pass it to the loop.
   */
  readonly abortSignal: AbortSignal;
  /** Abort the run in this process. */
  abort(reason?: unknown): void;
  /**
   * Queue a chunk the loop emitted to its caller. `messageList` is the run's
   * message list, which a `step-finish` event takes the step's content from.
   */
  publish(chunk: ChunkType<any>, messageList?: MessageList): void;
  /** Publish an event whose durable payload and response-message diff are already shaped. */
  publishEvent(
    event: Omit<Event, 'id' | 'createdAt'>,
    transport?: PubSub,
    options?: Parameters<PubSub['publish']>[2],
  ): Promise<void>;
  /** Resolves once the abort subscription is installed; rejects if installation fails. */
  readonly ready: Promise<void>;
  /** Settle an accepted terminal in the owning reader without republishing it or scheduling cleanup. */
  settle(status: 'suspended' | 'finished'): Promise<void>;
  /** Clear this execution's shared stream state, using the same ownership check as automatic cleanup. */
  cleanup(): Promise<void>;
  /** Flush local publications and release local listeners without ending the shared run. */
  detach(): Promise<void>;
  /**
   * The loop closed its stream. Publishes the terminal event readers wait for
   * when the loop didn't end with `finish`: `suspended` when the run paused,
   * otherwise `error`.
   */
  close(): Promise<void>;
  /** The loop's stream errored. */
  fail(reason: unknown): Promise<void>;
  /**
   * Hold the run's `finish` event until `releaseFinish()`, so readers see the run end only
   * after its caller's output has finished (e.g. saved the answer to memory).
   */
  holdFinish(): void;
  /** Publish the held `finish` event, or `error` when the output failed to finish. */
  releaseFinish(error?: unknown): void;
}

export interface CreateAgentStreamPublisherOptions {
  pubsub: PubSub;
  runId: string;
  /** Grace period before a finished run's topic is cleared (0 = never). */
  cleanupTimeoutMs: number;
  logger?: IMastraLogger;
  /** The caller's own abort signal, folded into {@link AgentStreamPublisher.abortSignal}. */
  abortSignal?: AbortSignal;
  /** Called once when the run stops publishing (finished, failed, or suspended). */
  onEnd?: () => void;
  /**
   * Where to keep the run's shared ownership record (see `run-records.ts`).
   * It is written before the first event, marked `suspended` or `finished`
   * after the run's last event, and deleted with the topic.
   */
  record?: AgentRunRecordTarget;
  /** Durable workers share the current execution claim's identity, not a per-worker identity. */
  publisherId?: string;
  /** Verify the execution claim before publishing or changing shared stream state. */
  assertOwnership?: () => Promise<void>;
  /** Additional authority required for shared record mutations, not event publication. */
  assertRecordOwnership?: () => Promise<void>;
  /** Cleanup can retain topic authority after an owned deadline revokes execution writes. */
  assertCleanupOwnership?: () => Promise<void>;
  /** Forward a remote abort to the worker's execution controller. */
  onAbortRequested?: () => void;
  /** Disable when the execution already owns a shared abort listener. */
  listenForAbort?: boolean;
}

export interface AgentStreamProducer {
  /**
   * @param beforePublish - Runs in the event's queued task after the ownership check and before the event is
   *   published; when it rejects, the event is not published and the call rejects. A produced thread stream writes the
   *   event's thread part here, so it inherits the check and the per-claim order.
   */
  publishEvent(
    event: Omit<Event, 'id' | 'createdAt'>,
    transport?: PubSub,
    options?: Parameters<PubSub['publish']>[2],
    beforePublish?: () => Promise<void>,
  ): Promise<void>;
  /** Release this producer handle, not the run owner's handle or abort listener. */
  detach(): Promise<void>;
}

interface PublicationQueue {
  initialize(pending: Promise<void>): void;
  enqueue(task: () => Promise<void>, propagateError?: boolean): Promise<void>;
  publish(
    event: Omit<Event, 'id' | 'createdAt'>,
    transport: PubSub,
    assertOwnership?: () => Promise<void>,
    options?: Parameters<PubSub['publish']>[2],
    beforePublish?: () => Promise<void>,
  ): Promise<void>;
  flush(): Promise<void>;
}

export interface AgentStreamPublisherCoordinator {
  attachEventProducer(options: {
    publisherId: string;
    pubsub: PubSub;
    assertOwnership: () => Promise<void>;
  }): AgentStreamProducer;
  attachOwner(options: Omit<CreateAgentStreamPublisherOptions, 'runId'>): AgentStreamPublisher;
  listenForAbort(
    pubsub: PubSub,
    onAbortRequested: () => boolean | void,
    /** Hears the run's `signal-available` events while the listener is attached. */
    onSignalAvailable?: (signalId: string) => void,
  ): {
    ready: Promise<void>;
    detach(): Promise<void>;
  };
  detach(): Promise<void>;
}

/** One local publisher per run; execution-bound handles retain their own authority and release state. */
export function createAgentStreamPublisherCoordinator(
  runId: string,
  logger?: IMastraLogger,
): AgentStreamPublisherCoordinator {
  const producers = new Map<string, { producer: AgentStreamProducer; publications: PublicationQueue }>();
  const owners = new Map<string, AgentStreamPublisher>();
  const listeners = new Set<() => Promise<void>>();

  // Keep independent output and lifecycle lanes: abort dispatch never waits on either queue.
  const createPublicationQueue = (): PublicationQueue => {
    let pending = Promise.resolve();
    const enqueue = (task: () => Promise<void>, propagateError = false) => {
      const next = pending.then(task);
      pending = next.catch(error => {
        logger?.warn?.(`[AgentStream:${runId}] failed to publish stream event`, { error });
      });
      return propagateError ? next : pending;
    };
    return {
      initialize(initial) {
        pending = initial;
      },
      enqueue,
      publish(event, transport, assertOwnership, options, beforePublish) {
        return enqueue(async () => {
          await assertOwnership?.();
          // A produced stream's thread part goes first, so a run-stream reader cannot see the run end before its
          // followers have the last part, and under the same check: a superseded execution writes neither.
          await beforePublish?.();
          await transport.publish(AGENT_STREAM_TOPIC(runId), event, options);
        }, true);
      },
      flush: () => pending,
    };
  };

  const coordinator: AgentStreamPublisherCoordinator = {
    attachEventProducer({ publisherId, pubsub, assertOwnership }) {
      const existing = producers.get(publisherId);
      if (existing) return existing.producer;
      const publications = createPublicationQueue();
      let released = false;
      const producer: AgentStreamProducer = {
        async publishEvent(event, transport = pubsub, options, beforePublish) {
          if (!released) await publications.publish(event, transport, assertOwnership, options, beforePublish);
        },
        async detach() {
          released = true;
          await publications.flush();
        },
      };
      producers.set(publisherId, { producer, publications });
      return producer;
    },
    attachOwner(options) {
      const publisherId = options.publisherId ?? globalThis.crypto.randomUUID();
      const existing = owners.get(publisherId);
      if (existing) return existing;
      const handle = createOwnerHandle(
        { ...options, runId, publisherId },
        createPublicationQueue(),
        coordinator.listenForAbort,
        () => {
          if (!producers.size) return;
          // Stop this execution's producer, but only drain older or sibling handles.
          return Promise.allSettled([
            producers.get(publisherId)?.producer.detach(),
            ...Array.from(producers.values(), ({ publications }) => publications.flush()),
          ]).then(() => {});
        },
      );
      owners.set(publisherId, handle);
      return handle;
    },
    listenForAbort(pubsub, onAbortRequested, onSignalAvailable) {
      let released = false;
      let unsubscribe: (() => Promise<void>) | undefined;
      const ready = subscribeToAbortRequests(
        pubsub,
        runId,
        () => {
          if (released) return false;
          return onAbortRequested();
        },
        onSignalAvailable &&
          (signalId => {
            if (!released) onSignalAvailable(signalId);
          }),
      ).then(stop => {
        unsubscribe = stop;
      });
      let detached: Promise<void> | undefined;
      const detach = () => {
        released = true;
        return (detached ??= (async () => {
          await ready.catch(() => {});
          await unsubscribe?.().catch(() => {});
          unsubscribe = undefined;
          listeners.delete(detach);
        })());
      };
      listeners.add(detach);
      return { ready, detach };
    },
    async detach() {
      await Promise.all([
        ...Array.from(listeners, detach => detach()),
        ...Array.from(producers.values(), ({ producer }) => producer.detach()),
        ...Array.from(owners.values(), owner => owner.detach()),
      ]);
    },
  };
  return coordinator;
}

/** Plain agents hold the full handle; durable workers only receive the capabilities they need. */
export function createAgentStreamPublisher(options: CreateAgentStreamPublisherOptions): AgentStreamPublisher {
  return createAgentStreamPublisherCoordinator(options.runId, options.logger).attachOwner(options);
}

/**
 * Map the default loop's chunks onto the agent stream events DurableAgent
 * publishes, so one reader handles runs from either engine.
 *
 * - `step-start` → `step-start`, `step-finish` → `chunk`, and `finish` →
 *   `finish`, each reduced to what readers need (see `wire.ts`); readers
 *   rebuild the `abort` chunk from the finish reason, so the loop's own
 *   `abort` chunk is not published
 * - `tool-output` / `workflow-step-output` → `chunk`, with a delegated agent's
 *   nested chunks stripped of their prompts and steps
 * - `tool-call-approval` / `tool-call-suspended` → `chunk`, then `suspended`
 *   once the run's snapshot is persisted (when the loop closes)
 * - anything else → `chunk`, with errors serialized so they survive JSON transports
 */
function createOwnerHandle(
  {
    pubsub,
    runId,
    cleanupTimeoutMs,
    logger,
    abortSignal: callerSignal,
    onEnd,
    record,
    publisherId = globalThis.crypto.randomUUID(),
    assertOwnership,
    assertRecordOwnership,
    assertCleanupOwnership = assertOwnership,
    onAbortRequested,
    listenForAbort = true,
  }: CreateAgentStreamPublisherOptions,
  publications: PublicationQueue,
  listen: AgentStreamPublisherCoordinator['listenForAbort'],
  drainProducers: () => Promise<void> | undefined,
): AgentStreamPublisher {
  const { controller, detach } = createRunAbortController(callerSignal);
  const abort = (reason?: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason ?? new Error('Aborted'));
  };

  let ended = false;

  // Listen for abort requests until the run ends. Subscribing is async; a
  // request published before the subscription lands is missed, like one sent
  // to a run that already finished.
  const listener = listenForAbort
    ? listen(pubsub, () => {
        // A request racing listener release has nothing left to stop.
        if (ended) return false;
        abort();
        onAbortRequested?.();
        return true;
      })
    : undefined;
  const ready = listener?.ready ?? Promise.resolve();
  void ready.catch(error => {
    logger?.warn?.('[AgentStream:' + runId + '] failed to listen for abort requests', { error });
  });
  const stopAbortListener = async () => {
    // A suspended segment can leave a sibling tool running. Keep forwarding the caller's abort until it settles.
    whenRunStepsSettle(callerSignal, detach);
    await listener?.detach();
  };

  let runningRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const writeRecord = (status: 'running' | 'suspended' | 'finished') => async () => {
    if (!record) return;
    await assertOwnership?.();
    await assertRecordOwnership?.();
    const { cache, key, replayKeys: _replayKeys, ...owner } = record;
    try {
      if (owner.resourceId === undefined || owner.threadId === undefined) {
        const current = await readAgentRunRecord(cache, owner.agentId, runId, key);
        if (current?.publisherId === publisherId) {
          owner.resourceId ??= current.resourceId;
          owner.threadId ??= current.threadId;
        }
      }
      await writeAgentRunRecord(cache, { ...owner, runId, status, updatedAt: Date.now(), publisherId }, key);
    } catch (error) {
      logger?.warn?.(`[AgentStream:${runId}] failed to write run record`, { error });
      if (status === 'running' && !ended && !runningRetryTimer) {
        runningRetryTimer = setTimeout(() => {
          runningRetryTimer = undefined;
          void enqueue(async () => {
            if (!ended) await writeRecord('running')();
          });
        }, 1000);
        runningRetryTimer.unref?.();
      }
    }
  };

  // The record goes first, so a reader that sees any event can authorize.
  publications.initialize(writeRecord('running')());
  const enqueue = publications.enqueue;
  let finished = false;
  /** A held `finish`, and whether the loop already ended and left its release and cleanup to it. */
  let finishHold: { data?: ReturnType<typeof toStreamFinish>; ended?: boolean } | undefined;
  /** The released `finish` (or `error`) still publishing; the run stays claimed until it settles. */
  let heldTerminal: Promise<void> | undefined;
  /** Tool calls of the step in progress, which the run's messages need to tell its content apart. */
  let stepToolCallIds: string[] = [];
  /**
   * The response messages published so far. Each step-finish sends only what changed; a run
   * resumed in a new publisher starts over with the full list.
   */
  let responseMessagesCursor: ResponseMessagesCursor | { producer: string } = { producer: publisherId };
  /** The next diff holds the whole list; its `seq` still follows on, so readers don't take it for a late copy. */
  const forgetSentResponseMessages = () => {
    if ('fingerprints' in responseMessagesCursor)
      responseMessagesCursor = { ...responseMessagesCursor, fingerprints: [] };
  };
  /** A reader that attaches mid-run on a bus that keeps no history can only place whole lists. */
  const sendWholeLists = !pubsub.__replaysTopic(AGENT_STREAM_TOPIC(runId));
  const diffStepResponseMessages = (messages: ResponseMessagesDiff['messages'] | undefined) => {
    if (!messages) return undefined;
    if (sendWholeLists) forgetSentResponseMessages();
    try {
      const { diff, cursor } = diffResponseMessages(responseMessagesCursor, messages);
      responseMessagesCursor = cursor;
      return diff;
    } catch (error) {
      // Readers report no messages for this step; publishing must not fail the run.
      logger?.warn?.(`[AgentStream:${runId}] failed to diff response messages`, { error });
      forgetSentResponseMessages();
      return undefined;
    }
  };
  const readStepContent = (messageList: MessageList | undefined, toolCallIds: string[]) => {
    try {
      return messageList?.get.response.aiV5.modelContent(-1, toolCallIds);
    } catch (error) {
      // Readers fall back to their own messages; publishing must not fail the run.
      logger?.warn?.(`[AgentStream:${runId}] failed to read step content`, { error });
      return undefined;
    }
  };
  let suspended: AgentSuspendedEventData | undefined;
  let lastError: unknown;

  const canCleanup = async () => {
    try {
      await assertCleanupOwnership?.();
      // As with plain runs, a later publisher's record prevents old cleanup.
      if (record) {
        const current = await readAgentRunRecord(record.cache, record.agentId, runId, record.key);
        if (current && current.publisherId !== publisherId) {
          // Expected when the run id was resumed or reused: the newer
          // publisher's own lifecycle bounds the topics, so skipping here
          // never leaks them.
          logger?.info?.(
            `[AgentStream:${runId}] skipping stream cleanup: the run record belongs to publisher ` +
              `${current.publisherId}, not ${publisherId}`,
          );
          return false;
        }
      }
      return true;
    } catch (error) {
      // Leave state to its TTL when ownership cannot be verified.
      logger?.warn?.(
        `[AgentStream:${runId}] skipping stream cleanup: ownership could not be verified; ` +
          `the run's stream state is left to expire with its retention TTL`,
        { error },
      );
      return false;
    }
  };

  const cleanup = async () => {
    await publications.flush().catch(() => {});
    if (!(await canCleanup())) return;
    const draining = drainProducers();
    if (draining) {
      await draining;
      // A resumed execution may take over while the old transport is draining.
      if (!(await canCleanup())) return;
    }
    if (runningRetryTimer) clearTimeout(runningRetryTimer);
    runningRetryTimer = undefined;
    for (const topic of [AGENT_STREAM_TOPIC(runId), AGENT_CONTROL_TOPIC(runId), abortAckTopic(runId)]) {
      void pubsub.clearTopic(topic).catch(error => {
        logger?.warn?.(`[AgentStream:${runId}] failed to clear stream topic ${topic}`, { error });
      });
    }
    if (record) {
      void deleteAgentRunRecord(record.cache, record.agentId, runId, record.key).catch(error => {
        logger?.warn?.(`[AgentStream:${runId}] failed to delete the run record`, { error });
      });
      for (const replayKey of record.replayKeys ?? []) {
        void record.cache.delete(replayKey).catch(error => {
          logger?.warn?.(`[AgentStream:${runId}] failed to delete a replay record`, { error });
        });
      }
    }
  };

  const scheduleCleanup = () => {
    const timer = scheduleStreamCleanup(cleanupTimeoutMs, () => void cleanup());
    timer?.unref?.();
  };

  const detachPublisher = async () => {
    if (!ended) {
      ended = true;
      if (runningRetryTimer) clearTimeout(runningRetryTimer);
      runningRetryTimer = undefined;
      await stopAbortListener();
      onEnd?.();
    }
    await publications.flush();
  };

  const end = async (fallbackError: () => unknown) => {
    if (ended) return publications.flush();
    ended = true;
    if (runningRetryTimer) clearTimeout(runningRetryTimer);
    runningRetryTimer = undefined;
    void stopAbortListener();
    // An aborted run may skip its output's finish lifecycle, so nothing would release the hold.
    // Its `finish` is published now, possibly before the final memory save.
    if (finishHold && controller.signal.aborted) releaseHeldFinish();
    // A held or still-publishing `finish` keeps the run claimed until it is published, so a
    // run reusing the id can't clear the topic and receive it. A hold released from now on
    // ends the run itself.
    const holding = finished ? finishHold : undefined;
    if (holding) holding.ended = true;
    else if (!heldTerminal) onEnd?.();
    if (!finished) {
      if (suspended) {
        const data = suspended;
        await enqueue(() => emitSuspendedEvent(pubsub, runId, data));
        await enqueue(writeRecord('suspended'));
        // The run resumes on the same topic; keep its history. Its record
        // and log expire with their TTL if it is never resumed.
        return publications.flush();
      }
      const error = toError(lastError ?? fallbackError());
      await enqueue(() => emitErrorEvent(pubsub, runId, error));
    }
    await enqueue(writeRecord('finished'));
    if (holding) return;
    if (heldTerminal) {
      await heldTerminal;
      endHeldRun();
    } else scheduleCleanup();
  };

  const initialized = Promise.all([ready, publications.flush()]).then(() => {});
  // Chunk producers need not await readiness; subscription failures are logged above.
  void initialized.catch(() => {});

  function releaseHeldFinish(error?: unknown) {
    const hold = finishHold;
    finishHold = undefined;
    const data = hold?.data;
    if (!data) return;
    const reason = error === undefined ? undefined : toError(error);
    const published = enqueue(
      () => (reason ? emitErrorEvent(pubsub, runId, reason) : emitFinishEvent(pubsub, runId, data)),
      true,
    ).catch(error => {
      logger?.warn?.(`[AgentStream:${runId}] failed to publish the held terminal event`, { error });
    });
    heldTerminal = published;
    // The loop already ended while `finish` was held and left ending the run to this release.
    if (hold.ended) void published.then(endHeldRun);
  }

  /** Ends a run whose held terminal publish settled. Cleanup is scheduled even if `onEnd` throws. */
  function endHeldRun() {
    try {
      onEnd?.();
    } catch (error) {
      logger?.warn?.(`[AgentStream:${runId}] failed to end the run`, { error });
    } finally {
      scheduleCleanup();
    }
  }

  return {
    runId,
    abortSignal: controller.signal,
    abort,
    ready: initialized,
    async settle(status) {
      await enqueue(async () => {
        if (runningRetryTimer) clearTimeout(runningRetryTimer);
        runningRetryTimer = undefined;
        await writeRecord(status)();
        finished = status === 'finished';
      }, true);
    },
    cleanup,
    detach: detachPublisher,
    async publishEvent(event, transport = pubsub, options) {
      if (ended) return;
      await publications.publish(event, transport, assertOwnership, options);
    },
    publish(chunk, messageList) {
      if (ended) return;
      switch (chunk.type) {
        case 'abort':
          return;
        case 'step-start': {
          const data = toStreamStepStart(chunk.payload);
          void enqueue(() => emitStepStartEvent(pubsub, runId, data));
          return;
        }
        case 'tool-call':
          stepToolCallIds.push(chunk.payload.toolCallId);
          break;
        case 'step-finish': {
          // The same content the caller's output reports for this step, read now, while the
          // run's messages still end with it. A retried attempt was rolled back, and readers
          // report no content for it.
          const content =
            (chunk.payload?.stepResult?.reason as string) === 'retry'
              ? undefined
              : readStepContent(messageList, stepToolCallIds);
          stepToolCallIds = [];
          const responseMessages = diffStepResponseMessages(chunk.payload?.messages?.nonUser);
          const published = withPayload(chunk, toStreamStepFinish(chunk.payload, content, responseMessages));
          void enqueue(async () => {
            try {
              await emitChunkEvent(pubsub, runId, published);
            } catch (error) {
              // Readers that missed this diff can't place the next ones: resend the whole list.
              if (responseMessages) forgetSentResponseMessages();
              throw error;
            }
          });
          return;
        }
        case 'tool-output':
        case 'workflow-step-output': {
          // A delegated agent's chunks arrive wrapped here, with their own prompts and steps.
          const published = keepProducedAt(chunk, slimNestedAgentChunks(chunk));
          void enqueue(() => emitChunkEvent(pubsub, runId, published));
          return;
        }
        case 'finish': {
          finished = true;
          const data = toStreamFinish(chunk.payload);
          if (finishHold) finishHold.data = data;
          else void enqueue(() => emitFinishEvent(pubsub, runId, data));
          return;
        }
        case 'tool-call-approval':
        case 'tool-call-suspended': {
          const { toolCallId, toolName, args, resumeSchema, suspendPayload } = chunk.payload as any;
          suspended =
            chunk.type === 'tool-call-approval'
              ? { type: 'approval', toolCallId, toolName, args, resumeSchema }
              : { type: 'suspension', toolCallId, toolName, args, resumeSchema, suspendPayload };
          break;
        }
        case 'error': {
          lastError = chunk.payload.error;
          const serialized = withPayload(chunk, { ...chunk.payload, error: serializeIfError(chunk.payload.error) });
          void enqueue(() => emitChunkEvent(pubsub, runId, serialized));
          return;
        }
      }
      void enqueue(() => emitChunkEvent(pubsub, runId, chunk));
    },
    close() {
      return end(() => new Error('Agent stream ended without a finish event'));
    },
    fail(reason) {
      lastError ??= reason;
      suspended = undefined;
      return end(() => reason);
    },
    holdFinish() {
      if (!finished) finishHold ??= {};
    },
    releaseFinish: releaseHeldFinish,
  };
}

/** A copy of `chunk` with another payload, keeping when the chunk was produced. */
function withPayload(chunk: ChunkType<any>, payload: unknown): ChunkType<any> {
  return keepProducedAt(chunk, { ...chunk, payload } as ChunkType<any>);
}

/** `copy`, stamped with when `chunk` was produced; publishing would otherwise stamp the copy when it's sent. */
function keepProducedAt(chunk: ChunkType<any>, copy: ChunkType<any>): ChunkType<any> {
  const producedAt = getChunkProducedAt(chunk);
  if (copy !== chunk && producedAt !== undefined) stampChunkProducedAt(copy, producedAt);
  return copy;
}

function serializeIfError(error: unknown) {
  return error instanceof Error ? serializeError(error) : error;
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (error && typeof error === 'object' && 'message' in error) {
    return Object.assign(new Error(String((error as { message: unknown }).message)), error);
  }
  return new Error(typeof error === 'string' ? error : 'Agent stream failed');
}
