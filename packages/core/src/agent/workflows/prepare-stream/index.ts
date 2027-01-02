import { z } from 'zod/v4';
import type { ActorSignal, MastraFGAPermissionInput } from '../../../auth/ee';
import type { BackgroundTaskManager } from '../../../background-tasks';
import type { AgentBackgroundConfig } from '../../../background-tasks/types';
import type { SystemMessage } from '../../../llm';
import { findSuspendedStreamState, hydrateSuspendedStreamState } from '../../../loop/suspended-stream-state';
import type { AgentLoopResumeClaim, ToolCallConcurrency } from '../../../loop/types';
import { createRunScope } from '../../../mastra/run-scope';
import type { MastraMemory } from '../../../memory/memory';
import { checkThreadFGA } from '../../../memory/thread-fga';
import type { MemoryConfigInternal, StorageThreadType } from '../../../memory/types';
import type { Span, SpanType } from '../../../observability';
import { InternalSpans } from '../../../observability';
import type { RequestContext } from '../../../request-context';
import { MastraModelOutput } from '../../../stream';
import type { RequireToolApproval, ToolPayloadTransformPolicy } from '../../../tools';
import { createWorkflow } from '../../../workflows/create';
import type { Workspace } from '../../../workspace/workspace';
import type { InnerAgentExecutionOptions } from '../../agent.types';
import { resumedRunHookUsage } from '../../run-hooks';
import type { SaveQueueManager } from '../../save-queue';
import type { PendingSignalListener, CreatedAgentSignal } from '../../signals';
import type { AgentStreamPublisher } from '../../streams/publisher';
import type { StoredPlainRun } from '../../thread-hold/stored-plain-run';
import type { AgentMethodType } from '../../types';
import { createMapResultsStep } from './map-results-step';
import { createPrepareMemoryStep } from './prepare-memory-step';
import { createPrepareToolsStep } from './prepare-tools-step';
import type { AgentCapabilities } from './schema';
import { createStreamStep } from './stream-step';

interface CreatePrepareStreamWorkflowOptions<OUTPUT = undefined> {
  capabilities: AgentCapabilities;
  options: InnerAgentExecutionOptions<OUTPUT>;
  threadFromArgs?: (Partial<StorageThreadType> & { id: string }) | undefined;
  resourceId?: string;
  runId: string;
  requestContext: RequestContext;
  agentSpan?: Span<SpanType.AGENT_RUN>;
  methodType: AgentMethodType;
  instructions: SystemMessage;
  /** MCP server guidance to include as a separate system message. */
  mcpServerGuidance?: string;
  memoryConfig?: MemoryConfigInternal;
  memory?: MastraMemory;
  returnScorerData?: boolean;
  saveQueueManager?: SaveQueueManager;
  requireToolApproval?: RequireToolApproval;
  toolCallConcurrency?: ToolCallConcurrency;
  eagerToolExecution?: boolean;
  streamPublisher?: AgentStreamPublisher;
  resumeContext?: {
    resumeData: any;
    snapshot: any;
    claim?: AgentLoopResumeClaim;
  };
  agentId: string;
  actor?: ActorSignal;
  agentVersionId?: string;
  resolvedScopes?: string[];
  agentName?: string;
  toolCallId?: string;
  workspace?: Workspace;
  backgroundTaskManager?: BackgroundTaskManager;
  agentBackgroundConfig?: AgentBackgroundConfig;
  toolPayloadTransform?: ToolPayloadTransformPolicy;
  toolSchemaCompat?: boolean;
  /**
   * When true, the in-loop `backgroundTaskCheckStep` skips its wait for
   * running tasks. Used when an outer caller (e.g. `agent.streamUntilIdle`)
   * drives continuation from outside the loop.
   */
  skipBgTaskWait?: boolean;
  drainPendingSignals?: (
    runId: string,
    scope?: 'pending' | 'pre-run',
  ) => CreatedAgentSignal[] | Promise<CreatedAgentSignal[]>;
  subscribePendingSignals?: (runId: string, listener: PendingSignalListener) => () => void;
  /** Set when storage can hold the run's thread. */
  storedRun?: StoredPlainRun;
  /** Set when a workflow or another agent uses the run's id. */
  sharesRunId?: boolean;
}

