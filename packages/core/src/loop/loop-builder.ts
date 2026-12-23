import type { StepResult, ToolSet } from '@internal/ai-sdk-v5';
import { normalizeToolOutput } from '../agent/message-list/utils/unwrap-legacy-tool-output';
import type { MastraDBMessage } from '../memory';
import { getResumeTracingContext, InternalSpans, SpanType } from '../observability';
import { safeEnqueue } from '../stream/base';
import type { ChunkType } from '../stream/types';
import { ChunkFrom } from '../stream/types';
import type { createEventedWorkflow } from '../workflows/create';
import { createWorkflow } from '../workflows/create';
import { markFrameworkCondition } from '../workflows/framework-condition';
import type { Step } from '../workflows/step';
import type { OutputWriter, WorkflowStateTracingContext } from '../workflows/types';
import { createStep } from '../workflows/workflow';
import { BaseAgenticLoopBuilder } from './base-loop-builder';
import type { LoopContinuationPredicate, LoopStep, LoopWorkflow } from './base-loop-builder';
import type { LoopRuntime, MainLoopIterationState } from './loop-runtime';
import type { RunScopeContext } from './run-scope-access';
import { readScoped, writeScoped } from './run-scope-access';
import {
  CONTINUATION_STOP_CAUSE_KEY,
  DELEGATION_BAILED_KEY,
  DRAIN_PENDING_SIGNALS_KEY,
  FAILED_STEP_USAGE_KEY,
  RESOURCE_ID_KEY,
  STEP_ACTIVE_TOOLS_KEY,
  STEP_PROVIDER_METADATA_KEY,
  STEP_TOOLS_KEY,
  STEP_USAGE_KEY,
  STEP_WORKSPACE_KEY,
  THREAD_ID_KEY,
  TOOL_APPROVAL_VERDICTS_KEY,
} from './run-scope-keys';
import { decideContinuation } from './shared/continuation-core';
import { drainSignalsToTranscript } from './shared/steps/signal-drain-core';
import type { LoopRun } from './types';
import { createBackgroundTaskCheckStep } from './workflows/agentic-execution/background-task-check-step';
import { EagerToolExecutionCoordinator } from './workflows/agentic-execution/eager-tool-execution';
import { EarlyToolResultStream } from './workflows/agentic-execution/early-tool-result-stream';
import type { ToolCallOutput } from './workflows/agentic-execution/early-tool-result-stream';
import { createGoalStep } from './workflows/agentic-execution/goal-step';
import { createIsTaskCompleteStep } from './workflows/agentic-execution/is-task-complete-step';
import { createLLMExecutionStep } from './workflows/agentic-execution/llm-execution-step';
import { createLLMMappingStep } from './workflows/agentic-execution/llm-mapping-step';
import { resolveRunToolApprovalPolicy } from './workflows/agentic-execution/tool-approval-verdict';
import {
  normalizeToolCallConcurrency,
  resolveEmittedToolCallConcurrency,
  resolveToolCallConcurrency,
} from './workflows/agentic-execution/tool-call-concurrency';
import type { ToolCallForeachOptions } from './workflows/agentic-execution/tool-call-concurrency';
import { createToolCallStep } from './workflows/agentic-execution/tool-call-step';
import { pruneAgentLoopSnapshot } from './workflows/prune-snapshot';
import { llmIterationOutputSchema } from './workflows/schema';
import type { LLMIterationData } from './workflows/schema';

export type { LoopContinuationPredicate, LoopStep, LoopWorkflow } from './base-loop-builder';

export const AGENTIC_EXECUTION_WORKFLOW_ID = 'executionWorkflow';
export const AGENTIC_LOOP_WORKFLOW_ID = 'agentic-loop';

/**
 * Per-run params the main loop is built from. Mirrors the shape historically
 * accepted by `createAgenticLoopWorkflow` (a `LoopRun` plus the live stream
 * controller and output writer).
 */
export interface AgenticLoopBuilderParams<Tools extends ToolSet = ToolSet, OUTPUT = undefined> extends LoopRun<
  Tools,
  OUTPUT
> {
  controller: ReadableStreamDefaultController<ChunkType<OUTPUT>>;
  outputWriter: OutputWriter;
}

/**
 * Builds the agentic loop: an outer `dowhile` workflow wrapping a
 * single-iteration workflow of ten steps (LLM execution → tool calls →
 * mapping → background check → signal drain → isTaskComplete → goal).
 *
 * This is the main (in-process) agent loop. The durable loop implements the
 * same `BaseAgenticLoopBuilder` shape separately (see that class for why it
 * does not extend this one).
 */
