import { ReadableStream } from 'node:stream/web';
import type { ActorSignal } from '@mastra/core/auth/ee';
import { ErrorCategory, ErrorDomain, getErrorFromUnknown, MastraError } from '@mastra/core/error';
import type { Mastra } from '@mastra/core/mastra';
import type { TracingContext, TracingOptions } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import type { RunFence, WorkflowsStorage } from '@mastra/core/storage';
import { WorkflowRunOutput, ChunkFrom } from '@mastra/core/stream';
import {
  createTimeTravelExecutionParams,
  Run,
  hydrateSerializedStepErrors,
  waitForSuspendedSnapshot,
} from '@mastra/core/workflows';
import type {
  ExecutionEngine,
  ExecutionGraph,
  OutputWriter,
  SerializedStepFlowEntry,
  Step,
  StepWithComponent,
  StreamEvent,
  TimeTravelContext,
  WorkflowEngineType,
  WorkflowResult,
  WorkflowRunStatus,
  WorkflowStreamEvent,
} from '@mastra/core/workflows';
import { NonRetriableError } from 'inngest';
import type { Inngest } from 'inngest';
import { subscribe } from 'inngest/realtime';
import type { Realtime } from 'inngest/realtime';
import {
  buildDurableResumeEventData,
  buildDurableTimeTravelEventData,
  buildDurableTriggerEventData,
  mergeResumeRequestContext,
  RESUME_CLAIM_DISPATCH_LEASE_MS,
} from './durable-event-payload';
import type { InngestEngineType } from './types';

// Statuses a cancel can still apply to. A finished run keeps its final status
// (success, failed, canceled, tripwire, bailed), but cancel must still cover a
// live run that is starting or blocked waiting for a resume.
const CANCELABLE_RUN_STATUSES: WorkflowRunStatus[] = [
  'running',
  'pending',
  'waiting',
  'suspended',
  'paused',
  'skipped',
];

const FINAL_SUSPENSION_WAIT_MS = 10_000;
const FINAL_SUSPENSION_POLL_MS = 50;

/** Whether `store` can hold resume claims: they need an atomic status change and a lease. */
async function holdsResumeClaims(store: WorkflowsStorage): Promise<boolean> {
  if (!store.supportsConcurrentUpdates?.()) return false;
  return Promise.resolve()
    .then(() => store.supportsRunFencing())
    .catch(() => false);
}

export class InngestRun<
  TEngineType = InngestEngineType,
  TSteps extends Step<string, any, any, any, any, any, TEngineType>[] = Step<
    string,
    unknown,
    unknown,
    unknown,
    unknown,
    unknown,
    TEngineType
  >[],
  TState = unknown,
  TInput = unknown,
  TOutput = unknown,
  TRequestContext = unknown,
