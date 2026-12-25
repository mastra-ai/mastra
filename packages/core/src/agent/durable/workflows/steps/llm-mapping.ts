import { compactDurableStepContent } from '@internal/core/durable';
import { z } from 'zod';
import { MastraFGAPermissions } from '../../../../auth/ee';
import { agentLoopTermination, executionFailureTermination } from '../../../../loop/shared/execution-outcome';
import {
  commitToolResult,
  computeModelOutputProviderMetadata,
} from '../../../../loop/shared/steps/tool-result-commit-core';
import { TOOL_CALL_TERMINAL_FINISH_REASONS } from '../../../../loop/shared/terminal-finish-reasons';
import { takeEndRunAfterStep } from '../../../../loop/shared/tool-ended-run';
import { getAbortReason, isMastraTimeoutError } from '../../../../loop/timeout';
import type { Mastra } from '../../../../mastra';
import type { SpanType, ExportedSpan, SpanTermination } from '../../../../observability';
import { getSpanErrorOrigin, setSpanErrorOrigin } from '../../../../observability/error-count';
import { extractUsageMetrics } from '../../../../observability/usage';
import { persistProcessorDataChunk } from '../../../../stream/base/output';
import { withToolPayloadTransformProviderMetadata } from '../../../../tools/payload-transform';
import { createStep } from '../../../../workflows/workflow';
import { MessageList } from '../../../message-list';
import { DurableStepIds } from '../../constants';
import { assertExecutionOwned, isExecutionFenceError } from '../../execution-fence';
import { authorizeDurableMemory, getDurableMemoryAuthorizationChecks } from '../../memory-fga';
import { getRunRegistryEntry } from '../../run-registry';
import { liveSegmentSpan, segmentAgentSpan, segmentOwnsStep, segmentSpanData } from '../../segment-spans';
import type {
  DurableLLMStepOutput,
  DurableToolCallOutput,
  DurableAgenticExecutionOutput,
  DurableAgenticWorkflowInput,
  SerializableDurableState,
} from '../../types';
import { rebuildRunToolsFromMastra } from '../../utils/resolve-runtime';
import { readMessageListState, storeMessageListState } from '../shared/message-list-state';
import { loadRunConstants } from '../shared/run-constants';
import { responseRecordSchema } from '../shared/schemas';
import { toolCallsRunSideBySide } from '../shared/tool-call-concurrency';

/**
 * Input schema for the durable LLM mapping step.
 * This combines the LLM execution output with tool call results.
 */
const durableLLMMappingInputSchema = z.object({
  llmOutput: z.any(), // DurableLLMStepOutput
  toolResults: z.array(z.any()), // DurableToolCallOutput[]
  runId: z.string(),
  agentId: z.string(),
  messageId: z.string(),
  state: z.any(), // SerializableDurableState
});

/**
 * Output schema for the durable LLM mapping step
 */
const durableLLMMappingOutputSchema = z.object({
  // Absent when the run keeps the transcript in workflow state.
  messageListState: z.any().optional(),
  messageId: z.string(),
  stepResult: z.any(),
  toolResults: z.array(z.any()),
  output: z.object({
    text: z.string().optional(),
    toolCalls: z.array(z.any()).optional(),
    usage: z.any(),
    steps: z.array(z.any()),
    content: z.array(z.any()).optional(),
    reasoning: z.array(z.any()).optional(),
    sources: z.array(z.any()).optional(),
    emittedToolArgs: z.record(z.string(), z.any()).optional(),
  }),
  state: z.any(),
  delegationBailed: z.boolean().optional(),
  tracingDelegationFailure: z.custom<SpanTermination>().optional(),
  tracingTermination: z.custom<SpanTermination>().optional(),
  deadlineTimeout: z.object({ timeoutType: z.literal('total'), timeoutMs: z.number() }).optional(),
  runAborted: z.boolean().optional(),
  threadTripwire: z.boolean().optional(),
  processorRetryCount: z.number().optional(),
  processorRetryFeedback: z.string().optional(),
  releasedToolResultIds: z.array(z.string()).optional(),
  deferredStepFinishChunk: z.any().optional(),
  completionStartTime: z.coerce.date().optional(),
  timeToFirstTokenMs: z.number().optional(),
  response: responseRecordSchema.optional(),
  suspensionReportedUsage: z.boolean().optional(),
});

