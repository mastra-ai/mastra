import type { ObservationalMemoryRecord } from '@mastra/core/storage';

import { getOMLockKey, runOMFlagWrite } from './commit-queue';
import { omDebug } from './debug';
import { isOpActiveInProcess } from './operation-registry';
import type { ResolvedObservationConfig, ResolvedReflectionConfig } from './types';
import { waitWithAbort } from './wait-with-abort';

/** Ids of records whose stale buffering flag has a clear queued and not yet settled. */
const staleFlagClears = new Set<string>();

/** The buffered-reflection op that owns a reflection boundary and cycle. */
export interface ReflectionBufferOwner {
  /** The generation the op buffers for. */
  recordId: string;
  /** Another writer retired `recordId` while the op was still running. */
  retired: boolean;
}

/**
 * Manages the static buffering state machine for async observation and reflection.
 *
 * Static maps are shared across all ObservationalMemory instances in a process.
 * This is critical because multiple OM instances are created per agent loop step,
 * and they need to share knowledge of in-flight operations.
 */
export class BufferingCoordinator {
  private readonly observationConfig: ResolvedObservationConfig;
  private readonly reflectionConfig: ResolvedReflectionConfig;
  private readonly scope: 'thread' | 'resource';

  /**
   * Track in-flight async buffering operations per resource/thread.
   * Key format: "obs:{lockKey}" or "refl:{lockKey}"
   * Value: Promise that resolves when buffering completes
   */
  static asyncBufferingOps = new Map<string, Promise<void>>();

  /**
   * Observation buffer ops that may still append a buffered chunk.
   * Key format: "obs:{lockKey}"
   * Value: Promise that resolves once the op has persisted its chunk (or ended without one)
   *
   * Above the threshold→blockAfter band, activation waits (bounded) on this phase so the chunk
   * activates instead of being re-observed by the sync pass. It is not needed for safety: storage
   * keeps a chunk appended during activation. An op stays in asyncBufferingOps through its
   * post-persist work (indexing, thread title), which activation never waits for.
   */
  static pendingChunkWrites = new Map<string, Promise<void>>();

  /**
   * Track the last token boundary at which we started buffering.
   * Key format: "obs:{lockKey}" or "refl:{lockKey}"
   */
  static lastBufferedBoundary = new Map<string, number>();

  /**
   * The buffer op that set the observation boundary, if one did. Any other write (an activation
   * reset, another op) replaces or clears it, so an op that outlived it never writes its boundary
   * back. Key format: "obs:{lockKey}"
   */
  static observationBoundaryOwners = new Map<string, symbol>();

  /** Set the observation boundary; `owner` is the buffer op setting it, if any. */
  static setObservationBoundary(bufferKey: string, tokens: number, owner?: symbol): void {
    BufferingCoordinator.lastBufferedBoundary.set(bufferKey, tokens);
    if (owner) BufferingCoordinator.observationBoundaryOwners.set(bufferKey, owner);
    else BufferingCoordinator.observationBoundaryOwners.delete(bufferKey);
  }

  static ownsObservationBoundary(bufferKey: string, owner: symbol): boolean {
    return BufferingCoordinator.observationBoundaryOwners.get(bufferKey) === owner;
  }

  /**
   * Track the timestamp cursor for buffered messages.
   * Key format: "obs:{lockKey}"
   */
  static lastBufferedAtTime = new Map<string, Date>();

  /**
   * Tracks cycleId for in-flight buffered reflections.
   * Key format: "refl:{lockKey}"
   */
  static reflectionBufferCycleIds = new Map<string, string>();

  /**
   * The buffered-reflection op that set the reflection boundary and cycle, and the generation
   * it buffers for. Key format: "refl:{lockKey}"
   */
  static reflectionBufferOwners = new Map<string, ReflectionBufferOwner>();

  /** Set the reflection boundary for a new buffered-reflection op on generation `recordId`. */
  static startReflectionBuffer(bufferKey: string, tokens: number, recordId: string): ReflectionBufferOwner {
    const owner: ReflectionBufferOwner = { recordId, retired: false };
    BufferingCoordinator.lastBufferedBoundary.set(bufferKey, tokens);
    BufferingCoordinator.reflectionBufferOwners.set(bufferKey, owner);
    return owner;
  }

  /** Drop this process's reflection boundary, cycle, and owner. */
  static clearReflectionBuffer(bufferKey: string): void {
    BufferingCoordinator.lastBufferedBoundary.delete(bufferKey);
    BufferingCoordinator.reflectionBufferCycleIds.delete(bufferKey);
    BufferingCoordinator.reflectionBufferOwners.delete(bufferKey);
  }