export class AgenticLoopBuilder<Tools extends ToolSet = ToolSet, OUTPUT = undefined> extends BaseAgenticLoopBuilder {
  readonly #params?: AgenticLoopBuilderParams<Tools, OUTPUT>;

  /**
   * The main loop resolves everything from per-run params captured at
   * construction time. A subclass constructed without params throws on the
   * first method that touches `this.params`, so an incompletely-overridden
   * subclass fails loudly instead of silently running main-loop plumbing.
   */
  constructor(params?: AgenticLoopBuilderParams<Tools, OUTPUT>) {
    super();
    this.#params = params;
  }

  protected get params(): AgenticLoopBuilderParams<Tools, OUTPUT> {
    if (!this.#params) {
      throw new Error(
        'AgenticLoopBuilder: main-loop params accessed on a builder constructed without them. ' +
          'Engine subclasses that resolve their runtime elsewhere must override every method that reads `this.params`.',
      );
    }
    return this.#params;
  }

  /**
   * Which workflow engine the loop is composed on. The durable subclass
   * returns `createEventedWorkflow` when the evented engine is selected.
   */
  protected workflowFactory(): typeof createWorkflow | typeof createEventedWorkflow {
    return createWorkflow;
  }

  // ── Runtime hooks ──────────────────────────────────────────────────────
  // The plumbing seams engine subclasses override once, for every consumer,
  // instead of once per step.

  /**
   * Resolve the live, non-serializable view of the run that predicate (and,
   * as they hoist, step) bodies operate through — see {@link LoopRuntime}.
   * The main loop resolves everything from per-run params and RunScope; the
   * durable subclass resolves from serialized iteration state + the run
   * registry.
   *
   * `drainPendingSignals` is normalized here: each engine
   * pre-binds `runId`, so consumers call `rt.drainPendingSignals?.()` and the
   * underlying runtime defaults the scope to `'pending'`.
   */
  protected resolveRuntime(_predicateParams: unknown): LoopRuntime {
    const { _internal, runId, ...rest } = this.params;
    const scopeCtx: RunScopeContext = { mastra: rest.mastra, runId, _internal };
    const drainPendingSignals = readScoped(scopeCtx, DRAIN_PENDING_SIGNALS_KEY, 'drainPendingSignals');
    return {
      runId,
      agentId: rest.agentId,
      agentName: rest.agentName,
      threadId: readScoped(scopeCtx, THREAD_ID_KEY, 'threadId'),
      resourceId: readScoped(scopeCtx, RESOURCE_ID_KEY, 'resourceId'),
      maxSteps: rest.maxSteps,
      mastra: rest.mastra,
      logger: rest.logger,
      stopWhen: rest.stopWhen,
      onIterationComplete: rest.onIterationComplete,
      drainPendingSignals: drainPendingSignals ? scope => drainPendingSignals(runId, scope) : undefined,
    };
  }

  /**
   * Transport hook: deliver a chunk to the run's client-facing stream. The
   * main loop enqueues onto the live stream controller (closed-controller
   * safe); the durable subclass publishes through pubsub.
   */
  protected emitChunk(_runtime: LoopRuntime, chunk: unknown): void | Promise<void> {
    safeEnqueue(this.params.controller, chunk as ChunkType<OUTPUT>);
  }

  // ── Step factories ─────────────────────────────────────────────────────
  // Each delegates to today's step files unchanged. These are the hoisting
  // targets for the shared-core migration.

  protected llmExecutionStep(
    toolCallForeachOptions: ToolCallForeachOptions,
    eager?: { coordinator: EagerToolExecutionCoordinator; toolCallStep: LoopStep },
  ): LoopStep {
    return createLLMExecutionStep<Tools, OUTPUT>({
      ...this.params,
      toolCallForeachOptions,
      eagerCoordinator: eager?.coordinator,
      eagerToolCallStep: eager?.toolCallStep,
    });
  }

  protected toolCallStep(): LoopStep {
    return createToolCallStep<Tools, OUTPUT>({ ...this.params });
  }

  protected llmMappingStep(llmExecutionStep: LoopStep, earlyToolResults?: EarlyToolResultStream): LoopStep {
    return createLLMMappingStep<Tools, OUTPUT>({ ...this.params }, llmExecutionStep as any, earlyToolResults);
  }

  protected backgroundTaskCheckStep(): LoopStep {
    return createBackgroundTaskCheckStep<Tools, OUTPUT>({ ...this.params });
  }

