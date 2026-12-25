import { z } from 'zod';
import type { BackgroundTaskManager } from '../../../../background-tasks';
import type { PubSub } from '../../../../events/pubsub';
import { checkBackgroundTasks } from '../../../../loop/shared/steps/background-task-check-core';
import type { Mastra } from '../../../../mastra';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { createStep } from '../../../../workflows/workflow';
import type { MessageList } from '../../../message-list';
import { DurableStepIds } from '../../constants';
import { getRunRegistryEntry, globalRunRegistry } from '../../run-registry';
import { emitChunkEvent } from '../../stream-adapter';
import type { RunRegistryEntry, SerializableDurableOptions } from '../../types';
import { leavesOutputProcessorsToCaller } from '../../utils/call-output-processors';
import { createRunMessageList } from '../../utils/run-message-list';
import { foldStoredBackgroundResults } from '../shared/background-result-applier';
import {
  awaitCompletionPublishes,
  foldBackgroundResults,
  hasAppliedBackgroundResults,
  settleFinishedBackgroundResults,
} from '../shared/background-results';
import { readMessageListState, storeMessageListState } from '../shared/message-list-state';

const BG_CHECK_STEP_ID = `${DurableStepIds.AGENTIC_EXECUTION}-bg-task-check`;

/**
 * The background task check step accepts the output of llmMappingStep
 * and passes it through, adding backgroundTaskPending if tasks are running.
 */
const bgCheckInputSchema = z.any();
const bgCheckOutputSchema = z.any();

/**
 * Create a durable background task check step. Behavior lives in the shared
 * `checkBackgroundTasks` core; this glue owns registry/init-data access, the
 * durable wait gate, and pubsub emission.
 *
 * The durable wait gate differs from the main loop's on purpose: the regular
 * agent can skip waiting because background tool-result chunks are pushed
 * directly into the live ReadableStream controller — that works even after
 * this step returns. The durable agent emits tool-result chunks via pubsub,
 * and the subscription is torn down when the stream closes. If this step
 * returned without waiting, the workflow would finish, FINISH would fire,
 * cleanup would run, and the subscriber would be gone before the background
 * task could deliver its result. Therefore the durable agent must always
 * wait when tasks are running — using the configured waitTimeoutMs, or a 1 s
 * default to keep the workflow (and pubsub) alive. It only signals pending
 * without blocking on retryCount 0 when an explicit timeout is configured
 * (meaning the caller drives continuation externally).
 */
export function createDurableBackgroundTaskCheckStep() {
  return createStep({
    id: BG_CHECK_STEP_ID,
    inputSchema: bgCheckInputSchema,
    outputSchema: bgCheckOutputSchema,
    execute: async params => {
      const { inputData, getInitData, retryCount } = params;
      const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;
      const typedInput = inputData as Record<string, any>;
      if (typedInput.stepResult?.signalPreempted && !typedInput.stepResult.isContinued) return typedInput;

      const initData = getInitData<{
        runId: string;
        agentId: string;
        options?: Pick<SerializableDurableOptions, 'skipBgTaskWait' | 'callOutputProcessors' | 'transform'>;
        state?: { threadId?: string; resourceId?: string };
      }>();
      const { runId, agentId } = initData;

      const registryEntry = getRunRegistryEntry(runId, params.mastra);
      const bgManager = registryEntry?.backgroundTaskManager;
      const waitTimeoutMs = registryEntry?.backgroundTasksConfig?.waitTimeoutMs ?? bgManager?.config?.waitTimeoutMs;

      const outcome = await checkBackgroundTasks({
        bgManager,
        runId,
        agentId,
        threadId: initData.state?.threadId,
        resourceId: initData.state?.resourceId,
        skipWait: initData.options?.skipBgTaskWait,
        retryCount,
        resolveWaitMs: rc => (rc === 0 && waitTimeoutMs ? undefined : (waitTimeoutMs ?? 1000)),
        // Marked processed: plain enqueues the background check's chunks past the output processors. A
        // process without the call's own outputProcessors leaves every chunk to the reader, unmarked.
        emitChunk: chunk => {
          if (!pubsub) return;
          const leaves = leavesOutputProcessorsToCaller(initData.options, registryEntry, params.requestContext, runId);
          return emitChunkEvent(pubsub, runId, chunk as any, leaves ? undefined : true);
        },
      });

      // A task's status turns terminal before its onResult hook runs, so wait for the hooks of
      // finished tasks. Cancelled tasks never call it.
      if (bgManager) {
        await settleFinishedBackgroundResults(
          registryEntry,
          async taskId => {
            // A failed read only skips the wait for this task; its result still folds in if its hook has run.
            const status = (await bgManager.getTask(taskId).catch(() => undefined))?.status;
            return status === 'completed' || status === 'failed' || status === 'timed_out';
          },
          waitTimeoutMs ?? 1000,
        );
        // Their chunks go out before this check's step-finish, as plain enqueues them before it. The
        // task's hooks do not wait for the output processors, so the run does, here. At the limit the
        // step goes on and nothing is given up: the stream is still open, so the chunks reach readers
        // whenever the processors finish, and the wait before FINISH gives up what is still pending
        // then. Only publishes in this process are seen.
        if (!(await awaitCompletionPublishes(registryEntry))) {
          params.mastra?.getLogger?.()?.warn?.('[DurableAgent] Background task results are still being processed', {
            runId,
          });
        }
      }
      // onResult wrote finished results into the tool-call step's message list, not into the
      // transcript in workflow state that the next model call reads.
      // A task whose tool-call step ran in another process has its hook there, so nothing above
      // applied it; fold its stored result in here.
      let output = typedInput;
      if (bgManager || hasAppliedBackgroundResults(registryEntry)) {
        const transcript = await readMessageListState(params, typedInput);
        const list = createRunMessageList({ mastra: params.mastra }).deserialize(transcript);
        const foldedLocal = await foldBackgroundResults(registryEntry, list);
        const foldedStored =
          !!bgManager &&
          (await foldStoredBackgroundResults({
            list,
            runId,
            agentId,
            registryEntry,
            bgManager,
            mastra: params.mastra,
            callTranscriptTransform: initData.options?.transform?.callTranscript,
          }));
        if (foldedLocal || foldedStored) {
          output = { ...typedInput, ...(await storeMessageListState(params, list.serialize())) };
        }
      }

      switch (outcome.status) {
        case 'pass-through':
        case 'timeout':
          return output;
        case 'pending':
          return { ...output, backgroundTaskPending: true };
        case 'completed':
          if (output.stepResult) {
            return {
              ...output,
              backgroundTaskPending: true,
              stepResult: { ...output.stepResult, isContinued: true },
            };
          }
          return { ...output, backgroundTaskPending: true };
      }
    },
  });
}