  /**
   * Another writer retired generation `recordId`, so a buffer this process prepared for it can
   * never activate. Its boundary and cycle are dropped now, or, while the op that set them is
   * still running (it may be awaiting its `onReflectionEnd` hook), when that op finishes. State
   * owned by a newer generation is kept.
   */
  static retireReflectionBuffer(bufferKey: string, recordId: string): void {
    const owner = BufferingCoordinator.reflectionBufferOwners.get(bufferKey);
    if (owner && owner.recordId !== recordId) return;
    if (owner && BufferingCoordinator.asyncBufferingOps.has(bufferKey)) {
      owner.retired = true;
      return;
    }
    BufferingCoordinator.clearReflectionBuffer(bufferKey);
  }

  /**
   * Reconcile this process's reflection buffer state against an observed head record.
   * Whenever `head.id` differs from `owner.recordId`, confirm against a fresh storage read started
   * after `owner` existed (never trusting `generationCount`, which resets to 0 after `clear()`):
   * only retire/clear when storage's live head is no longer `owner.recordId`.
   */
  static async reconcileReflectionBufferHead(
    bufferKey: string,
    headId: string,
    readLiveHead: () => Promise<ObservationalMemoryRecord | null>,
  ): Promise<void> {
    const owner = BufferingCoordinator.reflectionBufferOwners.get(bufferKey);
    if (!owner || owner.recordId === headId) return;

    const ownerRecordId = owner.recordId;
    const live = await readLiveHead();
    // Re-check ownership after awaiting: a newer op may have replaced `owner` meanwhile.
    if (BufferingCoordinator.reflectionBufferOwners.get(bufferKey) !== owner || owner.recordId !== ownerRecordId) {
      return;
    }
    if (live?.id === ownerRecordId) return;
    if (BufferingCoordinator.asyncBufferingOps.has(bufferKey)) {
      owner.retired = true;
      return;
    }
    BufferingCoordinator.clearReflectionBuffer(bufferKey);
  }

  /**
   * Take the buffered-reflection cycle id for generation `recordId` and release its
   * coordinator state after its buffer activates. State owned by another generation
   * is left untouched.
   */
  static consumeReflectionBuffer(bufferKey: string, recordId: string): string | undefined {
    const owner = BufferingCoordinator.reflectionBufferOwners.get(bufferKey);
    if (owner && owner.recordId !== recordId) return undefined;
    const cycleId = BufferingCoordinator.reflectionBufferCycleIds.get(bufferKey);
    if (owner && BufferingCoordinator.asyncBufferingOps.has(bufferKey)) {
      owner.retired = true;
    } else {
      BufferingCoordinator.clearReflectionBuffer(bufferKey);
    }
    return cycleId;
  }

  /** Called when the op that started as `owner` finishes; completes a deferred retirement. */
  static finishReflectionBuffer(bufferKey: string, owner: ReflectionBufferOwner): void {
    if (BufferingCoordinator.reflectionBufferOwners.get(bufferKey) !== owner) return;
    if (owner.retired) BufferingCoordinator.clearReflectionBuffer(bufferKey);
  }

  constructor(opts: {
    observationConfig: ResolvedObservationConfig;
    reflectionConfig: ResolvedReflectionConfig;
    scope: 'thread' | 'resource';
  }) {
    this.observationConfig = opts.observationConfig;
    this.reflectionConfig = opts.reflectionConfig;
    this.scope = opts.scope;
  }

  getLockKey(threadId: string | null | undefined, resourceId: string | null | undefined): string {
    return getOMLockKey(this.scope, threadId, resourceId);
  }

  isAsyncObservationEnabled(): boolean {
    return this.observationConfig.bufferTokens !== undefined && this.observationConfig.bufferTokens > 0;
  }

  isAsyncReflectionEnabled(): boolean {
    return this.reflectionConfig.bufferActivation !== undefined && this.reflectionConfig.bufferActivation > 0;
  }

  getObservationBufferKey(lockKey: string): string {
    return `obs:${lockKey}`;
  }

  getReflectionBufferKey(lockKey: string): string {
    return `refl:${lockKey}`;
  }

  isAsyncBufferingInProgress(bufferKey: string): boolean {
    return BufferingCoordinator.asyncBufferingOps.has(bufferKey);
  }

  /**
   * Mark an observation buffer op as able to append a chunk. Call the returned release
   * function once it no longer can; releasing more than once is a no-op.
   */
  static trackChunkWrite(bufferKey: string): () => void {
    let resolve!: () => void;
    const pending = new Promise<void>(r => (resolve = r));
    BufferingCoordinator.pendingChunkWrites.set(bufferKey, pending);
    return () => {
      if (BufferingCoordinator.pendingChunkWrites.get(bufferKey) === pending) {
        BufferingCoordinator.pendingChunkWrites.delete(bufferKey);
      }
      resolve();
    };
  }

