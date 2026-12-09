import type { StepResult, ToolSet } from '@internal/ai-sdk-v5';
import { z } from 'zod/v4';
import { TripWire } from '../../../agent/trip-wire';
import { createObservabilityContext } from '../../../observability';
import type { ProcessorState } from '../../../processors';
import { ProcessorRunner } from '../../../processors/runner';
import { safeEnqueue } from '../../../stream/base';
import type { ChunkType, ProviderMetadata } from '../../../stream/types';
import { ChunkFrom } from '../../../stream/types';
import { withToolPayloadTransformProviderMetadata } from '../../../tools/payload-transform';
import type { ModelFacingValidationError } from '../../../tools/validation';
import { createStep } from '../../../workflows/workflow';
import { readScoped, writeScoped } from '../../run-scope-access';
import type { RunScopeContext } from '../../run-scope-access';
import {
  CHUNK_HOOK_TRIPWIRE_KEY,
  DELEGATION_FAILURE_KEY,
  DELEGATION_BAILED_KEY,
  STEP_TOOLS_KEY,
  TOOL_PAYLOAD_TRANSFORM_KEY,
} from '../../run-scope-keys';
import { takeDelegationFailure } from '../../shared/delegation-outcome';
import { readToolResultFromMessageList } from '../../shared/read-tool-result';
import { processAndEmitChunk } from '../../shared/steps/process-chunk-core';
import {
  commitToolResult,
  computeModelOutputProviderMetadata,
  readModelOutput,
  resolveModelOutputAfterToolResultProcessors,
  snapshotToolResult,
  hasToolResultProcessor,
} from '../../shared/steps/tool-result-commit-core';
import { TOOL_CALL_TERMINAL_FINISH_REASONS } from '../../shared/terminal-finish-reasons';
import { takeEndRunAfterStep } from '../../shared/tool-ended-run';
import { applyToolPayloadTransformToChunk } from '../../shared/tool-payload-transform';
import type { OuterLLMRun } from '../../types';
import { deserializeToolError, getSubAgentErrorResult } from '../errors';
import { llmIterationOutputSchema, toolCallOutputSchema } from '../schema';

