import {
  CONTROLLER_RUN_BINDING_KEY,
  CONTROLLER_RUN_HOOKS,
  controllerRunBindingSchema,
} from '../agent-controller/worker-run-binding';
import type { IMastraLogger } from '../logger';
import type { Mastra } from '../mastra';
import type { RequestContext } from '../request-context';
import type { LanguageModelUsage, ToolCallChunk, ToolResultChunk } from '../stream/types';
import { safeStringify } from '../utils/safe-stringify';

/**
 * Token counts. A count is absent when the provider did not report it. In a run total, an input,
 * output or total count is absent once any step left it out.
 */
export type RunHookUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreationInputTokens5m?: number;
  cacheCreationInputTokens1h?: number;
  reasoningTokens?: number;
};

/** Fields every run hook receives. */
export type RunHookEvent = {
  /**
   * Identifies the event. An engine that delivers an event again, for example after the
   * process running the step stopped and another took it over, passes the same `eventId`,
   * so a hook can skip events it already handled.
   */
  eventId: string;
  /** The Mastra instance the agent is registered on. */
  mastra?: Mastra;
  agentId: string;
  runId: string;
  threadId?: string;
  resourceId?: string;
  /** The run's request context. Read per-call values, such as a user or tenant ID, from it. */
  requestContext: RequestContext;
};

export type RunHookToolCall = { toolCallId: string; toolName: string; args: unknown };

export type RunHookToolResult = { toolCallId: string; toolName: string; result: unknown; isError?: boolean };

export type RunStepFinishEvent = RunHookEvent & {
  finishReason: string;
  text: string;
  toolCalls: RunHookToolCall[];
  toolResults: RunHookToolResult[];
  /** Tokens this step used. */
  usage: RunHookUsage;
  /** Tokens the run's steps used so far, this one included. */
  totalUsage: RunHookUsage;
  /** The model that answered this step. */
  model?: { provider: string; modelId: string };
};

export type RunFinishEvent = RunHookEvent & {
  finishReason: string;
  text: string;
  /** Tokens every step of the run used. */
  totalUsage: RunHookUsage;
};

export type RunErrorEvent = RunHookEvent & {
  error: { name: string; message: string; id?: string };
  /** Tokens the step that failed used, when it reported any before failing. */
  usage?: RunHookUsage;
  /** Tokens the run's steps used, including what the step that failed reported. */
  totalUsage: RunHookUsage;
};

export type RunSuspendEvent = RunHookEvent & {
  toolCallId: string;
  toolName: string;
  /** `approval` when the tool call waits for approval, `suspend` when the tool suspended itself. */
  kind: 'approval' | 'suspend';
};

export type RunTitleGeneratedEvent = RunHookEvent & {
  threadId: string;
  title: string;
};

/** Each step that finished before the abort was already reported by `onStepFinish`. */
export type RunAbortEvent = RunHookEvent;

/**
 * Callbacks for a run's lifecycle. Unlike callbacks passed to `stream()` or `generate()`, which
 * exist only in the process that started the run, run hooks are configuration: on durable engines
 * they run in whichever process runs the step, so they keep firing when the run moves to another
 * process or the starting process stops.
 *
 * Set them on the Agent, on Mastra, or both. Mastra's run first, then the Agent's; Mastra's also
 * run for every agent registered on it, including sub-agents, so branch on `agentId` when needed.
 *
 * The step that reaches an event waits for its hooks. A hook that throws is tried up to 3 times;
 * after that the failure is logged and the run continues. A hook that hasn't settled within 30
 * seconds isn't tried again: the run logs it and continues without waiting, while that call keeps
 * running. A durable engine can deliver the same event more than once, so make hooks idempotent,
 * using `eventId` to skip events already handled.
 */
