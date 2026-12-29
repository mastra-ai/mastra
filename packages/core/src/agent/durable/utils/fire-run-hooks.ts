import type { IMastraLogger } from '../../../logger';
import type { LoopConfig } from '../../../loop/types';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import type { Agent } from '../../agent';
import { restoreRequestContext } from '../../request-context-snapshot';
import {
  attempt,
  fireRunHooks,
  runHookError,
  runHookEventId,
  runHookLevels,
  runHookToolArgs,
  runHookUsage,
} from '../../run-hooks';
import type {
  RunHookEvent,
  RunHookEventFor,
  RunHookName,
  RunHooks,
  RunHookToolCall,
  RunHookToolResult,
  RunHookUsage,
  RunStepFinishEvent,
} from '../../run-hooks';
import { getLiveRunRequestContext, getRunRegistryEntry } from '../run-registry';
import type { DurableToolCallOutput, RunRegistryEntry } from '../types';
import type { StepRecord } from '../workflows/shared/iteration-state';
import type { AccumulatedUsage } from '../workflows/shared/schemas';
import { resolveRunAgent } from './resolve-runtime';
import { restoreRunDefaults, RUN_DEFAULT_SLOTS, runSources } from './run-defaults';
import type { ReportCallback, RunOptions } from './run-defaults';

/**
 * Where the Agent whose run hooks and `defaultOptions` report callbacks fire comes from: `agent` when the
 * caller has it, otherwise the agent in the run registry, or the one Mastra loads by the event's `agentId`
 * and `agentVersionId`. `options` are the run's serialized options, which say which report callbacks the run
 * took from `defaultOptions`; read from the run registry when absent. `logger` reports hooks and callbacks
 * that fail. `stepContext` is the request context of the step that fires them, which names the segment it
 * runs in, so callbacks resolved for another segment's caller are resolved again. `entry` is the run's registry
 * entry, when the caller read it before the registry dropped it.
 */
type AgentLookup = {
  agent?: Agent<any, any, any, any>;
  agentVersionId?: string;
  logger?: IMastraLogger;
  options?: RunOptions;
  stepContext?: RequestContext;
  entry?: RunRegistryEntry;
};

type ReportEvent<K extends ReportCallback> = Omit<Parameters<NonNullable<LoopConfig<any>[K]>>[0], 'eventId'>;

/** Builds a report callback's event, only when there is a callback to fire. */
export type ReportEventBuilder<K extends ReportCallback> = () => ReportEvent<K> | Promise<ReportEvent<K>>;

/**
 * Fires report callback `name` of the Agent's `defaultOptions` when the run took it from there, from the
 * process running the step, with the run hooks' event id. One the call passed is fired by the caller's
 * stream instead. Never throws: a failing callback doesn't fail the run, and one that hasn't settled
 * within 30 seconds stops holding it up.
 */
async function fireDefaultReportCallback<K extends ReportCallback>(
  name: K,
  { eventId, mastra, runId, agentId, requestContext }: RunHookEvent,
  { agentVersionId, logger, options, stepContext, entry = getRunRegistryEntry(runId, mastra) }: AgentLookup,
  report: ReportEventBuilder<K> | undefined,
): Promise<void> {
  if (!report) return;
  options ??= { optionSources: entry?.optionSources };
  if (runSources(options)?.[name] !== 'defaults') return;
  try {
    const defaults = await restoreRunDefaults({
      mastra,
      runId,
      agentId,
      agentVersionId,
      options,
      requestContext: () => requestContext,
      stepContext,
      logger,
      entry,
    });
    const callback = defaults[RUN_DEFAULT_SLOTS[name]] as
      | ((event: ReportEvent<K> & { eventId: string }) => unknown)
      | undefined;
    if (callback) {
      const event = { ...(await report()), eventId };
      await attempt(() => callback(event));
    }
  } catch (error) {
    logger?.error?.(`[DurableAgent:${agentId}] Run ${runId}: the defaultOptions ${name} callback failed`, {
      eventId,
      error,
    });
  }
}

async function loadRunHookLevels(
  { mastra, runId, agentId, requestContext }: RunHookEvent,
  { agent, agentVersionId, logger }: AgentLookup,
): Promise<RunHooks[]> {
  agent ??= getRunRegistryEntry(runId, mastra)?.agent;
  if (!agent && mastra) {
    try {
      agent = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    } catch (error) {
      logger?.warn?.(
        `[DurableAgent:${agentId}] Run ${runId}: this process could not load the agent, so its own run hooks don't run`,
        { error },
      );
    }
  }
  return runHookLevels(mastra, agent, requestContext);
}

/**
 * Fires run hook `name` from the process running a step of a durable run. Give the event the same `eventId`
 * each time the engine runs the step again, so hooks can skip events they already handled. Never throws.
 */
