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
import type { MessageList } from '../../../message-list';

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
