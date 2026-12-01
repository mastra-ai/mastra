import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import type { PubSub } from '../../../events/pubsub';
import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { LLMRequestProcessorOrWorkflow } from '../../../processors';
import type { RequestContext } from '../../../request-context';
import type { ChunkType } from '../../../stream/types';
import type { ToolToConvert } from '../../../tools/tool-builder/builder';
import type { CoreTool } from '../../../tools/types';
import { createMastraProxy, makeProcessorCoreTool } from '../../../utils';
import { emitChunkEvent } from '../stream-adapter';

/**
 * Rebuilds a tool an input processor added for one model step, for a tool step
 * running on a process that didn't run that model step. The model step writes
 * the tools its processors added to the run registry, which is per process, so
 * a tool step delivered to another process (deploy overlap, replicas, a worker
 * tier) misses them and the call would fail with `ToolNotFoundError` (COR-1688).
 *
 * Only channel reply mode's `reply_in_thread` is rebuilt today, from the
 * request context it is derived from. Replaying every processor's
 * `processInputStep` here would cover any processor-added tool, but processors
 * can have side effects and cost (message-list writes, model calls), so that
 * waits for a design of its own.
 */
export async function restoreProcessorStepTool(args: {
  toolName: string;
  /** The agent's input processors, not combined into a workflow. */
  processors: LLMRequestProcessorOrWorkflow[] | undefined;
  requestContext: RequestContext;
  runId: string;
  agentId: string;
  threadId?: string;
  resourceId?: string;
  mastra?: Mastra;
  memory?: unknown;
  workspace?: unknown;
  logger: IMastraLogger;
  pubsub?: PubSub;
}): Promise<CoreTool | undefined> {
  const { toolName, processors, requestContext, runId, pubsub, logger } = args;
  const replyMode = processors?.find(
    (processor): processor is ChannelReplyModeProcessor => processor instanceof ChannelReplyModeProcessor,
  );
  if (!replyMode) return undefined;
  const tool = await replyMode.restoreReplyTool(requestContext);
  if (!tool || tool.id !== toolName) return undefined;
  return makeProcessorCoreTool(tool as unknown as ToolToConvert, {
    name: toolName,
    runId,
    threadId: args.threadId,
    resourceId: args.resourceId,
    logger,
    mastra: args.mastra ? createMastraProxy({ mastra: args.mastra, logger }) : undefined,
    memory: args.memory as any,
    agentName: args.agentId,
    agentId: args.agentId,
    requestContext,
    workspace: args.workspace as any,
    outputWriter: pubsub
      ? async (chunk: any) => {
          await emitChunkEvent(pubsub, runId, chunk as ChunkType);
        }
      : undefined,
  });
}
