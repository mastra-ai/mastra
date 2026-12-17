import { DefaultAgentExecutionEngine, getRunRegistryEntry, RUN_DEADLINE_KEY } from '@mastra/core/agent/durable';
import type {
  DurableAgenticWorkflowInput,
  DurableExecutionEngineClass,
  DurableWorkflow,
  DurableWorkflowOptions,
} from '@mastra/core/agent/durable';
import type { PubSub } from '@mastra/core/events';
import { isMastraTimeoutError } from '@mastra/core/loop';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import type { WorkflowRunState } from '@mastra/core/workflows';
import type { Inngest } from 'inngest';

import { buildDurableTriggerEventData } from '../durable-event-payload';
import type { InngestRun } from '../run';
import type { InngestWorkflow } from '../workflow';
import { InngestAgentPubSubRouter } from './create-inngest-agent';
import { createInngestDurableAgenticWorkflow, InngestDurableStepIds } from './create-inngest-agentic-workflow';
import type { InngestDurableAgenticWorkflowOptions } from './create-inngest-agentic-workflow';

type DurableRun = Awaited<ReturnType<DurableWorkflow['createRun']>>;

export interface InngestExecutionEngineOptions {
  inngest: Inngest;
  retries?: InngestDurableAgenticWorkflowOptions['retries'];
  /** The pubsub the agent's readers subscribe to; agent stream and control events are routed to it. */
  getAgentPubsub: () => PubSub;
}

/**
 * The durable engine for agents whose loop runs as Inngest functions. The shared durable runtime
 * prepares, fences, streams, and settles the run; this engine only builds the Inngest workflow,
 * routes its agent events to the agent's pubsub, and starts it with an Inngest event.
 */