export type RunHooks = {
  /** Called after each model step, including the tool calls the step made. A step that fails is reported by `onError` instead. */
  onStepFinish?: (event: RunStepFinishEvent) => void | Promise<void>;
  /** Called when the run finishes, after it tries to save its messages (a failed save is logged, not reported here). Not called when it fails, suspends or is aborted. */
  onFinish?: (event: RunFinishEvent) => void | Promise<void>;
  /** Called when the run fails. */
  onError?: (event: RunErrorEvent) => void | Promise<void>;
  /** Called when the run is aborted, while running or while suspended. */
  onAbort?: (event: RunAbortEvent) => void | Promise<void>;
  /** Called when the run suspends: a tool call waits for approval or a tool suspended itself. */
  onSuspend?: (event: RunSuspendEvent) => void | Promise<void>;
  /** Called after memory generates and saves a title for the run's thread. */
  onTitleGenerated?: (event: RunTitleGeneratedEvent) => void | Promise<void>;
};

const ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 30_000;
const RETRY_DELAYS_MS = [100, 400];
const PRIMARY_USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens'] as const;
const DETAIL_USAGE_KEYS = [
  'cachedInputTokens',
  'cacheCreationInputTokens',
  'cacheCreationInputTokens5m',
  'cacheCreationInputTokens1h',
  'reasoningTokens',
] as const;
const USAGE_KEYS = [...PRIMARY_USAGE_KEYS, ...DETAIL_USAGE_KEYS] as const;

export type RunHookName = keyof RunHooks;
/** The event run hook `K` receives. */
export type RunHookEventFor<K extends RunHookName> = Parameters<NonNullable<RunHooks[K]>>[0];

type HasRunHooks = { __getRunHooks?(): RunHooks | undefined };

/**
 * The run hooks that apply to an agent's run: those of the AgentController that started it, then
 * Mastra's, then the Agent's. The controller's hooks keep its bookkeeping, such as thread usage,
 * ahead of user hooks.
 */
export function runHookLevels(
  mastra: (HasRunHooks & { getAgentControllerById?(id: string): HasRunHooks | undefined }) | undefined,
  agent: HasRunHooks | undefined,
  requestContext: RequestContext | undefined,
): RunHooks[] {
  const binding = controllerRunBindingSchema.safeParse(requestContext?.getRaw(CONTROLLER_RUN_BINDING_KEY));
  const controllerId = binding.success ? binding.data.controllerId : undefined;
  const liveEntry = requestContext?.get('controller') as
    | { controllerId?: unknown; [CONTROLLER_RUN_HOOKS]?: () => RunHooks }
    | undefined;
  const controllerHooks =
    controllerId === undefined
      ? undefined
      : (mastra?.getAgentControllerById?.(controllerId)?.__getRunHooks?.() ??
        (liveEntry?.controllerId === controllerId ? liveEntry[CONTROLLER_RUN_HOOKS]?.() : undefined));
  return [controllerHooks, mastra?.__getRunHooks?.(), agent?.__getRunHooks?.()].filter(
    (hooks): hooks is RunHooks => !!hooks,
  );
}

class RunHookTimeoutError extends Error {}

/** Runs `hook`, rejecting when it hasn't settled within 30 seconds. */
export async function attempt(hook: () => unknown) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new RunHookTimeoutError(`did not settle within ${ATTEMPT_TIMEOUT_MS / 1000} seconds`)),
      ATTEMPT_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(hook), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Calls `name` on each level that defines it, in order. Never throws. */
export async function fireRunHooks<K extends RunHookName>(
  levels: readonly RunHooks[],
  name: K,
  event: RunHookEventFor<K>,
  logger?: IMastraLogger,
): Promise<void> {
  for (const hooks of levels) {
    const hook = hooks[name] as ((event: RunHookEventFor<K>) => unknown) | undefined;
    if (!hook) continue;
    for (let tries = 1; ; tries++) {
      try {
        await attempt(() => hook(event));
        break;
      } catch (error) {
        // A timed-out call is still running, so trying again would run the hook twice at once.
        const timedOut = error instanceof RunHookTimeoutError;
        if (timedOut || tries >= ATTEMPTS) {
          try {
            logger?.error(
              timedOut
                ? `Run hook ${name} did not settle within ${ATTEMPT_TIMEOUT_MS / 1000} seconds; the run continues without waiting for it`
                : `Run hook ${name} failed ${ATTEMPTS} times; the run continues without it`,
              { eventId: event.eventId, agentId: event.agentId, runId: event.runId, error },
            );
          } catch {
            // A failing logger must not stop the next level's hook or fail the run.
          }
          break;
        }
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[tries - 1]));
      }
    }
  }
}

