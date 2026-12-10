import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { AgentExecutionOptionsBase } from '../agent.types';
import type { ExecutionEngineDefaults } from '../streams/execution-policy';
import type { AgentDurableOption } from '../types';

/** What a durable run does with functions and instances passed to `stream()`/`generate()`. */
export type CallScopedOptionsPolicy = 'warn' | 'throw' | 'off';

/**
 * Where each `stream()`/`generate()` option takes effect once a durable run continues on another
 * process. A new option fails the build until it is classified here.
 * - `run`: data the run carries, or a value every process rebuilds, resolves by name, or fails
 *   loudly without.
 * - `caller`: shapes only the stream of the process that started the run.
 * - `call-only`: a function or instance that exists only in the process that started the run.
 * - `call-only-members`: an object whose function members exist only in that process.
 */
const OPTION_REACH = {
  hideSignals: 'caller',
  closeOnSuspend: 'caller',
  eagerToolExecution: 'run',
  instructions: 'run',
  system: 'run',
  context: 'run',
  memory: 'call-only-members',
  scopes: 'run',
  serverless: 'run',
  runId: 'run',
  savePerStep: 'run',
  requestContext: 'run',
  actor: 'run',
  mcp: 'call-only',
  versions: 'run',
  maxSteps: 'run',
  stopWhen: 'call-only',
  providerOptions: 'run',
  onStepFinish: 'call-only',
  onFinish: 'call-only',
  onChunk: 'caller',
  onError: 'call-only',
  onAbort: 'call-only',
  activeTools: 'run',
  abortSignal: 'run',
  stepOwner: 'caller',
  inputProcessors: 'call-only',
  outputProcessors: 'call-only',
  errorProcessors: 'call-only',
  maxProcessorRetries: 'run',
  toolsets: 'run',
  clientTools: 'run',
  hooks: 'call-only-members',
  toolChoice: 'run',
  modelSettings: 'run',
  scorers: 'run',
  returnScorerData: 'run',
  tracingOptions: 'run',
  prepareStep: 'call-only',
  isTaskComplete: 'run',
  requireToolApproval: 'call-only',
  autoResumeSuspendedTools: 'run',
  toolCallConcurrency: 'run',
  includeRawChunks: 'run',
  experimentalTransform: 'caller',
  transform: 'call-only-members',
  onIterationComplete: 'call-only',
  delegation: 'call-only-members',
  disableBackgroundTasks: 'run',
  backgroundTaskPolicy: 'run',
  untilIdle: 'caller',
  _skipBgTaskWait: 'run',
  _detachObserverOnCancel: 'caller',
  tracing: 'caller',
  loggerVNext: 'caller',
  metrics: 'caller',
  tracingContext: 'caller',
} as const satisfies Record<
  keyof AgentExecutionOptionsBase<unknown>,
  'run' | 'caller' | 'call-only' | 'call-only-members'
>;

/** Durable-only stream options that run only in the process that started the run. */
const DURABLE_CALL_ONLY = ['onSuspended'] as const;

/** Callbacks that only report on the run, with the run hook that reports from every process. */
const REPORTING: Record<string, string | undefined> = {
  onStepFinish: 'runHooks.onStepFinish',
  onFinish: 'runHooks.onFinish',
  onError: 'runHooks.onError',
  onSuspended: 'runHooks.onSuspend',
  'memory.onTitleGenerated': 'runHooks.onTitleGenerated',
  onAbort: undefined,
};

/** What a step on another process does instead, for options that change how the run executes. */
const FALLBACK: Record<string, string> = {
  stopWhen: 'stop only at maxSteps',
  prepareStep: 'skip it',
  requireToolApproval: 'require approval for every tool call',
  onIterationComplete: 'skip it',
  hooks: "use the Agent's own tool hooks",
  delegation: "use the Agent's own delegation settings",
  transform: "use the Agent's or Mastra's tool payload transform",
  inputProcessors: "run neither these nor the Agent's own input processors",
  outputProcessors: 'publish output without them; only this process applies them, to its own stream',
  errorProcessors: "run neither these nor the Agent's own error processors",
  mcp: 'run tools without this MCP context',
};

/** What a step on a process that did not start the run does in place of `option`. */
export function fallbackFor(option: string): string {
  return FALLBACK[option] ?? 'skip it';
}

/** Options that decide how the run executes; the Agent's `defaultOptions` apply them on every process. */
export const DECISION_CALLBACKS = ['stopWhen', 'prepareStep', 'requireToolApproval', 'onIterationComplete'] as const;
const DECIDING = new Set<string>(DECISION_CALLBACKS);

/**
 * The decision callbacks the run's options took from the Agent's defaults, unchanged. Steps on
 * other processes resolve the defaults again and apply these.
 */
export function decisionCallbacksFromDefaults(
  options: Record<string, unknown> | undefined,
  defaults: Record<string, unknown> | undefined,
): string[] {
  return DECISION_CALLBACKS.filter(key => {
    const value = options?.[key];
    return (typeof value === 'function' || (typeof value === 'object' && value !== null)) && value === defaults?.[key];
  });
}

const CALL_ONLY_KEYS = [
  ...(Object.keys(OPTION_REACH) as (keyof typeof OPTION_REACH)[]).filter(key =>
    OPTION_REACH[key].startsWith('call-only'),
  ),
  ...DURABLE_CALL_ONLY,
];

/** Warnings already logged, per agent instance. */
const warned = new WeakMap<object, Set<string>>();

/**
 * Whether the call that started the run set `option` itself, so steps on other processes must not
 * substitute the Agent's own value for it.
 */
export function isCallOnly(options: { callOnlyOptions?: string[] } | undefined, option: string): boolean {
  return options?.callOnlyOptions?.includes(option) ?? false;
}

