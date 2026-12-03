import type { PubSub } from '../../../events/pubsub';
import { processAndEmitChunk } from '../../../loop/shared/steps/process-chunk-core';
import type { ProcessChunkDeps } from '../../../loop/shared/steps/process-chunk-core';
import type { Mastra } from '../../../mastra';
import type { ProcessorState, ProcessorStreamWriter } from '../../../processors';
import { ProcessorRunner } from '../../../processors/runner';
import type { RequestContext } from '../../../request-context';
import type { ChunkType } from '../../../stream/types';
import { emitChunkEvent } from '../../streams/events';
import { getLiveRunRequestContext, getRunRegistryEntry } from '../run-registry';
import type { DurableAgenticWorkflowInput, RunRegistryEntry } from '../types';
import { leavesOutputProcessorsToCaller } from './call-output-processors';
import { rebuildRunToolsFromMastra } from './resolve-runtime';

/**
 * The output processors a process runs for a run's chunks, and whether what it publishes is final.
 * Readers run the processors only on chunks published without the processed mark, so a producer
 * marks a chunk exactly when the processors it ran (or the absence of any) are the run's own.
 */
export interface DurableOutputPipeline {
  /** Undefined when the run has no output processors here; chunks then pass through as they are. */
  runner?: ProcessorRunner;
  processorStates?: Map<string, ProcessorState>;
  /**
   * False when this process cannot tell which output processors the run has, so it publishes its
   * chunks unmarked and the starting process's reader runs them.
   */
  final: boolean;
}

/** A failed run-stream publish, told apart from a processor failure by callers that swallow only the former. */
export class DurableChunkPublishFailure extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'DurableChunkPublishFailure';
  }
}

/**
 * The pipeline a registry entry gives this process.
 * @param entry - The run's entry in this process, hydrated or rebuilt
 * @param agentName - Name the runner reports in processor spans and logs
 * @param logger - Logger for processor failures
 */
export function outputPipelineFromEntry(
  entry: RunRegistryEntry | undefined,
  agentName: string,
  logger?: any,
): DurableOutputPipeline {
  const outputProcessors = entry?.outputProcessors ?? [];
  if (outputProcessors.length === 0) return { final: true };
  // Processors without their states happen only when the entry was evicted mid-step. The reader still
  // runs the processors on an unmarked chunk, which is safer than running them here with empty state.
  if (!entry?.processorStates) return { final: false };
  return {
    runner: new ProcessorRunner({
      inputProcessors: [],
      outputProcessors,
      logger,
      agentName,
      agent: entry.agent,
      processorStates: entry.processorStates,
    }),
    processorStates: entry.processorStates,
    final: true,
  };
}

/**
 * The pipeline for a step that holds no processors of its own (the loop predicate, the goal step),
 * rebuilding them from the agent when this process executed no step of the run. Evented engines
 * evaluate the predicate in whichever process handles the iteration's end, so without the rebuild
 * those chunks would go out unprocessed.
 *
 * @throws DurableProcessorRebuildError when the agent resolved but its processors could not be rebuilt,
 * which fails the step and the run: publishing unprocessed output instead could leak what a
 * redaction processor exists to hide.
 */
export async function resolveOutputPipeline(options: {
  mastra?: Mastra;
  runId: string;
  input: Pick<
    DurableAgenticWorkflowInput,
    'agentId' | 'agentName' | 'agentVersionId' | 'state' | 'options' | 'requestContextEntries'
  >;
  requestContext?: RequestContext;
  logger?: any;
}): Promise<DurableOutputPipeline> {
  const { mastra, runId, input, requestContext, logger } = options;
  const agentName = input.agentName ?? input.agentId;
  let entry = getRunRegistryEntry(runId, mastra);
  if (leavesOutputProcessorsToCaller(input.options, entry, requestContext, runId)) return { final: false };
  if (!entry?.outputProcessors || !entry.processorStates) {
    const rebuilt = await rebuildRunToolsFromMastra({
      mastra,
      runId,
      agentId: input.agentId,
      agentVersionId: input.agentVersionId,
      state: input.state,
      options: input.options,
      requestContextEntries: input.requestContextEntries,
      requestContext,
      rehydrateProcessors: true,
      logger,
    });
    // No Mastra, or an agent this process cannot resolve: its processors are unknown here.
    if (!rebuilt) return { final: false };
    entry = getRunRegistryEntry(runId, mastra);
  }
  return outputPipelineFromEntry(entry, agentName, logger);
}

/**
 * The request context processors see for a run's chunk: the live one of the execution that owns the
 * entry, else the one a rebuild restored from the run's snapshot, else the step's.
 */
export function pipelineRequestContext(
  entry: RunRegistryEntry | undefined,
  runId: string,
  stepRequestContext: RequestContext | undefined,
): RequestContext | undefined {
  if (entry?.requestContextRebuilt) return entry.requestContext;
  return getLiveRunRequestContext(entry, runId, stepRequestContext) ?? stepRequestContext;
}

/**
 * Run a chunk plain passes through the output processors and publish what they return, marked
 * processed. A blocked chunk publishes a tripwire instead; a dropped one publishes nothing.
 * @returns The processed chunk, or null when a processor dropped or blocked it
 * @throws DurableChunkPublishFailure when publishing failed, so callers that tolerate a lost publish
 * can still fail on a processor error
 */
export async function publishProcessedChunk(
  pubsub: PubSub,
  runId: string,
  chunk: ChunkType,
  pipeline: DurableOutputPipeline,
  context: Pick<
    ProcessChunkDeps,
    'requestContext' | 'messageList' | 'observabilityContext' | 'onProcessorError' | 'endSpansAfterProcessing'
  > & { streamWriter?: ProcessorStreamWriter; onEmit?: (chunk: ChunkType) => void },
): Promise<ChunkType | null> {
  const publish = async (published: ChunkType, marked: boolean) => {
    try {
      await emitChunkEvent(pubsub, runId, published, marked || undefined);
    } catch (error) {
      throw new DurableChunkPublishFailure(error);
    }
    context.onEmit?.(published);
  };
  if (!pipeline.final) {
    await publish(chunk, false);
    return chunk;
  }
  const { onEmit: _onEmit, streamWriter, ...deps } = context;
  return processAndEmitChunk(chunk, {
    ...deps,
    runner: pipeline.runner,
    processorStates: pipeline.processorStates,
    // Plain enqueues what processOutputStream writes past the output processors.
    streamWriter: streamWriter ?? {
      custom: async data => {
        await publish(data as ChunkType, true);
      },
    },
    emitChunk: published => publish(published, true),
  });
}
