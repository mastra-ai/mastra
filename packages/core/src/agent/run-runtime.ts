import type { ActorSignal } from '../auth/ee';
import type { PubSub } from '../events/pubsub';
import type { MastraModelConfig } from '../llm/model/shared.types';
import type { IMastraLogger } from '../logger';
import type { Mastra } from '../mastra';
import type { RequestContext } from '../request-context';
import type { FullOutput, MastraModelOutput } from '../stream/base/output';
import type { DynamicArgument } from '../types';
import type { WorkflowResult, WorkflowRunState } from '../workflows/types';
import type { Agent } from './agent';
import type { AgentExecutionOptions, InnerAgentExecutionOptions, PublicAgentExecutionOptions } from './agent.types';
import type { DefaultAgentExecutionEngine } from './durable/execution-engine';
import type { ExecutionFence } from './durable/execution-fence';
import type { ExtendedRunRegistry } from './durable/run-registry';
import type { DurableRunOutcome } from './durable/run-runtime';
import type { DurableAgenticWorkflowInput } from './durable/types';
import type { MessageListInput } from './message-list';
import type { ResolvedAgentScopes } from './scopes';
import type { AgentStreamBus } from './streams/bus';
import type { agentThreadStreamRuntime } from './thread-stream-runtime';
import type { AgentMemoryOption } from './types';

/** A run's hold on its thread while it starts. */
export type ThreadAdmission = {
  holdsThread: boolean;
  /**
   * Set once the start prepares its run: from then on the prepared run owns the thread's reservation.
   * `failedRun` lets an aborted start hand the thread's pending input to the next run.
   */
  prepared?: {
    abortSignal?: AbortSignal;
    failedRun?: Parameters<typeof agentThreadStreamRuntime.releaseThreadRunReservation>[2];
  };
};

/** The options a run starts with: the call's own, merged over the agent's `defaultOptions`. */
export type AgentRunOptions<OUTPUT> = AgentExecutionOptions<OUTPUT> & { model?: DynamicArgument<MastraModelConfig> };

/** A `generate()` or `stream()` call whose options the agent resolved, for its run runtime to start. */
export interface AgentRunRequest<OUTPUT> {
  method: 'generate' | 'stream';
  messages: MessageListInput;
  options: AgentRunOptions<OUTPUT>;
  /** The `defaultOptions` the call's options were merged over, read once for the run. */
  defaultOptions: PublicAgentExecutionOptions<any>;
  resolvedScopes: ResolvedAgentScopes;
}

/** A run its runtime started. It holds its thread, and its output is live. */
export interface StartedAgentRun<OUTPUT> {
  output: MastraModelOutput<OUTPUT>;
  runId: string;
  /** Releases what this process holds for the run once its caller is done with it. */
  cleanup?: () => void;
}

/**
 * Starts an agent's runs. Each engine creates the runtime its runs need (see
 * `AgentExecutionEngine.createRunRuntime`), and the agent keeps it.
 */
export interface AgentRunRuntime {
  start<OUTPUT>(request: AgentRunRequest<OUTPUT>): Promise<StartedAgentRun<OUTPUT>>;
  /** Settles once a suspended run's snapshot is saved, so a resume finds it. */
  suspendSaved(runId: string): Promise<unknown> | undefined;
}

/** What the in-process workflow of a regular run resolves with. */
export type PlainWorkflowResult<OUTPUT> = WorkflowResult<unknown, any, MastraModelOutput<OUTPUT>, any, any>;

