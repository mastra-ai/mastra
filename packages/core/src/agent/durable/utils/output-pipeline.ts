import type { PubSub } from '../../../events/pubsub';
import { processAndEmitChunk } from '../../../loop/shared/steps/process-chunk-core';
import type { ProcessChunkDeps } from '../../../loop/shared/steps/process-chunk-core';
import type { Mastra } from '../../../mastra';
import type { ProcessorState, ProcessorStreamWriter } from '../../../processors';
import { ProcessorRunner } from '../../../processors/runner';
import type { RequestContext } from '../../../request-context';
import type { ChunkType } from '../../../stream/types';
import { restoreRequestContext } from '../../request-context-snapshot';
import { emitChunkEvent } from '../../streams/events';
import { isDurableAgentLike } from '../../types';
import { DurableStepIds } from '../constants';
import { getLiveRunRequestContext, getRunRegistryEntry, setRunRegistryEntry } from '../run-registry';
import type { DurableAgenticWorkflowInput, RunRegistryEntry } from '../types';
import { leavesOutputProcessorsToCaller } from './call-output-processors';
import {
  DurableAgentNotFoundError,
  DurableProcessorRebuildError,
  processorOverrides,
  resolveRunAgent,
} from './resolve-runtime';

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
 * Installs the agent's output processors and fresh states on the run's entry in this process, and
 * nothing else. The goal step needs them to process one data part; building the agent's tools for that
 * (MCP connections included) could fail a run whose agent has no output processors at all.
 * @returns The entry, or undefined when this process cannot resolve the run's agent
 * @throws DurableProcessorRebuildError when listing the agent's output processors fails
 */
export async function installOutputProcessors(options: {
  mastra: Mastra;
  runId: string;
  input: Pick<DurableAgenticWorkflowInput, 'agentId' | 'agentVersionId' | 'requestContextEntries' | 'options'>;
  /** The run's scope grant now. Its input holds the grant it started with, which a tool may have narrowed since. */
  scopeGrant: unknown;
  requestContext?: RequestContext;
}): Promise<RunRegistryEntry | undefined> {
  const { mastra, runId, input, scopeGrant } = options;
  let agent: Awaited<ReturnType<typeof resolveRunAgent>>;
  try {
    agent = await resolveRunAgent(mastra, input.agentId, runId, input.agentVersionId);
  } catch (error) {
    if (error instanceof DurableAgentNotFoundError) return undefined;
    throw error;
  }
  const requestContext = restoreRequestContext(input.requestContextEntries, options.requestContext);
  let outputProcessors: RunRegistryEntry['outputProcessors'];
  try {
    // The run's defaultOptions resolve with the scopes it holds now, as its model steps' do.
    const scoped = restoreRequestContext(input.requestContextEntries, options.requestContext, undefined, scopeGrant);
    const overrides = await processorOverrides(agent, scoped, input.options, ['outputProcessors']);
    outputProcessors = await agent.__listOutputProcessors(requestContext, overrides.outputProcessors);
  } catch (error) {
    throw new DurableProcessorRebuildError(input.agentId, error);
  }
  const processorAgent = isDurableAgentLike(agent) && agent.agent !== agent ? agent.agent : agent;
  const entry = getRunRegistryEntry(runId, mastra);
  if (!entry) {
    // Not hydrated: the next step in this process that needs the run's tools or model still rebuilds them.
    setRunRegistryEntry(
      runId,
      {
        isPlaceholder: true,
        tools: {},
        outputProcessors,
        processorStates: new Map<string, ProcessorState>(),
        agent: processorAgent,
        requestContext,
        requestContextRebuilt: true,
      } as unknown as RunRegistryEntry,
      mastra,
    );
    return getRunRegistryEntry(runId, mastra);
  }
  // Only fill what the entry lacks: a step of this run in this process may hold live processors.
  entry.outputProcessors ??= outputProcessors;
  entry.processorStates ??= new Map<string, ProcessorState>();
  entry.agent ??= processorAgent;
  if (!entry.requestContext) {
    entry.requestContext = requestContext;
    entry.requestContextRebuilt = true;
  }
  return entry;
}

/**
 * The pipeline for the goal step, which holds no processors of its own, rebuilding them from the agent
 * when this process executed no step of the run. The evented engine runs it in whichever process
 * handles the iteration, so without the rebuild its feedback signal would go out unprocessed.
 *
 * @throws DurableProcessorRebuildError when listing the agent's output processors fails: publishing
 * unprocessed output instead could leak what a redaction processor exists to hide.
 */
