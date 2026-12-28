import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';

import { omDebug, omError } from '../debug';
import {
  applyExtractorHooks,
  buildThreadMetadataFromExtractedValues,
  getPriorExtractedValues,
} from '../extracted-values';
import { createBufferingEndMarker, createBufferingFailedMarker, createThreadUpdateMarker } from '../markers';
import { getBufferedChunks, combineObservationsForBuffering } from '../message-utils';

import { wrapInObservationGroup } from '../observation-groups';
import { buildMessageRange } from '../observational-memory';
import { formatMessagesForObserver } from '../observer-agent';
import { getLineageHead, getLineageRecord } from '../record-lineage';
import { withRetry } from '../retry';
import { ObservationStrategy } from './base';
import type { StrategyDeps } from './base';
import { resolveThreadTitleUpdate } from './thread-title';
import type { ObservationPersistOutcome, ObservationRunOpts, ObserverOutput, ProcessedObservation } from './types';

export class AsyncBufferObservationStrategy extends ObservationStrategy {
  private readonly startedAt: string;
  private readonly cycleId: string;
  private priorExtractedValues?: Record<string, unknown>;
  /** The generation the chunk was written to (the head when the target was retired). */
  private persistedRecordId?: string;

  constructor(deps: StrategyDeps, opts: ObservationRunOpts) {
    super(deps, opts);
    this.cycleId = opts.cycleId!;
    this.startedAt = opts.startedAt ?? new Date().toISOString();
  }

  get needsLock() {
    return false;
  }
  get needsReflection() {
    return false;
  }
  get rethrowOnFailure() {
    return false;
  }

  protected override generateCycleId(): string {
    return this.cycleId;
  }

  private priorMetadata?: ReturnType<typeof getThreadOMMetadata>;

  async prepare() {
    const { record, messages } = this.opts;
    const thread = await this.storage.getThreadById({ threadId: this.opts.threadId });
    this.priorMetadata = getThreadOMMetadata(thread?.metadata);
    if (await this.rounds.waiting(this.opts.threadId, messages, thread?.metadata))
      return { messages: [], existingObservations: '' };
    const bufferedChunks = getBufferedChunks(record);
    const bufferedChunksText = bufferedChunks.map(c => c.observations).join('\n\n');
    const existingObservations = combineObservationsForBuffering(record.activeObservations, bufferedChunksText) ?? '';
    return { messages, existingObservations };
  }

  async emitStartMarkers(_cycleId: string) {
    // START marker already emitted by the launch chain before strategy runs
  }

  async observe(observerContext: string, messages: MastraDBMessage[], wasTruncated: boolean) {
    const omMeta = this.priorMetadata;
    this.priorExtractedValues = getPriorExtractedValues(omMeta, this.observationConfig.extractors);

    const result = await this.deps.observer.call(observerContext, messages, undefined, {
      skipContinuationHints: true,
      wasTruncated,
      requestContext: this.opts.requestContext,
      observabilityContext: this.opts.observabilityContext,
      priorExtractedValues: this.priorExtractedValues,
      threadId: this.opts.threadId,
      resourceId: this.opts.resourceId,
      trigger: this.opts.trigger,
      mainAgent: this.opts.agent,
      timeZone: this.opts.record.observedTimezone,
      currentModel: this.opts.currentModel,
    });
    const hookedValues = await applyExtractorHooks({
      source: 'observer',
      extractors: result.extractors ?? this.observationConfig.extractors,
      values: result.extractedValues,
      failures: result.extractionFailures,
      previousValues: this.priorExtractedValues,
      rawObservations: result.observations,
      recentMessages: () =>
        formatMessagesForObserver(messages, {
          maxPartLength: 500,
          timeZone: this.opts.record.observedTimezone,
          includeReasoning: this.observationConfig.observeReasoning,
        }),
      threadId: this.opts.threadId,
      resourceId: this.opts.resourceId,
      mainAgent: this.opts.agent,
      memory: this.deps.memory,
      sendSignal: this.opts.sendSignal,
      sendStateSignal: this.opts.sendStateSignal,
      writer: this.opts.writer,
      abortSignal: this.opts.abortSignal,
      requestContext: this.opts.requestContext,
      observationCommitted: this.observationCommitted,
    });
    return {
      ...result,
      extractedValues: hookedValues.values,
      extractionFailures: hookedValues.failures,
    };
  }

