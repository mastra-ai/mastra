import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import type { StorageThreadType, ThreadOMMetadata } from '@mastra/core/memory';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import type { ProviderMetadata } from '@mastra/core/stream';

import { createThreadBranchError } from '../../../branching/core-compat';
import { compareMessageTuples, parseThreadBranchMetadata } from '../../../branching/lineage';
import { OBSERVATIONAL_MEMORY_DEFAULTS } from '../constants';
import {
  applyExtractorHooks,
  buildThreadMetadataFromExtractedValues,
  getPriorExtractedValues,
} from '../extracted-values';
import type { Extractor } from '../extractor';
import { readThreadWindow, trimToNewestWindow } from '../history-window';
import {
  createObservationEndMarker,
  createObservationFailedMarker,
  createObservationStartMarker,
  createThreadUpdateMarker,
} from '../markers';
import {
  getBufferedChunks,
  getDurableObservedMessageIds,
  getLastObservedMessageCursor,
  isBoundaryMessageKnown,
  isMessageAtOrBeforeCursor,
  sortThreadsByOldestMessage,
} from '../message-utils';
import type { ObservationGroup } from '../observation-groups';
import { buildMessageRange } from '../observational-memory';
import { formatMessagesForObserver } from '../observer-agent';
import { getLineageHead } from '../record-lineage';
import { getMaxThreshold } from '../thresholds';
import { WorkingMemoryConflict } from '../working-memory-extractor';

import { ObservationStrategy } from './base';
import type { StrategyDeps } from './base';
import { resolveThreadTitleUpdate } from './thread-title';
import type { ObservationPersistOutcome, ObservationRunOpts, ObserverOutput, ProcessedObservation } from './types';

export class ResourceScopedObservationStrategy extends ObservationStrategy {
  private readonly startedAt = new Date().toISOString();
  private cycleId?: string;
  private readonly resourceId: string;

  private threadsWithMessages = new Map<string, MastraDBMessage[]>();
  private threadTokensToObserve = new Map<string, number>();
  private threadTokenCounts = new Map<string, number>();
  private threadOrder: string[] = [];
  private messagesByThread = new Map<string, MastraDBMessage[]>();
  private multiThreadResults = new Map<
    string,
    {
      observations: string;
      currentTask?: string;
      suggestedContinuation?: string;
      threadTitle?: string;
      extractedValues?: Record<string, unknown>;
      extractionFailures?: Array<{ slug: string; error: string }>;
      extractors?: readonly Extractor<any>[];
    }
  >();
  private totalBatchUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private lastBatchProviderMetadata: ProviderMetadata | undefined;
  private observationResults: Array<{
    threadId: string;
    threadMessages: MastraDBMessage[];
    result: {
      observations: string;
      currentTask?: string;
      suggestedContinuation?: string;
      threadTitle?: string;
      extractedValues?: Record<string, unknown>;
      extractionFailures?: Array<{ slug: string; error: string }>;
      extractors?: readonly Extractor<any>[];
    };
  }> = [];
  private priorMetadataByThread = new Map<string, ThreadOMMetadata>();
  /** Each observed thread's wrapped section from the last composition. */
  private threadSections = new Map<string, string>();
  /** Each observed thread's new observation group, when retrieval is on. */
  private newGroups = new Map<string, ObservationGroup | undefined>();
  /** Head text the processed observations were composed from (the commit's expected text). */
  private composedFrom = '';

  constructor(deps: StrategyDeps, opts: ObservationRunOpts) {
    super(deps, opts);
    this.resourceId = opts.resourceId!;
  }

  protected override getObservedMessagesForThread(threadId: string) {
    return this.threadsWithMessages.get(threadId);
  }

  get needsLock() {
    return true;
  }
  get needsReflection() {
    return true;
  }
  get rethrowOnFailure() {
    return true;
  }