export function createPrepareStreamWorkflow<OUTPUT = undefined>({
  capabilities,
  options,
  threadFromArgs,
  resourceId,
  runId,
  requestContext,
  agentSpan,
  methodType,
  instructions,
  mcpServerGuidance,
  memoryConfig,
  memory,
  returnScorerData,
  saveQueueManager,
  requireToolApproval,
  toolCallConcurrency,
  eagerToolExecution,
  streamPublisher,
  resumeContext,
  agentId,
  actor,
  agentVersionId,
  resolvedScopes,
  agentName,
  toolCallId,
  workspace,
  backgroundTaskManager,
  agentBackgroundConfig,
  toolPayloadTransform,
  toolSchemaCompat,
  skipBgTaskWait,
  drainPendingSignals,
  subscribePendingSignals,
  storedRun,
  sharesRunId,
}: CreatePrepareStreamWorkflowOptions<OUTPUT>) {
  // Per-run scope shared between prepare-stream steps. Class instances
  // (MessageList, Tools), Maps, and closures live here instead of step
  // outputs — see ./run-scope.ts.
  //
  // This scope is a closure local to this workflow factory and is NOT
  // registered with `Mastra.__createRunScope`. The agentic-loop workflow uses
  // a separate runId-keyed scope on the Mastra instance (created via
  // `__registerInternalWorkflow`); the bridge between them is
  // `hydrateRunScopeFromInternal` in `loop/workflows/stream.ts`, which copies
  // bootstrap state from `_internal` into the Mastra scope after the loop
  // workflow registers. Prepare-stream and the agentic loop deliberately do
  // not share runtime state — each owns its own per-run scratch space.
  const runScope = createRunScope();
  // Keyed by permission and thread: approval for one thread must not cover another.
  const memoryAuthorizationChecks = new Map<string, Promise<void>>();
  const authorizeMemory = (permission: MastraFGAPermissionInput, threadId: string) => {
    const key = JSON.stringify([permission, threadId]);
    const existingCheck = memoryAuthorizationChecks.get(key);
    if (existingCheck) return existingCheck;

    const check = checkThreadFGA({
      mastra: capabilities.mastra,
      user: requestContext.get('user'),
      threadId,
      resourceId,
      agentId,
      requestContext,
      permission,
      actor,
    }).catch(error => {
      memoryAuthorizationChecks.delete(key);
      throw error;
    });
    memoryAuthorizationChecks.set(key, check);
    return check;
  };

  // Hydrated once: prepare-tools-step restores processor-loaded tools from the
  // suspended transcript, and stream-step resumes the loop from it.
  let resumeSnapshot: Promise<any> | undefined;
  const getResumeSnapshot = resumeContext
    ? () =>
        (resumeSnapshot ??= hydrateSuspendedStreamState(resumeContext.snapshot, memory, {
          logger: capabilities.logger,
          runId,
        }))
    : undefined;

  const prepareToolsStep = createPrepareToolsStep({
    capabilities,
    options,
    threadFromArgs,
    resourceId,
    runId,
    requestContext,
    agentSpan,
    methodType,
    memory,
    backgroundTaskEnabled: backgroundTaskManager?.config?.enabled,
    getResumeSnapshot,
    runScope,
  });

  const prepareMemoryStep = createPrepareMemoryStep({
    capabilities,
    options,
    threadFromArgs,
    resourceId,
    runId,
    requestContext,
    methodType,
    instructions,
    mcpServerGuidance,
    memoryConfig,
    memory,
    isResume: !!resumeContext,
    authorizeMemory,
    storedRun,
    runScope,
  });

  const streamStep = createStreamStep({
    capabilities,
    runId,
    returnScorerData,
    requireToolApproval,
    toolCallConcurrency,
    eagerToolExecution,
    streamPublisher,
    resumeContext,
    getResumeSnapshot,
    agentId,
    agentVersionId,
    resolvedScopes,
    agentName,
    toolCallId,
    methodType,
    saveQueueManager,
    memoryConfig,
    memory,
    resourceId,
    autoResumeSuspendedTools: options.autoResumeSuspendedTools,
    workspace,
    backgroundTaskManager,
    agentBackgroundConfig,
    toolPayloadTransform,
    toolSchemaCompat,
    skipBgTaskWait,
    drainPendingSignals,
    subscribePendingSignals,
    runScope,
  });

  const mapResultsStep = createMapResultsStep({
    capabilities,
    options,
    resourceId,
    threadId: threadFromArgs?.id,
    runId,
    requestContext,
    memory,
    memoryConfig,
    agentSpan,
    agentId,
    agentVersionId,
    resolvedScopes,
    methodType,
    saveQueueManager,
    authorizeMemory,
    storedRun,
    sharesRunId,
    runScope,
    resumedUsage: resumedRunHookUsage(findSuspendedStreamState(resumeContext?.snapshot)?.streamState),
  });

  return createWorkflow({
    id: 'execution-workflow',
    inputSchema: z.object({}),
    outputSchema: z.instanceof(MastraModelOutput<OUTPUT>),
    steps: [prepareToolsStep, prepareMemoryStep, streamStep],
    options: {
      tracingPolicy: {
        internal: InternalSpans.WORKFLOW,
      },
      // This is an internal, non-resumable workflow created per agent generate/stream call.
      // It must never write snapshot rows to the user's storage. Registering Mastra (done by
      // the agent) lets it read storage to suppress noise, while this keeps writes off.
      shouldPersistSnapshot: () => false,
      // Never stored, so only the agent call that owns it can cancel it.
      localCancellationOnly: true,
      validateInputs: false,
    },
  })
    .parallel([prepareToolsStep, prepareMemoryStep])
    .map(mapResultsStep)
    .then(streamStep)
    .commit();
}
