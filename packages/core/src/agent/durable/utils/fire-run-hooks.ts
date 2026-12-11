import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import type { Agent } from '../../agent';
import { fireRunHooks, runHookError, runHookEventId, runHookLevels, runHookUsage } from '../../run-hooks';
import type {
  RunHookEvent,
  RunHooks,
  RunHookToolCall,
  RunHookToolResult,
  RunHookUsage,
  RunStepFinishEvent,
} from '../../run-hooks';
import { getRunRegistryEntry } from '../run-registry';
import type { StepRecord } from '../workflows/shared/iteration-state';
import type { AccumulatedUsage } from '../workflows/shared/schemas';
import { resolveRunAgent } from './resolve-runtime';

/** The durable run a step reports on. */
export type DurableRunHookRun = {
  mastra?: Mastra;
  /** The run's agent, when the caller has it. Otherwise it is read from the run registry or loaded from Mastra. */
  agent?: Agent<any, any, any, any>;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  threadId?: string;
  resourceId?: string;
  /** The run's request context. Read each time hooks fire. */
  requestContext: () => RequestContext;
  logger?: IMastraLogger;
};

type RunHookName = keyof RunHooks;
type RunHookDetails<K extends RunHookName> = Omit<Parameters<NonNullable<RunHooks[K]>>[0], keyof RunHookEvent>;

async function durableRunHookLevels(run: DurableRunHookRun, requestContext: RequestContext): Promise<RunHooks[]> {
  const { mastra, runId, agentId, agentVersionId } = run;
  let agent = run.agent ?? getRunRegistryEntry(runId, mastra)?.agent;
  if (!agent && mastra) {
    try {
      agent = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    } catch (error) {
      run.logger?.warn?.(
        `[DurableAgent:${agentId}] Run ${runId}: this process could not load the agent, so its own run hooks don't run`,
        { error },
      );
    }
  }
  return runHookLevels(mastra, agent, requestContext);
}

/**
 * Fires run hook `name` from the process running a step of a durable run. Pass the same `eventId`
 * each time the engine runs the step again, so hooks can skip events they already handled. Never throws.
 */
export async function fireDurableRunHooks<K extends RunHookName>(
  run: DurableRunHookRun,
  name: K,
  eventId: string,
  details: () => RunHookDetails<K>,
): Promise<void> {
  try {
    const requestContext = run.requestContext();
    const levels = (await durableRunHookLevels(run, requestContext)).filter(hooks => hooks[name]);
    if (!levels.length) return;
    const event = {
      eventId,
      mastra: run.mastra,
      agentId: run.agentId,
      runId: run.runId,
      threadId: run.threadId,
      resourceId: run.resourceId,
      requestContext,
      ...details(),
    } as Parameters<NonNullable<RunHooks[K]>>[0];
    await fireRunHooks(levels, name, event, run.logger);
  } catch (error) {
    run.logger?.error?.(`[DurableAgent:${run.agentId}] Run ${run.runId}: could not run the ${name} run hooks`, {
      eventId,
      error,
    });
  }
}

/**
 * Reports the last of `steps`, the step the run just finished. A failed step is reported by onError.
 * The event id counts the run's steps, so every engine names a step the same way.
 */
export async function fireDurableStepFinishHooks(
  run: DurableRunHookRun,
  {
    finishReason,
    steps,
    accumulatedUsage,
    servedBy,
  }: {
    finishReason: string;
    steps: readonly StepRecord[];
    accumulatedUsage: AccumulatedUsage | undefined;
    servedBy: RunStepFinishEvent['model'];
  },
): Promise<void> {
  if (finishReason === 'error') return;
  const step = steps.at(-1);
  await fireDurableRunHooks(run, 'onStepFinish', runHookEventId(run.runId, 'step', steps.length), () => ({
    finishReason,
    text: step?.tripwire || finishReason === 'retry' ? '' : (step?.text ?? ''),
    toolCalls: durableRunHookToolCalls(step?.toolCalls),
    toolResults: durableRunHookToolResults(step?.toolResults),
    usage: runHookUsage(step?.usage),
    totalUsage: runHookUsage(accumulatedUsage),
    ...(servedBy ? { model: servedBy } : {}),
  }));
}

/**
 * Reports a run that ended. A failed run is reported by onError, where it failed; an aborted one
 * by onAbort.
 */
export async function fireDurableFinishHooks(
  run: DurableRunHookRun,
  {
    finishReason,
    text,
    accumulatedUsage,
  }: { finishReason: string; text: string; accumulatedUsage: AccumulatedUsage | undefined },
): Promise<void> {
  if (finishReason === 'error') return;
  if (finishReason === 'abort') return fireDurableAbortHooks(run);
  await fireDurableRunHooks(run, 'onFinish', runHookEventId(run.runId, 'finish'), () => ({
    finishReason,
    text,
    totalUsage: runHookUsage(accumulatedUsage),
  }));
}

/** Reports a run that was aborted. Every process that reports the abort sends the same event id. */
export async function fireDurableAbortHooks(run: DurableRunHookRun): Promise<void> {
  await fireDurableRunHooks(run, 'onAbort', runHookEventId(run.runId, 'abort'), () => ({}));
}

/** Reports a run that failed. Every process that reports the failure sends the same event id. */
export async function fireDurableErrorHooks(
  run: DurableRunHookRun,
  error: unknown,
  totalUsage?: AccumulatedUsage | RunHookUsage,
): Promise<void> {
  await fireDurableRunHooks(run, 'onError', runHookEventId(run.runId, 'error'), () => ({
    error: runHookError(error),
    totalUsage: runHookUsage(totalUsage),
  }));
}

type DurableToolCallRecord = { toolCallId: string; toolName: string; args?: unknown };
type DurableToolResultRecord = DurableToolCallRecord & {
  result?: unknown;
  error?: { message?: string };
  aborted?: boolean;
  resultBlocked?: boolean;
  providerExecuted?: boolean;
  approval?: { approved?: boolean };
};

/** The tool calls of a durable step record, as run hooks report them. */
function durableRunHookToolCalls(toolCalls: unknown[] | undefined): RunHookToolCall[] {
  return ((toolCalls ?? []) as DurableToolCallRecord[]).map(({ toolCallId, toolName, args }) => {
    const { __mastraMetadata: _, ...rest } = (args ?? {}) as Record<string, unknown>;
    return { toolCallId, toolName, args: rest };
  });
}

/** The tool results of a durable step record, as run hooks report them. A client tool's call that waits for its result has none yet. */
function durableRunHookToolResults(toolResults: unknown[] | undefined): RunHookToolResult[] {
  return ((toolResults ?? []) as DurableToolResultRecord[]).flatMap(record => {
    const waitsForClient =
      record.result === undefined &&
      !record.error &&
      !record.aborted &&
      !record.resultBlocked &&
      !record.providerExecuted &&
      record.approval?.approved !== false;
    if (waitsForClient) return [];
    const { toolCallId, toolName } = record;
    return record.error
      ? [{ toolCallId, toolName, result: record.error.message, isError: true }]
      : [{ toolCallId, toolName, result: record.result }];
  });
}
