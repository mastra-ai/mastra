import type { IMastraLogger } from '../../../logger';
import type { LoopConfig } from '../../../loop/types';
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
import { restoreRunDefaults, RUN_DEFAULT_SLOTS, runSources } from './run-defaults';
import type { ReportCallback, RunOptions } from './run-defaults';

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
  /** The run's serialized options. Where they came from is read from the run registry when absent. */
  options?: RunOptions;
};

type ReportEvent<K extends ReportCallback> = Omit<Parameters<NonNullable<LoopConfig<any>[K]>>[0], 'eventId'>;

/** Builds a report callback's event, only when there is a callback to fire. */
export type ReportEventBuilder<K extends ReportCallback> = () => ReportEvent<K> | Promise<ReportEvent<K>>;

/**
 * Fires report callback `name` of the Agent's `defaultOptions` when the run took it from there, from the
 * process running the step, with the run hooks' event id. One the call passed is fired by the caller's
 * stream instead. Never throws: a failing callback doesn't fail the run.
 */
async function fireDefaultReportCallback<K extends ReportCallback>(
  run: DurableRunHookRun,
  name: K,
  eventId: string,
  event: ReportEventBuilder<K> | undefined,
): Promise<void> {
  if (!event) return;
  const options = run.options ?? { optionSources: getRunRegistryEntry(run.runId, run.mastra)?.optionSources };
  if (runSources(options)?.[name] !== 'defaults') return;
  try {
    const callback = (await restoreRunDefaults({ ...run, options }))[RUN_DEFAULT_SLOTS[name]] as
      | ((event: ReportEvent<K> & { eventId: string }) => unknown)
      | undefined;
    if (callback) await callback({ ...(await event()), eventId });
  } catch (error) {
    run.logger?.error?.(`[DurableAgent:${run.agentId}] Run ${run.runId}: the defaultOptions ${name} callback failed`, {
      eventId,
      error,
    });
  }
}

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
 * Reports the last of `steps`, the step the run just finished, to the run hooks and then to the
 * defaults' `onStepFinish`. A failed step is reported by onError. The event id counts the run's steps,
 * so every engine names a step the same way.
 */
export async function fireDurableStepFinishHooks(
  run: DurableRunHookRun,
  {
    finishReason,
    steps,
    accumulatedUsage,
    servedBy,
    report,
  }: {
    finishReason: string;
    steps: readonly StepRecord[];
    accumulatedUsage: AccumulatedUsage | undefined;
    servedBy: RunStepFinishEvent['model'];
    /** The defaults' `onStepFinish` event. */
    report?: ReportEventBuilder<'onStepFinish'>;
  },
): Promise<void> {
  if (finishReason === 'error') return;
  const step = steps.at(-1);
  const eventId = runHookEventId(run.runId, 'step', steps.length);
  await fireDurableRunHooks(run, 'onStepFinish', eventId, () => ({
    finishReason,
    text: step?.tripwire || finishReason === 'retry' ? '' : (step?.text ?? ''),
    toolCalls: durableRunHookToolCalls(step?.toolCalls),
    toolResults: durableRunHookToolResults(step?.toolResults),
    usage: runHookUsage(step?.usage),
    totalUsage: runHookUsage(accumulatedUsage),
    ...(servedBy ? { model: servedBy } : {}),
  }));
  await fireDefaultReportCallback(run, 'onStepFinish', eventId, report);
}

/**
 * Reports a run that ended, to the run hooks and then to the defaults' `onFinish`. A failed run is
 * reported by onError, where it failed; an aborted one by onAbort.
 */
export async function fireDurableFinishHooks(
  run: DurableRunHookRun,
  {
    finishReason,
    text,
    accumulatedUsage,
    report,
    reportAbort,
  }: {
    finishReason: string;
    text: string;
    accumulatedUsage: AccumulatedUsage | undefined;
    /** The defaults' `onFinish` event. */
    report?: ReportEventBuilder<'onFinish'>;
    /** The defaults' `onAbort` event, for an aborted run. */
    reportAbort?: ReportEventBuilder<'onAbort'>;
  },
): Promise<void> {
  if (finishReason === 'error') return;
  if (finishReason === 'abort') return fireDurableAbortHooks(run, reportAbort);
  const eventId = runHookEventId(run.runId, 'finish');
  await fireDurableRunHooks(run, 'onFinish', eventId, () => ({
    finishReason,
    text,
    totalUsage: runHookUsage(accumulatedUsage),
  }));
  await fireDefaultReportCallback(run, 'onFinish', eventId, report);
}

/**
 * Reports a run that was aborted, to the run hooks and then to the defaults' `onAbort`. Every process
 * that reports the abort sends the same event id.
 */
export async function fireDurableAbortHooks(
  run: DurableRunHookRun,
  report: ReportEventBuilder<'onAbort'> = () => ({ steps: [], text: '' }),
): Promise<void> {
  const eventId = runHookEventId(run.runId, 'abort');
  await fireDurableRunHooks(run, 'onAbort', eventId, () => ({}));
  await fireDefaultReportCallback(run, 'onAbort', eventId, report);
}

/**
 * Reports a run that failed, to the run hooks and then to the defaults' `onError`. Every process that
 * reports the failure sends the same event id.
 */
export async function fireDurableErrorHooks(
  run: DurableRunHookRun,
  error: unknown,
  totalUsage?: AccumulatedUsage | RunHookUsage,
): Promise<void> {
  const eventId = runHookEventId(run.runId, 'error');
  await fireDurableRunHooks(run, 'onError', eventId, () => ({
    error: runHookError(error),
    totalUsage: runHookUsage(totalUsage),
  }));
  await fireDefaultReportCallback(run, 'onError', eventId, () => ({ error: reportedError(error) }));
}

/** A failure as `onError` receives it: an Error, or the string the run failed with. */
function reportedError(error: unknown): Error | string {
  if (error instanceof Error || typeof error === 'string') return error;
  const message = (error as { message?: unknown } | undefined)?.message;
  return Object.assign(new Error(typeof message === 'string' ? message : String(error)), error);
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
