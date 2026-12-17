import type { ActorSignal } from '../auth/ee';
import { MastraError, ErrorDomain, ErrorCategory } from '../error';
import type { MastraModelConfig } from '../llm/model/shared.types';
import type { AgentLoopResumeClaim } from '../loop/types';
import { toStandardSchema } from '../schema';
import type { DynamicArgument } from '../types';
import type { WorkflowRunState } from '../workflows/types';
import type { AgentExecutionOptions, InnerAgentExecutionOptions } from './agent.types';
import type { MessageListInput } from './message-list';
import type {
  AgentRunOptions,
  AgentRunRequest,
  AgentRunRuntime,
  RunHooks,
  RunRuntimeHost,
  StartedAgentRun,
  ThreadAdmission,
} from './run-runtime';
import type { ResolvedAgentScopes } from './scopes';
import { agentThreadStreamRuntime } from './thread-stream-runtime';
import { assertSupportedLanguageModel } from './utils';

/**
 * A resume of a suspended regular run. The agent resolved its options, checked it against the run's snapshot and
 * claimed the run, so the runtime only starts it.
 */
export interface PlainResumeRequest<OUTPUT> {
  method: 'generate' | 'stream';
  runId: string;
  options: AgentRunOptions<OUTPUT>;
  resolvedScopes: ResolvedAgentScopes;
  toolCallId: string | undefined;
  resumeData: unknown;
  snapshot: WorkflowRunState;
  claim: AgentLoopResumeClaim;
  /** The resume's own value or the run's, which the thread runtime keeps for the run (#30190). */
  autoResumeSuspendedTools: boolean | undefined;
}

/** A start or a resume, as the run's in-process workflow starts it. */
interface PlainRun<OUTPUT> {
  method: 'generate' | 'stream';
  runId: string;
  messages: MessageListInput;
  options: AgentRunOptions<OUTPUT>;
  loopOptions: Omit<AgentRunOptions<OUTPUT>, 'actor'>;
  actor: ActorSignal | undefined;
  resolvedScopes: ResolvedAgentScopes;
  resume?: PlainResumeRequest<OUTPUT>;
}

/**
 * Starts and resumes the runs of an agent without durable execution: each run executes in this process, in the
 * agent's in-process workflow.
 */
export class PlainRunRuntime implements AgentRunRuntime {
  readonly #host: RunRuntimeHost;

  constructor(host: RunRuntimeHost) {
    this.#host = host;
  }

  async start<OUTPUT>({
    method,
    messages,
    options,
    resolvedScopes,
  }: AgentRunRequest<OUTPUT>): Promise<StartedAgentRun<OUTPUT>> {
    const { hooks } = this.#host;
    const { actor, ...loopOptions } = options;

    await hooks.requireExecutionFGA({
      requestContext: options.requestContext,
      memory: options.memory,
      runId: options.runId,
      actor,
    });
    await this.#assertSupportedModel(options, method);

    const runId = (options.runId = hooks.resolveRunId(options.runId));
    return hooks.onReservedThread(runId, loopOptions, admission =>
      this.#prepareAndStart({ method, runId, messages, options, loopOptions, actor, resolvedScopes }, admission),
    );
  }

