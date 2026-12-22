import type { ActorSignal } from '../auth/ee';
import { MastraError, ErrorDomain, ErrorCategory } from '../error';
import type { MastraModelConfig } from '../llm/model/shared.types';
import { toStandardSchema } from '../schema';
import type { DynamicArgument } from '../types';
import type { AgentExecutionOptions, InnerAgentExecutionOptions } from './agent.types';
import type { MessageListInput } from './message-list';
import type { AgentRunRequest, AgentRunRuntime, RunRuntimeHost, StartedAgentRun, ThreadAdmission } from './run-runtime';
import type { ResolvedAgentScopes } from './scopes';
import { agentThreadStreamRuntime } from './thread-stream-runtime';
import { assertSupportedLanguageModel } from './utils';

/**
 * Starts the runs of an agent without durable execution: each run executes in this process, in the agent's
 * in-process workflow.
 */
export class PlainRunRuntime implements AgentRunRuntime {
  readonly #host: RunRuntimeHost;

  constructor(host: RunRuntimeHost) {
    this.#host = host;
  }

  async start<OUTPUT>({
    method: methodType,
    messages,
    options: mergedOptions,
    resolvedScopes,
  }: AgentRunRequest<OUTPUT>): Promise<StartedAgentRun<OUTPUT>> {
    const { agent, hooks } = this.#host;
    const loopOptions = { ...mergedOptions };
    const actor = mergedOptions.actor;
    delete loopOptions.actor;

    await hooks.requireExecutionFGA({
      requestContext: mergedOptions.requestContext,
      memory: mergedOptions.memory,
      runId: mergedOptions.runId,
      actor,
    });

    const llm = await agent.getLLM({
      requestContext: mergedOptions.requestContext,
      model: mergedOptions.model as DynamicArgument<MastraModelConfig, any> | undefined,
    });
    assertSupportedLanguageModel(llm.getModel(), { agentName: agent.name, method: methodType });

    const runId = (mergedOptions.runId = hooks.resolveRunId(mergedOptions.runId));
    return hooks.onReservedThread(runId, loopOptions, admission =>
      this.#prepareAndStart(messages, mergedOptions, loopOptions, actor, resolvedScopes, methodType, runId, admission),
    );
  }

  /** A regular run's snapshot is saved before its output settles. */
  suspendSaved(): undefined {
    return undefined;
  }

  async #prepareAndStart<OUTPUT>(
    messages: MessageListInput,
    mergedOptions: AgentExecutionOptions<OUTPUT>,
    loopOptions: AgentExecutionOptions<OUTPUT>,
    actor: ActorSignal | undefined,
    resolvedScopes: ResolvedAgentScopes,
    methodType: 'generate' | 'stream',
    runId: string,
    admission: ThreadAdmission,
  ): Promise<StartedAgentRun<OUTPUT>> {
    const { hooks } = this.#host;
    const agent = this.#host.agent;
    const threadStreamPubSub = agent.getPubSub();
    const preparedOptions = agentThreadStreamRuntime.prepareRunOptions(
      { ...loopOptions, runId, actor } as AgentExecutionOptions<OUTPUT>,
      threadStreamPubSub,
      () => hooks.deleteAbortedSuspendedRun(runId),
    );
    admission.prepared = {
      abortSignal: preparedOptions.abortSignal,
      failedRun: { agent, streamOptions: preparedOptions },
    };

    const executeOptions = {
      ...preparedOptions,
      actor,
      structuredOutput: mergedOptions.structuredOutput
        ? {
            ...mergedOptions.structuredOutput,
            // Convert PublicSchema to StandardSchemaWithJSON at API boundary
            // This follows the same pattern as Tool/Workflow constructors
            schema: toStandardSchema(mergedOptions.structuredOutput.schema),
          }
        : undefined,
      messages,
      resolvedScopes: resolvedScopes.scopes,
      methodType,
      // Use agent's maxProcessorRetries as default, allow options to override
      maxProcessorRetries: mergedOptions.maxProcessorRetries ?? agent.__getMaxProcessorRetries(),
      _threadStreamPubSub: threadStreamPubSub,
    } as unknown as InnerAgentExecutionOptions<OUTPUT> & { _threadStreamPubSub?: typeof threadStreamPubSub };

    const result = await hooks.startPlainWorkflow(executeOptions);

    if (result.status !== 'success') {
      if (result.status === 'failed') {
        throw new MastraError(
          {
            id: methodType === 'generate' ? 'AGENT_GENERATE_FAILED' : 'AGENT_STREAM_FAILED',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.USER,
          },
          // pass original error to preserve stack trace
          result.error,
        );
      }
      throw new MastraError({
        id: methodType === 'generate' ? 'AGENT_GENERATE_UNKNOWN_ERROR' : 'AGENT_STREAM_UNKNOWN_ERROR',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'An unknown error occurred while streaming',
      });
    }

    if (methodType === 'generate' && typeof result.result?.getFullOutput !== 'function') {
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
      preparedOptions as AgentExecutionOptions<OUTPUT>,
      threadStreamPubSub,
    );

    return { output: result.result, runId };
  }
}
