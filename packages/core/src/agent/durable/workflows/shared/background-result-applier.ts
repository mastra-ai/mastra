import type { BackgroundTaskManager } from '../../../../background-tasks';
import type { IMastraLogger } from '../../../../logger';
import type { BackgroundToolResultParams } from '../../../../loop/shared/steps/background-task-result-core';
import { applyBackgroundToolResult } from '../../../../loop/shared/steps/background-task-result-core';
import { withAgentWorkflowToolMarker } from '../../../../loop/shared/steps/tool-result-commit-core';
import { applyToolPayloadTransformToChunk } from '../../../../loop/shared/tool-payload-transform';
import type { Mastra } from '../../../../mastra';
import type { ProviderMetadata } from '../../../../stream/types';
import {
  getTransformedToolPayload,
  hasTransformedToolPayload,
  withToolPayloadTransformProviderMetadata,
} from '../../../../tools/payload-transform';
import { findProviderToolByName } from '../../../../tools/provider-tool-utils';
import type { MessageList } from '../../../message-list';
import type { RunRegistryEntry } from '../../types';
import { appliesBackgroundResultLocally } from './background-results';

type TransformOptions = Parameters<typeof applyToolPayloadTransformToChunk>[1];

/**
 * Builds the function that writes a finished background task's result over its placeholder, the way
 * the run that dispatched it would: through the tool's transcript transforms and `toModelOutput`.
 * The tool-call step and the background check share it, so a result applied in another process
 * than the dispatch reads the same.
 */
export function createBackgroundResultApplier(deps: {
  params: BackgroundToolResultParams;
  currentRunId: string;
  hasResumeData: boolean;
  /** Tool args with `_background` removed. */
  args: unknown;
  /** The model's provider metadata for the call. */
  providerMetadata: ProviderMetadata | undefined;
  approvalGrant?: Record<string, unknown>;
  tool: unknown;
  toolPayloadTransform: TransformOptions['policy'];
  tools: TransformOptions['tools'];
  mastra?: Mastra;
  logger?: IMastraLogger;
}): (list: MessageList, flush: () => Promise<void>) => Promise<void> {
  const { params, args, tool } = deps;
  const baseProviderMetadata = withAgentWorkflowToolMarker(deps.providerMetadata, tool as any);
  const transformForTranscript = async (result: unknown) => {
    const failed = params.status === 'failed';
    const transformCarrier = await applyToolPayloadTransformToChunk(
      {
        type: failed ? 'tool-error' : 'tool-result',
        payload: {
          toolCallId: params.toolCallId,
          toolName: params.toolName,
          args,
          ...(failed ? { error: params.error } : { result: params.result }),
        },
        metadata: {} as Record<string, any>,
      } as any,
      {
        policy: deps.toolPayloadTransform,
        toolTransform: (tool as { transform?: any })?.transform,
        tools: deps.tools,
        logger: deps.logger as any,
        transformInput: { providerMetadata: deps.providerMetadata as Record<string, unknown> | undefined },
      },
    );
    const transcriptArgsTransform = getTransformedToolPayload(
      transformCarrier.metadata,
      'transcript',
      'input-available',
    );
    const transcriptResultTransform = getTransformedToolPayload(
      transformCarrier.metadata,
      'transcript',
      failed ? 'error' : 'output-available',
    );
    return {
      transcriptArgs: hasTransformedToolPayload(transcriptArgsTransform) ? transcriptArgsTransform.transformed : args,
      transcriptResult: hasTransformedToolPayload(transcriptResultTransform)
        ? transcriptResultTransform.transformed
        : result,
      providerMetadata: withToolPayloadTransformProviderMetadata(
        baseProviderMetadata as any,
        transformCarrier.metadata,
      ) as any,
    };
  };
  const toModelOutput = (tool as { toModelOutput?: (output: unknown) => unknown } | undefined)?.toModelOutput;
  // Applying again (a later step's transcript) reuses these instead of calling the tool's hooks twice.
  let transcript: ReturnType<typeof transformForTranscript> | undefined;
  let modelOutput: Promise<unknown> | undefined;
  return (list, flush) =>
    applyBackgroundToolResult({
      params,
      currentRunId: deps.currentRunId,
      hasResumeData: deps.hasResumeData,
      args,
      messageList: list,
      approvalGrant: deps.approvalGrant,
      baseProviderMetadata: baseProviderMetadata as any,
      transformForTranscript: result => (transcript ??= transformForTranscript(result)),
      toModelOutput: toModelOutput && (output => (modelOutput ??= Promise.resolve().then(() => toModelOutput(output)))),
      // Respect a custom idGenerator for the fallback appended message.
      generateId: deps.mastra ? () => deps.mastra!.generateId() : undefined,
      logger: deps.logger,
      flush,
    });
}

