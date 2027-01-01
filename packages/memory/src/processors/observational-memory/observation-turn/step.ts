import type { MastraDBMessage, MessageList } from '@mastra/core/agent';
import { getThreadOMMetadata } from '@mastra/core/memory';
import type { StorageThreadType } from '@mastra/core/memory';

import { omDebug } from '../debug';
import { isOmModelExecutionError } from '../error';
import { filterObservedMessages, getObservableMessages } from '../message-utils';
import { getLastActivityFromMessages, getLatestStepParts } from '../observational-memory';
import { resolveRetentionFloor } from '../thresholds';
import { timePhase } from '../tracing';

import { selectSafeBufferPrefix } from './safe-buffer-prefix';
import type { ObservationTurn } from './turn';
import type { StepContext } from './types';

/**
 * Represents a single step in the agentic loop within an observation turn.
 *
 * Created via `turn.step(stepNumber)`. Call `prepare()` before the agent generates.
 * The previous step's output is finalized automatically when the next step is created
 * or when `turn.end()` is called.
 */
export class ObservationStep {
  private _prepared = false;
  private _context?: StepContext;
  /**
   * True when this step seeded an empty assistant response message for a step-0
   * observation. While set, the response-id rotation hook must NOT run — rotating
   * would orphan the seed (markers would sit on a message the agent never streams into).
   */
  private seededResponseMessage = false;
  /** Time `prepare()` spent per phase, for the `memory: recall` span. Repeats of a phase add up. */
  readonly phasesMs: Record<string, number> = {};

  constructor(
    private readonly turn: ObservationTurn,
    readonly stepNumber: number,
  ) {}

  /** Whether this step has been prepared. */
  get prepared() {
    return this._prepared;
  }

  /**
   * Serialize to a minimal, acyclic snapshot.
   *
   * The `turn` back-reference exists only so a step can read context off its parent turn at
   * runtime. It closes the `ObservationTurn._currentStep -> ObservationStep.turn` cycle, so
   * serializing it throws "Converting circular structure to JSON" (e.g. when a turn is stashed
   * in processor state that flows into a processor-workflow snapshot). The parent turn fully
   * owns the step, so omitting the back-reference is lossless.
   */
  toJSON() {
    return { stepNumber: this.stepNumber, prepared: this._prepared };
  }

  /** Step context from prepare(). Throws if prepare() hasn't been called. */
  get context(): StepContext {
    if (!this._context) throw new Error('Step not prepared yet — call prepare() first');
    return this._context;
  }

  /**
   * Prepare this step for agent generation.
   *
   * For step 0: activates buffered chunks, checks reflection, builds system message, filters observed.
   * For step > 0: checks thresholds, triggers buffer/observe, saves previous messages,
   * builds system message, filters observed.
   */
  async prepare(): Promise<StepContext> {
    return this.prepareWithTokenWrite();
  }

