import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import type { Agent } from '../../agent';
import { restoreRequestContext } from '../../request-context-snapshot';
import {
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
import type { DurableToolCallOutput } from '../types';
import type { StepRecord } from '../workflows/shared/iteration-state';
import type { AccumulatedUsage } from '../workflows/shared/schemas';
import { resolveRunAgent } from './resolve-runtime';

/**
 * Where the Agent whose run hooks fire comes from: `agent` when the caller has it, otherwise the agent in the
 * run registry, or the one Mastra loads by the event's `agentId` and `agentVersionId`. `logger` reports hooks
 * that fail.
 */
type AgentLookup = { agent?: Agent<any, any, any, any>; agentVersionId?: string; logger?: IMastraLogger };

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
 * Reports the last of `steps`, the step the run just finished. A failed step is reported by onError.
 * The event id counts the run's steps, so every engine names a step the same way.
 */
export async function fireDurableStepFinishHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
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
  await fireDurableRunHooks(
    'onStepFinish',
    {
      eventId: runHookEventId(event.runId, 'step', steps.length),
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
}

/**
 * Reports a run that ended. A failed run is reported by onError, where it failed; an aborted one
 * by onAbort.
 */
export async function fireDurableFinishHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
  {
    finishReason,
    text,
    accumulatedUsage,
  }: { finishReason: string; text: string; accumulatedUsage: AccumulatedUsage | undefined },
): Promise<void> {
  if (finishReason === 'error') return;
  if (finishReason === 'abort') return fireDurableAbortHooks(event, lookup);
  await fireDurableRunHooks(
    'onFinish',
    {
      eventId: runHookEventId(event.runId, 'finish'),
      ...event,
      finishReason,
      text,
      totalUsage: runHookUsage(accumulatedUsage),
    },
    lookup,
  );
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

/** Reports a run that was aborted. Every process that reports the abort sends the same event id. */
export async function fireDurableAbortHooks(event: Omit<RunHookEvent, 'eventId'>, lookup: AgentLookup): Promise<void> {
  await fireDurableRunHooks('onAbort', { ...event, eventId: runHookEventId(event.runId, 'abort') }, lookup);
}

/**
 * Reports a run that failed. Every process that reports the failure sends the same event id. The usage the failure
 * carries (see `withRunUsage`) wins over `totalUsage` and `failedStepUsage`.
 */
export async function fireDurableErrorHooks(
  event: Omit<RunHookEvent, 'eventId'>,
  lookup: AgentLookup,
  error: unknown,
  totalUsage?: AccumulatedUsage | RunHookUsage,
  failedStepUsage?: RunHookUsage,
): Promise<void> {
  const carried = runUsageOf(error);
  const usage = carried.usage ?? failedStepUsage;
  await fireDurableRunHooks(
    'onError',
    {
      eventId: runHookEventId(event.runId, 'error'),
      ...event,
      error: runHookError(error),
      ...(usage && Object.keys(usage).length ? { usage } : {}),
      totalUsage: carried.totalUsage ?? runHookUsage(totalUsage),
    },
    lookup,
  );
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