  async process(output: ObserverOutput, _existingObservations: string): Promise<ProcessedObservation> {
    const { threadId, messages } = this.opts;

    if (!output.observations) {
      omDebug(`[OM:asyncBuffer] empty observations returned, skipping buffer storage`);
      return {
        observations: '',
        observationTokens: 0,
        cycleObservationTokens: 0,
        observedMessageIds: [],
        lastObservedAt: new Date(),
      };
    }

    const group = this.createObservationGroup(output.observations, buildMessageRange(messages));
    let newObservations: string;
    if (this.scope === 'resource') {
      newObservations = await this.wrapWithThreadTag(threadId, output.observations, group);
    } else {
      newObservations = group ? wrapInObservationGroup(group.content, group.range, group.id) : output.observations;
    }

    const observationTokens = this.tokenCounter.countObservations(newObservations);
    const messageIds = messages.map(m => m.id);
    const maxTs = this.getMaxMessageTimestamp(messages);
    const lastObservedAt = new Date(maxTs.getTime() + 1);

    return {
      observations: newObservations,
      observationTokens,
      cycleObservationTokens: observationTokens,
      observedMessageIds: messageIds,
      lastObservedAt,
      suggestedContinuation: output.suggestedContinuation,
      currentTask: output.currentTask,
      threadTitle: output.threadTitle,
      extractedValues: output.extractedValues,
      extractionFailures: output.extractionFailures,
      extractors: output.extractors,
    };
  }

  async persist(processed: ProcessedObservation): Promise<ObservationPersistOutcome | void> {
    if (!processed.observations) return;

    const { record, threadId, resourceId, messages } = this.opts;

    // `Memory.deleteThread` and `om.clear` delete the record, so a buffered cycle that
    // finishes afterwards must not write: not to a removed row (indexing vectors the finished
    // cleanup will never delete), and not to a record created for the thread since.
    // Keying off the record rather than the thread row matters: observation can
    // legitimately run for a thread that was never persisted.
    const liveRecord = await getLineageHead(this.storage, record);
    if (!liveRecord) {
      omDebug(`[OM:asyncBuffer] skipping persist for thread ${threadId}: observational memory record is gone`);
      return { status: 'not-committed', reason: 'the observational memory record was cleared' };
    }

    const messageTokens = await this.tokenCounter.countMessagesAsync(messages);
    let appendAttempts = 0;
    let targetId = record.id;
    const appendResult = await withRetry(
      () => {
        appendAttempts++;
        // Each attempt takes its own queue slot (no slot is held across retry backoff) and
        // targets the head of this record's lineage as it is when the slot runs. If the record
        // was cleared meanwhile, the thread's current record is unrelated: write nothing.
        return this.runCommit(async () => {
          const head = await getLineageHead(this.storage, record);
          if (!head) return null;
          targetId = head.id;
          const input = {
            id: targetId,
            chunk: {
              cycleId: this.cycleId,
              observations: processed.observations,
              tokenCount: processed.observationTokens,
              messageIds: processed.observedMessageIds,
              messageTokens,
              lastObservedAt: processed.lastObservedAt,
              suggestedContinuation: processed.suggestedContinuation,
              currentTask: processed.currentTask,
              threadTitle: processed.threadTitle,
              extractedValues: processed.extractedValues,
              extractionFailures: processed.extractionFailures,
            },
            lastBufferedAtTime: processed.lastObservedAt,
          };
          // Cores older than appendBufferedObservations only offer the void-returning write.
          return typeof this.storage.appendBufferedObservations === 'function'
            ? this.storage.appendBufferedObservations(input)
            : this.storage.updateBufferedObservations(input).then(() => ({ persisted: true, recordId: input.id }));
        });
      },
      { label: 'persist-buffered-observations', abortSignal: this.opts.abortSignal },
    );
    if (appendResult === null) {
      omDebug(`[OM:asyncBuffer] skipping persist for thread ${threadId}: observational memory record was cleared`);
      return { status: 'not-committed', reason: 'the observational memory record was cleared' };
    }
    // Storage skips a chunk it already holds (same cycle) or whose messages the cursor already
    // covers. A first-attempt skip is final: this cycle's chunk never landed. A skip after a
    // retried write can mean an earlier attempt landed (and may already be activated), so look
    // for this cycle's chunk on the head before giving up. A chunk that never landed must not
    // be indexed, reported as buffered, or advance buffering.
    let committedRecord = liveRecord;
    if (!appendResult.persisted) {
      const head = appendAttempts > 1 ? await getLineageHead(this.storage, record) : null;
      const landed =
        !!head &&
        (getBufferedChunks(head).some(chunk => chunk.cycleId === this.cycleId) ||
          head.activeObservations.includes(processed.observations));
      if (!landed) {
        return { status: 'not-committed', reason: 'the buffered chunk was already observed' };
      }
      this.persistedRecordId = head.id;
      committedRecord = head;
    } else {
      this.persistedRecordId = appendResult.recordId;
    }
    // The chunk is buffered and can be activated from here on, so mark the cycle done now
    // rather than after the post-persist work below. That keeps the buffering-end marker
    // ahead of any activation marker for this chunk.
    await this.emitBufferingEndMarker(processed);
    await this.opts.onBufferedChunkPersisted?.();
    // Storage redirects an append aimed at a retired generation to the head; report the
    // generation the chunk landed on, which a later reflection may already have superseded.
    if (committedRecord.id !== this.persistedRecordId) {
      const landedOn = await getLineageRecord(this.storage, record, this.persistedRecordId);
      if (!landedOn) {
        return { status: 'not-committed', reason: 'the observational memory record was cleared' };
      }
      committedRecord = landedOn;
    }

    // The chunk is stored and its end marker written, so a failure in the side effects below
    // must not fail the cycle: that would add a failed marker for a chunk that still activates.
    try {
      await this.rounds.select(threadId, messages, processed);
      await this.indexObservationGroups(
        processed.observations,
        threadId,
        resourceId,
        processed.lastObservedAt,
        committedRecord.id,
      );

      // Persist extracted values immediately; buffered observation activation is unrelated to extractor state.
      const candidateTitle = processed.threadTitle?.trim();
      const hasValidThreadTitle = !!candidateTitle && candidateTitle.length >= 3;
      if (hasValidThreadTitle || processed.extractedValues) {
        const thread = await this.storage.getThreadById({ threadId });
        if (thread) {
          const oldTitle = thread.title?.trim();
          const newTitle = resolveThreadTitleUpdate(thread, candidateTitle);
          const shouldUpdateThreadTitle = newTitle !== undefined;
          const previousOmMetadata = getThreadOMMetadata(thread.metadata);
          const metadataUpdate = buildThreadMetadataFromExtractedValues(
            processed.extractors ?? this.observationConfig.extractors,
            processed.extractedValues,
          );
          const newMetadata = setThreadOMMetadata(thread.metadata, {
            ...(hasValidThreadTitle || metadataUpdate.threadTitle
              ? { threadTitle: metadataUpdate.threadTitle ?? processed.threadTitle }
              : {}),
            extracted: {
              ...(previousOmMetadata?.extracted ?? {}),
              ...(metadataUpdate.extracted ?? {}),
            },
          });
          await this.storage.patchThread({
            id: threadId,
            ...(shouldUpdateThreadTitle ? { title: newTitle } : {}),
            metadata: newMetadata,
          });

          if (shouldUpdateThreadTitle) {
            const marker = createThreadUpdateMarker({
              cycleId: this.cycleId,
              threadId,
              oldTitle,
              newTitle,
            });
            await this.streamMarker(marker);
          }
        }
      }
    } catch (error) {
      omError('[OM] Post-buffer indexing or thread update failed; the buffered chunk is kept', error);
    }

    return { status: 'committed', processed, record: committedRecord };
  }