/** Agent steps a run runtime calls back. The agent keeps them, so subclass overrides run and every engine shares one. */
export interface RunHooks {
  emitError(runId: string, error: Error, generation?: number, thread?: 'end' | 'none'): Promise<void>;
  settleExecution(runId: string, fence: ExecutionFence | undefined, outcome: DurableRunOutcome): Promise<void>;
  deleteRunSnapshots(runId: string): Promise<void>;
  executeWorkflow(runId: string, workflowInput: DurableAgenticWorkflowInput): Promise<{ status?: string } | void>;
  requestRemoteAbort(runId: string): Promise<void>;
  /** The agent a durable run executes as; a legacy wrapper names the agent it wraps. */
  agentForExecution(): Agent<string, any, any>;
  requireExecutionFGA(options: {
    requestContext?: RequestContext;
    memory?: AgentMemoryOption;
    runId?: string;
    actor?: ActorSignal;
  }): Promise<void>;
  resolveRunId(runId: string | undefined): string;
  onReservedThread<T>(
    runId: string,
    options: { memory?: AgentMemoryOption; requestContext?: RequestContext } | undefined,
    start: (admission: ThreadAdmission) => Promise<T>,
  ): Promise<T>;
  /** Prepares a regular run and starts its in-process workflow. */
  startPlainWorkflow<OUTPUT>(
    options: InnerAgentExecutionOptions<OUTPUT> & { runId: string; _threadStreamPubSub?: PubSub },
  ): Promise<PlainWorkflowResult<OUTPUT>>;
  deleteAbortedSuspendedRun(runId: string): Promise<boolean>;
  /** Lets the agent release a run's reader when the run ends without its stream finishing. */
  rememberRunRelease(runId: string, release: () => void): void;
  forgetRunRelease(runId: string, release: () => void): void;
  /** Warns when a durable run's request-context snapshot leaves out a value, if the agent's policy asks for it. */
  omittedRequestContextEntryWarning(): (() => void) | undefined;
  /** The run's pubsub, fenced so a segment that lost the run stops writing to it. */
  fenceRunPubSub(fence: ExecutionFence | undefined, abortController: AbortController | undefined): PubSub;
  /** Rejects resume data the suspended tool call doesn't accept. */
  validateToolResumeData(check: {
    snapshot: WorkflowRunState;
    toolCallId: string | undefined;
    resumeData: unknown;
    requestContext: RequestContext | undefined;
    executableTools?: Record<string, unknown>;
    runId: string;
    method: string;
  }): Promise<void>;
  /** The stored version a durable run is pinned to, when the agent isn't on it already. */
  resolvePinnedVersion(
    pinnedVersionId: string | undefined,
    runId: string,
    purpose: 'resume' | 'recovery' | 'observe',
  ): Promise<Agent | undefined>;
}

/** What an agent gives the run runtime its engine creates. */
export interface RunRuntimeHost {
  /** The agent the runs belong to. The runtime hands it on as each run's agent. */
  agent: Agent<any, any, any, any>;
  /** The agent's local run registry; a subclass may redeclare it. */
  registry: () => ExtendedRunRegistry;
  getMastra: () => Mastra | undefined;
  streamBus: () => AgentStreamBus;
  logger: () => IMastraLogger;
  guardrailLogger: () => IMastraLogger;
  /** The agent's workflow; a subclass may configure it. */
  workflow: () => ReturnType<DefaultAgentExecutionEngine['getWorkflow']>;
  hooks: RunHooks;
}

/**
 * Finishes a `generate()` call: reads the run's full output, throws its error, and, when the run suspended, waits
 * until its snapshot is saved. A suspended run keeps what it holds for its resume. Any other run is cleaned up.
 */
export async function finishGenerate<OUTPUT>(
  runtime: Pick<AgentRunRuntime, 'suspendSaved'>,
  { output, runId, cleanup }: StartedAgentRun<OUTPUT>,
): Promise<FullOutput<OUTPUT>> {
  let suspended = false;
  try {
    const fullOutput = (await output.getFullOutput()) as FullOutput<OUTPUT>;
    if (fullOutput.error) throw fullOutput.error;
    suspended = fullOutput.finishReason === 'suspended';
    // On suspend, the SUSPENDED event is emitted from the tool-call step
    // before the workflow engine has persisted the snapshot. Awaiting the
    // workflow execution promise blocks until `run.start()` returns, which
    // happens after the suspend snapshot has been persisted — so a later
    // `resumeGenerate()` can find the snapshot. Subclasses that drive the
    // workflow with a fire-and-forget API (see `EventedAgent`) need their
    // own persistence guarantee here; their `executeWorkflow` promise may
    // resolve before the snapshot lands.
    if (suspended) {
      await runtime.suspendSaved(runId);
    }
    // Fall back to the stream-level runId if MastraModelOutput.runId wasn't
    // populated (no chunk surfaced before suspend).
    if (!fullOutput.runId) {
      (fullOutput as { runId?: string }).runId = runId;
    }
    return fullOutput;
  } finally {
    // Keep the registry entry alive on suspend so `resumeGenerate()` can
    // pick it up. Auto-cleanup is scheduled by FINISH/ERROR/ABORT paths.
    if (!suspended) {
      cleanup?.();
    }
  }
}