export function inngestExecutionEngineClass(options: InngestExecutionEngineOptions): DurableExecutionEngineClass {
  const { inngest, retries, getAgentPubsub } = options;

  return class InngestAgentExecutionEngine extends DefaultAgentExecutionEngine {
    override createWorkflow(workflowOptions: DurableWorkflowOptions): DurableWorkflow {
      const workflow = createInngestDurableAgenticWorkflow({ inngest, retries, maxSteps: workflowOptions.maxSteps });
      const inngestWorkflow = workflow as unknown as InngestWorkflow;
      inngestWorkflow.__setPubsubFactory(defaultPubsub => new InngestAgentPubSubRouter(defaultPubsub, getAgentPubsub));
      inngestWorkflow.__setEmitWorkflowEvents(false);
      return workflow as unknown as DurableWorkflow;
    }

    override get workflowIds(): { loop: string; execution: string } {
      return { loop: InngestDurableStepIds.AGENTIC_LOOP, execution: InngestDurableStepIds.AGENTIC_EXECUTION };
    }

    /** Inngest functions publish on the agent's own pubsub, not Mastra's shared log. */
    override usesSharedRunLog(): boolean {
      return false;
    }

    /** Steps run wherever Inngest calls the served functions. */
    override get executesStepsLocally(): boolean {
      return false;
    }

    /** As in `createInngestAgent()`, a local-only abort detaches this process from the run without stopping it. */
    override get keepsStreamOnLocalAbort(): boolean {
      return true;
    }

    /** The function that runs a step ends its span, even after the caller reported the run's error. */
    override endsStepOnRunError(): boolean {
      return false;
    }

    /**
     * Inngest saves a suspension while the step's other tool calls still run, long before the run's
     * output settles, so the functions publish it right away instead of holding it until the return.
     */
    override get suspendPersistedOnReturn(): boolean {
      return false;
    }

    // Like any Inngest workflow, a finished run keeps its rows as its history.
    override get keepsFinishedRunHistory(): boolean {
      return true;
    }

    override prepareExecution(): { sharedExecution: boolean; usesRunPubSub: boolean } {
      return { sharedExecution: false, usesRunPubSub: false };
    }

    /**
     * Records the run as `running`, sends the start event, and waits for the run's snapshot to
     * settle, as `run.start()` does on the default engine, so this process settles the run. Unlike
     * `InngestRun.start()`, it keeps the run's stored input and waits as long as the run lasts.
     */
    override async startRun(
      run: DurableRun,
      workflowInput: DurableAgenticWorkflowInput,
      requestContext: RequestContext | undefined,
      _observabilityContext: ObservabilityContext,
    ): Promise<any> {
      const runId = run.runId;
      const entry = getRunRegistryEntry(runId, this.mastra);
      // A caller abort reaches the run signal with the controller's own reason, so a timeout
      // reason the controller does not share is the run's deadline. The deadline already reported
      // the timeout and cleared the run's rows, so the run must not start.
      const deadlineError = () => {
        const reason = entry?.abortSignal?.reason;
        return isMastraTimeoutError(reason) && reason !== entry?.abortController?.signal.reason ? reason : undefined;
      };
      const beforeWrite = deadlineError();
      if (beforeWrite) throw beforeWrite;
      const wroteRunning = await this.#persistRunningSnapshot(runId, workflowInput);
      // The deadline can fire while that row is written, and its cleanup may have run first.
      const afterWrite = deadlineError();
      if (afterWrite) {
        if (wroteRunning) await this.#deleteRunningSnapshot(runId);
        throw afterWrite;
      }
      const timeoutMs = entry?.timeoutTotalMs;
      const agentSpanData = workflowInput.agentSpanData as { traceId?: string; id?: string } | undefined;
      const sent = await inngest.send({
        name: `workflow.${InngestDurableStepIds.AGENTIC_LOOP}`,
        data: buildDurableTriggerEventData({
          inputData: workflowInput,
          runId,
          resourceId: workflowInput.state?.resourceId,
          requestContext: {
            ...Object.fromEntries(requestContext?.entries() ?? []),
            // Workers in another process stop at the run's total deadline on their own clock.
            ...(timeoutMs ? { [RUN_DEADLINE_KEY]: { at: Date.now() + timeoutMs, timeoutMs } } : {}),
          },
          tracingOptions:
            agentSpanData?.traceId && agentSpanData?.id
              ? { traceId: agentSpanData.traceId, parentSpanId: agentSpanData.id }
              : undefined,
          actor: workflowInput.options?.actor,
        }),
      });
      const eventId = sent.ids[0];
      if (!eventId) throw new Error('Event ID is not set');
      const output = await (run as unknown as InngestRun).getRunOutput(eventId, Number.POSITIVE_INFINITY);
      return output?.output?.result;
    }

    /**
     * The Inngest loop stores only suspended and terminal snapshots, so without this row a run
     * mid-execution is unknown to storage and `POST /agents/:agentId/runs/:runId/abort` cannot verify
     * who owns it. The row carries only the ownership fields the route checks; the loop overwrites
     * it once the run suspends or finishes. Returns whether a row was written.
     */
    async #persistRunningSnapshot(runId: string, workflowInput: DurableAgenticWorkflowInput): Promise<boolean> {
      try {
        return await this.#writeRunningSnapshot(runId, workflowInput);
      } catch (error) {
        // The run can still execute; only the run-scoped abort route loses sight of it.
        this.mastra?.getLogger?.()?.warn?.('Failed to persist running Inngest durable agent snapshot', {
          agentId: workflowInput.agentId,
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    }

    async #writeRunningSnapshot(runId: string, workflowInput: DurableAgenticWorkflowInput): Promise<boolean> {
      const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
      if (!workflowsStore) return false;
      const workflowName = InngestDurableStepIds.AGENTIC_LOOP;
      // Never replace a suspended or terminal row a reused runId already has.
      if (await workflowsStore.loadWorkflowSnapshot({ workflowName, runId })) return false;
      const { threadId, resourceId } = workflowInput.state ?? {};
      // An observer in another process rebuilds the run's span from this, so it names the trace.
      // The span's input and attributes stay out: they can be large and the observer needs neither.
      const {
        input: _input,
        attributes: _attributes,
        ...agentSpanData
      } = (workflowInput.agentSpanData ?? {}) as Record<string, unknown>;
      const context = {} as WorkflowRunState['context'];
      context.input = {
        agentId: workflowInput.agentId,
        state: { threadId, resourceId },
        ...(workflowInput.agentSpanData ? { agentSpanData } : {}),
      };
      await workflowsStore.persistWorkflowSnapshot({
        workflowName,
        runId,
        resourceId,
        snapshot: {
          runId,
          status: 'running',
          value: {},
          context,
          serializedStepGraph: [],
          activePaths: [],
          activeStepsPath: {},
          suspendedPaths: {},
          resumeLabels: {},
          waitingPaths: {},
          timestamp: Date.now(),
        },
      });
      return true;
    }

    async #deleteRunningSnapshot(runId: string): Promise<void> {
      const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
      await workflowsStore?.deleteWorkflowRunById({ workflowName: InngestDurableStepIds.AGENTIC_LOOP, runId });
    }
  };
}