  async emitEndMarkers() {
    // Emitted from persist() as soon as the chunk is stored.
  }

  private async emitBufferingEndMarker(processed: ProcessedObservation) {
    const { record, threadId, messages } = this.opts;
    const tokensBuffered = await this.tokenCounter.countMessagesAsync(messages);
    const updatedRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
    const updatedChunks = getBufferedChunks(updatedRecord);
    const totalBufferedTokens =
      updatedChunks.reduce((sum, c) => sum + (c.tokenCount ?? 0), 0) || processed.observationTokens;

    const endMarker = createBufferingEndMarker({
      cycleId: this.cycleId,
      operationType: 'observation',
      startedAt: this.startedAt,
      tokensBuffered,
      bufferedTokens: totalBufferedTokens,
      recordId: this.persistedRecordId ?? record.id,
      threadId,
      observations: processed.observations,
      extractedValues: processed.extractedValues,
      extractionFailures: processed.extractionFailures,
    });
    if (this.opts.writer) {
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void this.opts.writer.custom({ ...endMarker, transient: true }).catch(() => {});
    }
    await this.persistMarkerToStorage(endMarker, threadId, record.resourceId ?? undefined, {
      notAfter: new Date(this.startedAt),
      onCycleStartMessage: true,
    });
  }

  async emitFailedMarkers(_cycleId: string, error: unknown) {
    const { record, threadId, messages } = this.opts;
    const tokensAttempted = await this.tokenCounter.countMessagesAsync(messages);
    const failedMarker = createBufferingFailedMarker({
      cycleId: this.cycleId,
      operationType: 'observation',
      startedAt: this.startedAt,
      tokensAttempted,
      error,
      failurePolicy: this.observationConfig.failurePolicy,
      recordId: record.id,
      threadId,
    });
    if (this.opts.writer) {
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void this.opts.writer.custom({ ...failedMarker, transient: true }).catch(() => {});
    }
    await this.persistMarkerToStorage(failedMarker, threadId, record.resourceId ?? undefined, {
      notAfter: new Date(this.startedAt),
      onCycleStartMessage: true,
    });
  }
}
