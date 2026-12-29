import { z } from 'zod';
import type { PubSub } from '../../../../events/pubsub';
import { evaluateGoal } from '../../../../loop/shared/steps/goal-core';
import type { ChunkType } from '../../../../stream/types';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { createStep } from '../../../../workflows/workflow';
import { getLiveRunRequestContext, getRunRegistryEntry, globalRunRegistry } from '../../run-registry';
import { emitChunkEvent } from '../../stream-adapter';
import type { DurableAgenticWorkflowInput } from '../../types';
import { leavesOutputProcessorsToCaller } from '../../utils/call-output-processors';
import { pipelineRequestContext, publishProcessedChunk, resolveOutputPipeline } from '../../utils/output-pipeline';
import { DurableProcessorRebuildError, restoreCustomContext, restoreRequestContext } from '../../utils/resolve-runtime';
import { createRunMessageList } from '../../utils/run-message-list';
import { loadAccumulatedSteps } from '../shared/accumulated-steps';
import { readMessageListState, storeMessageListState } from '../shared/message-list-state';

/**
 * Create the durable goal step.
 *
 * Behavior lives in the shared `evaluateGoal` core; this glue owns
 * registry/init-data access, request-context reconstruction, message-list
 * rehydration/serialization, and projection back onto the IterationState.
 *
 * The `goal` config (judge, scorer, tools closures) comes from the in-process
 * run registry — closures can't survive the wire, so cross-process engines
 * without this slot fall back to the agent's own config or skip goal
 * evaluation. The objective and its progress are isolated by thread and
 * loaded from storage inside the core.
 */
export function createDurableGoalStep() {
  return createStep({
    id: 'durable-goal',
    inputSchema: z.any(),
    outputSchema: z.any(),
    execute: async params => {
      const { inputData, mastra, getInitData } = params;
      const state = inputData as {
        runId: string;
        iterationCount: number;
        /** Present only on runs that thread the transcript through step payloads. */
        messageListState?: any;
        messageId: string;
        /** Present only on runs that thread step records through step payloads. */
        accumulatedSteps?: Array<{
          text?: string;
          toolCalls?: Array<{ toolName?: string; args?: unknown }>;
          toolResults?: Array<{ toolName?: string; result?: unknown }>;
        }>;
        lastStepResult?: { isContinued?: boolean; reason?: string; signalPreempted?: boolean };
        options?: { maxSteps?: number };
        state?: { scopeGrant?: unknown };
        backgroundTaskPending?: boolean;
      };
      if (state.lastStepResult?.signalPreempted) return state;
      const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;
      const initData = getInitData() as {
        agentId?: string;
        agentName?: string;
        state?: { threadId?: string; resourceId?: string };
        requestContextEntries?: Record<string, unknown>;
      };

      const registryEntry = getRunRegistryEntry(state.runId, mastra);
      // This is shared agent configuration (judge, scorer, tools, defaults), not per-goal state.
      // The objective and its progress are isolated by thread and loaded from storage in the core.
      let goalConfig = registryEntry?.goal;
      if (!goalConfig && initData.agentId) {
        goalConfig = (mastra as any)?.getAgentById?.(initData.agentId)?.__getGoalConfig?.();
      }

      const liveRunContext = getLiveRunRequestContext(registryEntry, state.runId, params.requestContext);
      const currentRequestContext = liveRunContext ?? params.requestContext;
      const requestContext = restoreRequestContext(
        initData.requestContextEntries,
        params.requestContext,
        liveRunContext,
        state.state?.scopeGrant,
      );
      const customContext = restoreCustomContext(initData.requestContextEntries, currentRequestContext);

      // No goal configured on the agent → nothing to judge.
      if (!goalConfig) return state;

      // Build the message list lazily — only when the core actually judges
      // this iteration does it read the transcript / append the feedback
      // signal. Memoized so the scorer context and signal injection share one
      // instance, which is then serialized back into state.
      const messageListState = await readMessageListState(params, state);
      let messageList: ReturnType<ReturnType<typeof createRunMessageList>['deserialize']> | undefined;
      const list = () => {
        if (!messageList) {
          messageList = createRunMessageList({ mastra }).deserialize(messageListState);
        }
        return messageList;
      };

      const lastStep = (await loadAccumulatedSteps(params, state)).at(-1);
      const outcome = await evaluateGoal({
        goal: goalConfig,
        stepReason: state.lastStepResult?.reason,
        backgroundTaskPending: state.backgroundTaskPending,
        isContinued: state.lastStepResult?.isContinued,
        toolCalls: lastStep?.toolCalls ?? [],
        toolResults: lastStep?.toolResults ?? [],
        currentText: lastStep?.text || '',
        runId: state.runId,
        agentId: initData.agentId,
        agentName: initData.agentName,
        threadId: initData.state?.threadId,
        resourceId: initData.state?.resourceId,
        customContext,
        mastra,
        requestContext,
        messageList: list,
        messageId: state.messageId,
        rotateMessageId: current => list().rotateResponseMessageId(current),
        // Plain writes the goal's feedback signal through outputWriter, which runs the output processors.
        // This step can run in a process that executed no other step of the run, so the processors are
        // rebuilt here when missing; a failed rebuild fails the step.
        writeSignal: pubsub
          ? async data => {
              const pipeline = await resolveOutputPipeline({
                mastra,
                runId: state.runId,
                input: getInitData() as DurableAgenticWorkflowInput,
                scopeGrant: state.state?.scopeGrant,
                requestContext: params.requestContext,
                logger: mastra?.getLogger?.(),
              });
              await publishProcessedChunk(pubsub, state.runId, data as ChunkType, pipeline, {
                requestContext: pipelineRequestContext(
                  getRunRegistryEntry(state.runId, mastra),
                  state.runId,
                  params.requestContext,
                ),
                messageList: list(),
                endSpansAfterProcessing: true,
              });
            }
          : undefined,
        // A failed rebuild fails the step; a failed publish stays best effort, as on plain.
        isFatalSignalWriteError: error => error instanceof DurableProcessorRebuildError,
        // Marked processed: plain enqueues the goal's status chunks past the output processors. A process
        // without the call's own outputProcessors leaves every chunk to the reader, unmarked.
        emitChunk: chunk => {
          if (!pubsub) return;
          const leaves = leavesOutputProcessorsToCaller(
            (getInitData() as DurableAgenticWorkflowInput).options,
            getRunRegistryEntry(state.runId, mastra),
            params.requestContext,
            state.runId,
          );
          return emitChunkEvent(pubsub, state.runId, chunk as any, leaves ? undefined : true);
        },
      });

      if (!outcome.evaluated) {
        return state;
      }

      const nextState: typeof state = { ...state };
      if (nextState.lastStepResult) {
        nextState.lastStepResult = {
          ...nextState.lastStepResult,
          isContinued: outcome.shouldContinue,
        };
      }
      if (outcome.kind === 'judged') {
        // The transcript gained the feedback signal (and the response message
        // id may have rotated) — persist both back into serialized state.
        nextState.messageId = outcome.messageId;
        Object.assign(nextState, await storeMessageListState(params, list().serialize()));
      }
      return nextState;
    },
  });
}