export async function resolveOutputPipeline(options: {
  mastra?: Mastra;
  runId: string;
  input: Pick<
    DurableAgenticWorkflowInput,
    'agentId' | 'agentName' | 'agentVersionId' | 'state' | 'options' | 'requestContextEntries'
  >;
  /** The run's scope grant now. */
  scopeGrant: unknown;
  requestContext?: RequestContext;
  logger?: any;
}): Promise<DurableOutputPipeline> {
  const { mastra, runId, input, scopeGrant, requestContext, logger } = options;
  const agentName = input.agentName ?? input.agentId;
  let entry = getRunRegistryEntry(runId, mastra);
  if (leavesOutputProcessorsToCaller(input.options, entry, requestContext, runId)) return { final: false };
  if (!entry?.outputProcessors || !entry.processorStates) {
    // No Mastra, or an agent this process cannot resolve: its processors are unknown here.
    if (!mastra) return { final: false };
    entry = await installOutputProcessors({ mastra, runId, input, scopeGrant, requestContext });
    if (!entry) return { final: false };
  }
  return outputPipelineFromEntry(entry, agentName, logger);
}

/** Persisted statuses a durable agent run never leaves. */
const ENDED_RUN_STATUSES = new Set(['success', 'failed', 'canceled', 'tripwire', 'bailed']);

/**
 * Whether the run's stored status says it is parked. A produced thread stream takes nothing of a parked run until it
 * resumes, so a background result that lands meanwhile stays off the thread. A missing status says nothing.
 */
export async function isRunParkedInStorage(mastra: Mastra | undefined, runId: string): Promise<boolean> {
  try {
    const store = await mastra?.getStorage()?.getStore('workflows');
    return (await store?.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })) === 'suspended';
  } catch {
    return false;
  }
}

/**
 * Whether the run's persisted status shows it ended. Only a terminal status counts: whether `running`
 * (or anything at all) is persisted between steps depends on the snapshot policy and the engine, so a
 * missing row or any other status says nothing about a live run.
 * @returns False without storage, without a row, or when the status cannot be read
 */
export async function hasRunEndedInStorage(mastra: Mastra | undefined, runId: string): Promise<boolean> {
  try {
    const store = await mastra?.getStorage()?.getStore('workflows');
    const status = await store?.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
    return !!status && ENDED_RUN_STATUSES.has(status);
  } catch {
    return false;
  }
}

/**
 * The request context processors see for a run's chunk: that of the step being executed, which carries
 * the caller of its execution. The entry's own is the live one only while it belongs to that same
 * execution; a context cached on the entry, rebuilt or left by an earlier caller (a resume in this
 * process by someone else keeps the entry), is only a fallback for a step without one.
 */
export function pipelineRequestContext(
  entry: RunRegistryEntry | undefined,
  runId: string,
  stepRequestContext: RequestContext | undefined,
): RequestContext | undefined {
  return getLiveRunRequestContext(entry, runId, stepRequestContext) ?? stepRequestContext ?? entry?.requestContext;
}

/**
 * Run a chunk plain passes through the output processors and publish what they return, marked
 * processed. A blocked chunk publishes a tripwire instead; a dropped one publishes nothing.
 * @returns The processed chunk, or null when a processor dropped or blocked it
 */
export async function publishProcessedChunk(
  pubsub: PubSub,
  runId: string,
  chunk: ChunkType,
  pipeline: DurableOutputPipeline,
  context: Pick<
    ProcessChunkDeps,
    'requestContext' | 'messageList' | 'observabilityContext' | 'onProcessorError' | 'endSpansAfterProcessing'
  > & { streamWriter?: ProcessorStreamWriter },
): Promise<ChunkType | null> {
  if (!pipeline.final) {
    await emitChunkEvent(pubsub, runId, chunk);
    return chunk;
  }
  const { streamWriter, ...deps } = context;
  return processAndEmitChunk(chunk, {
    ...deps,
    runner: pipeline.runner,
    processorStates: pipeline.processorStates,
    // Plain enqueues what processOutputStream writes past the output processors.
    streamWriter: streamWriter ?? {
      custom: async data => {
        await emitChunkEvent(pubsub, runId, data as ChunkType, true);
      },
    },
    emitChunk: published => emitChunkEvent(pubsub, runId, published, true),
  });
}