  /**
   * Step ⑦ — drain signals queued while the iteration was running, seal and
   * rotate the response message, and force continuation so the LLM sees them.
   * Behavior lives in `drainSignalsToTranscript` (shared with the durable
   * override and both predicates' inline drains); this method
   * owns the main loop's live-`MessageList` plumbing and output projection.
   */
  protected signalDrainStep(): LoopStep {
    return createStep({
      id: 'signalDrainStep',
      inputSchema: llmIterationOutputSchema,
      outputSchema: llmIterationOutputSchema,
      execute: async stepParams => {
        const typedInput = stepParams.inputData as LLMIterationData<Tools, OUTPUT>;
        const rt = this.resolveRuntime(stepParams);
        const outcome = await drainSignalsToTranscript({
          drainPendingSignals: rt.drainPendingSignals,
          rotateResponseMessageId: sealMessageId => this.params.rotateResponseMessageId(sealMessageId),
          addSignal: signal => this.params.messageList.addSignal(signal),
          emitChunk: chunk => this.emitChunk(rt, chunk),
          sealMessageId: typedInput.stepResult?.messageId ?? typedInput.messageId,
          // Released default-loop contract: drain failures fail the run
          // (pre-unification signalDrainStep had no catch).
          errorPolicy: 'fatal',
          logger: rt.logger,
        });
        if (!outcome.drained) {
          return typedInput;
        }

        const { messageList } = this.params;
        return {
          ...typedInput,
          messageId: outcome.nextMessageId,
          stepResult: {
            ...typedInput.stepResult,
            messageId: outcome.nextMessageId,
            reason: 'other',
            isContinued: true,
          },
          messages: {
            all: messageList.get.all.aiV5.model(),
            user: messageList.get.input.aiV5.model(),
            nonUser: messageList.get.response.aiV5.model(),
          },
        };
      },
    });
  }

  protected isTaskCompleteStep(): LoopStep {
    return createIsTaskCompleteStep<Tools, OUTPUT>({ ...this.params });
  }

  protected goalStep(): LoopStep {
    return createGoalStep<Tools, OUTPUT>({ ...this.params });
  }

  // ── Composition ────────────────────────────────────────────────────────

