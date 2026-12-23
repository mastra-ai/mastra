import {
  CONTROLLER_RUN_BINDING_KEY,
  controllerRunBindingSchema,
  isControllerRunOption,
} from '../../agent-controller/worker-run-binding';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { RequestContext } from '../../request-context';
import type { AgentExecutionOptionsBase } from '../agent.types';

/**
 * What a per-call option does on a durable run, whose steps can run in a process that didn't start it.
 * - `run`: travels with the run, or only matters while it starts.
 * - `stream`: acts on the caller's own stream.
 * - `rejected`: changes how the run executes but can't travel with it.
 * - `rejected-members`: rejected when it holds a function the Agent's defaultOptions don't.
 * - `reported`: reports on the run, so it works only while the caller is alive.
 * - `memory`: travels with the run, except `onTitleGenerated`, which is reported.
 * - `completion`: travels with the run, except scorers and `onComplete` the Agent's defaultOptions don't hold, which are rejected.
 */
type Reach = 'run' | 'stream' | 'rejected' | 'rejected-members' | 'reported' | 'memory' | 'completion';

/** Every per-call option, so a new one fails the build until someone decides how a durable run treats it. */
const OPTION_REACH = {
  hideSignals: 'stream',
  closeOnSuspend: 'stream',
  eagerToolExecution: 'run',
  instructions: 'run',
  system: 'run',
  context: 'run',
  memory: 'memory',
  scopes: 'run',
  serverless: 'run',
  runId: 'run',
  savePerStep: 'run',
  requestContext: 'run',
  actor: 'run',
  mcp: 'rejected',
  versions: 'run',
  maxSteps: 'run',
  stopWhen: 'rejected',
  providerOptions: 'run',
  onStepFinish: 'reported',
  onFinish: 'reported',
  onChunk: 'stream',
  onError: 'reported',
  onAbort: 'reported',
  activeTools: 'run',
  abortSignal: 'stream',
  stepOwner: 'stream',
  inputProcessors: 'rejected',
  outputProcessors: 'rejected',
  errorProcessors: 'rejected',
  maxProcessorRetries: 'run',
  toolsets: 'run',
  clientTools: 'run',
  hooks: 'rejected-members',
  toolChoice: 'run',
  modelSettings: 'run',
  scorers: 'run',
  returnScorerData: 'run',
  tracingOptions: 'run',
  prepareStep: 'rejected',
  isTaskComplete: 'completion',
  requireToolApproval: 'rejected',
  autoResumeSuspendedTools: 'run',
  toolCallConcurrency: 'run',
  includeRawChunks: 'run',
  experimentalTransform: 'stream',
  transform: 'rejected-members',
  onIterationComplete: 'rejected',
  delegation: 'rejected-members',
  disableBackgroundTasks: 'run',
  backgroundTaskPolicy: 'run',
  untilIdle: 'stream',
  _skipBgTaskWait: 'run',
  _detachObserverOnCancel: 'stream',
  tracing: 'stream',
  loggerVNext: 'stream',
  metrics: 'stream',
  tracingContext: 'stream',
} as const satisfies Record<keyof AgentExecutionOptionsBase<unknown>, Reach>;

/** A deprecated per-call option the type no longer lists, which a run still reads. */
const DEPRECATED_REACH = { toolPayloadProjection: 'rejected-members' } as const satisfies Record<string, Reach>;

/** Where a reported callback runs for the whole run instead. */
const REPLACEMENT: Record<string, string> = {
  onStepFinish: 'runHooks.onStepFinish on the Agent or Mastra, or defaultOptions.onStepFinish',
  onFinish: 'runHooks.onFinish on the Agent or Mastra, or defaultOptions.onFinish',
  onError: 'runHooks.onError on the Agent or Mastra, or defaultOptions.onError',
  onAbort: 'runHooks.onAbort on the Agent or Mastra, or defaultOptions.onAbort',
  onSuspended: 'runHooks.onSuspend on the Agent or Mastra',
  'memory.onTitleGenerated':
    'runHooks.onTitleGenerated on the Agent or Mastra, or defaultOptions.memory.onTitleGenerated',
};

/** Warnings already logged, per agent instance. */
const warned = new WeakMap<object, Set<string>>();

function memberFunction(descriptor: PropertyDescriptor | undefined): unknown {
  return descriptor?.get ?? descriptor?.value;
}

/**
 * An object's function members, its class's methods included, and whether each is the object's
 * own. Read from property descriptors, so no getter runs: a getter counts as a function member,
 * since what it returns can't be known without running it.
 */
function functionMembers(value: object): { name: string; fn: unknown; own: boolean }[] {
  const seen = new Set<string>();
  const members: { name: string; fn: unknown; own: boolean }[] = [];
  for (let level = value; level && level !== Object.prototype && level !== Function.prototype;) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === 'constructor' || seen.has(name)) continue;
      seen.add(name);
      const fn = memberFunction(Object.getOwnPropertyDescriptor(level, name));
      if (typeof fn === 'function') members.push({ name, fn, own: level === value });
    }
    level = Object.getPrototypeOf(level);
  }
  return members;
}

/**
 * The options a durable run rejects and the callbacks it reports on, among those the call set
 * itself. `defaults` are the Agent's defaultOptions `options` were merged over; without them every
 * value counts as the call's.
 */