/** Keeps the token counts of a model usage report. */
export function runHookUsage(usage: LanguageModelUsage | RunHookUsage | undefined): RunHookUsage {
  const counts: RunHookUsage = {};
  for (const key of USAGE_KEYS) {
    if (typeof usage?.[key] === 'number') counts[key] = usage[key];
  }
  return counts;
}

/**
 * Adds a step's usage to the run's total, the way the stream adds up `totalUsage`. `total` is
 * undefined until a step is counted. Once a step leaves out an input, output or total count, that
 * count stays unknown (absent) for the run; explicit zeroes are counts. Cache and reasoning counts
 * add up whenever a step reports them.
 */
export function addRunHookUsage(total: RunHookUsage | undefined, step: RunHookUsage): RunHookUsage {
  if (!total) return runHookUsage(step);
  const sum: RunHookUsage = {};
  for (const key of PRIMARY_USAGE_KEYS) {
    if (total[key] !== undefined && step[key] !== undefined) sum[key] = total[key] + step[key];
  }
  for (const key of DETAIL_USAGE_KEYS) {
    if (total[key] !== undefined || step[key] !== undefined) sum[key] = (total[key] ?? 0) + (step[key] ?? 0);
  }
  return sum;
}

/**
 * The run total a resumed run starts from, read from the stream state it suspended with, the way
 * the stream restores its own total. Undefined when no step was counted before the suspension. A
 * state written before the stream recorded unknown counts leaves every input, output and total
 * count unknown.
 */
export function resumedRunHookUsage(
  state: { usageCount?: LanguageModelUsage; usageCountMissing?: unknown; bufferedSteps?: unknown } | undefined,
): RunHookUsage | undefined {
  const counts = runHookUsage(state?.usageCount);
  const known = PRIMARY_USAGE_KEYS.some(key => counts[key] !== undefined);
  if (Array.isArray(state?.usageCountMissing)) {
    return known || state.usageCountMissing.length > 0 ? counts : undefined;
  }
  if (!known && !(Array.isArray(state?.bufferedSteps) && state.bufferedSteps.length > 0)) return undefined;
  for (const key of PRIMARY_USAGE_KEYS) delete counts[key];
  return counts;
}

export function runHookEventId(runId: string, kind: string, ...parts: Array<string | number>): string {
  return [runId, kind, ...parts].join(':');
}

export function runHookError(error: unknown): RunErrorEvent['error'] {
  if (error instanceof Error) {
    const id = (error as { id?: unknown }).id;
    return { name: error.name, message: error.message, ...(typeof id === 'string' ? { id } : {}) };
  }
  return { name: 'Error', message: typeof error === 'object' && error !== null ? safeStringify(error) : String(error) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A tool call's arguments as run hooks report them: without Mastra's metadata, `{}` when there are none, and anything that isn't an object as it is. */
export function runHookToolArgs(args: unknown): unknown {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) return args;
  const { __mastraMetadata: _, ...rest } = args;
  return rest;
}

export function runHookToolCalls(chunks: readonly ToolCallChunk[] | undefined): RunHookToolCall[] {
  return (chunks ?? []).map(({ payload: { toolCallId, toolName, args } }) => ({
    toolCallId,
    toolName,
    args: runHookToolArgs(args),
  }));
}

export function runHookToolResults(chunks: readonly ToolResultChunk[] | undefined): RunHookToolResult[] {
  return (chunks ?? []).map(({ payload: { toolCallId, toolName, result, isError } }) => ({
    toolCallId,
    toolName,
    result,
    ...(isError ? { isError } : {}),
  }));
}