  /** Starts a resume of a suspended run. A resume that doesn't start gives up its claim on the run. */
  async resume<OUTPUT>(request: PlainResumeRequest<OUTPUT>): Promise<StartedAgentRun<OUTPUT>> {
    const { agent, hooks } = this.#host;
    const { method, runId, options, resolvedScopes } = request;
    const { actor, ...loopOptions } = options;
    try {
      await this.#assertSupportedModel(options, method);
      // A parked run whose thread lease lapsed must hold it again before it runs: a successor that now holds the
      // thread refuses this resume instead of running beside it, and the run stays parked.
      await agentThreadStreamRuntime.reacquireParkedRunLease(runId, agent.getPubSub());
      return await hooks.onReservedThread(runId, loopOptions, admission =>
        this.#prepareAndStart(
          { method, runId, messages: [], options, loopOptions, actor, resolvedScopes, resume: request },
          admission,
        ),
      );
    } catch (error) {
      await request.claim.release();
      throw error;
    }
  }

  /** A regular run's snapshot is saved before its output settles. */
  suspendSaved(): undefined {
    return undefined;
  }

  async #assertSupportedModel(
    options: Pick<AgentRunOptions<unknown>, 'requestContext' | 'model'>,
    method: 'generate' | 'stream',
  ): Promise<void> {
    const { agent } = this.#host;
    const llm = await agent.getLLM({
      requestContext: options.requestContext,
      model: options.model as DynamicArgument<MastraModelConfig, any> | undefined,
    });
    assertSupportedLanguageModel(llm.getModel(), { agentName: agent.name, method });
  }

  async #prepareAndStart<OUTPUT>(
    { method, runId, messages, options, loopOptions, actor, resolvedScopes, resume }: PlainRun<OUTPUT>,
    admission: ThreadAdmission,
  ): Promise<StartedAgentRun<OUTPUT>> {
    const { agent, hooks } = this.#host;
    const threadStreamPubSub = agent.getPubSub();
    const preparedOptions = agentThreadStreamRuntime.prepareRunOptions(
      { ...loopOptions, runId, actor } as AgentExecutionOptions<OUTPUT>,
      threadStreamPubSub,
      deleteRunIfAbortedWhileSuspended(hooks, runId),
    );
    admission.prepared = {
      abortSignal: preparedOptions.abortSignal,
      failedRun: resume ? undefined : { agent, streamOptions: preparedOptions },
    };

    const executeOptions = {
      ...preparedOptions,
      actor,
      structuredOutput: options.structuredOutput
        ? {
            ...options.structuredOutput,
            // Convert PublicSchema to StandardSchemaWithJSON at API boundary
            // This follows the same pattern as Tool/Workflow constructors
            schema: toStandardSchema(options.structuredOutput.schema),
          }
        : undefined,
      messages,
      resolvedScopes: resolvedScopes.scopes,
      ...(resume
        ? {
            toolCallId: resume.toolCallId,
            resumeContext: { resumeData: resume.resumeData, snapshot: resume.snapshot, claim: resume.claim },
          }
        : {}),
      methodType: method,
      // Use agent's maxProcessorRetries as default, allow options to override
      maxProcessorRetries: options.maxProcessorRetries ?? agent.__getMaxProcessorRetries(),
      runId,
      _threadStreamPubSub: threadStreamPubSub,
    } as unknown as InnerAgentExecutionOptions<OUTPUT> & {
      runId: string;
      _threadStreamPubSub?: typeof threadStreamPubSub;
    };

    const result = await hooks.startPlainWorkflow(executeOptions);

    if (result.status !== 'success') {
      if (result.status === 'failed') {
        throw new MastraError(
          {
            id: method === 'generate' ? 'AGENT_GENERATE_FAILED' : 'AGENT_STREAM_FAILED',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.USER,
          },
          // pass original error to preserve stack trace
          result.error,
        );
      }
      throw new MastraError({
        id: method === 'generate' ? 'AGENT_GENERATE_UNKNOWN_ERROR' : 'AGENT_STREAM_UNKNOWN_ERROR',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'An unknown error occurred while streaming',
      });
    }

    if (method === 'generate' && typeof result.result?.getFullOutput !== 'function') {
      throw new MastraError({
        id: 'AGENT_GENERATE_MALFORMED_RESULT',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        text: 'Execution workflow produced a result without getFullOutput',
      });
    }

    await agentThreadStreamRuntime.registerRun(
      agent,
      result.result,
      (resume
        ? // The resume's own value or the run's, not the default merged in: the thread runtime keeps the run's when
          // this is left out, as for a snapshot written before the run's value was persisted (#30190).
          { ...preparedOptions, autoResumeSuspendedTools: resume.autoResumeSuspendedTools }
        : preparedOptions) as AgentExecutionOptions<OUTPUT>,
      threadStreamPubSub,
    );

    return { output: result.result, runId };
  }
}

/**
 * Deletes the run's snapshot if its prepared run is aborted while suspended. Built here, not in the start, so the
 * prepared run (which the finished run's record keeps) doesn't keep the call's options and request context alive
 * through a shared closure scope.
 */
function deleteRunIfAbortedWhileSuspended(hooks: RunHooks, runId: string): () => Promise<boolean> {
  return () => hooks.deleteAbortedSuspendedRun(runId);
}