  /**
   * The single-iteration workflow: LLM execution → tool-call foreach →
   * mapping → background check → signal drain → isTaskComplete → goal.
   */
  buildIterationWorkflow(): LoopWorkflow {
    const { _internal, ...rest } = this.params;

    const { limit: configuredToolCallConcurrency, strategy: toolCallConcurrencyStrategy } =
      normalizeToolCallConcurrency(rest.toolCallConcurrency);
    const toolCallForeachOptions: ToolCallForeachOptions = {
      // This initial value is a conservative fallback for resume paths that can enter
      // a suspended foreach before llm-execution recomputes the effective step tools.
      // Use the 'available' strategy here regardless of the configured strategy: the
      // called tool set is not known yet, and map-tool-calls narrows it before the
      // foreach actually consumes this value.
      concurrency: resolveToolCallConcurrency({
        requireToolApproval: rest.requireToolApproval,
        tools: rest.tools,
        activeTools: rest.activeTools as string[] | undefined,
        configuredConcurrency: configuredToolCallConcurrency,
      }),
    };

    // Set once map-tool-calls has computed the per-call limit for this instance.
    let emittedConcurrencyResolved = false;

    // Eager dispatch is a regular-streaming-only contract. The 'called' strategy is
    // excluded because its limit depends on the full set of tools the model ends up
    // calling, which is unknowable while the model is still streaming.
    //
    // `Agent.stream()` is where the default lives: it resolves the option to a boolean
    // before the options reach here, so an eligible call — a plain server-side call with
    // complete arguments — runs early unless the caller passed `eagerToolExecution: false`.
    //
    // The check is `=== true` rather than "not false" on purpose. The durable subclass
    // overrides `llmExecutionStep()` without the coordinator, and durable preparation
    // rejects an explicit `true` outright; requiring the flag to be present makes that
    // exclusion a stated condition rather than a consequence of the option not being
    // threaded through. The same goes for any other caller reaching the loop directly.
    const toolCallStep = this.toolCallStep();
    const eagerCoordinator =
      rest.eagerToolExecution === true && rest.methodType === 'stream' && toolCallConcurrencyStrategy === 'available'
        ? // Read the limit late: map-tool-calls recomputes it per step, and the eager
          // path must honour the same recomputed value rather than a construction-time copy.
          new EagerToolExecutionCoordinator(() => toolCallForeachOptions.concurrency)
        : undefined;
    const llmExecutionStep = this.llmExecutionStep(
      toolCallForeachOptions,
      eagerCoordinator ? { coordinator: eagerCoordinator, toolCallStep } : undefined,
    );
    // Parallel tool results stream as each call finishes rather than after the slowest one
    // (#21902). The eager path keeps the plain step: an eager attempt can still be discarded.
    const earlyToolResults = new EarlyToolResultStream();
    const streamEarly: LoopStep['execute'] = async params => {
      const output = await toolCallStep.execute(params);
      const llmExecutionResult = await params.getStepResultAsync(llmExecutionStep as any);
      const emission = earlyToolResults.settle(output as ToolCallOutput | undefined, llmExecutionResult);
      if (!emission) return output;
      // The marker is saved with this item's output in a suspend snapshot, and a resumed run
      // skips the call on the marker alone. Set it only once the result is committed, so a
      // sibling's suspend can never persist a marker for a result that is not in history.
      // A failed emission rethrows from the mapping step's `take()`; a tripwire ends the run there.
      const outcome = await emission.catch(() => undefined);
      return outcome?.ok ? { ...(output as object), streamedEarly: true } : output;
    };
    const foreachToolCallStep: LoopStep = {
      ...toolCallStep,
      // Sequential batches leave every result to the mapping step. No async hop there, so a
      // suspended call is saved as early as with the plain step.
      execute: params => (earlyToolResults.enabled ? streamEarly(params) : toolCallStep.execute(params)),
    };
    const llmMappingStep = this.llmMappingStep(llmExecutionStep, earlyToolResults);
    const backgroundTaskCheckStep = this.backgroundTaskCheckStep();
    const signalDrainStep = this.signalDrainStep();
    const isTaskCompleteStep = this.isTaskCompleteStep();
    const goalStep = this.goalStep();

    return this.workflowFactory()({
      id: AGENTIC_EXECUTION_WORKFLOW_ID,
      inputSchema: llmIterationOutputSchema,
      outputSchema: llmIterationOutputSchema,
      options: {
        tracingPolicy: {
          // mark all workflow spans related to the
          // VNext execution as internal
          internal: InternalSpans.WORKFLOW,
        },
        shouldPersistSnapshot: params => {
          // We need a persisted snapshot record to support `resumeStream()`.
          // - Create the initial record early ("pending")
          // - Update it when execution is suspended ("paused"/"suspended")
          // Avoid persisting "running" snapshots so we don't overwrite an existing suspended snapshot.
          return (
            params.workflowStatus === 'pending' ||
            params.workflowStatus === 'paused' ||
            params.workflowStatus === 'suspended'
          );
        },
        // Excluding `running` means the workflow's own resume claim cannot persist.
        // Agent resume methods claim the parent agentic-loop run before the loop
        // starts instead, so suppress the per-resume warning.
        allowUnclaimedResumes: true,
        // Agent-loop snapshots are pure resume artifacts — strip everything a
        // resume never reads (stale suspend payloads, duplicated message
        // arrays, AI SDK step history) before persisting.
        pruneSnapshot: pruneAgentLoopSnapshot,
        validateInputs: false,
      },
    })
      .then(llmExecutionStep)
      .map(
        async ({ inputData, requestContext }) => {
          const typedInputData = inputData as LLMIterationData<Tools, OUTPUT>;
          const toolCalls = typedInputData.output.toolCalls || [];
          // Recompute concurrency now that the model has emitted its tool calls.
          //
          // Function approval policies (run-wide `requireToolApproval` or a tool's
          // `needsApprovalFn`, e.g. MCP tools) are evaluated with each emitted call's args,
          // so a policy returning false does not serialize. Called tools that need approval
          // or can suspend still serialize.
          //
          // Default ('available') strategy: a static approval flag or suspend schema on any
          // active tool still forces sequential execution, even if the model did not call it.
          // Opt-in ('called') strategy: only the tools the model actually called count.
          //
          // Read step tools through the run scope like toolCallStep does: on resume, `_internal`
          // is rebuilt without them while the scope still holds the suspended step's values.
          const scopeCtx = { mastra: rest.mastra, runId: rest.runId, _internal };
          const stepActiveTools = readScoped(scopeCtx, STEP_ACTIVE_TOOLS_KEY, 'stepActiveTools');
          // Cache each verdict so toolCallStep applies the exact scheduling decision without
          // evaluating a potentially stateful policy a second time.
          const approvalVerdicts = new Map<string, boolean>();
          toolCallForeachOptions.concurrency = await resolveEmittedToolCallConcurrency({
            requireToolApproval: resolveRunToolApprovalPolicy(rest.requireToolApproval, requestContext),
            tools: (readScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools') as Tools | undefined) ?? rest.tools,
            activeTools: stepActiveTools,
            configuredConcurrency: configuredToolCallConcurrency,
            strategy: toolCallConcurrencyStrategy,
            toolCalls,
            approvalVerdicts,
            requestContext,
            workspace: readScoped(scopeCtx, STEP_WORKSPACE_KEY, 'stepWorkspace'),
            logger: rest.logger,
          });
          emittedConcurrencyResolved = true;
          // Early emission only applies when this batch really runs in parallel.
          earlyToolResults.begin(toolCallForeachOptions.concurrency > 1 && toolCalls.length > 1);
          // Calls that all start at once run on the verdicts they were scheduled with. When some
          // calls wait for a free slot, every call is judged again when it starts, so a policy
          // changed by an earlier call applies to the calls after it.
          const keepVerdicts = toolCalls.length <= toolCallForeachOptions.concurrency;
          writeScoped(
            scopeCtx,
            TOOL_APPROVAL_VERDICTS_KEY,
            'toolApprovalVerdicts',
            keepVerdicts ? approvalVerdicts : undefined,
          );
          writeScoped(scopeCtx, STEP_USAGE_KEY, 'stepUsage', typedInputData.output.usage);
          writeScoped(
            scopeCtx,
            STEP_PROVIDER_METADATA_KEY,
            'stepProviderMetadata',
            typedInputData.metadata?.providerMetadata,
          );
          return toolCalls;
        },
        { id: 'map-tool-calls' },
      )
      .foreach(foreachToolCallStep, {
        // On a resume that re-enters the suspended foreach, map-tool-calls already
        // completed in the snapshot and is skipped, so the limit above was never
        // recomputed for this instance. Derive it from the persisted tool-call batch
        // instead of falling back to the conservative construction-time value.
        concurrency: ({ inputData }) => {
          if (emittedConcurrencyResolved) {
            return toolCallForeachOptions.concurrency;
          }
          const scopeCtx = { mastra: rest.mastra, runId: rest.runId, _internal };
          // Verdicts cached before the step suspended are stale: the policy may have changed
          // while it waited. Calls that have not run yet are judged again when they start.
          writeScoped(scopeCtx, TOOL_APPROVAL_VERDICTS_KEY, 'toolApprovalVerdicts', undefined);
          const toolCalls = Array.isArray(inputData) ? (inputData as { toolName?: unknown }[]) : [];
          return resolveToolCallConcurrency({
            // A function policy is gone on resume; its stored stand-in keeps the calls sequential.
            requireToolApproval: resolveRunToolApprovalPolicy(rest.requireToolApproval, rest.requestContext),
            tools: (readScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools') as Tools | undefined) ?? rest.tools,
            activeTools:
              readScoped(scopeCtx, STEP_ACTIVE_TOOLS_KEY, 'stepActiveTools') ??
              (rest.activeTools as string[] | undefined),
            configuredConcurrency: configuredToolCallConcurrency,
            strategy: toolCallConcurrencyStrategy,
            calledToolNames: toolCalls.flatMap(call => (typeof call?.toolName === 'string' ? [call.toolName] : [])),
          });
        },
      })
      .then(llmMappingStep)
      .then(backgroundTaskCheckStep)
      .then(signalDrainStep)
      .then(isTaskCompleteStep)
      .then(goalStep)
      .commit();
  }

  /**
   * The dowhile predicate: decides after each iteration whether the loop
   * continues. Owns resume seal-and-rotate (#19445), inter-iteration signal
   * draining, stopWhen evaluation, the onIterationComplete hook, delegation
   * bail, and step accumulation.
   */
  protected buildContinuationPredicate(): LoopContinuationPredicate {
    const { _internal, runId, messageList, outputWriter, ...rest } = this.params;

    const scopeCtx: RunScopeContext = { mastra: rest.mastra, runId, _internal };

    // Between-iterations loop state, converged onto the engine-agnostic
    // contract shape (the durable loop flows the same shape through workflow
    // input/output as serialized state; here it stays in memory, owned by
    // this predicate closure).
    const state: MainLoopIterationState<StepResult<Tools>> = {
      // Steps accumulated across iterations, passed to stopWhen
      accumulatedSteps: [],
      // Content length seen so far — determines what's new in each step
      previousContentLength: 0,
      // When continue:false + feedback, allow one more LLM turn then stop
      pendingFeedbackStop: false,
      // When this loop is a resume (e.g. after tool approval), the suspended run
      // already flushed its in-progress assistant message to storage. The first
      // continuation must start a fresh response message instead of merging into
      // that persisted row — see the guard in the predicate below (issue #19445).
      resumeContinuationPending: !!rest.resumeContext,
    };

    return async (predicateParams: any) => {
      const rt = this.resolveRuntime(predicateParams);
      const typedInputData = predicateParams.inputData as LLMIterationData<Tools, OUTPUT>;

      // First loop-back after a resume: the suspended run flushed its
      // in-progress assistant message (reasoning + text + the pending
      // tool-call) to storage before parking. The approved tool result has
      // now attached to that same message — which is correct, it resolves the
      // message's own tool call — but everything the model produces from here
      // is a separate response and must NOT merge back into the persisted row.
      // Appending a second response's parts mutates the row in place, and
      // providers that sign reasoning blocks (Anthropic extended thinking)
      // then reject the next turn ("thinking blocks in the latest assistant
      // message cannot be modified"). Seal the flushed message and rotate to a
      // fresh response message for the continuation. See issue #19445.
      if (state.resumeContinuationPending) {
        state.resumeContinuationPending = false;
        const nextMessageId = rest.rotateResponseMessageId(
          typedInputData.stepResult?.messageId ?? typedInputData.messageId,
        );
        typedInputData.messageId = nextMessageId;
        if (typedInputData.stepResult) {
          typedInputData.stepResult.messageId = nextMessageId;
          typedInputData.stepResult.isContinued = true;
        }
      }

      const drainOutcome = await drainSignalsToTranscript({
        drainPendingSignals: rest.options?.abortSignal?.aborted ? undefined : rt.drainPendingSignals,
        rotateResponseMessageId: sealMessageId => rest.rotateResponseMessageId(sealMessageId),
        addSignal: signal => messageList.addSignal(signal),
        emitChunk: chunk => this.emitChunk(rt, chunk),
        sealMessageId: typedInputData.stepResult?.messageId ?? typedInputData.messageId,
        // Released default-loop contract: drain failures fail the run
        // (pre-unification inline predicate drain had no catch).
        errorPolicy: 'fatal',
        logger: rt.logger,
      });
      if (drainOutcome.drained) {
        typedInputData.messageId = drainOutcome.nextMessageId;
        if (typedInputData.stepResult) {
          typedInputData.stepResult.messageId = drainOutcome.nextMessageId;
          typedInputData.stepResult.isContinued = true;
        }
        typedInputData.messages = {
          all: messageList.get.all.aiV5.model(),
          user: messageList.get.input.aiV5.model(),
          nonUser: messageList.get.response.aiV5.model(),
        };
      }

      // A signal replaces the physical request, not the logical step or its budget.
      if (typedInputData.stepResult?.signalPreempted && typedInputData.stepResult.reason !== 'abort') {
        return typedInputData.stepResult.isContinued;
      }

      // Read this run's response from the persisted view: with savePerStep the
      // live response set is drained after each saved step, and a message that
      // is no longer updated drops out of it, which would shift the content
      // offset below and hand stopWhen the wrong parts (#25538).
      const responseMessages = messageList.getPersisted.response.aiV5
        .model()
        .filter(message => message.role === 'assistant' || message.role === 'tool');
      const allContent: StepResult<Tools>['content'] = responseMessages.flatMap(
        message => message.content as unknown as StepResult<Tools>['content'],
      );

      // Only include new content in this step (content added since the previous iteration)
      const currentContent = allContent.slice(state.previousContentLength);
      state.previousContentLength = allContent.length;

      const toolResultParts = currentContent.filter(part => part.type === 'tool-result');

      const currentStep: StepResult<Tools> = {
        content: currentContent,
        usage: typedInputData.output.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        // we need to cast this because we add 'tripwire' and 'retry' for processor scenarios
        finishReason: (typedInputData.stepResult?.reason || 'unknown') as StepResult<Tools>['finishReason'],
        warnings: typedInputData.stepResult?.warnings || [],
        request: typedInputData.metadata?.request || {},
        response: {
          ...typedInputData.metadata,
          modelId: typedInputData.metadata?.modelId || typedInputData.metadata?.model || '',
          messages: [],
        } as StepResult<Tools>['response'],
        text: typedInputData.output.text || '',
        reasoning: typedInputData.output.reasoning || [],
        reasoningText: typedInputData.output.reasoningText || '',
        files: typedInputData.output.files || [],
        toolCalls: typedInputData.output.toolCalls || [],
        toolResults: toolResultParts as StepResult<Tools>['toolResults'],
        sources: typedInputData.output.sources || [],
        staticToolCalls: typedInputData.output.staticToolCalls || [],
        dynamicToolCalls: typedInputData.output.dynamicToolCalls || [],
        staticToolResults: toolResultParts.filter(
          (part: any) => part.dynamic === false,
        ) as StepResult<Tools>['staticToolResults'],
        dynamicToolResults: toolResultParts.filter(
          (part: any) => part.dynamic === true,
        ) as StepResult<Tools>['dynamicToolResults'],
        providerMetadata: typedInputData.metadata?.providerMetadata,
      };

      const buildIterationContext = (isFinal: boolean, iteration = state.accumulatedSteps.length) => ({
        iteration,
        maxIterations: rt.maxSteps,
        text: typedInputData.output.text || '',
        toolCalls: (typedInputData.output.toolCalls || []).map((tc: any) => ({
          id: tc.toolCallId || tc.id || '',
          name: tc.toolName || tc.name || '',
          args: (tc.args || {}) as Record<string, unknown>,
        })),
        toolResults: toolResultParts.map(tr => ({
          id: tr.toolCallId,
          name: tr.toolName,
          result: normalizeToolOutput(tr.output).output,
        })),
        isFinal,
        finishReason: typedInputData.stepResult?.reason || 'unknown',
        runId,
        threadId: rt.threadId,
        resourceId: rt.resourceId,
        agentId: rt.agentId,
        agentName: rt.agentName || rt.agentId,
        messages: messageList.get.all.db(),
      });

      if (typedInputData.stepResult?.reason === 'abort') {
        typedInputData.stepResult.isContinued = false;
        if (rt.onIterationComplete && !typedInputData.backgroundTaskPending) {
          try {
            await rt.onIterationComplete(buildIterationContext(true, state.accumulatedSteps.length + 1));
          } catch (error) {
            rt.logger?.error('Error in onIterationComplete hook:', error);
          }
        }
        return false;
      }

      state.accumulatedSteps.push(currentStep);

      // Shared continuation decision: two-phase feedback stop, stopWhen,
      // delegation bail, and the onIterationComplete ladder (see
      // `decideContinuation` for the per-engine policy). This engine runs
      // the `default` ladder — the in-process contract as released before
      // the shared-core extraction (soft feedback stop, ungated stopWhen,
      // inject-but-halt past stopWhen, finite-maxSteps feedback guard).
      const decision = await decideContinuation({
        // The default ladder's feedback force-continue only fires on
        // runs with a finite maxSteps (runaway guard from the released
        // contract). `underMaxSteps` below collapses "unbounded" into true,
        // so the ladder needs this separately.
        policy: { mode: 'default', hasFiniteMaxSteps: !!rt.maxSteps },
        pendingFeedbackStop: state.pendingFeedbackStop,
        llmWantsToContinue: typedInputData.stepResult?.isContinued === true,
        // Processor retry steps re-run the same step, so only real LLM steps count against maxSteps.
        // Retries stay bounded by maxProcessorRetries.
        underMaxSteps:
          !rt.maxSteps ||
          state.accumulatedSteps.filter(s => (s.finishReason as string) !== 'retry').length < rt.maxSteps,
        steps: state.accumulatedSteps,
        stopWhen: rt.stopWhen,
        consumeDelegationBail: () => {
          const bailed = !!readScoped(scopeCtx, DELEGATION_BAILED_KEY, '_delegationBailed');
          if (bailed) {
            writeScoped(scopeCtx, DELEGATION_BAILED_KEY, '_delegationBailed', false);
          }
          return bailed;
        },
        backgroundTaskPending: typedInputData.backgroundTaskPending,
        onIterationComplete: rt.onIterationComplete,
        buildIterationContext,
        injectFeedback: feedback => {
          messageList.add(
            {
              id: rt.mastra?.generateId() || globalThis.crypto.randomUUID(),
              createdAt: new Date(),
              type: 'text',
              role: 'assistant',
              content: {
                parts: [
                  {
                    type: 'text',
                    text: feedback,
                  },
                ],
                metadata: {
                  mode: 'stream',
                  iterationFeedback: true,
                  completionResult: {
                    suppressFeedback: true,
                  },
                },
                format: 2,
              },
            } as MastraDBMessage,
            'response',
          );
        },
        logger: rt.logger,
      });

      state.pendingFeedbackStop = decision.nextPendingFeedbackStop;
      if (typedInputData.stepResult) {
        rest.tracingScope?.set(CONTINUATION_STOP_CAUSE_KEY, decision.stopCause);
        if (decision.forceContinue) {
          typedInputData.stepResult.isContinued = true;
        }
        if (decision.isFinal) {
          typedInputData.stepResult.isContinued = false;
        }
      }

      // Emit step-finish for all cases except tripwire without any steps
      // When tripwire happens but we have steps (e.g., max retries exceeded), we still
      // need to emit step-finish so the stream properly finishes with all step data
      const hasSteps = (typedInputData.output?.steps?.length ?? 0) > 0;
      const shouldEmitStepFinish = typedInputData.stepResult?.reason !== 'tripwire' || hasSteps;

      if (shouldEmitStepFinish) {
        // onStepFinish reports the step's usage from here on.
        rest.tracingScope?.delete(FAILED_STEP_USAGE_KEY);
        if (typedInputData.stepResult?.reason !== 'retry') messageList.markStepCompleted();
        await outputWriter({
          type: 'step-finish',
          runId,
          from: ChunkFrom.AGENT,
          payload: typedInputData,
        });
      }

      const reason = typedInputData.stepResult?.reason;

      if (reason === undefined) {
        return false;
      }

      // A processor tripwire ends the run; the iteration hook cannot resume it.
      if (reason === 'tripwire') {
        typedInputData.stepResult!.isContinued = false;
        return false;
      }

      return typedInputData.stepResult?.isContinued ?? false;
    };
  }

  /**
   * The outer loop workflow: dowhile(iteration workflow, continuation
   * predicate).
   */
  build(): LoopWorkflow {
    const currentSpan = this.params.tracingContext?.currentSpan;
    let agentSpan = currentSpan;
    if (currentSpan?.type !== SpanType.AGENT_RUN) {
      agentSpan = currentSpan?.findParent(SpanType.AGENT_RUN);
    }

    // Keep all resumed invocations under the initial agent, not the generation
    // that happened to be active when the internal workflow suspended. Only
    // reuse the saved parent when this invocation actually resumed beneath it;
    // an explicit caller tracing context can start a different lineage.
    let resumeTracingContext: WorkflowStateTracingContext | undefined;
    if (agentSpan) {
      const previousContext = this.params.resumeContext?.snapshot?.tracingContext;
      const continuesSavedLineage =
        previousContext?.spanId &&
        agentSpan.traceId === previousContext.traceId &&
        agentSpan.getParentSpanId() === previousContext.spanId;

      // An unsampled agent run saves no trace and decides again on resume; the empty context
      // keeps the loop from saving its own span's decision instead.
      const own = getResumeTracingContext(agentSpan) ?? {};
      resumeTracingContext = continuesSavedLineage
        ? { ...own, spanId: previousContext.spanId, parentSpanId: previousContext.parentSpanId }
        : own;
    }

    const workflow = this.workflowFactory()({
      id: AGENTIC_LOOP_WORKFLOW_ID,
      inputSchema: llmIterationOutputSchema,
      outputSchema: llmIterationOutputSchema,
      options: {
        tracingPolicy: {
          // mark all workflow spans related to the
          // VNext execution as internal
          internal: InternalSpans.WORKFLOW,
        },
        shouldPersistSnapshot: params => {
          // We need a persisted snapshot record to support `resumeStream()`.
          // - Create the initial record early ("pending")
          // - Update it when execution is suspended ("paused"/"suspended")
          // Avoid persisting "running" snapshots so we don't overwrite an existing suspended snapshot.
          return (
            params.workflowStatus === 'pending' ||
            params.workflowStatus === 'paused' ||
            params.workflowStatus === 'suspended'
          );
        },
        // Excluding `running` means the workflow's own resume claim cannot persist.
        // Agent resume methods claim the parent agentic-loop run before the loop
        // starts instead, so suppress the per-resume warning.
        allowUnclaimedResumes: true,
        // Agent-loop snapshots are pure resume artifacts — strip everything a
        // resume never reads (stale suspend payloads, duplicated message
        // arrays, AI SDK step history) before persisting.
        pruneSnapshot: pruneAgentLoopSnapshot,
        validateInputs: false,
      },
    })
      .dowhile(this.buildIterationWorkflow(), markFrameworkCondition(this.buildContinuationPredicate()))
      .commit();
    workflow.__setResumeTracingContext(resumeTracingContext);
    return workflow;
  }
}