export function createLLMMappingStep<Tools extends ToolSet = ToolSet, OUTPUT = undefined>(
  { models, _internal, ...rest }: OuterLLMRun<Tools, OUTPUT>,
  llmExecutionStep: any,
) {
  const scopeCtx: RunScopeContext = { mastra: rest.mastra, runId: rest.runId, _internal };
  /**
   * Output processor handling for tool-result and tool-error chunks.
   *
   * LLM-generated chunks (text-delta, tool-call, etc.) are processed through output processors
   * in the Inner MastraModelOutput (llm-execution-step.ts). However, tool-result and tool-error
   * chunks are created HERE after tool execution completes, so they would bypass the output
   * processor pipeline if we just enqueued them directly.
   *
   * To ensure output processors receive ALL chunk types (including tool-result), we create
   * a ProcessorRunner here that uses the SAME processorStates map as the Inner MastraModelOutput.
   * This ensures:
   * 1. Processors see tool-result chunks in processOutputStream
   * 2. Processor state (streamParts, customState) is shared across all chunks
   * 3. Blocking/tripwire works correctly for tool results
   */
  const processorRunner =
    rest.outputProcessors?.length && rest.logger
      ? new ProcessorRunner({
          inputProcessors: [],
          outputProcessors: rest.outputProcessors,
          logger: rest.logger,
          agentName: 'LLMMappingStep',
          processorStates: rest.processorStates,
          agent: rest.agent,
        })
      : undefined;

  // Build observability context from modelSpanTracker if tracing context is available
  const observabilityContext = createObservabilityContext(rest.modelSpanTracker?.getTracingContext());

  // Create a ProcessorStreamWriter from outputWriter so processOutputStream can emit custom chunks
  const streamWriter = rest.outputWriter
    ? { custom: async (data: { type: string }) => rest.outputWriter(data as ChunkType<OUTPUT>) }
    : undefined;

  // Helper function to process a chunk through output processors and enqueue it.
  // Returns the processed chunk, or null if the chunk was blocked by a processor.
  // No onProcessorError policy: processor failures propagate and fail the request —
  // in this engine the run and stream share a lifecycle, so the client sees the error.
  async function processAndEnqueueChunk(chunk: ChunkType<OUTPUT>): Promise<ChunkType<OUTPUT> | null> {
    return processAndEmitChunk<OUTPUT>(chunk, {
      runner: processorRunner,
      processorStates: rest.processorStates as Map<string, ProcessorState<OUTPUT>> | undefined,
      observabilityContext,
      requestContext: rest.requestContext,
      messageList: rest.messageList,
      streamWriter,
      emitChunk: c => {
        safeEnqueue(rest.controller, c);
      },
    });
  }

  /**
   * Run processToolResult on all output processors that implement it.
   *
   * Fires after tool.execute() returns and before the tool-result chunk is enqueued
   * to streaming clients / fed to the next LLM call. Symmetric with processOutputStep
   * (which fires before tool execution).
   *
   * Returns true on success (caller proceeds with chunk emission). Returns false on
   * tripwire (caller should emit a tripwire chunk and stop).
   */
  async function runToolResultProcessors(args: {
    chunk: ChunkType<OUTPUT> & {
      payload: { toolCallId: string; toolName: string; args?: unknown; result?: unknown; providerExecuted?: boolean };
    };
    stepNumber: number;
    steps: Array<StepResult<ToolSet>>;
    modelOutput?: unknown;
  }): Promise<{ ok: true; ran: boolean } | { ok: false; tripwire: TripWire }> {
    if (!processorRunner || !rest.outputProcessors?.length) {
      return { ok: true, ran: false };
    }
    const { chunk, stepNumber, steps, modelOutput } = args;
    try {
      await processorRunner.runProcessToolResult({
        steps,
        messages: rest.messageList.get.all.db(),
        messageList: rest.messageList,
        stepNumber,
        toolName: chunk.payload.toolName,
        toolCallId: chunk.payload.toolCallId,
        toolArgs: chunk.payload.args,
        result: chunk.payload.result,
        modelOutput,
        providerExecuted: chunk.payload.providerExecuted,
        ...observabilityContext,
        requestContext: rest.requestContext,
        retryCount: 0,
        writer: streamWriter,
        abortSignal: rest.options?.abortSignal,
      });

      // Sync any processor mutation back into the chunk so streaming clients see
      // the post-processor value, not the raw tool return.
      const postProcessorResult = readToolResultFromMessageList(rest.messageList, chunk.payload.toolCallId);
      if (postProcessorResult !== undefined && postProcessorResult !== chunk.payload.result) {
        (chunk.payload as { result: unknown }).result = postProcessorResult;
      }
      return { ok: true, ran: true };
    } catch (error) {
      if (error instanceof TripWire) {
        return { ok: false, tripwire: error };
      }
      throw error;
    }
  }

  /**
   * Emit a tripwire chunk to the stream so MastraModelOutput captures it as the
   * step result. Mirrors the tripwire emission in processAndEnqueueChunk.
   */
  function emitTripwireChunk(tripwire: TripWire): void {
    // The chunk ends the stream before the output-processor pass that saves the turn, so the
    // finish handler applies the hook's `persist` from here.
    rest.tracingScope?.set(CHUNK_HOOK_TRIPWIRE_KEY, {
      reason: tripwire.message || 'Tool result blocked by processor',
      retry: tripwire.options?.retry,
      metadata: tripwire.options?.metadata,
      processorId: tripwire.processorId,
      persist: tripwire.options?.persist,
    });
    safeEnqueue(rest.controller, {
      type: 'tripwire',
      payload: {
        reason: tripwire.message || 'Tool result blocked by processor',
        retry: tripwire.options?.retry,
        metadata: tripwire.options?.metadata,
        processorId: tripwire.processorId,
        persist: tripwire.options?.persist,
      },
    } as ChunkType<OUTPUT>);
  }

  return createStep({
    id: 'llmExecutionMappingStep',
    inputSchema: z.array(toolCallOutputSchema),
    outputSchema: llmIterationOutputSchema,
    execute: async ({ inputData, getStepResultAsync, bail }) => {
      const initialResult = await getStepResultAsync(llmExecutionStep);
      // A tool finished the run's work (a channel reply marked final). Taken on every path
      // out of this step, so a request context reused by a later run carries no stale mark.
      const toolEndedRun = takeEndRunAfterStep(rest.requestContext);
      // A processToolResult abort is terminal for the run: stop processing the
      // remaining tool results and end the loop instead of calling the model again.
      const bailOnToolResultTripwire = (tripwire: TripWire) => {
        emitTripwireChunk(tripwire);
        initialResult.stepResult.reason = 'tripwire';
        initialResult.stepResult.isContinued = false;
        return bail({
          ...initialResult,
          messages: {
            all: rest.messageList.get.all.aiV5.model(),
            user: rest.messageList.get.input.aiV5.model(),
            nonUser: rest.messageList.get.response.aiV5.model(),
          },
        });
      };

      /**
       * Compute toModelOutput for a successful tool call and return providerMetadata
       * with the result stored at mastra.modelOutput.
       *
       * Looks up the tool from dynamically loaded tools (`_internal.stepTools`, e.g. via
       * ToolSearchProcessor) first, then falls back to the agent's static tool definitions.
       *
       * When toModelOutput is defined, the transform runs under a MAPPING child span so
       * traces can distinguish "never invoked" from "ran no-op" from "ran transforming."
       */
      function resolveMappingTool(toolName: string) {
        return ((
          readScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools') as
            | Record<string, { toModelOutput?: (output: unknown) => unknown }>
            | undefined
        )?.[toolName] ?? rest.tools?.[toolName]) as { toModelOutput?: (output: unknown) => unknown } | undefined;
      }

      async function getProviderMetadataWithModelOutput(toolCall: {
        toolName: string;
        toolCallId?: string;
        result?: unknown;
        validationError?: ModelFacingValidationError;
        providerMetadata?: Record<string, unknown>;
      }) {
        return computeModelOutputProviderMetadata({
          tool: resolveMappingTool(toolCall.toolName),
          toolName: toolCall.toolName,
          toolCallId: toolCall.toolCallId,
          result: toolCall.result,
          validationError: toolCall.validationError,
          existingProviderMetadata: toolCall.providerMetadata,
          parentSpan: observabilityContext?.tracingContext?.currentSpan,
        });
      }

      async function transformToolChunk(
        chunk: ChunkType<OUTPUT>,
        toolCall: {
          args?: unknown;
          providerMetadata?: Record<string, unknown>;
        },
      ): Promise<ChunkType<OUTPUT>> {
        const stepTools = readScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools') as ToolSet | undefined;
        return applyToolPayloadTransformToChunk(chunk as ChunkType<OUTPUT> & { payload?: any }, {
          policy: readScoped(scopeCtx, TOOL_PAYLOAD_TRANSFORM_KEY, 'toolPayloadTransform'),
          tools: [stepTools, rest.tools],
          logger: rest.logger,
          // Transform against the original tool-call args/providerMetadata, not the
          // emitted payload's (which may carry the merged `mastra.modelOutput`).
          transformInput: {
            args: toolCall.args,
            providerMetadata: toolCall.providerMetadata,
          },
        }) as Promise<ChunkType<OUTPUT>>;
      }

      /**
       * Run processToolResult for one resolved tool call, then settle the model
       * output a processor may have rewritten (or re-mapped from a rewritten
       * result) so the commit, the stream chunk and the next prompt all carry it.
       */
      async function runToolResultProcessorsForCall(
        chunk: ChunkType<OUTPUT>,
        toolCall: {
          toolName: string;
          toolCallId: string;
          providerExecuted?: boolean;
          aborted?: boolean;
          validationError?: ModelFacingValidationError;
        },
        providerMetadata: Record<string, unknown> | undefined,
        stepNumber: number,
        steps: Array<StepResult<ToolSet>>,
      ): Promise<
        { ok: true; providerMetadata: Record<string, unknown> | undefined } | { ok: false; tripwire: TripWire }
      > {
        const payload = (chunk as { payload: { result?: unknown; providerMetadata?: unknown } }).payload;
        const resultBeforeProcessors = payload.result;
        const mappingTool = resolveMappingTool(toolCall.toolName);
        const resultSnapshotBeforeProcessors =
          mappingTool?.toModelOutput && hasToolResultProcessor(rest.outputProcessors)
            ? snapshotToolResult(resultBeforeProcessors)
            : undefined;
        const trResult = await runToolResultProcessors({
          chunk: chunk as ChunkType<OUTPUT> & {
            payload: {
              toolCallId: string;
              toolName: string;
              args?: unknown;
              result?: unknown;
              providerExecuted?: boolean;
            };
          },
          stepNumber,
          steps,
          modelOutput: readModelOutput(providerMetadata),
        });
        if (!trResult.ok) return trResult;
        if (!trResult.ran || toolCall.providerExecuted || toolCall.aborted) return { ok: true, providerMetadata };

        const resolved = await resolveModelOutputAfterToolResultProcessors({
          messageList: rest.messageList,
          tool: mappingTool,
          toolName: toolCall.toolName,
          toolCallId: toolCall.toolCallId,
          resultBeforeProcessors,
          resultSnapshotBeforeProcessors,
          providerMetadata,
          // Read from the live result by the tool-call step, beside the result.
          validationError: toolCall.validationError,
          parentSpan: observabilityContext?.tracingContext?.currentSpan,
        });
        if (resolved !== providerMetadata) payload.providerMetadata = resolved;
        return { ok: true, providerMetadata: resolved };
      }

      // A declined approval has no `result` but is fully resolved — it must not be mistaken for a
      // pending HITL/deferred tool call (which would otherwise suspend or stall the loop).
      const isDeniedApproval = (toolCall: { approval?: { approved?: boolean } }) =>
        toolCall?.approval?.approved === false;

      if (
        inputData?.some(
          toolCall =>
            toolCall.aborted ||
            (toolCall?.result === undefined && !toolCall.providerExecuted && !isDeniedApproval(toolCall)),
        )
      ) {
        const errorResults = inputData.filter(toolCall => toolCall?.error && !toolCall.providerExecuted);

        if (errorResults?.length) {
          for (const toolCall of errorResults) {
            // `toolCall.error` arrives as the plain {name,message,stack} the workflow step
            // serializes (Error instances become `{}` over the pubsub bus). Reify here so
            // chunk consumers see a real Error with name/message/stack intact.
            const reifiedError = deserializeToolError(toolCall.error);
            const subAgentResult = getSubAgentErrorResult(reifiedError);
            const chunk = await transformToolChunk(
              {
                type: 'tool-error',
                runId: rest.runId,
                from: ChunkFrom.AGENT,
                payload: {
                  error: reifiedError,
                  args: toolCall.args,
                  toolCallId: toolCall.toolCallId,
                  toolName: toolCall.toolName,
                  providerMetadata: toolCall.providerMetadata as ProviderMetadata | undefined,
                },
              },
              toolCall,
            );
            const processed = await processAndEnqueueChunk(chunk);
            if (processed) await rest.options?.onChunk?.(processed);

            // Use the already-reified Error rather than `toolCall.error` (which is the
            // plain {name,message,stack} shape after the pubsub JSON round-trip).
            // Without reification the `instanceof Error` check below falls through to
            // `safeStringify`, dumping the whole stringified payload into the history.
            // A failed sub-agent's structured result rides along so the model can
            // read what the delegate produced before it failed.
            commitToolResult({
              messageList: rest.messageList,
              outcome: { kind: 'error', errorText: reifiedError.message, result: subAgentResult },
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              toolArgs: toolCall.args,
              providerMetadata: withToolPayloadTransformProviderMetadata(
                toolCall.providerMetadata as ProviderMetadata,
                chunk.metadata,
              ) as ProviderMetadata | undefined,
            });
          }
        }

        // When tool errors occur, continue the agentic loop so the model can see the
        // error and self-correct (e.g., retry with different args, or respond to the user).
        // The error messages are already added to the messageList above, so the model
        // will see them on the next turn. This handles both tool-not-found errors
        // (hallucinated tool names) and tool execution errors (tool throws).
        //
        // Pending HITL tool calls take priority over continuing the loop in mixed turns.
        // Aborted calls carry cancellation notices rather than awaiting input.
        // Denied approvals are resolved, not pending, so they are excluded too.
        const hasPendingHITL = inputData.some(
          tc => tc.result === undefined && !tc.error && !tc.aborted && !tc.providerExecuted && !isDeniedApproval(tc),
        );

        // Flush every tool call that already resolved in this step, whatever happens next.
        // Two paths depend on this: a mixed turn (one valid tool + one hallucinated) where
        // the loop continues, and a mixed turn where a client-side/HITL tool is still pending
        // and the turn ends below. In the latter case the resolved results must still be
        // streamed and committed before bailing — otherwise a completed server-side tool is
        // silently dropped: no tool-result chunk reaches the client (which then waits forever
        // for the call to leave `input-available`) and history persists it in `call` state as
        // if it never ran (issue #21637). Cancellation notices are also results;
        // denied approvals have no `result` and are handled separately.
        const successfulResults = inputData.filter(tc => tc.result !== undefined);
        if (successfulResults.length) {
          const stepNumber = (initialResult?.output?.steps?.length ?? 0) as number;
          const steps = (initialResult?.output?.steps ?? []) as Array<StepResult<ToolSet>>;
          for (const toolCall of successfulResults) {
            // Compute modelOutput before emitting the chunk so consumers (e.g. harness)
            // can access it on the chunk's providerMetadata.mastra.modelOutput.
            // getProviderMetadataWithModelOutput already returns the fully-merged providerMetadata.
            const mappedProviderMetadata =
              !toolCall.providerExecuted && !toolCall.aborted
                ? await getProviderMetadataWithModelOutput(toolCall)
                : undefined;
            const chunkProviderMetadata = (mappedProviderMetadata ?? toolCall.providerMetadata) as
              | ProviderMetadata
              | undefined;
            const chunk = await transformToolChunk(
              {
                type: 'tool-result',
                runId: rest.runId,
                from: ChunkFrom.AGENT,
                payload: {
                  args: toolCall.args,
                  toolCallId: toolCall.toolCallId,
                  toolName: toolCall.toolName,
                  result: toolCall.result,
                  providerMetadata: chunkProviderMetadata,
                  providerExecuted: toolCall.providerExecuted,
                },
              },
              toolCall,
            );

            // Run processToolResult BEFORE the raw result is committed to messageList.
            // This honors the documented "before the result is added to the message
            // list" guarantee — on tripwire the raw value never reaches history.
            // A processor that redacts via messageList.updateToolInvocation has its
            // value synced back into chunk.payload.result, which the commit below uses.
            const trResult = await runToolResultProcessorsForCall(
              chunk,
              toolCall,
              mappedProviderMetadata,
              stepNumber,
              steps,
            );
            if (!trResult.ok) {
              return bailOnToolResultTripwire(trResult.tripwire);
            }
            const providerMetadata = trResult.providerMetadata;

            if (!toolCall.providerExecuted) {
              // Update tool invocations from state:'call' to state:'result' for successful client tools.
              // Provider-executed tools are handled by llm-execution-step. The approval decision for
              // an approved approval-gated tool in a mixed turn (one tool errored, another approved)
              // is preserved so it round-trips on recall too.
              commitToolResult({
                messageList: rest.messageList,
                outcome: { kind: 'result', result: (chunk as { payload: { result: unknown } }).payload.result },
                toolCallId: toolCall.toolCallId,
                toolName: toolCall.toolName,
                toolArgs: toolCall.args,
                approval: toolCall.approval,
                providerMetadata: withToolPayloadTransformProviderMetadata(providerMetadata, chunk.metadata) as
                  | ProviderMetadata
                  | undefined,
              });
            }

            const processed = await processAndEnqueueChunk(chunk);
            if (processed) await rest.options?.onChunk?.(processed);
          }
        }

        const recoversFromToolErrors =
          errorResults?.length > 0 &&
          !hasPendingHITL &&
          !(rest.options?.abortSignal?.aborted && inputData.some(toolCall => toolCall.aborted));

        // A delegation hook may bail on a failed delegation (e.g. the sub-agent threw). Consume
        // the flag whether or not the loop continues, so a reused RequestContext doesn't carry
        // it into the caller's next run (#29518).
        if (recoversFromToolErrors && rest.requestContext?.get('__mastra_delegationBailed')) {
          writeScoped(scopeCtx, DELEGATION_BAILED_KEY, '_delegationBailed', true);
          rest.requestContext.set('__mastra_delegationBailed', false);
          const cause = takeDelegationFailure(rest.requestContext);
          if (cause) rest.tracingScope?.set(DELEGATION_FAILURE_KEY, cause);
        }

        // A tool that ended the run already posted its answer, so a failed call beside it isn't
        // worth another model call.
        // A response that ended on an error, the output limit, or a content filter stays ended:
        // asking again repeats it, even when its tool calls failed (#29518).
        if (
          recoversFromToolErrors &&
          !toolEndedRun &&
          !TOOL_CALL_TERMINAL_FINISH_REASONS.has(initialResult.stepResult.reason)
        ) {
          // Continue the loop — the error messages are already in the messageList,
          // so the model will see them and can retry with correct tool names. A bail
          // consumed above still stops the loop instead of retrying.
          initialResult.stepResult.isContinued = true;
          initialResult.stepResult.reason = 'tool-calls';
          return {
            ...initialResult,
            messages: {
              all: rest.messageList.get.all.aiV5.model(),
              user: rest.messageList.get.input.aiV5.model(),
              nonUser: rest.messageList.get.response.aiV5.model(),
            },
          };
        }

        // Only set isContinued = false if this is NOT a retry scenario
        // When stepResult.reason is 'retry', the llm-execution-step has already set
        // isContinued = true and we should preserve that to allow the agentic loop to continue
        if (initialResult.stepResult.reason !== 'retry') {
          initialResult.stepResult.isContinued = false;
        }

        // A cancellation notice records the outcome without making the aborted run continue.
        if (rest.options?.abortSignal?.aborted && inputData.some(tc => tc.aborted)) {
          initialResult.stepResult.reason = 'abort';
          initialResult.stepResult.isContinued = false;
          await rest.options?.onAbort?.({ steps: initialResult.output?.steps ?? [], text: '' });
          safeEnqueue(rest.controller, { type: 'abort', runId: rest.runId, from: ChunkFrom.AGENT, payload: {} });
        }

        // Update messages field to include any error messages we added to messageList
        return bail({
          ...initialResult,
          messages: {
            all: rest.messageList.get.all.aiV5.model(),
            user: rest.messageList.get.input.aiV5.model(),
            nonUser: rest.messageList.get.response.aiV5.model(),
          },
        });
      }

      if (inputData?.length) {
        const stepNumberForToolResults = (initialResult?.output?.steps?.length ?? 0) as number;
        const stepsForToolResults = (initialResult?.output?.steps ?? []) as Array<StepResult<ToolSet>>;
        for (const toolCall of inputData) {
          // A declined approval has no `result`: persist it as `output-denied` with the approval
          // decision (rather than skipping it as a deferred call) and enqueue a terminal
          // `tool-output-denied` chunk so live stream clients resolve the pending tool call
          // (issue #20880). Persistence alone is not enough — without this enqueue the UI hangs.
          if (isDeniedApproval(toolCall)) {
            const approval = {
              id: toolCall.approval!.id,
              approved: false as const,
              reason: toolCall.approval!.reason,
            };
            commitToolResult({
              messageList: rest.messageList,
              outcome: { kind: 'denied', approval },
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              toolArgs: toolCall.args,
            });

            const chunk = await transformToolChunk(
              {
                type: 'tool-output-denied',
                runId: rest.runId,
                from: ChunkFrom.AGENT,
                payload: {
                  toolCallId: toolCall.toolCallId,
                  toolName: toolCall.toolName,
                  args: toolCall.args,
                  approval,
                },
              },
              toolCall,
            );
            const processed = await processAndEnqueueChunk(chunk);
            if (processed) await rest.options?.onChunk?.(processed);
            continue;
          }

          // No result yet — skip emitting a chunk. For deferred provider-executed tools
          // (e.g. Anthropic web_search), the result arrives in a later step and is handled
          // by processOutputStream's 'tool-result' case in llm-execution-step.
          if (toolCall.result === undefined) continue;

          // Compute modelOutput before emitting the chunk so consumers (e.g. harness)
          // can access it on the chunk's providerMetadata.mastra.modelOutput.
          // getProviderMetadataWithModelOutput already returns the fully-merged providerMetadata.
          const mappedProviderMetadata =
            !toolCall.providerExecuted && !toolCall.aborted
              ? await getProviderMetadataWithModelOutput(toolCall)
              : undefined;
          const chunkProviderMetadata = (mappedProviderMetadata ?? toolCall.providerMetadata) as
            | ProviderMetadata
            | undefined;

          const chunk = await transformToolChunk(
            {
              type: 'tool-result',
              runId: rest.runId,
              from: ChunkFrom.AGENT,
              payload: {
                args: toolCall.args,
                toolCallId: toolCall.toolCallId,
                toolName: toolCall.toolName,
                result: toolCall.result,
                providerMetadata: chunkProviderMetadata,
                providerExecuted: toolCall.providerExecuted,
              },
            },
            toolCall,
          );

          // Run processToolResult BEFORE the raw result is committed to messageList.
          // This honors the documented "before the result is added to the message list"
          // guarantee — on tripwire the raw value never reaches history. A processor
          // that redacts via messageList.updateToolInvocation has its value synced
          // back into chunk.payload.result, which the commit below uses.
          const trResult = await runToolResultProcessorsForCall(
            chunk,
            toolCall,
            mappedProviderMetadata,
            stepNumberForToolResults,
            stepsForToolResults,
          );
          if (!trResult.ok) {
            return bailOnToolResultTripwire(trResult.tripwire);
          }
          const providerMetadata = trResult.providerMetadata;

          // Provider-executed tools are handled by llm-execution-step; for client-executed
          // tools we patch state:'call' -> state:'result' here after processors have run.
          // The approval decision for an approved approval-gated tool is preserved so it
          // round-trips on recall as `approval: { approved: true }`.
          if (!toolCall.providerExecuted) {
            commitToolResult({
              messageList: rest.messageList,
              outcome: { kind: 'result', result: (chunk as { payload: { result: unknown } }).payload.result },
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              toolArgs: toolCall.args,
              approval: toolCall.approval,
              providerMetadata: withToolPayloadTransformProviderMetadata(providerMetadata, chunk.metadata) as
                | ProviderMetadata
                | undefined,
            });
          }

          const processed = await processAndEnqueueChunk(chunk);
          if (processed) await rest.options?.onChunk?.(processed);
        }

        // Check if any delegation hook called ctx.bail() — signal the loop to stop.
        // The bail flag is communicated via requestContext because Zod output validation
        // strips unknown fields (like _bailed) from the tool result object.
        if (rest.requestContext?.get('__mastra_delegationBailed')) {
          writeScoped(scopeCtx, DELEGATION_BAILED_KEY, '_delegationBailed', true);
          rest.requestContext.set('__mastra_delegationBailed', false);
          const cause = takeDelegationFailure(rest.requestContext);
          if (cause) rest.tracingScope?.set(DELEGATION_FAILURE_KEY, cause);
        }

        if (toolEndedRun) initialResult.stepResult.isContinued = false;

        return {
          ...initialResult,
          messages: {
            all: rest.messageList.get.all.aiV5.model(),
            user: rest.messageList.get.input.aiV5.model(),
            nonUser: rest.messageList.get.response.aiV5.model(),
          },
        };
      }

      // Fallback: if inputData is empty or undefined, return initialResult as-is
      return initialResult;
    },
  });
}