export async function fireDurableRunHooks<K extends RunHookName>(
  name: K,
  event: RunHookEventFor<K>,
  lookup: AgentLookup = {},
): Promise<void> {
  try {
    await fireRunHooks(await loadRunHookLevels(event, lookup), name, event, lookup.logger);
  } catch (error) {
    try {
      lookup.logger?.error?.(
        `[DurableAgent:${event.agentId}] Run ${event.runId}: could not run the ${name} run hooks`,
        {
          eventId: event.eventId,
          error,
        },
      );
    } catch {
      // A failing logger must not fail the run either.
    }
  }
}

const RUN_USAGE_KEY = 'mastraRunUsage';
const FAILED_STEP_USAGE_KEY = 'mastraFailedStepUsage';

/** The usage a failure that ends a durable run carries to `onError`: the run's total and the failed step's own. */
export type RunUsage = { totalUsage?: RunHookUsage; usage?: RunHookUsage };

/**
 * Sets the run's usage on a failure that ends a durable run, so `onError` reports it from whichever process
 * settles the run. `usage` is the usage of a step whose model call finished but no `onStepFinish` reported.
 * Enumerable by default, so it survives the workflow engine copying the failed step's error.
 */
export function withRunUsage<E extends Error>(error: E, { totalUsage, usage }: RunUsage, enumerable = true): E {
  for (const [key, value] of [
    [RUN_USAGE_KEY, totalUsage],
    [FAILED_STEP_USAGE_KEY, usage],
  ] as const) {
    if (value) Object.defineProperty(error, key, { value, enumerable, configurable: true });
  }
  return error;
}

/** The usage a failure carries (see `withRunUsage`). */
export function runUsageOf(error: unknown): RunUsage {
  const read = (key: string) => {
    const usage = error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;
    return usage && typeof usage === 'object' ? runHookUsage(usage as RunHookUsage) : undefined;
  };
  return { totalUsage: read(RUN_USAGE_KEY), usage: read(FAILED_STEP_USAGE_KEY) };
}

/**
 * Reports the last of `steps`, the step the run just finished, to the run hooks and then to the
 * defaults' `onStepFinish`. A failed step is reported by onError. The event id counts the run's steps,
 * so every engine names a step the same way.
 */
export async function fireDurableStepFinishHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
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
  const eventId = runHookEventId(event.runId, 'step', steps.length);
  await fireDurableRunHooks(
    'onStepFinish',
    {
      eventId,
      ...event,
      finishReason,
      text: step?.tripwire || finishReason === 'retry' ? '' : (step?.text ?? ''),
      toolCalls: runHookToolCallsFromStep(step),
      toolResults: runHookToolResultsFromStep(step),
      usage: runHookUsage(step?.usage),
      totalUsage: runHookUsage(accumulatedUsage),
      ...(servedBy ? { model: servedBy } : {}),
    },
    lookup,
  );
  await fireDefaultReportCallback('onStepFinish', { eventId, ...event }, lookup, report);
}

/**
 * Reports a run that ended, to the run hooks and then to the defaults' `onFinish`. A failed run is
 * reported by onError, where it failed; an aborted one by onAbort.
 */
export async function fireDurableFinishHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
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
  if (finishReason === 'abort') return fireDurableAbortHooks(event, lookup, reportAbort);
  const eventId = runHookEventId(event.runId, 'finish');
  await fireDurableRunHooks(
    'onFinish',
    { eventId, ...event, finishReason, text, totalUsage: runHookUsage(accumulatedUsage) },
    lookup,
  );
  await fireDefaultReportCallback('onFinish', { eventId, ...event }, lookup, report);
}

/**
 * Keeps the usage of the run's completed steps on this process's run record. This process reports it in `onError` when
 * it ends the run outside a model step: at the run's deadline, or when its workflow fails. `failedStepUsage` is the
 * usage of a completed step no `onStepFinish` reported, such as the one whose `stopWhen` threw.
 */
export function recordCompletedStepsUsage(
  runId: string,
  mastra: Mastra | undefined,
  accumulatedUsage: AccumulatedUsage | undefined,
  failedStepUsage?: RunHookUsage,
): void {
  const entry = getRunRegistryEntry(runId, mastra);
  if (!entry) return;
  entry.completedStepsUsage = runHookUsage(accumulatedUsage);
  entry.failedStepUsage = failedStepUsage && runHookUsage(failedStepUsage);
}

/**
 * Reports a run that was aborted, to the run hooks and then to the defaults' `onAbort`. Every process
 * that reports the abort sends the same event id.
 */