  async prepare() {
    const { record, threadId: currentThreadId, messages: currentThreadMessages } = this.opts;

    const branchOwned = record.threadId !== null;
    let allThreads: StorageThreadType[];
    if (branchOwned) {
      const currentThread = await this.storage.getThreadById({ threadId: currentThreadId });
      allThreads = currentThread?.resourceId === this.resourceId ? [currentThread] : [];
    } else {
      const { threads: resourceThreads } = await this.storage.listThreads({ filter: { resourceId: this.resourceId } });
      allThreads = resourceThreads.filter(thread => !parseThreadBranchMetadata(thread));
    }
    const threadMetadataMap = new Map<
      string,
      { lastObservedAt?: string; lastObservedMessageCursor?: { createdAt: string; id: string } }
    >();

    for (const thread of allThreads) {
      const omMetadata = getThreadOMMetadata(thread.metadata);
      threadMetadataMap.set(thread.id, {
        lastObservedAt: omMetadata?.lastObservedAt,
        lastObservedMessageCursor: omMetadata?.lastObservedMessageCursor,
      });
      if (omMetadata) {
        this.priorMetadataByThread.set(thread.id, omMetadata);
      }
    }

    if (branchOwned) {
      if (!this.deps.memory) {
        throw createThreadBranchError(
          'BRANCHING_UNSUPPORTED',
          'Resource-scoped observation requires branch-aware Memory for shared history.',
        );
      }
      const result = await this.deps.memory.recall({
        threadId: currentThreadId,
        resourceId: this.resourceId,
        perPage: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
      });
      const messages = result.messages.filter(msg => msg.role !== 'system');
      if (messages.length > 0) this.messagesByThread.set(currentThreadId, messages);
    } else {
      // Equal-timestamp messages are only separated from the cursor by their IDs; with no IDs
      // recorded and no thread cursor on the boundary, read strictly after it so a message at it
      // is not offered again.
      const hasObservedIds = isBoundaryMessageKnown(record);
      // A thread with no cursor yet is read newest-first up to the window, not in full. When the
      // whole resource has never been observed, the window also bounds all threads together.
      const historyWindow = {
        tokenCounter: this.tokenCounter,
        windowTokens: this.deps.historyWindowTokens(record),
        skip: (msg: MastraDBMessage) => msg.role === 'system',
      };
      const threadMessages: MastraDBMessage[] = [];
      const threadOf = new Map<MastraDBMessage, string>();
      for (const thread of allThreads) {
        const threadMeta = threadMetadataMap.get(thread.id);
        const threadLastObservedAt = threadMeta?.lastObservedAt;
        const boundaryCursor = hasObservedIds ? undefined : threadMeta?.lastObservedMessageCursor;
        const coversEqualTimestamps =
          hasObservedIds ||
          (!!threadLastObservedAt && boundaryCursor?.createdAt === new Date(threadLastObservedAt).toISOString());
        const startDate = threadLastObservedAt
          ? new Date(
              coversEqualTimestamps
                ? new Date(threadLastObservedAt)
                : new Date(new Date(threadLastObservedAt).getTime() + 1),
            )
          : undefined;
        const messages = !startDate
          ? await readThreadWindow(this.storage, thread.id, this.resourceId, historyWindow)
          : (
              await this.storage.listMessages({
                threadId: thread.id,
                resourceId: this.resourceId,
                perPage: false,
                orderBy: { field: 'createdAt', direction: 'ASC' },
                filter: startDate ? { dateRange: { start: startDate } } : undefined,
              })
            ).messages;
        for (const msg of messages) {
          if (msg.role === 'system') continue;
          if (startDate && boundaryCursor && isMessageAtOrBeforeCursor(msg, boundaryCursor)) continue;
          threadMessages.push(msg);
          threadOf.set(msg, thread.id);
        }
      }

      const kept = !record.lastObservedAt
        ? await trimToNewestWindow(threadMessages.sort(compareMessageTuples), historyWindow)
        : threadMessages;
      for (const msg of kept) {
        const msgThreadId = threadOf.get(msg)!;
        const threadMsgs = this.messagesByThread.get(msgThreadId) ?? [];
        threadMsgs.push(msg);
        this.messagesByThread.set(msgThreadId, threadMsgs);
      }
    }

    if (currentThreadMessages.length > 0) {
      const existingCurrentThreadMsgs = this.messagesByThread.get(currentThreadId) ?? [];
      const messageMap = new Map<string, MastraDBMessage>();

      for (const msg of existingCurrentThreadMsgs) {
        if (msg.id) messageMap.set(msg.id, msg);
      }
      for (const msg of currentThreadMessages) {
        if (msg.id) messageMap.set(msg.id, msg);
      }

      this.messagesByThread.set(currentThreadId, Array.from(messageMap.values()));
    }

    const observedMessageIds = new Set([
      ...this.deps.observedMessageIds,
      ...(Array.isArray(record.observedMessageIds) ? record.observedMessageIds : []),
      ...getDurableObservedMessageIds(record),
      ...(Array.isArray(record.bufferedMessageIds) ? record.bufferedMessageIds : []),
      ...getBufferedChunks(record).flatMap(chunk => chunk.messageIds ?? []),
    ]);
    for (const [tid, msgs] of this.messagesByThread) {
      const filtered = msgs.filter(m => !observedMessageIds.has(m.id));
      if (filtered.length > 0) {
        this.messagesByThread.set(tid, filtered);
      } else {
        this.messagesByThread.delete(tid);
      }
    }

    let totalMessages = 0;
    for (const msgs of this.messagesByThread.values()) {
      totalMessages += msgs.length;
    }

    if (totalMessages === 0) {
      return { messages: [] as MastraDBMessage[], existingObservations: '' };
    }

    const threshold = getMaxThreshold(this.observationConfig.messageTokens);

    for (const [threadId, msgs] of this.messagesByThread) {
      const tokens = await this.tokenCounter.countMessagesAsync(msgs);
      this.threadTokenCounts.set(threadId, tokens);
    }

    const threadsBySize = Array.from(this.messagesByThread.keys()).sort((a, b) => {
      return (this.threadTokenCounts.get(b) ?? 0) - (this.threadTokenCounts.get(a) ?? 0);
    });

    let accumulatedTokens = 0;
    const threadsToObserve: string[] = [];

    for (const threadId of threadsBySize) {
      const threadTokens = this.threadTokenCounts.get(threadId) ?? 0;
      if (accumulatedTokens >= threshold) break;
      threadsToObserve.push(threadId);
      accumulatedTokens += threadTokens;
    }

    if (threadsToObserve.length === 0) {
      return { messages: [] as MastraDBMessage[], existingObservations: '' };
    }

    this.threadOrder = sortThreadsByOldestMessage(
      new Map(threadsToObserve.map(tid => [tid, this.messagesByThread.get(tid) ?? []])),
    );

    for (const threadId of this.threadOrder) {
      const msgs = this.messagesByThread.get(threadId);
      if (msgs && msgs.length > 0) {
        this.threadsWithMessages.set(threadId, msgs);
      }
    }

    this.deps.emitDebugEvent({
      type: 'observation_triggered',
      timestamp: new Date(),
      threadId: this.threadOrder.join(','),
      resourceId: this.resourceId,
      previousObservations: record.activeObservations,
      messages: Array.from(this.threadsWithMessages.values())
        .flat()
        .map(m => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        })),
    });

    const freshRecord = await this.storage.getObservationalMemory(record.threadId, this.resourceId);
    const existingObservations = freshRecord?.activeObservations ?? record.activeObservations ?? '';

    const allMessages = Array.from(this.threadsWithMessages.values()).flat();
    return { messages: allMessages, existingObservations, contextRecord: freshRecord };
  }

  async emitStartMarkers(cycleId: string) {
    this.cycleId = cycleId;
    const allThreadIds = Array.from(this.threadsWithMessages.keys());

    for (const [threadId, msgs] of this.threadsWithMessages) {
      const lastMessage = msgs[msgs.length - 1];
      const tokensToObserve = await this.tokenCounter.countMessagesAsync(msgs);
      this.threadTokensToObserve.set(threadId, tokensToObserve);

      if (lastMessage?.id) {
        const startMarker = createObservationStartMarker({
          cycleId,
          operationType: 'observation',
          tokensToObserve,
          recordId: this.opts.record.id,
          threadId,
          threadIds: allThreadIds,
          config: this.getObservationMarkerConfig(),
        });
        await this.streamMarker(startMarker);
      }
    }
  }

  protected override readonly retriesPerThread = true;
  private observerContext = '';
  private wasTruncated = false;

  async observe(observerContext: string, _messages: MastraDBMessage[], wasTruncated: boolean) {
    this.observerContext = observerContext;
    this.wasTruncated = wasTruncated;
    const maxTokensPerBatch =
      this.observationConfig.maxTokensPerBatch ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.maxTokensPerBatch;
    const orderedThreadIds = this.threadOrder.filter(tid => this.threadsWithMessages.has(tid));

    const batches: Array<{ threadIds: string[]; threadMap: Map<string, MastraDBMessage[]> }> = [];
    let currentBatch: { threadIds: string[]; threadMap: Map<string, MastraDBMessage[]> } = {
      threadIds: [],
      threadMap: new Map(),
    };
    let currentBatchTokens = 0;

    for (const threadId of orderedThreadIds) {
      const msgs = this.threadsWithMessages.get(threadId)!;
      const threadTokens = this.threadTokenCounts.get(threadId) ?? 0;

      if (currentBatchTokens + threadTokens > maxTokensPerBatch && currentBatch.threadIds.length > 0) {
        batches.push(currentBatch);
        currentBatch = { threadIds: [], threadMap: new Map() };
        currentBatchTokens = 0;
      }

      currentBatch.threadIds.push(threadId);
      currentBatch.threadMap.set(threadId, msgs);
      currentBatchTokens += threadTokens;
    }

    if (currentBatch.threadIds.length > 0) {
      batches.push(currentBatch);
    }

    await this.observeBatches(batches);
    return {
      observations: '',
      usage: this.totalBatchUsage.totalTokens > 0 ? this.totalBatchUsage : undefined,
      providerMetadata: this.lastBatchProviderMetadata,
    };
  }

  private async observeBatches(batches: { threadIds: string[]; threadMap: Map<string, MastraDBMessage[]> }[]) {
    const batchResults = await Promise.all(
      batches.map(async batch => {
        return this.deps.observer.callMultiThread(
          this.observerContext,
          batch.threadMap,
          batch.threadIds,
          this.opts.abortSignal,
          this.opts.requestContext,
          this.priorMetadataByThread,
          this.opts.observabilityContext,
          undefined,
          { resourceId: this.opts.resourceId, trigger: this.opts.trigger },
          this.opts.record.observedTimezone,
          this.opts.agent,
          this.opts.currentModel,
          this.wasTruncated,
        );
      }),
    );

    for (const batchResult of batchResults) {
      for (const [threadId, result] of batchResult.results) {
        this.multiThreadResults.set(threadId, result);
      }
      if (batchResult.usage) {
        this.totalBatchUsage.inputTokens += batchResult.usage.inputTokens ?? 0;
        this.totalBatchUsage.outputTokens += batchResult.usage.outputTokens ?? 0;
        this.totalBatchUsage.totalTokens += batchResult.usage.totalTokens ?? 0;
      }
      if (batchResult.providerMetadata) {
        this.lastBatchProviderMetadata = batchResult.providerMetadata;
      }
    }
  }

  async process(_output: ObserverOutput, existingObservations: string): Promise<ProcessedObservation> {
    const { record } = this.opts;

    this.observationResults = [];
    for (const threadId of this.threadOrder) {
      const threadMessages = this.messagesByThread.get(threadId) ?? [];
      if (threadMessages.length === 0) continue;

      let result = this.multiThreadResults.get(threadId);
      if (!result) continue;

      const previousValues = getPriorExtractedValues(
        this.priorMetadataByThread.get(threadId),
        this.observationConfig.extractors,
      );
      const runHooks = (value: NonNullable<typeof result>) =>
        applyExtractorHooks({
          source: 'observer',
          extractors: value.extractors ?? this.observationConfig.extractors,
          values: value.extractedValues,
          failures: value.extractionFailures,
          previousValues,
          rawObservations: value.observations,
          recentMessages: () =>
            formatMessagesForObserver(threadMessages, {
              maxPartLength: 500,
              timeZone: this.opts.record.observedTimezone,
              includeReasoning: this.observationConfig.observeReasoning,
            }),
          threadId,
          resourceId: this.resourceId,
          mainAgent: this.opts.agent,
          memory: this.deps.memory,
          sendSignal: this.opts.agent
            ? async signal => {
                const delivery = this.opts.agent!.sendSignal(signal, {
                  resourceId: this.resourceId,
                  threadId,
                  ifActive: { behavior: 'deliver' },
                  ifIdle: { behavior: 'persist' },
                });
                await delivery.accepted;
                return delivery.signal;
              }
            : undefined,
          sendStateSignal: this.opts.sendStateSignal,
          writer: this.opts.writer,
          abortSignal: this.opts.abortSignal,
          requestContext: this.opts.requestContext,
          observationCommitted: this.observationCommitted,
        });
      let hookedValues;
      try {
        hookedValues = await runHooks(result);
      } catch (error) {
        if (!(error instanceof WorkingMemoryConflict)) throw error;
        this.opts.abortSignal?.throwIfAborted();
        // Earlier chats have already saved their changes. Refresh only this
        // chat against that text, without repeating their extractor hooks.
        for (const message of threadMessages) this.deps.observedMessageIds.delete(message.id);
        this.multiThreadResults.delete(threadId);
        await this.observeBatches([{ threadIds: [threadId], threadMap: new Map([[threadId, threadMessages]]) }]);
        result = this.multiThreadResults.get(threadId);
        if (!result) throw error;
        hookedValues = await runHooks(result);
      }
      this.observationResults.push({
        threadId,
        threadMessages,
        result: {
          ...result,
          extractedValues: hookedValues.values,
          extractionFailures: hookedValues.failures,
        },
      });
    }

    this.composedFrom = existingObservations;
    const processed = await this.compose(existingObservations, record);

    for (const [index, { threadId, threadMessages, result }] of this.observationResults.entries()) {
      this.deps.emitDebugEvent({
        type: 'observation_complete',
        timestamp: new Date(),
        threadId,
        resourceId: this.resourceId,
        observations: this.threadSections.get(threadId) ?? '',
        rawObserverOutput: result.observations,
        previousObservations: record.activeObservations,
        messages: threadMessages.map(m => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        })),
        usage: index === 0 && this.totalBatchUsage.totalTokens > 0 ? this.totalBatchUsage : undefined,
      });
    }

    return processed;
  }

  /**
   * Merge every observed thread's section into `existingObservations` (the head text). Resource
   * scope rewrites an existing same-day `<thread>` section in place, so the result is not an
   * append of the head text.
   */
  private async compose(
    existingObservations: string,
    baseRecord: ObservationalMemoryRecord,
  ): Promise<ProcessedObservation> {
    let currentObservations = existingObservations;
    let cycleObservationTokens = 0;
    const threadMetadataUpdates: ProcessedObservation['threadMetadataUpdates'] = [];

    for (const { threadId, threadMessages, result } of this.observationResults) {
      cycleObservationTokens += this.tokenCounter.countObservations(result.observations);

      // Each thread's new group is built once, so a recomposed commit indexes the group it wrote.
      if (!this.newGroups.has(threadId)) {
        this.newGroups.set(
          threadId,
          this.createObservationGroup(result.observations, buildMessageRange(threadMessages)),
        );
      }
      const threadSection = await this.wrapWithThreadTag(threadId, result.observations, this.newGroups.get(threadId));
      this.threadSections.set(threadId, threadSection);
      const threadLastObservedAt = this.getMaxMessageTimestamp(threadMessages);
      currentObservations = this.replaceOrAppendThreadSection(
        currentObservations,
        threadId,
        threadSection,
        threadLastObservedAt,
      );
      threadMetadataUpdates!.push({
        threadId,
        lastObservedAt: threadLastObservedAt.toISOString(),
        suggestedResponse: result.suggestedContinuation,
        currentTask: result.currentTask,
        threadTitle: result.threadTitle,
        extracted: result.extractedValues,
        extractionFailures: result.extractionFailures,
        extractors: result.extractors,
        lastObservedMessageCursor: getLastObservedMessageCursor(threadMessages),
      });
    }

    const observedMessages = this.observationResults.flatMap(r => r.threadMessages);
    const lastObservedAt = this.getMaxMessageTimestamp(observedMessages);
    const newMessageIds = observedMessages.map(m => m.id);
    const existingIds = Array.isArray(baseRecord.observedMessageIds) ? baseRecord.observedMessageIds : [];
    const observedMessageIds = [...new Set([...existingIds, ...newMessageIds])];
    const observationTokens = this.tokenCounter.countObservations(currentObservations);

    return {
      observations: currentObservations,
      observationTokens,
      cycleObservationTokens,
      observedMessageIds,
      lastObservedAt,
      threadMetadataUpdates,
    };
  }

  async persist(processed: ProcessedObservation): Promise<ObservationPersistOutcome> {
    const { record, resourceId } = this.opts;

    // Commit first. Per-thread cursors and completion markers below are what remove observed
    // messages from live context, so they may only follow a commit that landed on the head.
    // Never commit into a record created after this one was cleared.
    const head = await getLineageHead(this.storage, record);
    if (!head) {
      return { status: 'not-committed', reason: 'the observational memory record was cleared' };
    }
    const committed = await this.commitActiveObservationsToHead({
      processed,
      composedFrom: this.composedFrom,
      target: head,
      recompose: fresh => this.compose(fresh.activeObservations ?? '', fresh),
      cycleMessageIds: this.observationResults.flatMap(r => r.threadMessages.map(m => m.id)),
    });
    if (!committed) {
      return { status: 'not-committed', reason: 'the observational memory head kept changing during the commit' };
    }
    processed = committed.processed;
    // Index only the groups this commit added, before anything below can fail the cycle. A covered
    // cycle added nothing.
    if (!committed.alreadyCovered) {
      const added = this.observationResults.flatMap(({ threadId, threadMessages }) => {
        const group = this.newGroups.get(threadId);
        return group ? [{ group, threadId, observedAt: this.getMaxMessageTimestamp(threadMessages) }] : [];
      });
      await this.indexNewObservationGroups(added, resourceId, committed.record.id);
    }

    const threadUpdateMarkers: Array<ReturnType<typeof createThreadUpdateMarker>> = [];

    // A covered cycle wrote nothing; the instance that did commit owns each thread's title,
    // task, and cursor metadata, so this cycle's output must not overwrite them.
    if (processed.threadMetadataUpdates && !committed.alreadyCovered) {
      for (const update of processed.threadMetadataUpdates) {
        const thread = await this.storage.getThreadById({ threadId: update.threadId });
        if (thread) {
          const oldTitle = thread.title?.trim();
          const newTitle = resolveThreadTitleUpdate(thread, update.threadTitle);
          const shouldUpdateThreadTitle = newTitle !== undefined;
          const previousOmMetadata = getThreadOMMetadata(thread.metadata);
          const metadataUpdate = buildThreadMetadataFromExtractedValues(
            update.extractors ?? this.observationConfig.extractors,
            update.extracted,
          );
          const newMetadata = setThreadOMMetadata(thread.metadata, {
            lastObservedAt: update.lastObservedAt,
            suggestedResponse: metadataUpdate.suggestedResponse ?? update.suggestedResponse,
            currentTask: metadataUpdate.currentTask ?? update.currentTask,
            threadTitle: metadataUpdate.threadTitle ?? update.threadTitle,
            extracted: {
              ...(previousOmMetadata?.extracted ?? {}),
              ...(metadataUpdate.extracted ?? {}),
            },
            lastObservedMessageCursor: update.lastObservedMessageCursor,
          });
          this.opts.abortSignal?.throwIfAborted();
          await this.storage.patchThread({
            id: update.threadId,
            ...(shouldUpdateThreadTitle ? { title: newTitle } : {}),
            metadata: newMetadata,
          });

          if (shouldUpdateThreadTitle) {
            threadUpdateMarkers.push(
              createThreadUpdateMarker({
                cycleId: this.cycleId ?? crypto.randomUUID(),
                threadId: update.threadId,
                oldTitle,
                newTitle,
              }),
            );
          }
        }
      }
    }

    for (const marker of threadUpdateMarkers) {
      await this.streamMarker(marker);
    }

    return { status: 'committed', processed, record: committed.record, alreadyCovered: committed.alreadyCovered };
  }

  async emitEndMarkers(cycleId: string, processed: ProcessedObservation) {
    for (const obsResult of this.observationResults) {
      const { threadId, threadMessages, result } = obsResult;
      const lastMessage = threadMessages[threadMessages.length - 1];
      if (lastMessage?.id) {
        const tokensObserved =
          this.threadTokensToObserve.get(threadId) ?? (await this.tokenCounter.countMessagesAsync(threadMessages));
        const endMarker = createObservationEndMarker({
          cycleId,
          operationType: 'observation',
          startedAt: this.startedAt,
          tokensObserved,
          observationTokens: processed.cycleObservationTokens,
          observations: result.observations,
          currentTask: result.currentTask,
          suggestedResponse: result.suggestedContinuation,
          extractedValues: result.extractedValues,
          extractionFailures: result.extractionFailures,
          recordId: this.opts.record.id,
          threadId,
        });
        await this.streamMarker(endMarker);
      }
    }
  }

  async emitFailedMarkers(cycleId: string, error: unknown) {
    for (const [threadId, msgs] of this.threadsWithMessages) {
      const lastMessage = msgs[msgs.length - 1];
      if (lastMessage?.id) {
        const tokensAttempted = this.threadTokensToObserve.get(threadId) ?? 0;
        const failedMarker = createObservationFailedMarker({
          cycleId,
          operationType: 'observation',
          startedAt: this.startedAt,
          tokensAttempted,
          error,
          failurePolicy: this.observationConfig.failurePolicy,
          recordId: this.opts.record.id,
          threadId,
        });
        await this.streamMarker(failedMarker);
      }
    }
  }
}