/**
 * The call-only options whose values come from the call rather than the Agent's defaults: the
 * option name, or `option.member` for an object's function member.
 */
function callOnlyOptions(
  options: Record<string, unknown> | undefined,
  defaults: Record<string, unknown> | undefined,
  pick: 'call' | 'defaults',
): string[] {
  const found: string[] = [];
  for (const key of CALL_ONLY_KEYS) {
    const value = options?.[key];
    if (value === undefined || value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
    const defaultValue = defaults?.[key];
    if ((OPTION_REACH as Record<string, string>)[key] === 'call-only-members') {
      for (const { name, fn, own } of functionMembers(value)) {
        // A class's methods are shared by all its instances, so only the default object itself
        // carries the default's; a merged plain object holds own copies of the default's members.
        const fromDefaults =
          value === defaultValue ||
          (own && defaultValue != null && fn === Object.getOwnPropertyDescriptor(defaultValue, name)?.value);
        if (fromDefaults === (pick === 'defaults')) found.push(`${key}.${name}`);
      }
    } else if ((value === defaultValue) === (pick === 'defaults')) {
      found.push(key);
    }
  }
  return found;
}

/**
 * An object's function members, its class's methods included, and whether each is the object's
 * own. Read from property descriptors, so no getter runs.
 */
function functionMembers(value: object): { name: string; fn: unknown; own: boolean }[] {
  const seen = new Set<string>();
  const members: { name: string; fn: unknown; own: boolean }[] = [];
  for (let level = value; level && level !== Object.prototype && level !== Function.prototype;) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === 'constructor' || seen.has(name)) continue;
      seen.add(name);
      const fn = Object.getOwnPropertyDescriptor(level, name)?.value;
      if (typeof fn === 'function') members.push({ name, fn, own: level === value });
    }
    level = Object.getPrototypeOf(level);
  }
  return members;
}

function explain(label: string, source: string): string {
  const key = label.split('.')[0]!;
  if (label in REPORTING) {
    const runHook = REPORTING[label];
    return (
      `${label} ${source} runs only in the process that started the run. On durable engines the run continues ` +
      `if that process stops, and ${label} stops being called.` +
      (runHook ? ` Use ${runHook} on the Agent or Mastra for callbacks that must run for the whole run.` : '')
    );
  }
  const where = DECIDING.has(key) ? "in the Agent's defaultOptions" : 'on the Agent';
  return (
    `${label} ${source} exists only in the process that started the run. Steps that run on another process ` +
    `${fallbackFor(key)}. Set it ${where}, reading per-call values from requestContext, to apply it on every process.`
  );
}

/**
 * The `callScopedOptions` policy for an agent: its own `durable` setting, else the Mastra
 * instance's `durable` defaults, else `'warn'`.
 */
export function resolveCallScopedOptionsPolicy(
  agent: { durable?: AgentDurableOption },
  mastra?: { __getExecutionEngineDefaults?: () => ExecutionEngineDefaults | undefined },
): CallScopedOptionsPolicy {
  const own = agent.durable;
  return (
    (typeof own === 'object' ? own.callScopedOptions : undefined) ??
    mastra?.__getExecutionEngineDefaults?.()?.callScopedOptions ??
    'warn'
  );
}

/**
 * Checks a durable call for functions and instances that exist only in the process that started
 * the run, and warns (once per agent and option) or throws according to `policy`.
 *
 * Reporting callbacks the Agent's `defaultOptions` set are flagged too: the stream of the process
 * that started the run calls them, like the call's own.
 *
 * @returns the call-only options the call itself set, for the run's input to record. Steps on
 * other processes never substitute the Agent's own value for these.
 * @throws MastraError when `policy` is `'throw'` and the call has any.
 */
export function checkCallScopedOptions(check: {
  /** The agent instance; warnings are logged once per instance. */
  agent: object;
  agentId: string;
  /** The run's options, the Agent's defaults merged under the call's own. */
  options: Record<string, unknown> | undefined;
  /** The Agent's defaults `options` were resolved from. */
  defaults: Record<string, unknown> | undefined;
  policy: CallScopedOptionsPolicy;
  /** The method the options were passed to, e.g. `stream`. */
  method: string;
  logger?: Pick<IMastraLogger, 'warn'>;
}): string[] {
  const fromCall = callOnlyOptions(check.options, check.defaults, 'call');
  if (check.policy === 'off') return fromCall;

  const flagged = [
    ...fromCall
      // An empty processor list replaces the Agent's own with none, which every process can do.
      .filter(label => !(Array.isArray(check.options?.[label]) && (check.options[label] as unknown[]).length === 0))
      .map(label => ({ label, source: `passed to ${check.method}()` })),
    ...callOnlyOptions(check.options, check.defaults, 'defaults')
      .filter(label => label in REPORTING)
      .map(label => ({ label, source: 'in defaultOptions' })),
  ];
  if (flagged.length === 0) return fromCall;

  if (check.policy === 'throw') {
    throw new MastraError({
      id: 'AGENT_CALL_SCOPED_OPTIONS',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text:
        `Agent "${check.agentId}": ${flagged.map(({ label }) => label).join(', ')} exist only in the process that ` +
        `started the run, and durable.callScopedOptions is 'throw'. Move them to the Agent (runHooks or ` +
        `defaultOptions), or set durable.callScopedOptions to 'warn'.`,
      details: { agentId: check.agentId, options: flagged.map(({ label }) => label).join(', ') },
    });
  }

  let seen = warned.get(check.agent);
  if (!seen) warned.set(check.agent, (seen = new Set()));
  for (const { label, source } of flagged) {
    if (seen.has(label)) continue;
    seen.add(label);
    check.logger?.warn(`Agent "${check.agentId}": ${explain(label, source)}`);
  }
  return fromCall;
}