export async function fireDurableAbortHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
  report: ReportEventBuilder<'onAbort'> = () => ({ steps: [], text: '' }),
): Promise<void> {
  const eventId = runHookEventId(event.runId, 'abort');
  await fireDurableRunHooks('onAbort', { ...event, eventId }, lookup);
  await fireDefaultReportCallback('onAbort', { ...event, eventId }, lookup, report);
}

/**
 * Reports a run that failed, to the run hooks and then to the defaults' `onError`. Every process that
 * reports the failure sends the same event id. The usage the failure carries (see `withRunUsage`) wins over
 * `totalUsage` and `failedStepUsage`.
 */
export async function fireDurableErrorHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
  error: unknown,
  totalUsage?: AccumulatedUsage | RunHookUsage,
  failedStepUsage?: RunHookUsage,
): Promise<void> {
  const eventId = runHookEventId(event.runId, 'error');
  const carried = runUsageOf(error);
  const usage = carried.usage ?? failedStepUsage;
  await fireDurableRunHooks(
    'onError',
    {
      eventId,
      ...event,
      error: runHookError(error),
      ...(usage && Object.keys(usage).length ? { usage } : {}),
      totalUsage: carried.totalUsage ?? runHookUsage(totalUsage),
    },
    lookup,
  );
  await fireDefaultReportCallback('onError', { eventId, ...event }, lookup, () => ({ error: reportedError(error) }));
}

/**
 * A failure as `onError` receives it: an Error, or the string the run failed with. The run's usage the failure
 * carries is only for the run hooks, so it's hidden from the error's enumerable fields.
 */
function reportedError(error: unknown): Error | string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | undefined)?.message;
  const reported =
    error instanceof Error
      ? error
      : Object.assign(new Error(typeof message === 'string' ? message : String(error)), error);
  return withRunUsage(reported, runUsageOf(reported), false);
}

/**
 * The `onSuspend` event a tool step captures when its suspension is saved after the step returns, maybe in another
 * process (see `ON_SUSPEND_HOOKS_TOPIC`). It holds what that process needs to restore the step's request context.
 */
export type CapturedSuspendHooks = Omit<RunHookEventFor<'onSuspend'>, 'mastra' | 'requestContext'> & {
  agentVersionId?: string;
  requestContextEntries?: Record<string, unknown>;
  scopeGrant?: unknown;
};

/** Fires the `onSuspend` run hooks a tool step captured, with the request context the step had. Never throws. */
export function fireCapturedSuspendHooks(
  { agentVersionId, requestContextEntries, scopeGrant, ...event }: CapturedSuspendHooks,
  { mastra, requestContext, logger }: { mastra?: Mastra; requestContext: RequestContext; logger?: IMastraLogger },
): Promise<void> {
  const live = getLiveRunRequestContext(getRunRegistryEntry(event.runId, mastra), event.runId, requestContext);
  return fireDurableRunHooks(
    'onSuspend',
    {
      ...event,
      mastra,
      requestContext: restoreRequestContext(requestContextEntries, requestContext, live, scopeGrant),
    },
    { agentVersionId, logger },
  );
}

type StepToolCall = { toolCallId: string; toolName: string; args?: unknown };
type StepToolResult = StepToolCall &
  Pick<
    DurableToolCallOutput,
    | 'result'
    | 'emittedResult'
    | 'hiddenFromRunHooks'
    | 'error'
    | 'mappingError'
    | 'aborted'
    | 'resultBlocked'
    | 'resultHidden'
    | 'approval'
  >;

/** A durable step's tool calls, as run hooks report them. */
export function runHookToolCallsFromStep(step: StepRecord | undefined): RunHookToolCall[] {
  return ((step?.toolCalls ?? []) as StepToolCall[]).map(({ toolCallId, toolName, args }) => ({
    toolCallId,
    toolName,
    args: runHookToolArgs(args),
  }));
}

/**
 * A durable step's tool results, as run hooks report them: the results the stream emitted, as it emitted them, like
 * plain reports. A call that failed, was declined, blocked, cut off or dropped by an output processor emitted none,
 * and a client tool's call that waits for its result has none yet.
 */
function runHookToolResultsFromStep(step: StepRecord | undefined): RunHookToolResult[] {
  return ((step?.toolResults ?? []) as StepToolResult[]).flatMap(record => {
    const emitted =
      !record.error &&
      !record.mappingError &&
      !record.aborted &&
      !record.resultBlocked &&
      !record.resultHidden &&
      !record.hiddenFromRunHooks &&
      record.approval?.approved !== false &&
      record.result !== undefined;
    if (!emitted) return [];
    const { toolCallId, toolName } = record;
    return [{ toolCallId, toolName, result: record.emittedResult ? record.emittedResult.value : record.result }];
  });
}