  /** @internal Direct turn callers do not persist processor progress. */
  async prepareWithTokenWrite(writeTokens?: (recordId: string, count: number) => Promise<void>): Promise<StepContext> {
    this.turn.abortSignal?.throwIfAborted();
    if (this._prepared) throw new Error(`Step ${this.stepNumber} already prepared`);

    const { threadId, resourceId, messageList } = this.turn;
    // Cast to any for internal access to private OM methods (Turn/Step are internal consumers)
    const om = this.turn.om;
    let activated = false;
    let observed = false;
    let buffered = false;
    let reflected = false;
    let didThresholdCleanup = false;
    let observerExchange: StepContext['observerExchange'];

    // ── Step 0: Activate buffered chunks ──────────────────────
    // In the threshold→blockAfter band activate() never waits on an in-flight buffer op: it
    // activates the stored chunks, and storage keeps a chunk appended meanwhile. Reflection below
    // may start a new generation while a buffer op is in flight; the op's chunk then lands on the
    // new head (storage resolves the head and carries chunks across the rollover).
    const step0Messages = this.stepNumber === 0 ? getObservableMessages(messageList) : [];
    if (this.stepNumber === 0) {
      const activation = await this.timed('activate', () =>
        om.activate({
          abortSignal: this.turn.abortSignal,
          threadId,
          resourceId,
          checkThreshold: true,
          messages: step0Messages,
          record: this.turn.record,
          currentModel: this.turn.actorModelContext,
          writer: this.turn.writer,
          messageList,
        }),
      );

      this.turn.setRecord(activation.record);
      if (activation.activated) {
        activated = true;
        if (activation.activatedMessageIds?.length) {
          messageList.removeByIds(activation.activatedMessageIds, { pruned: true });
        }
        await this.timed('resetBuffering', () =>
          om.resetBufferingState({
            threadId,
            resourceId,
            recordId: activation.record.id,
            abortSignal: this.turn.abortSignal,
          }),
        );
        await this.timed('refreshRecord', () => this.turn.refreshRecord());
      }

      // Check if reflection is needed (whether or not activation happened).
      // maybeReflect handles both sync (above full threshold) and async buffered
      // reflection (above bufferActivation point but below full threshold).
      const record = this.turn.record;
      const preReflectGeneration = record.generationCount;
      const obsTokens = record.observationTokenCount ?? 0;
      await this.timed('reflect', () =>
        om.reflector.maybeReflect({
          abortSignal: this.turn.abortSignal,
          record,
          observationTokens: obsTokens,
          threadId,
          writer: this.turn.writer,
          messageList,
          currentModel: this.turn.actorModelContext,
          requestContext: this.turn.requestContext,
          observabilityContext: this.turn.observabilityContext,
          lastActivityAt: getLastActivityFromMessages(getObservableMessages(messageList)),
          reflectionHooks: om.composeHooks(undefined, { threadId, resourceId, trigger: 'turn-sync' }),
          trigger: 'turn-sync',
        }),
      );
      await this.timed('refreshRecord', () => this.turn.refreshRecord());
      if (this.turn.record.generationCount > preReflectGeneration) {
        reflected = true;
      }
    }

    // ── Check for incomplete tool calls ────────────────────────
    // Tool calls (provider- or client-executed) may still be in state:'call'
    // while the agent loop continues. Threshold observation must not run until
    // they complete. Mid-loop buffering is NOT blocked here — it admits only
    // the safe completed prefix via selectSafeBufferPrefix below.
    const allMsgsForToolCheck = getObservableMessages(messageList);
    const lastMessage = allMsgsForToolCheck[allMsgsForToolCheck.length - 1];
    const pendingStepMessages = [...messageList.get.input.db(), ...messageList.get.response.db()];
    const latestStepParts = [
      ...getLatestStepParts(lastMessage?.content?.parts ?? []),
      ...pendingStepMessages.flatMap(msg => getLatestStepParts(msg.content?.parts ?? [])),
    ];
    const hasIncompleteToolCalls = latestStepParts.some(
      part => part?.type === 'tool-invocation' && (part as any).toolInvocation?.state === 'call',
    );
    omDebug(
      `[OM:deferred-check] hasIncompleteToolCalls=${hasIncompleteToolCalls}, latestStepPartsCount=${latestStepParts.length}`,
    );

    // ── Check thresholds + buffer trigger (all steps) ──────────
    let statusSnapshot = await this.timed('status', () =>
      om.getStatus({
        threadId,
        resourceId,
        record: this.turn.record,
        messages: getObservableMessages(messageList),
      }),
    );

    if (statusSnapshot.inAsyncObservationBand && !statusSnapshot.canActivate && !hasIncompleteToolCalls) {
      // In the band without a chunk per the turn's cached record. A background buffer op
      // may have persisted its chunk since the record was cached; refresh once so a ready
      // chunk is activated instead of lingering behind a newly started buffer op.
      await this.timed('refreshRecord', () => this.turn.refreshRecord());
      statusSnapshot = await this.timed('status', () =>
        om.getStatus({
          threadId,
          resourceId,
          record: this.turn.record,
          messages: getObservableMessages(messageList),
        }),
      );
    }

    // In the threshold→blockAfter band with a chunk ready, activate this step instead of
    // starting another buffer op.
    const activateBeforeBuffering =
      statusSnapshot.inAsyncObservationBand && statusSnapshot.canActivate && !hasIncompleteToolCalls;

    // Trigger buffering if interval boundary crossed (fire-and-forget, all steps).
    // A pending tool call on the newest message doesn't block the whole batch:
    // admit only the safe prefix before it — the same policy idle buffering
    // applies at turn end (see selectSafeBufferPrefix).
    if (statusSnapshot.shouldBuffer && !activateBeforeBuffering) {
      const allMessages = getObservableMessages(messageList);
      const boundaryCursor = await om.getBoundaryCursor(statusSnapshot.record, allMessages);
      const unobservedMessages = om.getUnobservedMessages(allMessages, statusSnapshot.record, {
        fallbackCursor: boundaryCursor,
      });

      // Seal, rotate, and persist candidates SYNCHRONOUSLY before the fire-and-forget
      // buffer call. The beforeBuffer callback inside buffer() only runs deep in its
      // async chain (after multiple awaits). Meanwhile, the step > 0 save below drains
      // response messages synchronously. If sealing/rotation happens after that drain,
      // the sealed messages get re-added as memory (unsealed) and all new content keeps
      // appending to the same assistant message — producing the "mega-message" bug.
      const generatedResponseIds = new Set(messageList.get.response.db().map(message => message.id));
      const candidates = om.getUnobservedMessages(unobservedMessages, statusSnapshot.record, {
        excludeBuffered: true,
        fallbackCursor: boundaryCursor,
      });
      const safeCandidates = selectSafeBufferPrefix(candidates);
      // Deferred = there were candidates but none can be buffered yet. Skip buffer()
      // entirely so the interval boundary isn't advanced and the next step retries.
      // When there simply are no candidates, still call buffer() (as before) so it
      // records the boundary and this interval doesn't re-trigger every step.
      const deferred = candidates.length > 0 && safeCandidates.length === 0;
      if (safeCandidates.length > 0) {
        this.turn.abortSignal?.throwIfAborted();
        om.sealMessagesForBuffering(safeCandidates);

        try {
          await this.turn.hooks?.onBufferChunkSealed?.();
        } catch (error) {
          omDebug(
            `[OM:buffer] onBufferChunkSealed hook failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        this.turn.abortSignal?.throwIfAborted();
        if (this.turn.memory) {
          const memory = this.turn.memory;
          await this.timed('save', () =>
            memory.persistMessages(
              safeCandidates,
              safeCandidates.filter(message => generatedResponseIds.has(message.id)).map(message => message.id),
              this.turn.observabilityContext,
            ),
          );
        }

        // Once a buffered chunk has been sealed and persisted, it should no longer
        // remain in the live response bucket. Move the exact same messages into
        // memory so later step-save drains don't pull them back out and grow them
        // again under the old response id. Input messages stay put: they don't grow,
        // and semantic recall embeds the turn's new user messages from the input bucket.
        const inputIds = new Set(messageList.get.input.db().map(msg => msg.id));
        const sealedOutput = safeCandidates.filter(msg => !inputIds.has(msg.id));
        messageList.removeByIds(sealedOutput.map(msg => msg.id));
        if (sealedOutput.length) messageList.add(sealedOutput, 'memory');
      }

      if (!deferred) {
        void om.trackBackgroundWork(
          om
            .buffer({
              threadId,
              resourceId,
              messages: safeCandidates,
              pendingTokens: statusSnapshot.pendingTokens,
              record: statusSnapshot.record,
              writer: this.turn.writer,
              agent: this.turn.agent,
              sendSignal: this.turn.sendSignal,
              sendStateSignal: this.turn.sendStateSignal,
              requestContext: this.turn.requestContext,
              currentModel: this.turn.actorModelContext,
              observabilityContext: this.turn.observabilityContext,
            })
            .catch((err: Error) => {
              omDebug(`[OM:buffer] fire-and-forget buffer failed: ${err?.message}`);
            }),
          { threadId, resourceId },
        );
        buffered = true;
      }
    }

    // ── Save messages + threshold observation ──────
    // Historically gated to step > 0 (pre-async-buffering relic, 27d7398c51). A single
    // over-threshold message at step 0 hit neither the buffer path (shouldBuffer then required
    // pendingTokens < threshold) nor this one — the #16523 dead zone. Now the block also
    // runs at step 0, but ONLY when observation is imminent, so buckets aren't drained on
    // turns where nothing will fire.
    // In the threshold→blockAfter band nothing may block: run the threshold pipeline only to
    // activate an already-buffered chunk (activate() doesn't wait on an in-flight buffer op in
    // the band). Without a ready chunk, defer to a later step.
    const bandDefersObservation = statusSnapshot.inAsyncObservationBand && !statusSnapshot.canActivate;
    const willObserveNow = statusSnapshot.shouldObserve && !hasIncompleteToolCalls && !bandDefersObservation;
    /**
     * In-flight message ids cleanup must never remove from live context: the turn's own
     * request, plus whatever the model has not read yet (the pending messages at step 0, the
     * previous step's output — e.g. a tool result — at step > 0).
     */
    let thread: StorageThreadType | null | undefined;
    let inFlightIds: string[] | undefined;
    if (this.stepNumber > 0 || willObserveNow) {
      if (this.stepNumber > 0) {
        // Save messages from previous step. Drain the buckets synchronously so nothing that lands
        // in the run's MessageList during the save (e.g. a background tool result) is cleared with
        // them. If the save fails, return the messages to their buckets for the end-of-turn save.
        const newInput = messageList.clear.input.db();
        const newOutput = messageList.clear.response.db();
        const messagesToSave = [...newInput, ...newOutput];
        // A message drained again only because OM markers were appended to it was already read.
        // A message drained on an earlier step can also change in place without returning to a
        // bucket — e.g. a background task result merged over its placeholder after the response
        // message id rotated. Its new parts are just as unread.
        const drainedIds = new Set(messagesToSave.map(msg => msg.id));
        const updatedEarlier = messageList.get.all
          .db()
          .filter(msg => !drainedIds.has(msg.id) && this.turn.drainedPartKeys.has(msg.id));
        const drainedKeys = new Map<string, Set<string>>();
        const unreadIds = [...messagesToSave, ...updatedEarlier]
          .filter(msg => {
            const keys = getPartKeys(msg);
            const seen = this.turn.drainedPartKeys.get(msg.id);
            drainedKeys.set(msg.id, new Set([...(seen ?? []), ...keys]));
            return !seen || keys.some(key => !seen.has(key));
          })
          .map(msg => msg.id);
        inFlightIds = [...new Set(unreadIds)];
        const save = async () => {
          if (!messagesToSave.length) return;
          messageList.add(messagesToSave, 'memory');
          try {
            await this.timed('save', () =>
              om.persistMessages(
                messagesToSave,
                threadId,
                resourceId,
                undefined,
                newOutput.map(message => message.id),
                this.turn.observabilityContext,
              ),
            );
          } catch (error) {
            restoreDrainedMessages(messageList, newInput, 'input');
            restoreDrainedMessages(messageList, newOutput, 'response');
            throw error;
          }
        };
        // Only a non-observing step already knows the record and count. Let the save
        // restore the buckets on failure, but settle its siblings before propagating it.
        if (willObserveNow) {
          await save();
        } else {
          const record = this.turn.record;
          // Enqueue first: the commit queue dispatches in a microtask. Count errors are non-fatal.
          const [, saved, hints] = await Promise.allSettled([
            writeTokens?.(record.id, statusSnapshot.pendingTokens),
            save(),
            record.threadId === threadId || record.activeObservations ? this.readThread(threadId) : undefined,
          ]);
          if (saved.status === 'rejected') throw saved.reason;
          if (hints.status === 'rejected') throw hints.reason;
          thread = hints.value;
        }
        // Record parts as seen only once the save succeeded: a failed save returns the messages
        // to their buckets, and a retry must still treat them as unread.
        for (const [id, keys] of drainedKeys) {
          this.turn.drainedPartKeys.set(id, keys);
        }
      } else {
        // Step 0: persist pending input WITHOUT draining the buckets. The input bucket is
        // read downstream by consumers that only see single-step turns after this point —
        // semantic recall embeds `messageList.get.input.db()` and the durable loop reads
        // the first input message for task tracking — so draining here would silently
        // starve them. Persisting alone is enough for post-observation cleanup to operate
        // on stored state; persistMessages is an upsert, so the step > 0 drain re-saving
        // these messages later is harmless.
        const pendingOutput = messageList.get.response.db();
        const pending = [...messageList.get.input.db(), ...pendingOutput];
        if (pending.length > 0) {
          await this.timed('save', () =>
            om.persistMessages(
              pending,
              threadId,
              resourceId,
              undefined,
              pendingOutput.map(message => message.id),
              this.turn.observabilityContext,
            ),
          );
        }
        // The in-flight prompt was just observed, but the model still needs it to answer —
        // protect it (and everything else pending) from cleanup by identity rather than
        // relying on the token-based retention floor, which resolves to 0 for sync-only,
        // resource-scope, and explicit `bufferActivation: 1` configs.
        inFlightIds = pending.map(msg => msg.id);
      }

      // Step-0 observation: seed an empty assistant message under the active response id
      // (after the persist above so it isn't flushed empty). Lifecycle markers land on it
      // via streamMarker → persistMarkerToMessage (targets the last assistant message),
      // and the agent's real response streams into the same id afterwards — markers never
      // land on a user message (binding constraint from PR #16612 review).
      if (this.stepNumber === 0 && willObserveNow && this.turn.responseMessageId) {
        const seed: MastraDBMessage = {
          id: this.turn.responseMessageId,
          role: 'assistant',
          content: { format: 2, parts: [] },
          type: 'text',
          createdAt: new Date(),
          threadId,
          resourceId,
        };
        messageList.add(seed, 'response');
        this.seededResponseMessage = true;
        omDebug(`[OM:step0] seeded response message ${seed.id} for step-0 observation markers`);
      }

      // Threshold observation (skip if tool calls pending)
      if (willObserveNow) {
        const preObsGeneration = this.turn.record.generationCount;
        const saveMsBefore = this.phasesMs.save ?? 0;
        const obsResult = await this.timed('observe', () =>
          this.runThresholdObservation(statusSnapshot.inAsyncObservationBand),
        ).finally(() => {
          // The seal save inside the observation is counted under `save`, so it is not counted twice.
          this.phasesMs.observe = (this.phasesMs.observe ?? 0) - ((this.phasesMs.save ?? 0) - saveMsBefore);
        });
        observerExchange = obsResult.observerExchange;
        if (obsResult.succeeded) {
          observed = true;
          didThresholdCleanup = true;

          // Cleanup after observation. The just-observed messages can include input and output the
          // model has not read yet — preserve those by identity (the token-based retention floor
          // resolves to 0 for sync-only, resource-scope, and explicit `bufferActivation: 1` configs,
          // so it cannot be relied on to keep them). Once the model has answered, the observed request
          // itself is not kept: the observations stand in for it, even mid-task.
          // Messages an earlier cleanup kept for the floor are observed too: this cleanup decides
          // again which of them stay, so the floor is re-applied over all of them.
          const observedIds = [...new Set([...(this.turn.floorRetained?.ids ?? []), ...obsResult.cleanupMessageIds])];
          const minRemaining = resolveRetentionFloor(
            om.getObservationConfig().bufferActivation ?? 1,
            statusSnapshot.threshold,
          );

          // Re-check right before removal: output merged in place while the Observer ran (e.g.
          // a background task result) has not been read either.
          const cleanupPreserveIds = [...(inFlightIds ?? []), ...this.changedSinceDrain(messageList)];
          await this.timed('cleanup', () =>
            om.cleanupMessages({
              threadId,
              resourceId,
              messages: messageList,
              observedMessageIds: observedIds,
              retentionFloor: minRemaining,
              preserveMessageIds: cleanupPreserveIds,
            }),
          );

          if (statusSnapshot.asyncObservationEnabled) {
            await this.timed('resetBuffering', () =>
              om.resetBufferingState({
                threadId,
                resourceId,
                recordId: obsResult.record.id,
                activatedMessageIds: obsResult.activatedMessageIds,
                abortSignal: this.turn.abortSignal,
              }),
            );
          }

          await this.timed('refreshRecord', () => this.turn.refreshRecord());
          // Observed messages cleanup kept for the floor. Ids it kept only because they were in
          // flight are left out: once the model has read them, the cursor may drop them.
          const remainingIds = new Set(getObservableMessages(messageList).map(msg => msg.id));
          const preservedIds = new Set(cleanupPreserveIds);
          this.turn.floorRetained = {
            ids: minRemaining > 0 ? observedIds.filter(id => remainingIds.has(id) && !preservedIds.has(id)) : [],
            lastObservedAt: this.turn.record.lastObservedAt?.getTime(),
          };
          if (this.turn.record.generationCount > preObsGeneration) {
            reflected = true;
          }
        }
      }

      // Re-fetch status after observation/cleanup for the snapshot
      statusSnapshot = await this.timed('status', () =>
        om.getStatus({
          threadId,
          resourceId,
          record: this.turn.record,
          messages: getObservableMessages(messageList),
        }),
      );
    }

    // ── Refresh cross-thread context (resource scope) ──────────
    const otherThreadsContext = await this.timed('otherThreadsContext', () => this.turn.refreshOtherThreadsContext());

    // The continuation hints and the fallback cursor come from the same thread row, so it is read once.
    const cursorThreadId = didThresholdCleanup ? undefined : this.turn.record.threadId;
    if (thread === undefined && cursorThreadId === threadId) thread = await this.readThread(threadId);

    // ── Build system messages (one per cache-stable chunk) ────
    const buildStartedAt = Date.now();
    const building = om.buildContextSystemMessages({
      threadId,
      resourceId,
      record: this.turn.record,
      unobservedContextBlocks: otherThreadsContext,
      thread,
    });
    // Timed also when it throws, like the other phases.
    const systemMessage = await building.finally(() => this.addPhase('buildSystemMessages', buildStartedAt));

    // ── Filter observed messages ──────────────────────────────
    if (!didThresholdCleanup) {
      const fallbackCursor = cursorThreadId
        ? getThreadOMMetadata((cursorThreadId === threadId ? thread : await this.readThread(cursorThreadId))?.metadata)
            ?.lastObservedMessageCursor
        : undefined;

      const pendingMessageIds = new Set(
        [...messageList.get.input.db(), ...messageList.get.response.db()]
          .map(msg => msg.id)
          .concat(inFlightIds ?? [], this.changedSinceDrain(messageList), this.floorRetainedIds())
          .filter(Boolean),
      );

      filterObservedMessages({
        messageList,
        record: this.turn.record,
        useMarkerBoundaryPruning: this.stepNumber === 0,
        fallbackCursor,
        preserveMessageIds: pendingMessageIds,
      });
    }

    this._context = {
      systemMessage,
      observerExchange,
      activated,
      observed,
      buffered,
      reflected,
      status: {
        pendingTokens: statusSnapshot.pendingTokens,
        threshold: statusSnapshot.threshold,
        effectiveObservationTokensThreshold: statusSnapshot.effectiveObservationTokensThreshold,
        shouldObserve: statusSnapshot.shouldObserve,
        shouldBuffer: statusSnapshot.shouldBuffer,
        shouldReflect: statusSnapshot.shouldReflect,
        canActivate: statusSnapshot.canActivate,
      },
    };
    this._prepared = true;
    return this._context;
  }

  private timed<T>(phase: string, work: () => Promise<T>): Promise<T> {
    return timePhase(this.phasesMs, phase, work);
  }

  private addPhase(phase: string, startedAt: number): void {
    this.phasesMs[phase] = (this.phasesMs[phase] ?? 0) + Date.now() - startedAt;
  }

  /** Reads the thread row for step preparation, timed as `threadRead`. */
  private readThread(threadId: string) {
    return this.timed('threadRead', () => this.turn.om.getStorage().getThreadById({ threadId }));
  }

  /** Ids cleanup kept for the retention floor, while nothing newer has been observed. */
  private floorRetainedIds(): string[] {
    const retained = this.turn.floorRetained;
    if (!retained || retained.lastObservedAt !== this.turn.record.lastObservedAt?.getTime()) return [];
    return retained.ids;
  }

  /** Ids of already-drained messages that now hold parts the model has not been sent. */
  private changedSinceDrain(messageList: MessageList): string[] {
    return messageList.get.all
      .db()
      .filter(msg => {
        const seen = this.turn.drainedPartKeys.get(msg.id);
        return seen !== undefined && getPartKeys(msg).some(key => !seen.has(key));
      })
      .map(msg => msg.id);
  }

  /**
   * Run the full threshold observation pipeline:
   * waitForBuffering → re-check → activate buffered chunks → reflect → observe
   * (sync fallback at blockAfter when async buffering is enabled)
   */
  private async runThresholdObservation(inAsyncObservationBand?: boolean): Promise<{
    succeeded: boolean;
    record: any;
    activatedMessageIds?: string[];
    /** Messages covered by this cycle (activated and/or sync-observed) to remove from context. */
    cleanupMessageIds: string[];
    observerExchange?: StepContext['observerExchange'];
  }> {
    const { threadId, resourceId, messageList } = this.turn;
    const om = this.turn.om;

    // Wait for any in-flight buffering to settle, then refresh the turn cache once.
    // In the threshold→blockAfter band this path is only entered to activate a ready
    // chunk — skip the wait so an in-flight buffer op (Observer call, indexing) or
    // reflection buffer op doesn't block the activation swap.
    if (!inAsyncObservationBand) {
      await om.waitForBuffering(threadId, resourceId, undefined, this.turn.abortSignal);
    }
    await this.turn.refreshRecord();

    // A step-0 seeded response message exists ONLY as a marker anchor in the live list.
    // It must never be part of the observation input: the sync strategy records
    // opts.messages ids as observed and seals the newest message — either would
    // seal/consume the active response message the agent is about to stream into.
    // (Nothing mutates the list between here and the observe call, so compute once.)
    const observableMessages = this.seededResponseMessage
      ? getObservableMessages(messageList).filter(msg => msg.id !== this.turn.responseMessageId)
      : getObservableMessages(messageList);

    // Re-check status with fresh state
    let status = await om.getStatus({
      threadId,
      resourceId,
      record: this.turn.record,
      messages: observableMessages,
    });

    if (!status.shouldObserve) {
      return { succeeded: false, record: status.record, cleanupMessageIds: [] };
    }

    // A large batch may leave an uncovered tail after activation. Drain buffered
    // chunks before sync observation so their messages are not observed twice.
    let pendingMessages = observableMessages;
    const activatedMessageIds: string[] = [];
    let activated = false;
    while (status.shouldObserve && status.canActivate) {
      const activation = await om.activate({
        abortSignal: this.turn.abortSignal,
        threadId,
        resourceId,
        record: this.turn.record,
        messages: pendingMessages,
        pendingTokens: status.pendingTokens,
        currentModel: this.turn.actorModelContext,
        writer: this.turn.writer,
        messageList,
      });
      this.turn.setRecord(activation.record);
      if (!activation.activated) {
        await this.turn.refreshRecord();
        status = await om.getStatus({
          threadId,
          resourceId,
          record: this.turn.record,
          messages: pendingMessages,
        });
        break;
      }

      activated = true;
      const ids = new Set(activation.activatedMessageIds ?? []);
      activatedMessageIds.push(...ids);
      pendingMessages = pendingMessages.filter(msg => !ids.has(msg.id));
      status = await om.getStatus({
        threadId,
        resourceId,
        record: this.turn.record,
        messages: pendingMessages,
      });
    }

    // Chunks still remain after activation (it stopped short of them): defer rather than
    // sync-observe newer messages ahead of older buffered ones. Keep prior activation cleanup.
    if (status.shouldObserve && status.canActivate) {
      return {
        succeeded: activated,
        record: this.turn.record,
        activatedMessageIds: activated ? activatedMessageIds : undefined,
        cleanupMessageIds: activatedMessageIds,
      };
    }

    if (activated) {
      // Check reflection after activation — use maybeReflect so that a
      // completed buffered reflection is activated instantly instead of
      // running a redundant sync reflection from scratch.
      const preReflectionRecord = this.turn.record;
      await om.reflector.maybeReflect({
        abortSignal: this.turn.abortSignal,
        record: preReflectionRecord,
        observationTokens: preReflectionRecord.observationTokenCount ?? 0,
        threadId,
        writer: this.turn.writer,
        messageList,
        currentModel: this.turn.actorModelContext,
        requestContext: this.turn.requestContext,
        observabilityContext: this.turn.observabilityContext,
        lastActivityAt: getLastActivityFromMessages(getObservableMessages(messageList)),
        reflectionHooks: om.composeHooks(undefined, { threadId, resourceId, trigger: 'turn-sync' }),
        trigger: 'turn-sync',
      });
      await this.turn.refreshRecord();
      const postActivationRecord = this.turn.record;
      status = await om.getStatus({
        threadId,
        resourceId,
        record: postActivationRecord,
        messages: pendingMessages,
      });

      if (!status.shouldObserve) {
        return {
          succeeded: true,
          record: postActivationRecord,
          activatedMessageIds,
          cleanupMessageIds: activatedMessageIds,
        };
      }
    }

    if (status.inAsyncObservationBand || status.canActivate) {
      return {
        succeeded: activated,
        record: this.turn.record,
        activatedMessageIds: activated ? activatedMessageIds : undefined,
        cleanupMessageIds: activatedMessageIds,
      };
    }

    // Sync observation — activation left the remaining messages at/above blockAfter
    // (or async buffering is disabled).
    let obsResult;
    try {
      obsResult = await om.observe({
        abortSignal: this.turn.abortSignal,
        threadId,
        resourceId,
        messages: pendingMessages,
        messageList,
        trigger: 'turn-sync',
        agent: this.turn.agent,
        sendSignal: this.turn.sendSignal,
        sendStateSignal: this.turn.sendStateSignal,
        requestContext: this.turn.requestContext,
        currentModel: this.turn.actorModelContext,
        writer: this.turn.writer,
        observabilityContext: this.turn.observabilityContext,
      });
    } catch (error) {
      if (
        om.config.observation.failurePolicy !== 'continue' ||
        !isOmModelExecutionError(error) ||
        error.failureKind !== 'observer-model'
      )
        throw error;
      return {
        succeeded: activated,
        record: this.turn.record,
        activatedMessageIds: activated ? activatedMessageIds : undefined,
        cleanupMessageIds: activatedMessageIds,
      };
    }

    if (obsResult.observed) {
      const observedMessageIds = new Set(observedIdsOf(obsResult.record));
      const liveMessages = getObservableMessages(messageList);
      let latestObservedIndex = -1;

      for (let i = liveMessages.length - 1; i >= 0; i--) {
        const message = liveMessages[i];
        if (message && observedMessageIds.has(message.id)) {
          latestObservedIndex = i;
          break;
        }
      }

      let messageToSeal = latestObservedIndex >= 0 ? liveMessages[latestObservedIndex] : undefined;
      // At step 0 the newest observed message is the fresh USER prompt (the seed is
      // excluded from observation). Sealing it would persist `sealed` metadata on a
      // user message, permanently routing any future same-id re-add through the
      // MessageList re-id branch. The seal exists to stop later streaming/buffering
      // from merging into observed ASSISTANT content — a user message needs no seal,
      // so skip it. Step > 0 is unaffected (input was drained before observation, so
      // the newest observed message there is the pre-drain state, same as main).
      if (this.stepNumber === 0 && messageToSeal?.role !== 'assistant') {
        messageToSeal = undefined;
      }
      const messagesToSeal = messageToSeal ? [messageToSeal] : [];
      this.turn.abortSignal?.throwIfAborted();
      om.sealMessagesForBuffering(messagesToSeal);

      // Suppress the response-id rotation when this step seeded the response message:
      // the seed holds the ACTIVE id so the agent's response merges into it; rotating
      // here would orphan the seed and its markers. (Suppression must live at this
      // invocation site — the hook is re-wired on every step via turn.addHooks.)
      if (this.seededResponseMessage) {
        omDebug('[OM:observe] skipping response-id rotation — step-0 seeded response message holds the active id');
      } else {
        try {
          await this.turn.hooks?.onSyncObservationComplete?.();
        } catch (error) {
          omDebug(
            `[OM:observe] onSyncObservationComplete hook failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (messagesToSeal.length > 0) {
        await this.timed('save', () =>
          om.persistMessages(messagesToSeal, threadId, resourceId, undefined, [], this.turn.observabilityContext),
        );
      }
    }

    return {
      succeeded: activated || obsResult.observed,
      record: obsResult.record,
      activatedMessageIds: activated ? activatedMessageIds : undefined,
      cleanupMessageIds: [
        ...new Set([...activatedMessageIds, ...(obsResult.observed ? observedIdsOf(obsResult.record) : [])]),
      ],
      observerExchange: om.observer.lastExchange,
    };
  }
}

/**
 * Move messages drained into the memory bucket back to `source` after a failed save. Messages that
 * have already left the memory bucket (a background tool result moves its message to `response`)
 * are left where they are. The list's current copy is re-added so changes made during the save
 * are kept.
 */
function restoreDrainedMessages(messageList: MessageList, drained: MastraDBMessage[], source: 'input' | 'response') {
  if (drained.length === 0) return;
  const stillQueued = new Set([...messageList.get.input.db(), ...messageList.get.response.db()].map(msg => msg.id));
  const ids = drained.map(msg => msg.id).filter(id => !stillQueued.has(id));
  for (const msg of messageList.removeByIds(ids)) {
    messageList.add(msg, source, { merge: false });
  }
}

/**
 * Identity keys of a message's non-marker parts. Tool parts are keyed by call id, state and result,
 * so a result merged in place into an existing tool-invocation part yields a new key. Bookkeeping
 * fields that change when a part is re-stamped are not part of the identity.
 */
export function getPartKeys(msg: MastraDBMessage): string[] {
  const seen = new Map<string, number>();
  return (msg.content.parts ?? []).flatMap(part => {
    if (part.type.startsWith('data-om-')) return [];
    let identity: string;
    if (part.type === 'tool-invocation') {
      identity = toolPartIdentity(part.toolInvocation);
    } else {
      const {
        providerMetadata: _providerMetadata,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...rest
      } = part as typeof part & {
        createdAt?: unknown;
        updatedAt?: unknown;
      };
      identity = JSON.stringify(rest);
    }
    // Ordinal keeps identical parts within one message distinct.
    const ordinal = seen.get(identity) ?? 0;
    seen.set(identity, ordinal + 1);
    return [`${identity}#${ordinal}`];
  });
}

type ToolInvocation = Extract<
  MastraDBMessage['content']['parts'][number],
  { type: 'tool-invocation' }
>['toolInvocation'];

/**
 * Serializing a tool result on every step is quadratic in turn length (each step rescans every drained
 * message), so the identity is cached per invocation object and reused while its state and result
 * reference are unchanged. A result merged in place replaces that reference and is re-serialized.
 */
const toolPartIdentityCache = new WeakMap<ToolInvocation, { state: string; result: unknown; identity: string }>();

function toolPartIdentity(invocation: ToolInvocation): string {
  const result = invocation.state === 'result' ? invocation.result : null;
  const cached = toolPartIdentityCache.get(invocation);
  if (cached && cached.state === invocation.state && cached.result === result) return cached.identity;
  const identity = JSON.stringify(['tool-invocation', invocation.toolCallId, invocation.state, result]);
  toolPartIdentityCache.set(invocation, { state: invocation.state, result, identity });
  return identity;
}

/** Storage that predates observedMessageIds can hand back a non-array value; treat it as none. */
function observedIdsOf(record: { observedMessageIds?: unknown }): string[] {
  return Array.isArray(record.observedMessageIds) ? record.observedMessageIds : [];
}
