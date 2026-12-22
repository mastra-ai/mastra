import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import type { Agent } from '../../agent';
import { restoreRequestContext } from '../../request-context-snapshot';
import { fireRunHooks, runHookLevels, runHookToolArgs, runHookUsage } from '../../run-hooks';
import type {
  RunHookEvent,
  RunHookEventFor,
  RunHookName,
  RunHooks,
  RunHookToolCall,
  RunHookToolResult,
  RunHookUsage,
} from '../../run-hooks';
import { getLiveRunRequestContext, getRunRegistryEntry } from '../run-registry';
import type { DurableToolCallOutput } from '../types';
import type { StepRecord } from '../workflows/shared/iteration-state';
import { resolveRunAgent } from './resolve-runtime';

/**
 * Where the Agent whose run hooks fire comes from: `agent` when the caller has it, otherwise the agent in the
 * run registry, or the one Mastra loads by the event's `agentId` and `agentVersionId`. `logger` reports hooks
 * that fail.
 */
type AgentLookup = { agent?: Agent<any, any, any, any>; agentVersionId?: string; logger?: IMastraLogger };

async function loadRunHookLevels(
  { mastra, runId, agentId }: RunHookEvent,
  { agent, agentVersionId, logger }: AgentLookup,
): Promise<RunHooks[]> {
  agent ??= getRunRegistryEntry(runId, mastra)?.agent;
  if (!agent && mastra) {
    try {
      agent = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    } catch (error) {
      logger?.warn?.(
        `[DurableAgent:${agentId}] Run ${runId}: this process could not load the agent, so only Mastra's run hooks run`,
        { error },
      );
    }
  }
  return runHookLevels(mastra, agent);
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

/**
 * Sets the run's usage on a failure that ends a durable run, so `onError` reports it from whichever process
 * settles the run. Enumerable by default, so it survives the workflow engine copying the failed step's error.
 */
export function withRunUsage<E extends Error>(error: E, usage: RunHookUsage | undefined, enumerable = true): E {
  if (usage) Object.defineProperty(error, RUN_USAGE_KEY, { value: usage, enumerable, configurable: true });
  return error;
}

/** The run's usage a failure carries (see `withRunUsage`). */
export function runUsageOf(error: unknown): RunHookUsage | undefined {
  const usage = error && typeof error === 'object' ? (error as Record<string, unknown>)[RUN_USAGE_KEY] : undefined;
  return usage && typeof usage === 'object' ? runHookUsage(usage as RunHookUsage) : undefined;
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
export function runHookToolResultsFromStep(step: StepRecord | undefined): RunHookToolResult[] {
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