function uncarriedOptions(
  options: Record<string, unknown>,
  defaults: Record<string, unknown> | undefined,
  carried: Set<string>,
): { rejected: string[]; reported: string[] } {
  const rejected: string[] = [];
  const reported: string[] = [];
  for (const [key, reach] of Object.entries({ ...OPTION_REACH, ...DEPRECATED_REACH }) as [string, Reach][]) {
    const value = options[key];
    if (value == null) continue;
    const defaultValue = defaults?.[key];
    if (value === defaultValue || carried.has(key)) continue;
    switch (reach) {
      case 'rejected':
        if (key === 'requireToolApproval' && typeof value !== 'function') break;
        if (Array.isArray(value) && value.length === 0) break;
        rejected.push(key);
        break;
      case 'rejected-members':
        if (typeof value !== 'object') break;
        for (const { name, fn, own } of functionMembers(value)) {
          // A class's methods are shared by all its instances, so only the default object itself
          // carries the default's; a merged plain object holds own copies of the default's members.
          // Merging reads a default's getter, so the copy holds what the getter returns.
          const declared = defaultValue != null ? Object.getOwnPropertyDescriptor(defaultValue, name) : undefined;
          const fromDefaults =
            own &&
            declared !== undefined &&
            (fn === memberFunction(declared) ||
              (declared.get !== undefined && fn === Reflect.get(defaultValue as object, name)));
          if (!fromDefaults) rejected.push(`${key}.${name}`);
        }
        break;
      case 'reported':
        reported.push(key);
        break;
      case 'memory': {
        const onTitleGenerated = (value as { onTitleGenerated?: unknown }).onTitleGenerated;
        if (onTitleGenerated && onTitleGenerated !== (defaultValue as { onTitleGenerated?: unknown })?.onTitleGenerated)
          reported.push('memory.onTitleGenerated');
        break;
      }
      case 'completion': {
        // A process that didn't prepare the run gets scorers and onComplete only from the defaults.
        const { scorers, onComplete } = value as { scorers?: unknown[]; onComplete?: unknown };
        const configured = defaultValue as { scorers?: unknown[]; onComplete?: unknown } | undefined;
        if (
          scorers?.length &&
          (scorers.length !== configured?.scorers?.length ||
            scorers.some((scorer, index) => scorer !== configured.scorers?.[index]))
        )
          rejected.push(`${key}.scorers`);
        if (onComplete && onComplete !== configured?.onComplete) rejected.push(`${key}.onComplete`);
        break;
      }
    }
  }
  // Only durable streams take `onSuspended`, and the Agent's defaultOptions can't set it.
  if (options.onSuspended != null && options.onSuspended !== defaults?.onSuspended) reported.push('onSuspended');
  return { rejected, reported };
}

/**
 * Check the options a call passes to a durable run. A durable run's steps can run in a process that
 * didn't start it, so an option that changes how the run executes and can't be serialized throws,
 * before the run is registered. A callback that only reports works while the calling process
 * lives, so it warns once per agent and keeps firing there.
 */
export function checkDurableCallOptions({
  agent,
  agentId,
  options,
  defaults,
  method,
  logger,
  requestContext = (options as { requestContext?: RequestContext } | undefined)?.requestContext,
}: {
  /** Keys the once-per-agent warnings. */
  agent: object;
  agentId: string;
  options: object | undefined;
  defaults?: object;
  method: string;
  logger?: IMastraLogger;
  requestContext?: RequestContext;
}): void {
  if (!options) return;
  // A worker rebuilds an AgentController run's approval policy from the controller's saved session.
  // The controller counts a run's usage with run hooks; its own onStepFinish only adds the step's raw usage.
  // A function the caller passes on such a run still gets checked.
  const carried = new Set<string>();
  if (controllerRunBindingSchema.safeParse(requestContext?.getRaw?.(CONTROLLER_RUN_BINDING_KEY)).success) {
    for (const key of ['requireToolApproval', 'onStepFinish'] as const) {
      if (isControllerRunOption((options as Record<string, unknown>)[key])) carried.add(key);
    }
  }
  const { rejected, reported } = uncarriedOptions(
    options as Record<string, unknown>,
    defaults as Record<string, unknown> | undefined,
    carried,
  );
  if (rejected.length) {
    throw new MastraError({
      id: 'AGENT_DURABLE_UNCARRIED_OPTIONS',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text:
        `Agent "${agentId}" runs on a durable engine, so ${method}() can't take ${rejected.join(', ')}. ` +
        `These change how the run executes, and a process that continues the run can't get them. ` +
        `Set them in the Agent's defaultOptions instead, reading per-call values from requestContext.`,
      details: { agentId, method, options: rejected.join(', ') },
    });
  }
  if (!reported.length) return;
  let logged = warned.get(agent);
  if (!logged) warned.set(agent, (logged = new Set()));
  for (const label of reported) {
    if (logged.has(label)) continue;
    logged.add(label);
    logger?.warn(
      `Agent "${agentId}": ${label} passed to ${method}() fires only in this process, so it stops if this process ` +
        `exits while another continues the durable run. Use ${REPLACEMENT[label]} to run it in whichever process runs the step.`,
    );
  }
}