const FINISHED_TASK_STATUSES = new Set(['completed', 'failed', 'timed_out']);

// Same lookup as the tool-call step: registry key, then provider tool name, then tool id.
function findRunTool(tools: Record<string, any> | undefined, toolName: string): unknown {
  if (!tools) return undefined;
  return (
    tools[toolName] ??
    findProviderToolByName(tools as any, toolName) ??
    Object.values(tools).find(t => t && typeof t === 'object' && 'id' in t && t.id === toolName)
  );
}

/**
 * Writes the stored result of each finished background task over its placeholder in `list`, for the
 * tasks whose tool-call step ran in another process (or an earlier run, when the task finished before
 * that run's check saw it). Returns whether anything changed.
 */
export async function foldStoredBackgroundResults({
  list,
  runId,
  agentId,
  registryEntry,
  bgManager,
  mastra,
  fallbackTools,
  callTranscriptTransform,
}: {
  list: MessageList;
  runId: string;
  agentId: string;
  registryEntry: RunRegistryEntry | undefined;
  bgManager: Pick<BackgroundTaskManager, 'getTask'>;
  mastra: Mastra | undefined;
  /** Tools to use when the run's registry entry is gone (e.g. rebuilt for a late completion). */
  fallbackTools?: Record<string, any>;
  /** The call passed its own transcript transform, which only the run's registry entry holds. */
  callTranscriptTransform?: boolean;
}): Promise<boolean> {
  // Without the call's transform, results the caller asked to redact would be saved as-is.
  if (callTranscriptTransform && !registryEntry?.toolPayloadTransform) return false;
  let changed = false;
  for (const message of list.get.all.db()) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content?.parts ?? []) {
      if (part.type !== 'tool-invocation') continue;
      const backgroundTask = (part.providerMetadata as any)?.mastra?.backgroundTask;
      if (backgroundTask?.status !== 'running' || !backgroundTask.taskId) continue;
      if (appliesBackgroundResultLocally(registryEntry, backgroundTask.taskId)) continue;
      const task = await bgManager.getTask(backgroundTask.taskId).catch(() => null);
      if (!task || !FINISHED_TASK_STATUSES.has(task.status)) continue;
      // Only the run that dispatched the task has its tools and transforms; another run's
      // same-named tool could skip the original redaction.
      if (task.runId !== runId) continue;
      // The call that started it passed its own transcript transform, which this process lacks.
      if (backgroundTask.callTranscript && !registryEntry?.toolPayloadTransform) continue;

      const { toolCallId, toolName, args, approval } = part.toolInvocation as typeof part.toolInvocation & {
        approval?: unknown;
      };
      // Without the tool its toModelOutput and transforms are unknown, so the raw result could reach
      // the model. Leave the placeholder for a run that has the tool.
      const tools = registryEntry?.tools ?? registryEntry?.baseTools ?? fallbackTools;
      const tool =
        findRunTool(registryEntry?.tools, toolName) ??
        findRunTool(registryEntry?.baseTools, toolName) ??
        (registryEntry ? undefined : findRunTool(fallbackTools, toolName));
      if (!tool) continue;
      const failed = task.status !== 'completed';
      const apply = createBackgroundResultApplier({
        params: {
          status: failed ? 'failed' : 'completed',
          result: task.result,
          error: failed ? (task.error ?? { message: `Background task ${task.status}` }) : undefined,
          toolCallId,
          toolName,
          runId: task.runId,
          taskId: task.id,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        },
        currentRunId: runId,
        hasResumeData: false,
        args,
        providerMetadata: part.providerMetadata,
        approvalGrant: approval ? { approval } : undefined,
        tool,
        toolPayloadTransform:
          registryEntry?.toolPayloadTransform ??
          Object.values(mastra?.listAgents?.() ?? {})
            .find(agent => agent.id === agentId)
            ?.getToolPayloadTransform?.() ??
          mastra?.getToolPayloadTransform?.(),
        tools,
        mastra,
        logger: mastra?.getLogger?.(),
      });
      await apply(list, async () => {});
      changed = true;
    }
  }
  return changed;
}