  /**
   * Clean up static maps for a thread/resource to prevent memory leaks.
   */
  cleanupStaticMaps(threadId: string, resourceId?: string | null, activatedMessageIds?: string[]): void {
    const lockKey = this.getLockKey(threadId, resourceId);
    const obsBufKey = this.getObservationBufferKey(lockKey);
    const reflBufKey = this.getReflectionBufferKey(lockKey);

    if (activatedMessageIds) {
      // Partial cleanup after activation: clear stale boundary/time state for
      // the observation buffer key so the next buffer cycle isn't suppressed.
      BufferingCoordinator.lastBufferedBoundary.delete(obsBufKey);
      BufferingCoordinator.observationBoundaryOwners.delete(obsBufKey);
      BufferingCoordinator.lastBufferedAtTime.delete(obsBufKey);
    } else {
      // Full cleanup: remove all static state for this thread
      BufferingCoordinator.lastBufferedAtTime.delete(obsBufKey);
      BufferingCoordinator.lastBufferedBoundary.delete(obsBufKey);
      BufferingCoordinator.observationBoundaryOwners.delete(obsBufKey);
      BufferingCoordinator.lastBufferedBoundary.delete(reflBufKey);
      BufferingCoordinator.asyncBufferingOps.delete(obsBufKey);
      BufferingCoordinator.asyncBufferingOps.delete(reflBufKey);
      BufferingCoordinator.reflectionBufferCycleIds.delete(reflBufKey);
      BufferingCoordinator.reflectionBufferOwners.delete(reflBufKey);
    }
  }

  /**
   * Check if we've crossed a new bufferTokens interval boundary for async observation.
   */
  shouldTriggerAsyncObservation(
    currentTokens: number,
    lockKey: string,
    record: ObservationalMemoryRecord,
    storage?: { setBufferingObservationFlag(id: string, flag: boolean): Promise<void> },
    messageTokensThreshold?: number,
  ): boolean {
    if (!this.isAsyncObservationEnabled()) return false;

    if (record.isBufferingObservation) {
      if (isOpActiveInProcess(record.id, 'bufferingObservation')) return false;
      omDebug(`[OM:shouldTriggerAsyncObs] isBufferingObservation=true but stale, clearing`);
      // One clear per record at a time: later checks while it is queued must not queue another. The
      // record only shows the flag cleared once the write lands; a failed clear is retried next check.
      if (storage && !staleFlagClears.has(record.id)) {
        staleFlagClears.add(record.id);
        void runOMFlagWrite(lockKey, () => storage.setBufferingObservationFlag(record.id, false))
          .then(
            () => {
              if (!isOpActiveInProcess(record.id, 'bufferingObservation')) record.isBufferingObservation = false;
            },
            () => {},
          )
          .finally(() => staleFlagClears.delete(record.id));
      }
    }

    const bufferKey = this.getObservationBufferKey(lockKey);
    if (this.isAsyncBufferingInProgress(bufferKey)) return false;

    const bufferTokens = this.observationConfig.bufferTokens!;
    const dbBoundary = record.lastBufferedAtTokens ?? 0;
    const memBoundary = BufferingCoordinator.lastBufferedBoundary.get(bufferKey) ?? 0;
    const lastBoundary = Math.max(dbBoundary, memBoundary);

    const rampPoint = messageTokensThreshold ? messageTokensThreshold - bufferTokens * 1.1 : Infinity;
    const effectiveBufferTokens = currentTokens >= rampPoint ? bufferTokens / 2 : bufferTokens;

    const currentInterval = Math.floor(currentTokens / effectiveBufferTokens);
    const lastInterval = Math.floor(lastBoundary / effectiveBufferTokens);

    const shouldTrigger = currentInterval > lastInterval;

    omDebug(
      `[OM:shouldTriggerAsyncObs] tokens=${currentTokens}, bufferTokens=${bufferTokens}, effectiveBufferTokens=${effectiveBufferTokens}, rampPoint=${rampPoint}, currentInterval=${currentInterval}, lastInterval=${lastInterval}, lastBoundary=${lastBoundary} (db=${dbBoundary}, mem=${memBoundary}), shouldTrigger=${shouldTrigger}`,
    );

    return shouldTrigger;
  }

  /**
   * Await any in-flight async buffering operations for a given thread/resource.
   */
  static async awaitBuffering(
    threadId: string | null | undefined,
    resourceId: string | null | undefined,
    scope: 'thread' | 'resource',
    timeoutMs = 30000,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const lockKey = getOMLockKey(scope, threadId, resourceId);
    const obsKey = `obs:${lockKey}`;
    const reflKey = `refl:${lockKey}`;

    const promises: Promise<void>[] = [];
    const obsOp = BufferingCoordinator.asyncBufferingOps.get(obsKey);
    if (obsOp) promises.push(obsOp);
    const reflOp = BufferingCoordinator.asyncBufferingOps.get(reflKey);
    if (reflOp) promises.push(reflOp);

    if (promises.length === 0) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await waitWithAbort(
        Promise.race([
          Promise.allSettled(promises).then(() => undefined),
          new Promise<void>(resolve => {
            timeoutId = setTimeout(resolve, timeoutMs);
          }),
        ]),
        abortSignal,
      );
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }
}