> extends Run<TEngineType, TSteps, TState, TInput, TOutput, TRequestContext> {
  private inngest: Inngest;
  serializedStepGraph: SerializedStepFlowEntry[];
  #mastra: Mastra;
  readonly #resumeClaimKey?: (runId: string) => string;

  constructor(
    params: {
      workflowId: string;
      runId: string;
      resourceId?: string;
      executionEngine: ExecutionEngine;
      executionGraph: ExecutionGraph;
      serializedStepGraph: SerializedStepFlowEntry[];
      mastra?: Mastra;
      retryConfig?: {
        attempts?: number;
        delay?: number;
      };
      cleanup?: () => void;
      workflowSteps: Record<string, StepWithComponent>;
      workflowEngineType: WorkflowEngineType;
      validateInputs?: boolean;
      /**
       * Run ownership key of the claim a resume holds on the run until the resumed segment ends (the
       * durable agent loop). Without it, resumes claim the run by its status alone.
       */
      resumeClaimKey?: (runId: string) => string;
    },
    inngest: Inngest,
  ) {
    super(params);
    this.inngest = inngest;
    this.serializedStepGraph = params.serializedStepGraph;
    this.#mastra = params.mastra!;
    this.#resumeClaimKey = params.resumeClaimKey;
  }

  #resumeAlreadyClaimedError() {
    return new MastraError({
      id: 'WORKFLOW_RESUME_ALREADY_CLAIMED',
      domain: ErrorDomain.MASTRA_WORKFLOW,
      category: ErrorCategory.USER,
      text: `This suspended workflow run was already resumed by another caller. Workflow "${this.workflowId}" run "${this.runId}" is no longer suspended.`,
      details: { workflowId: this.workflowId, runId: this.runId, expectedStatus: 'suspended' },
    });
  }

  /**
   * Get run output using hybrid approach: realtime subscription + polling fallback.
   * Resolves as soon as either method detects completion.
   */
  async getRunOutput(_eventId: string, maxWaitMs = 300000) {
    const storage = this.#mastra?.getStorage();
    const workflowsStore = await storage?.getStore('workflows');
    if (!workflowsStore) {
      throw new NonRetriableError(`Workflow storage is required to retrieve output for run ${this.runId}`);
    }
    return new Promise<any>((resolve, reject) => {
      let resolved = false;
      let unsubscribe: (() => void) | null = null;
      let pollTimeoutId: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // Ignore unsubscribe errors
          }
        }
        if (pollTimeoutId) {
          clearTimeout(pollTimeoutId);
        }
      };

      const handleResult = (result: any, _source: string) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          resolve(result);
        }
      };

      const handleError = (error: any, _source: string) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          reject(error);
        }
      };

      // Start realtime subscription for workflow-finish event
      let realtimeSubscriptionPromise: Promise<Realtime.Subscribe.CallbackSubscription> | null = null;

      const startRealtimeSubscription = async () => {
        try {
          realtimeSubscriptionPromise = subscribe({
            channel: `workflow:${this.workflowId}:${this.runId}`,
            topics: ['watch'],
            app: this.inngest,
            onMessage: async (message: any) => {
              if (resolved) return;

              const event = message.data;

              if (event?.type === 'workflow-finish') {
                // Got the finish event - load snapshot and resolve
                const snapshot = await workflowsStore?.loadWorkflowSnapshot({
                  workflowName: this.workflowId,
                  runId: this.runId,
                });
                if (snapshot?.context) {
                  snapshot.context = hydrateSerializedStepErrors(snapshot.context);
                }

                const realtimeResult: Record<string, unknown> = {
                  steps: snapshot?.context,
                  status: event.payload?.status ?? snapshot?.status,
                  input: (snapshot?.context as Record<string, unknown>)?.input,
                };
                const resultValue = event.payload?.result ?? snapshot?.result;
                if (resultValue !== undefined) realtimeResult.result = resultValue;
                const rawError = event.payload?.error ?? snapshot?.error;
                if (rawError) {
                  realtimeResult.error = getErrorFromUnknown(rawError, { serializeStack: false });
                }
                if (snapshot?.value !== undefined) realtimeResult.state = snapshot.value;
                const result = { output: { result: realtimeResult } };

                handleResult(result, 'realtime');
              }
            },
          });

          // Set unsubscribe immediately so cleanup can close the subscription even before setup resolves.
          unsubscribe = () => {
            realtimeSubscriptionPromise?.then(subscription => subscription.close()).catch(() => {});
          };

          await realtimeSubscriptionPromise;
        } catch {
          // Realtime subscription failed - polling will still work as fallback
        }
      };

      // Start polling by checking our own workflow snapshot store directly.
      // This avoids the Inngest runs API which has a 15-second response cache.
      const startPolling = async () => {
        const startTime = Date.now();

        const poll = async () => {
          if (resolved) {
            return;
          }
          if (Date.now() - startTime >= maxWaitMs) {
            handleError(new NonRetriableError(`Workflow did not complete within ${maxWaitMs}ms`), 'polling-timeout');
            return;
          }

          try {
            const snapshot = await workflowsStore.loadWorkflowSnapshot({
              workflowName: this.workflowId,
              runId: this.runId,
            });

            // Still running or in an intermediate state — schedule next poll
            // 'running' = initial state, 'waiting' = sleeping/waiting, 'pending' = not yet started
            if (
              !snapshot ||
              snapshot.status === 'running' ||
              snapshot.status === 'waiting' ||
              snapshot.status === 'pending'
            ) {
              pollTimeoutId = setTimeout(poll, 150 + Math.random() * 100);
              return;
            }

            if (snapshot.context) {
              snapshot.context = hydrateSerializedStepErrors(snapshot.context);
            }

            const pollingResult: Record<string, unknown> = {
              steps: snapshot.context,
              status: snapshot.status,
              input: (snapshot.context as Record<string, unknown>)?.input,
            };
            if (snapshot.result !== undefined) pollingResult.result = snapshot.result;
            if (snapshot.error !== undefined) {
              pollingResult.error = getErrorFromUnknown(snapshot.error, { serializeStack: false });
            }
            if (snapshot.value !== undefined) pollingResult.state = snapshot.value;

            handleResult({ output: { result: pollingResult } }, `polling-${snapshot.status}`);
          } catch (error) {
            if (error instanceof NonRetriableError) {
              handleError(error, 'polling-non-retriable');
              return;
            }
            handleError(
              new NonRetriableError(
                `Failed to poll workflow status: ${error instanceof Error ? error.message : String(error)}`,
              ),
              'polling-error',
            );
          }
        };

        // Start first poll
        void poll();
      };

      // Start both in parallel
      void startRealtimeSubscription();
      void startPolling();
    });
  }

  async cancel() {
    const storage = this.#mastra?.getStorage();

    // A cancel can arrive after the run already finished (a retried or late
    // cancel event). Leave a finished run's final status and results untouched.
    if (await this.hasReachedTerminalStatus()) return;

    await this.inngest.send({
      name: `cancel.workflow.${this.workflowId}`,
      data: {
        runId: this.runId,
      },
    });

    const workflowsStore = await storage?.getStore('workflows');
    const snapshot = await workflowsStore?.loadWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
    });
    if (snapshot) {
      await workflowsStore?.persistWorkflowSnapshot({
        workflowName: this.workflowId,
        runId: this.runId,
        resourceId: this.resourceId,
        snapshot: {
          ...snapshot,
          status: 'canceled' as any,
          value: snapshot.value,
        },
        // Only mark the run canceled while it is still live. The run can finish
        // between the check above and this write, and the guard keeps that
        // finishing snapshot from being rewritten back to 'canceled'.
        expectedStatus: CANCELABLE_RUN_STATUSES,
      });
    }
  }

  async start(
    args: (TInput extends unknown
      ? {
          inputData?: TInput;
        }
      : {
          inputData: TInput;
        }) &
      (TState extends unknown
        ? {
            initialState?: TState;
          }
        : {
            initialState: TState;
          }) & {
        requestContext?: RequestContext<TRequestContext>;
        actor?: ActorSignal;
        outputWriter?: OutputWriter;
        tracingContext?: TracingContext;
        tracingOptions?: TracingOptions;
        outputOptions?: {
          includeState?: boolean;
          includeResumeLabels?: boolean;
        };
        perStep?: boolean;
      },
  ): Promise<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    return this._start(args);
  }

  /**
   * Starts the workflow execution without waiting for completion (fire-and-forget).
   * Returns immediately with the runId after sending the event to Inngest.
   * The workflow executes independently in Inngest.
   * Use this when you don't need to wait for the result or want to avoid polling failures.
   */
  async startAsync(
    args: (TInput extends unknown
      ? {
          inputData?: TInput;
        }
      : {
          inputData: TInput;
        }) &
      (TState extends unknown
        ? {
            initialState?: TState;
          }
        : {
            initialState: TState;
          }) & {
        requestContext?: RequestContext<TRequestContext>;
        actor?: ActorSignal;
        tracingOptions?: TracingOptions;
        outputOptions?: {
          includeState?: boolean;
          includeResumeLabels?: boolean;
        };
        perStep?: boolean;
      },
  ): Promise<{ runId: string }> {
    // Persist initial snapshot
    const workflowsStore = await this.#mastra.getStorage()?.getStore('workflows');
    await workflowsStore?.persistWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
      resourceId: this.resourceId,
      snapshot: {
        runId: this.runId,
        serializedStepGraph: this.serializedStepGraph,
        status: 'running',
        value: {},
        context: {} as any,
        activePaths: [],
        suspendedPaths: {},
        activeStepsPath: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      },
    });

    // Validate inputs
    const inputDataToUse = await this._validateInput(args.inputData);
    const initialStateToUse = await this._validateInitialState(args.initialState ?? ({} as TState));

    // Send event to Inngest (fire-and-forget)
    const eventOutput = await this.inngest.send({
      name: `workflow.${this.workflowId}`,
      data: buildDurableTriggerEventData({
        inputData: inputDataToUse,
        initialState: initialStateToUse,
        runId: this.runId,
        resourceId: this.resourceId,
        outputOptions: args.outputOptions,
        tracingOptions: args.tracingOptions,
        requestContext: args.requestContext,
        actor: args.actor,
        perStep: args.perStep,
      }),
    });

    const eventId = eventOutput.ids[0];
    if (!eventId) {
      throw new Error('Event ID is not set');
    }

    // Return immediately - NO POLLING
    return { runId: this.runId };
  }

  async _start({
    inputData,
    initialState,
    outputOptions,
    tracingOptions,
    format,
    requestContext,
    actor,
    perStep,
  }: {
    inputData?: TInput;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    initialState?: TState;
    tracingOptions?: TracingOptions;
    outputOptions?: {
      includeState?: boolean;
      includeResumeLabels?: boolean;
    };
    format?: 'legacy' | 'vnext' | undefined;
    perStep?: boolean;
  }): Promise<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    const workflowsStore = await this.#mastra.getStorage()?.getStore('workflows');
    await workflowsStore?.persistWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
      resourceId: this.resourceId,
      snapshot: {
        runId: this.runId,
        serializedStepGraph: this.serializedStepGraph,
        status: 'running',
        value: {},
        context: {} as any,
        activePaths: [],
        suspendedPaths: {},
        activeStepsPath: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      },
    });

    const inputDataToUse = await this._validateInput(inputData);
    const initialStateToUse = await this._validateInitialState(initialState ?? ({} as TState));

    const eventName = `workflow.${this.workflowId}`;

    const eventOutput = await this.inngest.send({
      name: eventName,
      data: buildDurableTriggerEventData({
        inputData: inputDataToUse,
        initialState: initialStateToUse,
        runId: this.runId,
        resourceId: this.resourceId,
        outputOptions,
        tracingOptions,
        format,
        requestContext,
        actor,
        perStep,
      }),
    });

    const eventId = eventOutput.ids[0];
    if (!eventId) {
      throw new Error('Event ID is not set');
    }

    const runOutput = await this.getRunOutput(eventId);
    const result = runOutput?.output?.result;

    this.hydrateFailedResult(result);

    // Only include state when explicitly requested, matching core engine behavior
    if (!outputOptions?.includeState) {
      delete result.state;
    }

    if (result.status !== 'suspended') {
      this.cleanup?.();
    }
    return result;
  }

  async resume<TResume>(params: {
    resumeData?: TResume;
    step?:
      | Step<string, any, any, TResume, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, any, TResume, any>]
      | string
      | string[];
    label?: string;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    perStep?: boolean;
  }): Promise<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    const p = this._resume(params).then(result => {
      if (result.status !== 'suspended') {
        this.closeStreamAction?.().catch(() => {});
      }

      return result;
    });

    this.executionResults = p;
    return p;
  }

  /**
   * Performs all resume preparation and dispatches the resume event to Inngest,
   * but does NOT wait for the workflow result. Shared by `_resume()` (which polls
   * for the result afterwards) and `resumeAsync()` (which returns immediately).
   *
   * Send-time failures (invalid resume data, event send failure) reject synchronously,
   * and the snapshot is rolled back to its prior state on send failure.
   */
  async _resumeAndSendEvent<TResume>(params: {
    resumeData?: TResume;
    step?:
      | Step<string, any, any, TResume, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, any, TResume, any>]
      | string
      | string[];
    label?: string;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    perStep?: boolean;
  }): Promise<{ eventId: string }> {
    const storage = this.#mastra?.getStorage();

    const workflowsStore = await storage?.getStore('workflows');
    if (!workflowsStore) {
      throw new NonRetriableError(`Workflow storage is required to resume run ${this.runId}`);
    }
    // A step can call resume() right after suspend(), before the suspended snapshot is
    // persisted, so wait briefly while the run is still running/pending (as core resume does).
    let snapshot = await waitForSuspendedSnapshot(workflowsStore, this.workflowId, this.runId);
    const claimKey = this.#resumeClaimKey?.(this.runId);
    const claimStore = claimKey && (await holdsResumeClaims(workflowsStore)) ? workflowsStore : undefined;
    let owner = claimStore && claimKey ? await claimStore.getRunOwnership({ runId: claimKey }) : null;
    if (claimKey) {
      // The engine saves a suspension while its step parks, and the workflow function saves it again,
      // last and with `activePaths: []`, once it returns. A claim on the earlier write is overwritten
      // by the last one (#27925). A segment that parked again also holds its claim until just after
      // that last write.
      const deadline = Date.now() + FINAL_SUSPENSION_WAIT_MS;
      while (
        snapshot?.status === 'suspended' &&
        (snapshot.activePaths?.length || owner?.live) &&
        Date.now() < deadline
      ) {
        await new Promise(resolve => setTimeout(resolve, FINAL_SUSPENSION_POLL_MS));
        snapshot = await workflowsStore.loadWorkflowSnapshot({ workflowName: this.workflowId, runId: this.runId });
        owner = claimStore && claimKey ? await claimStore.getRunOwnership({ runId: claimKey }) : null;
      }
    }
    if (!snapshot) {
      throw new NonRetriableError(`Cannot resume run ${this.runId}: snapshot not found`);
    }
    if (owner?.live) {
      throw this.#resumeAlreadyClaimedError();
    }
    // A claimed run is `running` with the suspension it was claimed on. With no live lease, the
    // resume that claimed it died before its segment started, so this resume takes it over.
    const takeover =
      !!claimStore && snapshot.status === 'running' && Object.keys(snapshot.suspendedPaths ?? {}).length > 0;

    // Only a suspended run can be resumed. Resuming any other run would overwrite its
    // saved result or error with a fresh 'running' snapshot and dispatch another execution.
    if (snapshot.status !== 'suspended' && !takeover) {
      throw new MastraError({
        id: 'WORKFLOW_RUN_NOT_SUSPENDED',
        domain: ErrorDomain.MASTRA_WORKFLOW,
        category: ErrorCategory.USER,
        text: 'This workflow run was not suspended',
        details: { workflowId: this.workflowId, runId: this.runId, status: snapshot.status },
      });
    }

    // Support label-based resume: look up step from resumeLabels
    const snapshotResumeLabel = params.label ? snapshot.resumeLabels?.[params.label] : undefined;
    const stepParam = snapshotResumeLabel?.stepId ?? params.step;

    let steps: string[] = [];
    if (stepParam) {
      if (typeof stepParam === 'string') {
        steps = stepParam.split('.');
      } else {
        steps = (Array.isArray(stepParam) ? stepParam : [stepParam]).map(step =>
          typeof step === 'string' ? step : step?.id,
        );
      }
    } else {
      // Without a step, resume the one suspended step, down to its nested leaf, as core's resume does.
      const suspendedStepPaths = Object.keys(snapshot.suspendedPaths ?? {}).flatMap(stepId => {
        const stepResult = snapshot.context?.[stepId] as { status?: string; suspendPayload?: any } | undefined;
        if (stepResult?.status !== 'suspended') return [];
        const nestedPath = stepResult.suspendPayload?.__workflow_meta?.path;
        return [Array.isArray(nestedPath) ? [stepId, ...nestedPath] : [stepId]];
      });
      if (suspendedStepPaths.length === 0) {
        throw new Error('No suspended steps found in this workflow run');
      }
      if (suspendedStepPaths.length > 1) {
        const pathStrings = suspendedStepPaths.map(path => `[${path.join(', ')}]`);
        throw new Error(
          `Multiple suspended steps found: ${pathStrings.join(', ')}. ` +
            'Please specify which step to resume using the "step" parameter.',
        );
      }
      steps = suspendedStepPaths[0]!;
    }

    const suspendedStep = this.workflowSteps[steps?.[0] ?? ''];

    const resumeDataToUse = await this._validateResumeData(params.resumeData, suspendedStep);

    // Merge persisted requestContext from snapshot with any new values from params
    const mergedRequestContext = mergeResumeRequestContext((snapshot as any)?.requestContext, params.requestContext);

    // The claim lease is the mutex between resumes: racing claimers read the same generation, so only
    // one gets it. The resumed segment holds it until it ends.
    let claim: RunFence | undefined;
    if (claimStore && claimKey) {
      const ownerId = `${globalThis.crypto.randomUUID()}/${params.label ?? ''}`;
      const lease = await claimStore.claimRunOwnership({
        runId: claimKey,
        ownerId,
        leaseMs: RESUME_CLAIM_DISPATCH_LEASE_MS,
        expectedGeneration: owner?.generation ?? 0,
      });
      if (!lease.acquired) throw this.#resumeAlreadyClaimedError();
      claim = { runId: claimKey, generation: lease.record.generation, ownerId };
      // Every suspension persist rewrites the timestamp, so a changed one means another resume ran
      // and parked the run again after `snapshot` was read. That newer suspension is not ours.
      const current = await workflowsStore.loadWorkflowSnapshot({ workflowName: this.workflowId, runId: this.runId });
      if (current?.timestamp !== snapshot.timestamp) {
        await claimStore.releaseRunOwnership(claim);
        throw this.#resumeAlreadyClaimedError();
      }
    }

    // Mark the snapshot as 'running' before sending the event so that
    // snapshot-based polling doesn't return the stale suspended/paused result.
    // The write only applies while the run is still suspended, so when two resumes race,
    // stores with guarded snapshot writes let exactly one of them dispatch the event.
    const claimed = await workflowsStore.persistWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
      resourceId: this.resourceId,
      snapshot: {
        ...snapshot,
        status: 'running',
        result: undefined,
        error: undefined,
        timestamp: Date.now(),
      } as any,
      expectedStatus: takeover ? 'running' : 'suspended',
    });

    if (claimed === false) {
      if (claim) await claimStore?.releaseRunOwnership(claim);
      throw this.#resumeAlreadyClaimedError();
    }

    let eventOutput;
    try {
      eventOutput = await this.inngest.send({
        // The id names the suspension and the claim on it, so Inngest accepts one resume event per
        // claim even when the event is delivered twice. A takeover is a new claim, so its event runs.
        ...(claim && snapshot.timestamp
          ? { id: `${this.runId}:resume:${snapshot.timestamp}:${claim.generation}` }
          : {}),
        name: `workflow.${this.workflowId}`,
        data: buildDurableResumeEventData({
          inputData: resumeDataToUse,
          runId: this.runId,
          workflowId: this.workflowId,
          resume: {
            steps,
            resumePayload: resumeDataToUse,
            resumePath: steps?.[0] ? (snapshot?.suspendedPaths?.[steps?.[0]] as any) : undefined,
            label: params.label,
            // A label can name one item of a foreach; only that item resumes, as in core's resume.
            forEachIndex: snapshotResumeLabel?.foreachIndex,
            claim,
          },
          requestContext: mergedRequestContext,
          actor: params.actor,
          perStep: params.perStep,
        }),
      });
    } catch (err) {
      // Rollback: restore the original snapshot so the run isn't stuck in 'running'.
      // The rollback itself can fail (e.g. transient storage error); log it but
      // always rethrow the original error so the underlying failure isn't masked.
      try {
        await workflowsStore.persistWorkflowSnapshot({
          workflowName: this.workflowId,
          runId: this.runId,
          resourceId: this.resourceId,
          snapshot: snapshot as any,
        });
      } catch (rollbackErr) {
        console.error('Failed to rollback snapshot during resume error recovery:', rollbackErr);
      }
      if (claim) await claimStore?.releaseRunOwnership(claim).catch(() => {});
      throw err;
    }

    const eventId = eventOutput.ids[0];
    if (!eventId) {
      throw new Error('Event ID is not set');
    }

    return { eventId };
  }

  async _resume<TResume>(params: {
    resumeData?: TResume;
    step?:
      | Step<string, any, any, TResume, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, any, TResume, any>]
      | string
      | string[];
    label?: string;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    perStep?: boolean;
  }): Promise<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    const { eventId } = await this._resumeAndSendEvent(params);
    const runOutput = await this.getRunOutput(eventId);
    const result = runOutput?.output?.result;
    this.hydrateFailedResult(result);
    if (result.status !== 'suspended') {
      this.cleanup?.();
    }
    return result;
  }

  /**
   * Resumes a suspended workflow without waiting for completion (fire-and-forget).
   * Returns immediately with the runId after sending the resume event to Inngest.
   * The workflow continues executing independently in Inngest.
   *
   * Mirrors `startAsync()`: send-time failures (invalid resume data, event send
   * failure) still reject synchronously and roll back the snapshot, but the result
   * is never polled via `getRunOutput()`. This avoids the polling-based 404 race when
   * you don't need the resolved result inline.
   *
   * NOTE: this is exposed over HTTP / the client SDK as `resume-no-wait` / `resumeNoWait()`,
   * not `resumeAsync`, because the existing `resumeAsync()` client/server surface awaits the
   * full workflow result. TODO(v2): consolidate so `resumeAsync` consistently means
   * fire-and-forget across core, client SDK and HTTP routes (breaking change deferred to v2).
   */
  async resumeAsync<TResume>(params: {
    resumeData?: TResume;
    step?:
      | Step<string, any, any, TResume, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, any, TResume, any>]
      | string
      | string[];
    label?: string;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    perStep?: boolean;
  }): Promise<{ runId: string }> {
    await this._resumeAndSendEvent(params);
    // Return immediately - NO POLLING
    return { runId: this.runId };
  }

  async timeTravel<TInput>(params: {
    inputData?: TInput;
    resumeData?: any;
    initialState?: TState;
    step:
      | Step<string, any, TInput, any, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, TInput, any, any>]
      | string
      | string[];
    context?: TimeTravelContext<any, any, any, any>;
    nestedStepsContext?: Record<string, TimeTravelContext<any, any, any, any>>;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    tracingOptions?: TracingOptions;
    outputOptions?: {
      includeState?: boolean;
      includeResumeLabels?: boolean;
    };
    perStep?: boolean;
  }): Promise<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    const p = this._timeTravel(params).then(result => {
      if (result.status !== 'suspended') {
        this.closeStreamAction?.().catch(() => {});
      }

      return result;
    });

    this.executionResults = p;
    return p;
  }

  async _timeTravel<TInput>(params: {
    inputData?: TInput;
    resumeData?: any;
    initialState?: TState;
    step:
      | Step<string, any, TInput, any, any>
      | [...Step<string, any, any, any, any>[], Step<string, any, TInput, any, any>]
      | string
      | string[];
    context?: TimeTravelContext<any, any, any, any>;
    nestedStepsContext?: Record<string, TimeTravelContext<any, any, any, any>>;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    tracingOptions?: TracingOptions;
    outputOptions?: {
      includeState?: boolean;
      includeResumeLabels?: boolean;
    };
    perStep?: boolean;
  }) {
    if (!params.step || (Array.isArray(params.step) && params.step?.length === 0)) {
      throw new Error('Step is required and must be a valid step or array of steps');
    }

    let steps: string[] = [];
    if (typeof params.step === 'string') {
      steps = params.step.split('.');
    } else {
      steps = (Array.isArray(params.step) ? params.step : [params.step]).map(step =>
        typeof step === 'string' ? step : step?.id,
      );
    }

    if (steps.length === 0) {
      throw new Error('No steps provided to timeTravel');
    }

    const storage = this.#mastra?.getStorage();
    const workflowsStore = await storage?.getStore('workflows');
    if (!workflowsStore) {
      throw new NonRetriableError(`Workflow storage is required to time-travel run ${this.runId}`);
    }

    const snapshot = await workflowsStore.loadWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
    });

    let snapshotForRollback = snapshot;
    if (!snapshot) {
      const pendingSnapshot = {
        runId: this.runId,
        serializedStepGraph: this.serializedStepGraph,
        status: 'pending' as const,
        value: {},
        context: {} as any,
        activePaths: [] as number[],
        suspendedPaths: {},
        activeStepsPath: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      };
      await workflowsStore.persistWorkflowSnapshot({
        workflowName: this.workflowId,
        runId: this.runId,
        resourceId: this.resourceId,
        snapshot: pendingSnapshot,
      });
      snapshotForRollback = pendingSnapshot;
    }

    if (snapshot?.status === 'running') {
      throw new Error('This workflow run is still running, cannot time travel');
    }

    const inputDataToUse = (await this._resolveTimetravelInputData(params.inputData, steps)) as typeof params.inputData;

    const timeTravelData = createTimeTravelExecutionParams({
      steps,
      inputData: inputDataToUse,
      resumeData: params.resumeData,
      context: params.context,
      nestedStepsContext: params.nestedStepsContext,
      snapshot: (snapshot ?? { context: {} }) as any,
      graph: this.executionGraph,
      initialState: params.initialState,
      perStep: params.perStep,
    });

    // Save previous snapshot for rollback if send fails
    const previousSnapshot = snapshotForRollback;

    // Mark the snapshot as 'running' before sending the event so that
    // snapshot-based polling doesn't return the stale result from a previous run.
    await workflowsStore.persistWorkflowSnapshot({
      workflowName: this.workflowId,
      runId: this.runId,
      resourceId: this.resourceId,
      snapshot: {
        runId: this.runId,
        serializedStepGraph: this.serializedStepGraph,
        status: 'running',
        value: {},
        context: {} as any,
        activePaths: [],
        suspendedPaths: {},
        activeStepsPath: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      },
    });

    let eventOutput;
    try {
      eventOutput = await this.inngest.send({
        name: `workflow.${this.workflowId}`,
        data: buildDurableTimeTravelEventData({
          initialState: timeTravelData.state,
          runId: this.runId,
          workflowId: this.workflowId,
          stepResults: timeTravelData.stepResults,
          timeTravel: timeTravelData,
          tracingOptions: params.tracingOptions,
          outputOptions: params.outputOptions,
          requestContext: params.requestContext,
          actor: params.actor,
          perStep: params.perStep,
        }),
      });
    } catch (err) {
      // Rollback: restore the previous snapshot so the run isn't stuck in 'running'.
      // The rollback itself can fail (e.g. transient storage error); log it but
      // always rethrow the original error so the underlying failure isn't masked.
      if (previousSnapshot) {
        try {
          await workflowsStore.persistWorkflowSnapshot({
            workflowName: this.workflowId,
            runId: this.runId,
            resourceId: this.resourceId,
            snapshot: previousSnapshot as any,
          });
        } catch (rollbackErr) {
          console.error('Failed to rollback snapshot during time-travel error recovery:', rollbackErr);
        }
      }
      throw err;
    }

    const eventId = eventOutput.ids[0];
    if (!eventId) {
      throw new Error('Event ID is not set');
    }
    const runOutput = await this.getRunOutput(eventId);
    const result = runOutput?.output?.result;
    this.hydrateFailedResult(result);

    // Only include state when explicitly requested, matching core engine behavior
    if (!params.outputOptions?.includeState) {
      delete result.state;
    }

    return result;
  }

  watch(cb: (event: WorkflowStreamEvent) => void): () => void {
    let active = true;
    // Attach the rejection handler at creation: callers only unwatch once the run
    // finishes, and realtime is best-effort since run completion is also polled.
    const subscriptionPromise = subscribe({
      channel: `workflow:${this.workflowId}:${this.runId}`,
      topics: ['watch'],
      app: this.inngest,
      onMessage: (message: any) => {
        if (active) {
          cb(message.data);
        }
      },
    }).catch(error => {
      const message = `Inngest realtime watch subscription failed for workflow "${this.workflowId}" run "${this.runId}"`;
      const logger = this.#mastra?.getLogger();
      if (logger) {
        logger.warn(message, { error });
      } else {
        console.warn(message, error);
      }
      return undefined;
    });

    return () => {
      active = false;
      subscriptionPromise.then(subscription => subscription?.close()).catch(() => {});
    };
  }

  streamLegacy({
    inputData,
    requestContext,
    actor,
  }: { inputData?: TInput; requestContext?: RequestContext<TRequestContext>; actor?: ActorSignal } = {}): {
    stream: ReadableStream<StreamEvent>;
    getWorkflowState: () => Promise<WorkflowResult<TState, TInput, TOutput, TSteps>>;
  } {
    const { readable, writable } = new TransformStream<StreamEvent, StreamEvent>();

    const writer = writable.getWriter();
    // The legacy stream's start event is not part of the StreamEvent union.
    void writer.write({ type: 'start', payload: { runId: this.runId } } as unknown as StreamEvent);

    const unwatch = this.watch(async event => {
      try {
        const e: any = {
          ...event,
          type: event.type.replace('workflow-', ''),
        };

        if (e.type === 'step-output') {
          e.type = e.payload.output.type;
          e.payload = e.payload.output.payload;
        }
        // watch events are data stream events, so we need to cast them to the correct type
        await writer.write(e as any);
      } catch {}
    });

    this.closeStreamAction = async () => {
      await writer.write({
        type: 'finish',
        // @ts-expect-error - stream event type mismatch
        payload: { runId: this.runId },
      });
      unwatch();

      try {
        await writer.close();
      } catch (err) {
        console.error('Error closing stream:', err);
      } finally {
        writer.releaseLock();
      }
    };

    this.executionResults = this._start({ inputData, requestContext, actor, format: 'legacy' }).then(result => {
      if (result.status !== 'suspended') {
        this.closeStreamAction?.().catch(() => {});
      }

      return result;
    });

    return {
      stream: readable as ReadableStream<StreamEvent>,
      getWorkflowState: () => this.executionResults!,
    };
  }

  stream({
    inputData,
    requestContext,
    actor,
    tracingOptions,
    closeOnSuspend = true,
    initialState,
    outputOptions,
    perStep,
  }: {
    inputData?: TInput;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    tracingContext?: TracingContext;
    tracingOptions?: TracingOptions;
    closeOnSuspend?: boolean;
    initialState?: TState;
    outputOptions?: {
      includeState?: boolean;
      includeResumeLabels?: boolean;
    };
    perStep?: boolean;
  } = {}): WorkflowRunOutput<WorkflowResult<TState, TInput, TOutput, TSteps>> {
    if (this.closeStreamAction && this.streamOutput) {
      return this.streamOutput;
    }

    this.closeStreamAction = async () => {};

    const self = this;
    const stream = new ReadableStream<WorkflowStreamEvent>({
      async start(controller) {
        const unwatch = self.watch(async (event: WorkflowStreamEvent) => {
          const { type, from = ChunkFrom.WORKFLOW, payload } = event;
          controller.enqueue({
            type,
            runId: self.runId,
            from,
            payload: {
              stepName: (payload as unknown as { id: string })?.id,
              ...payload,
            },
          } as WorkflowStreamEvent);
        });

        self.closeStreamAction = async () => {
          unwatch();

          try {
            await controller.close();
          } catch (err) {
            console.error('Error closing stream:', err);
          }
        };

        const executionResultsPromise = self._start({
          inputData,
          requestContext,
          actor,
          // tracingContext, // We are not able to pass a reference to a span here, what to do?
          initialState,
          tracingOptions,
          outputOptions,
          format: 'vnext',
          perStep,
        });
        let executionResults;
        try {
          executionResults = await executionResultsPromise;

          if (closeOnSuspend) {
            // always close stream, even if the workflow is suspended
            // this will trigger a finish event with workflow status set to suspended
            self.closeStreamAction?.().catch(() => {});
          } else if (executionResults.status !== 'suspended') {
            self.closeStreamAction?.().catch(() => {});
          }
          if (self.streamOutput) {
            self.streamOutput.updateResults(
              executionResults as unknown as WorkflowResult<TState, TInput, TOutput, TSteps>,
            );
          }
        } catch (err) {
          self.streamOutput?.rejectResults(err as unknown as Error);
          self.closeStreamAction?.().catch(() => {});
        }
      },
    });

    this.streamOutput = new WorkflowRunOutput<WorkflowResult<TState, TInput, TOutput, TSteps>>({
      runId: this.runId,
      workflowId: this.workflowId,
      stream,
    });

    return this.streamOutput;
  }

  timeTravelStream<TTravelInput>({
    inputData,
    resumeData,
    initialState,
    step,
    context,
    nestedStepsContext,
    requestContext,
    actor,
    // tracingContext,
    tracingOptions,
    outputOptions,
    perStep,
  }: {
    inputData?: TTravelInput;
    initialState?: TState;
    resumeData?: any;
    step:
      | Step<string, any, any, any, any, any, TEngineType>
      | [...Step<string, any, any, any, any, any, TEngineType>[], Step<string, any, any, any, any, any, TEngineType>]
      | string
      | string[];
    context?: TimeTravelContext<any, any, any, any>;
    nestedStepsContext?: Record<string, TimeTravelContext<any, any, any, any>>;
    requestContext?: RequestContext<TRequestContext>;
    actor?: ActorSignal;
    tracingContext?: TracingContext;
    tracingOptions?: TracingOptions;
    outputOptions?: {
      includeState?: boolean;
      includeResumeLabels?: boolean;
    };
    perStep?: boolean;
  }) {
    this.closeStreamAction = async () => {};

    const self = this;
    const stream = new ReadableStream<WorkflowStreamEvent>({
      async start(controller) {
        const unwatch = self.watch(async (event: WorkflowStreamEvent) => {
          const { type, from = ChunkFrom.WORKFLOW, payload } = event;
          controller.enqueue({
            type,
            runId: self.runId,
            from,
            payload: {
              stepName: (payload as unknown as { id: string })?.id,
              ...payload,
            },
          } as WorkflowStreamEvent);
        });

        self.closeStreamAction = async () => {
          unwatch();

          try {
            controller.close();
          } catch (err) {
            console.error('Error closing stream:', err);
          }
        };
        const executionResultsPromise = self._timeTravel({
          inputData,
          step,
          context,
          nestedStepsContext,
          resumeData,
          initialState,
          requestContext,
          actor,
          tracingOptions,
          outputOptions,
          perStep,
        });

        self.executionResults = executionResultsPromise;

        let executionResults;
        try {
          executionResults = await executionResultsPromise;
          self.closeStreamAction?.().catch(() => {});

          if (self.streamOutput) {
            self.streamOutput.updateResults(executionResults);
          }
        } catch (err) {
          self.streamOutput?.rejectResults(err as unknown as Error);
          self.closeStreamAction?.().catch(() => {});
        }
      },
    });

    this.streamOutput = new WorkflowRunOutput<WorkflowResult<TState, TInput, TOutput, TSteps>>({
      runId: this.runId,
      workflowId: this.workflowId,
      stream,
    });

    return this.streamOutput;
  }

  /**
   * Hydrates errors in a failed workflow result back to proper Error instances.
   * This ensures error.cause chains and custom properties are preserved.
   */
  private hydrateFailedResult(result: WorkflowResult<TState, TInput, TOutput, TSteps>): void {
    if (result.status === 'failed') {
      // Ensure error is a proper Error instance with all properties preserved
      result.error = getErrorFromUnknown(result.error, { serializeStack: false });
      // Re-hydrate serialized errors in step results
      if (result.steps) {
        hydrateSerializedStepErrors(result.steps);
      }
    }
  }
}