/**
 * Create a durable LLM mapping step.
 *
 * This step:
 * 1. Takes the LLM execution output and tool call results
 * 2. Updates the message list with tool results
 * 3. Combines everything into the final iteration output
 *
 * This is the "merge" step that combines parallel tool call results
 * back into a single coherent state.
 */
export function createDurableLLMMappingStep() {
  return createStep({
    id: DurableStepIds.LLM_MAPPING,
    inputSchema: durableLLMMappingInputSchema,
    outputSchema: durableLLMMappingOutputSchema,
    execute: async params => {
      const { inputData, mastra, requestContext, getInitData } = params;
      const {
        llmOutput,
        toolResults,
        runId: _runId,
        agentId: _agentId,
        messageId,
        state,
      } = inputData as {
        llmOutput: DurableLLMStepOutput;
        toolResults: DurableToolCallOutput[];
        runId: string;
        agentId: string;
        messageId: string;
        state: SerializableDurableState;
      };

      // 1. Deserialize message list.
      // Reuse the run's existing MessageList when the in-process registry has
      // one (same pattern as resolve-runtime and finalize-run) so external
      // consumers holding a reference to it — e.g. the stream adapter's
      // MastraModelOutput, which reads it for scoringData — keep seeing state
      // updates. A fresh instance here would orphan those references.
      const registryEntry = getRunRegistryEntry(_runId, mastra as Mastra | undefined);
      const terminalBackgroundParts = new Map<string, { restore: (list: MessageList) => void; taskId: string }>();
      const captureTerminalBackgroundParts = () => {
        for (const message of registryEntry?.messageList?.get.all.db() ?? []) {
          for (const part of message.content.parts) {
            if (part.type !== 'tool-invocation') continue;
            const backgroundTask = part.providerMetadata?.mastra?.backgroundTask;
            if (
              backgroundTask &&
              typeof backgroundTask === 'object' &&
              'taskId' in backgroundTask &&
              (backgroundTask.status === 'completed' || backgroundTask.status === 'failed') &&
              toolResults.some(
                result =>
                  result.toolCallId === part.toolInvocation.toolCallId &&
                  (
                    result.providerMetadata as
                      | { mastra?: { backgroundTask?: { taskId?: string; status?: string } } }
                      | undefined
                  )?.mastra?.backgroundTask?.taskId === backgroundTask.taskId &&
                  (result.providerMetadata as { mastra?: { backgroundTask?: { status?: string } } } | undefined)?.mastra
                    ?.backgroundTask?.status === 'running',
              )
            ) {
              const toolCallId = part.toolInvocation.toolCallId;
              const backgroundTaskEntry = (
                message.content.metadata?.backgroundTasks as Record<string, unknown> | undefined
              )?.[toolCallId];
              terminalBackgroundParts.set(toolCallId, {
                restore: list => {
                  list.updateToolInvocation(part, {
                    mode: 'stream',
                    ...(backgroundTaskEntry ? { backgroundTasks: { [toolCallId]: backgroundTaskEntry } } : {}),
                  });
                },
                taskId: backgroundTask.taskId as string,
              });
            }
          }
        }
      };
      captureTerminalBackgroundParts();
      const snapshot = await readMessageListState(params, llmOutput);
      // Hydration may yield while a background task completes. Capture the live
      // terminal part again before deserializing the older workflow snapshot.
      captureTerminalBackgroundParts();
      const messageList = (
        registryEntry?.messageList ??
        new MessageList({
          threadId: state.threadId,
          resourceId: state.resourceId,
        })
      ).deserialize(snapshot);
      for (const { restore } of terminalBackgroundParts.values()) {
        restore(messageList);
      }

      if (llmOutput.stepResult.signalPreempted) {
        return {
          ...(await storeMessageListState(params, messageList.serialize())),
          messageId,
          stepResult: llmOutput.stepResult,
          toolResults: [],
          output: {
            text: '',
            toolCalls: [],
            usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
            steps: [],
          },
          state,
        } satisfies DurableAgenticExecutionOutput;
      }

      // A declined approval has no `result` but is fully resolved: persist it as `output-denied`
      // with the approval decision (rather than as a successful `result`) so it round-trips on
      // recall. Mirrors the non-durable llm-mapping-step.
      const isDeniedApproval = (toolResult: { approval?: { approved?: boolean } }) =>
        toolResult?.approval?.approved === false;

      // A pending client-side / HITL call: no result, no error, not provider-executed and
      // not a resolved denial. The client answers it on a follow-up request, so it must
      // stay in `call` state, must not appear as a tool result anywhere, and must end the
      // turn — the durable counterpart of the non-durable llm-mapping-step's
      // `hasPendingHITL` (issue #23295).
      //
      // Aborted calls also lack a result/error but were cancelled, not awaiting input,
      // so they must not count as a HITL suspension (mirrors the non-durable predicate's
      // `!tc.aborted`). Tripwire-blocked calls (`resultBlocked`) are resolved by policy,
      // not awaiting a client answer; keep the existing continuation decision.
      const isPendingClientCall = (toolResult: (typeof toolResults)[number]) =>
        toolResult.result === undefined &&
        !toolResult.error &&
        !toolResult.aborted &&
        !toolResult.resultBlocked &&
        !toolResult.providerExecuted &&
        !isDeniedApproval(toolResult);

      // 2. Add tool results to message list
      // Look up tools from the in-process registry for toModelOutput support
      const registryTools = registryEntry?.tools;

      // Rebuild the MODEL_STEP span early so MAPPING child spans can nest under it
      let stepSpan:
        | ReturnType<
            NonNullable<
              ReturnType<NonNullable<NonNullable<Mastra['observability']>['getSelectedInstance']>>
            >['rebuildSpan']
          >
        | undefined;
      let suspensionReportedUsage = false;
      if (llmOutput.stepSpanData) {
        try {
          const initData = getInitData() as DurableAgenticWorkflowInput;
          const reg = getRunRegistryEntry(_runId, mastra);
          const segment = segmentSpanData(requestContext, _runId, initData, reg);
          if (segmentOwnsStep(segment, llmOutput.stepSpanData)) {
            const observability = mastra?.observability?.getSelectedInstance({ requestContext });
            const stepSpanData = llmOutput.stepSpanData as ExportedSpan<SpanType.MODEL_STEP>;
            stepSpan = liveSegmentSpan(stepSpanData, reg?.openStepSpan) ?? observability?.rebuildSpan(stepSpanData);
          } else {
            // A suspension ended the step. It reported no usage when the tool calls ran side by side.
            suspensionReportedUsage = !toolCallsRunSideBySide({
              options: initData.options,
              toolsMetadata: (await loadRunConstants(params, initData)).toolsMetadata,
              toolCalls: llmOutput.toolCalls,
            });
          }
        } catch {
          // Span bookkeeping must never break the merge step.
        }
      }

      if (toolResults.length > 0) {
        const runStopped = toolResults.some(result => result.deadlineTimeout || result.runAborted);
        for (const toolResult of toolResults) {
          const backgroundTask = (
            toolResult.providerMetadata as
              | { mastra?: { backgroundTask?: { taskId?: string; status?: string } } }
              | undefined
          )?.mastra?.backgroundTask;
          captureTerminalBackgroundParts();
          const terminalPart = terminalBackgroundParts.get(toolResult.toolCallId);
          if (backgroundTask?.status === 'running' && terminalPart && terminalPart.taskId === backgroundTask.taskId) {
            terminalPart.restore(messageList);
            continue;
          }
          if (toolResult.mappingError) {
            // Cancellation of this call or a sibling takes precedence over a mapping failure.
            if (runStopped) continue;
            const mappingError = new Error(toolResult.mappingError.message);
            mappingError.name = toolResult.mappingError.name;
            mappingError.stack = toolResult.mappingError.stack;
            const origin = getSpanErrorOrigin(toolResult.mappingError);
            if (origin) setSpanErrorOrigin(mappingError, origin);
            throw mappingError;
          }

          // Only executed calls carry a cancellation notice. An aborted call with
          // no result must not be recorded as a fabricated successful output.
          if (toolResult.aborted && toolResult.result === undefined) {
            continue;
          }

          // A processToolResult processor blocked this result via tripwire at
          // tool-call time: a tripwire chunk was emitted instead of the
          // tool-result, and no result crossed the boundary. Leave the
          // invocation incomplete, mirroring the main loop's tripwire handling
          // (commit and emission both skipped).
          if (toolResult.resultBlocked) {
            continue;
          }

          // Provider-executed results are already committed by llm-execution's
          // buildMessagesFromChunks when the result arrives in-stream; committing
          // here again would overwrite that entry with the serialized copy (and
          // clobber the providerMetadata captured from the live stream chunk).
          // A deferred provider result (no output yet) has nothing to commit.
          // Mirrors the non-durable llm-mapping-step's providerExecuted gate.
          if (toolResult.providerExecuted) {
            continue;
          }

          if (isDeniedApproval(toolResult)) {
            commitToolResult({
              messageList,
              outcome: {
                kind: 'denied',
                approval: {
                  id: toolResult.approval!.id,
                  approved: false,
                  reason: toolResult.approval!.reason,
                },
              },
              toolCallId: toolResult.toolCallId,
              toolName: toolResult.toolName,
              toolArgs: toolResult.args,
            });
            continue;
          }

          // Recording a pending call as a `result` would overwrite the invocation with an
          // undefined value and feed the model a fabricated tool output on the next turn.
          if (isPendingClientCall(toolResult)) {
            continue;
          }

          // Compute toModelOutput for successful tool results (Bug 9 parity).
          // Start from the existing providerMetadata so tools without a mapper
          // preserve their metadata. Results that already carry a mapped output
          // from tool-call.ts (`modelOutputComputed`) are not recomputed: the
          // serialization boundary is why tool-call maps eagerly, and this step
          // only covers results that crossed the boundary unmapped (background
          // completion, provider fallback).
          let providerMetadata: Record<string, unknown> | undefined = toolResult.providerMetadata as
            | Record<string, unknown>
            | undefined;
          if (
            !toolResult.error &&
            !toolResult.aborted &&
            toolResult.result != null &&
            !toolResult.providerExecuted &&
            !toolResult.modelOutputComputed
          ) {
            providerMetadata = await computeModelOutputProviderMetadata({
              tool: registryTools?.[toolResult.toolName] as
                | { toModelOutput?: (output: unknown) => unknown }
                | undefined,
              toolName: toolResult.toolName,
              toolCallId: toolResult.toolCallId,
              result: toolResult.result,
              existingProviderMetadata: toolResult.providerMetadata as Record<string, unknown> | undefined,
              parentSpan: stepSpan,
            });
          }

          // Layer the tool-payload-transform metadata captured at emission time
          // on top (L18b). The tool-call step's messageList is a local copy, so
          // the chunk-level metadata travels on the output record and is merged
          // into the persisted providerMetadata here — matching the main loop's
          // llm-mapping, which reads it off the live chunk. Without it,
          // transcript-target transforms would not apply to the persisted
          // args/result on recall.
          if (toolResult.transformMetadata) {
            providerMetadata = withToolPayloadTransformProviderMetadata(
              providerMetadata,
              toolResult.transformMetadata,
            ) as Record<string, unknown> | undefined;
          }

          // A mapper may have yielded while a background result settled.
          captureTerminalBackgroundParts();
          const settledPart = terminalBackgroundParts.get(toolResult.toolCallId);
          if (backgroundTask?.status === 'running' && settledPart && settledPart.taskId === backgroundTask.taskId) {
            settledPart.restore(messageList);
            continue;
          }

          // A tool error must be recorded as `output-error` with the message in
          // `errorText` so the transcript/adapters read it as a failure rather than
          // a normal result. Successful results keep `state: 'result'` + `result`.
          // The approval decision for an approved approval-gated tool is preserved
          // so it round-trips on recall as `approval: { approved: true }`.
          commitToolResult({
            messageList,
            outcome: toolResult.error
              ? { kind: 'error', errorText: toolResult.error.message }
              : { kind: 'result', result: toolResult.result },
            toolCallId: toolResult.toolCallId,
            toolName: toolResult.toolName,
            toolArgs: toolResult.args,
            approval: toolResult.approval,
            providerMetadata: providerMetadata as any,
            fallbackAppend: true,
          });
        }
      }

      // 2a. Persist processor-emitted data-* chunks (#19375 parity port).
      // The tool-call step's messageList is a local copy whose mutations don't
      // cross the step boundary, so non-transient data-* chunks emitted by
      // output processors during tool execution travel on the output record
      // and are committed here, into the messageList that gets serialized and
      // flushed to memory. Runs for every entry — including aborted/blocked/
      // provider-executed calls skipped by the commit loop above — because in
      // the main loop persistence happens at emission time, before any
      // tripwire or abort can intervene.
      for (const toolResult of toolResults) {
        for (const part of toolResult.processorDataParts ?? []) {
          persistProcessorDataChunk(messageList, part.messageId ?? messageId, part);
        }
      }

      // 2b. Sync the updated messageList back to the in-process registry.
      // The durable workflow deserializes a fresh MessageList on every step,
      // so updates (output-denied, tool results) are invisible to other
      // steps that read from the registry — in particular tool-call.ts's
      // doFlush() which persists messages before suspension. Without this
      // sync, a declined tool's output-denied state would never reach memory
      // if the workflow re-suspends on a subsequent iteration.
      if (registryEntry) {
        registryEntry.messageList = messageList;
      }

      // 3. Determine if we should continue
      // When tool errors occur, always continue the agentic loop so the model
      // can see the error messages (already added to messageList above) and
      // self-correct. This matches the regular agent's behaviour where both
      // ToolNotFoundError and generic tool execution errors are recoverable.
      //
      // Durable runs tools first (the tool-call foreach is unconditional), so
      // this override IS its tool-error recovery path: a step that finished
      // with `stop` (which durable otherwise treats as terminal) whose tool
      // result errored still continues. It does not trump `error`, `length`
      // or `content-filter`, matching the main loop: asking again repeats the
      // failure, truncation, or refusal (#29518). Both sides are pinned by
      // malformed-tool-args-terminal-finish.scenario.test.ts.
      const recoverFromToolErrors =
        toolResults.some(r => r.error !== undefined) &&
        !TOOL_CALL_TERMINAL_FINISH_REASONS.has(llmOutput.stepResult.reason);
      // A pending client call ends the turn so the client can answer it. Without this the
      // loop re-invoked the model on a result nobody produced.
      const hasPendingHITL = toolResults.some(isPendingClientCall);
      const tripwire = toolResults.find(r => r.tripwire)?.tripwire;
      // A tool finished the run's work (a channel reply marked final). Like a bail, it arrives on the
      // tool-call output, or on this step's own context in-process. Its post is out, so a failed
      // call beside it isn't worth another model call.
      const endedHere = takeEndRunAfterStep(requestContext);
      const toolEndedRun = endedHere || toolResults.some(r => r?.endsRun === true);
      const isContinued =
        hasPendingHITL || toolEndedRun ? false : recoverFromToolErrors ? true : llmOutput.stepResult.isContinued;

      // Check if any delegation hook called ctx.bail(). The primary channel
      // is the tool-call step's serializable output: the hook writes the flag
      // by-reference to the RequestContext the tool was built with, which the
      // tool-call step consumes in-process and carries as `delegationBailed`
      // on its output — the only channel that survives the evented engine's
      // per-step RequestContext rehydration (G3). The requestContext read is
      // kept as a fallback for same-process paths where the flag lands on
      // this step's own instance.
      let delegationBailed = toolResults.some(r => r?.delegationBailed === true);
      if (requestContext?.get('__mastra_delegationBailed')) {
        delegationBailed = true;
        requestContext.set('__mastra_delegationBailed', false);
      }
      // Keep the first failure, so a later bail with no failure can't hide it.
      const tracingDelegationFailure = toolResults.find(r => r?.tracingDelegationFailure)?.tracingDelegationFailure;

      // A tool the total deadline aborted, possibly on another worker, ends the run as the deadline.
      const deadlineTimeout = toolResults.find(r => r?.deadlineTimeout)?.deadlineTimeout;
      // abort() stopped a tool, possibly on a worker the next step never hears from.
      const runAborted = toolResults.some(r => r?.runAborted === true);

      // 4. Carry the deferred step-finish after tool-result chunks have been
      // emitted. The loop predicate adds step content and emits it after resolving
      // continuation policy, avoiding duplicate tool results in persisted snapshots.
      const deferredChunk = llmOutput.deferredStepFinishChunk as any;
      const deferredStepFinishChunk = deferredChunk
        ? {
            ...deferredChunk,
            payload: {
              ...deferredChunk.payload,
              stepResult: {
                ...deferredChunk.payload?.stepResult,
                isContinued,
              },
            },
          }
        : undefined;

      // 5. Build the output
      const serializedMessageList = messageList.serialize();
      // This step and its tool results are complete; a total deadline from here on saves up to this point.
      // A copy, since the serialized state shares parts with the live list the next step appends to.
      // JSON rather than structuredClone: message metadata can hold callbacks, which have no place in memory.
      // Only runs with a total deadline read it, so others skip the copy.
      if (registryEntry?.timeoutTotalMs) {
        registryEntry.completedStepsState = JSON.parse(JSON.stringify(serializedMessageList));
        registryEntry.settledToolResults = undefined;
      }
      const output: DurableAgenticExecutionOutput = {
        ...(await storeMessageListState(params, serializedMessageList)),
        messageId,
        stepResult: {
          ...llmOutput.stepResult,
          isContinued,
        },
        toolResults,
        output: {
          text: llmOutput.text,
          toolCalls: llmOutput.toolCalls,
          usage: llmOutput.stepResult.totalUsage ?? {
            inputTokens: undefined,
            outputTokens: undefined,
            totalTokens: undefined,
          },
          steps: [], // Steps are accumulated at the loop level
          // Recorded on the step record; stopWhen reads it, and the deferred
          // step-finish chunk returns it as stream.steps content.
          content: compactDurableStepContent(
            messageList.get.response.aiV5.modelContent(
              -1,
              llmOutput.toolCalls.map(call => call.toolCallId),
            ),
            toolResults,
          ),
          reasoning: llmOutput.reasoning,
          sources: llmOutput.sources,
          emittedToolArgs: llmOutput.emittedToolArgs,
        },
        state: {
          ...state,
          threadExists: state.threadExists,
        },
        processorRetryCount: llmOutput.processorRetryCount,
        processorRetryFeedback: llmOutput.processorRetryFeedback,
        releasedToolResultIds: llmOutput.releasedToolResultIds,
        delegationBailed,
        tracingDelegationFailure,
        tracingTermination: llmOutput.tracingTermination,
        ...(suspensionReportedUsage ? { suspensionReportedUsage } : {}),
        ...(deadlineTimeout ? { deadlineTimeout } : {}),
        ...(runAborted ? { runAborted } : {}),
        // The model step or a tool call of this iteration closed the produced thread stream with a tripwire part.
        ...(llmOutput.threadTripwire || toolResults.some(result => result?.threadTripwire === true)
          ? { threadTripwire: true }
          : {}),
        deferredStepFinishChunk,
        completionStartTime: llmOutput.completionStartTime,
        timeToFirstTokenMs: llmOutput.timeToFirstTokenMs,
        response: llmOutput.response,
      };

      // Close the MODEL_STEP span for tool-calling iterations: the LLM step defers it so
      // tool calls can nest under it, and the tools have now run. No-ops without tool calls.
      // The span was already rebuilt earlier so MAPPING child spans could nest under it.
      if (stepSpan) {
        try {
          const pendingPayload = llmOutput.stepFinishPayload as any;
          const signal = getRunRegistryEntry(_runId, mastra as Mastra | undefined)?.abortSignal ?? params.abortSignal;
          const abortReason = getAbortReason(signal);
          // A late run abort does not change completed tool work. Only calls
          // that actually observed cancellation interrupt this logical step.
          const interrupted = toolResults.some(result => result.aborted);
          const termination = interrupted
            ? isMastraTimeoutError(abortReason)
              ? executionFailureTermination(abortReason)
              : agentLoopTermination({ finishReason: 'abort' })
            : agentLoopTermination({
                stopCause: 'model_finished',
                finishReason: tripwire ? 'tripwire' : llmOutput.stepResult.reason,
                tripwire,
              });
          stepSpan.end({
            ...termination,
            ...(interrupted ? { outcome: 'interrupted' as const } : {}),
            output: {
              text: llmOutput.text,
              toolCalls: llmOutput.toolCalls,
            },
            attributes: {
              usage: extractUsageMetrics(pendingPayload?.output?.usage, pendingPayload?.metadata?.providerMetadata),
              finishReason: pendingPayload?.stepResult?.reason,
              isContinued: pendingPayload?.stepResult?.isContinued,
            },
          });
        } catch (error) {
          // Span bookkeeping must never break the merge step.
          mastra?.getLogger?.()?.warn?.(`[DurableAgent] Failed to close model_step span: ${error}`);
        }
      }

      // savePerStep: persist this step before the loop continues, like the regular agent's
      // onStepFinish. The final step is saved by finalize-run. Observational memory saves on its
      // own, and a save here would corrupt its bookkeeping (same exclusion as finalize-run).
      if (
        isContinued &&
        state.savePerStep &&
        !state.observationalMemory &&
        !state.memoryConfig?.readOnly &&
        state.threadId &&
        state.resourceId
      ) {
        const authorizationEntry = getRunRegistryEntry(_runId, mastra as Mastra | undefined);
        const authorizationRequestContext = authorizationEntry?.requestContext ?? requestContext;
        const authorizeMemory = (permission: Parameters<typeof authorizeDurableMemory>[1]['permission']) =>
          authorizeDurableMemory(getDurableMemoryAuthorizationChecks(authorizationEntry), {
            mastra: mastra as Mastra | undefined,
            user: authorizationRequestContext?.get('user'),
            threadId: state.threadId!,
            resourceId: state.resourceId!,
            agentId: _agentId,
            requestContext: authorizationRequestContext,
            permission,
            actor: (getInitData?.() as DurableAgenticWorkflowInput | undefined)?.options?.actor,
          });
        await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
        if (!state.threadExists) await authorizeMemory(MastraFGAPermissions.MEMORY_READ);
        try {
          // Re-read the entry: tool-call may have rebuilt the save queue into it. A connect()
          // worker in another process has none until something rebuilds it.
          let saveQueueManager = getRunRegistryEntry(_runId, mastra as Mastra | undefined)?.saveQueueManager;
          let memory = getRunRegistryEntry(_runId, mastra as Mastra | undefined)?.memory;
          if (!saveQueueManager && mastra) {
            const rebuilt = await rebuildRunToolsFromMastra({
              mastra: mastra as Mastra,
              runId: _runId,
              agentId: _agentId,
              agentVersionId: getInitData<DurableAgenticWorkflowInput>()?.agentVersionId,
              state,
              options: (getInitData?.() as DurableAgenticWorkflowInput | undefined)?.options,
              requestContext,
              restoreTrace: {
                caller: 'mapping',
                reason: 'save-queue-missing',
                parent: async () => {
                  if (!mastra?.observability?.getSelectedInstance({ requestContext })) return undefined;
                  const initData = getInitData<DurableAgenticWorkflowInput>();
                  const { agentSpanData } = await loadRunConstants(params, initData);
                  return segmentAgentSpan(
                    mastra as Mastra | undefined,
                    requestContext,
                    _runId,
                    { ...initData, agentSpanData },
                    getRunRegistryEntry(_runId, mastra as Mastra | undefined),
                  );
                },
              },
            });
            saveQueueManager = rebuilt?.saveQueueManager;
            memory = rebuilt?.memory;
          }
          if (saveQueueManager) {
            if (!state.threadExists && memory) {
              const thread = await memory.getThreadById?.({ threadId: state.threadId });
              if (!thread) {
                await memory.createThread?.({
                  threadId: state.threadId,
                  resourceId: state.resourceId,
                  memoryConfig: state.memoryConfig,
                });
              }
              output.state = { ...output.state, threadExists: true };
            }
            await saveQueueManager.flushMessages(messageList, state.threadId, state.memoryConfig, {
              beforePersist: () =>
                assertExecutionOwned({ runId: _runId, agentId: _agentId, requestContext, mastra: mastra as Mastra }),
            });
          }
        } catch (error) {
          if (isExecutionFenceError(error)) throw error;
          mastra?.getLogger?.()?.warn?.(`[DurableAgent] Failed to save step: ${error}`);
        }
      }

      return output;
    },
  });
}
