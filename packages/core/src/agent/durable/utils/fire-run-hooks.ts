import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import type { Agent } from '../../agent';
import { fireRunHooks, runHookLevels } from '../../run-hooks';
import type { RunHookEvent, RunHooks, RunHookToolCall, RunHookToolResult } from '../../run-hooks';
import { getRunRegistryEntry } from '../run-registry';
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
  /** The run's request context. Read only when a hook runs. */
  requestContext: () => RequestContext;
  logger?: IMastraLogger;
};

type RunHookName = keyof RunHooks;
type RunHookDetails<K extends RunHookName> = Omit<Parameters<NonNullable<RunHooks[K]>>[0], keyof RunHookEvent>;

async function durableRunHookLevels(run: DurableRunHookRun): Promise<RunHooks[]> {
  const { mastra, runId, agentId, agentVersionId } = run;
  let agent = run.agent ?? getRunRegistryEntry(runId, mastra)?.agent;
  if (!agent && mastra) {
    try {
      agent = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    } catch (error) {
      run.logger?.warn?.(
        `[DurableAgent:${agentId}] Run ${runId}: this process could not load the agent, so only Mastra's run hooks run`,
        { error },
      );
    }
  }
  return runHookLevels(mastra, agent);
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
    const levels = (await durableRunHookLevels(run)).filter(hooks => hooks[name]);
    if (!levels.length) return;
    const event = {
      eventId,
      mastra: run.mastra,
      agentId: run.agentId,
      runId: run.runId,
      threadId: run.threadId,
      resourceId: run.resourceId,
      requestContext: run.requestContext(),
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
export function durableRunHookToolCalls(toolCalls: unknown[] | undefined): RunHookToolCall[] {
  return ((toolCalls ?? []) as DurableToolCallRecord[]).map(({ toolCallId, toolName, args }) => {
    const { __mastraMetadata: _, ...rest } = (args ?? {}) as Record<string, unknown>;
    return { toolCallId, toolName, args: rest };
  });
}

/** The tool results of a durable step record, as run hooks report them. A client tool's call that waits for its result has none yet. */
export function durableRunHookToolResults(toolResults: unknown[] | undefined): RunHookToolResult[] {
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
