import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import { normalizeToolPayloadTransformPolicy } from '../../../tools/payload-transform';
import { getRunRegistryEntry } from '../run-registry';
import type { RunRegistryEntry, SerializableDurableOptions } from '../types';
import { resolveRunAgent } from './resolve-runtime';

/** The callbacks that report on a run. The process running a step fires those the run took from `defaultOptions`. */
export const REPORT_CALLBACKS = ['onStepFinish', 'onFinish', 'onError', 'onAbort'] as const;

export type ReportCallback = (typeof REPORT_CALLBACKS)[number];

/**
 * Run options that can't be serialized. A run takes each either from the Agent's `defaultOptions`, which
 * any process can resolve again, or from the call, whose value only the process that started the run has.
 */
export const RUN_DEFAULT_OPTIONS = [
  'stopWhen',
  'prepareStep',
  'requireToolApproval',
  'onIterationComplete',
  'inputProcessors',
  'outputProcessors',
  'errorProcessors',
  'transform',
  'mcp',
  'onTitleGenerated',
  ...REPORT_CALLBACKS,
] as const;

export type RunDefaultOption = (typeof RUN_DEFAULT_OPTIONS)[number];

export type RunOptionSources = Partial<Record<RunDefaultOption, 'defaults' | 'call'>>;

function optionValue(options: object | undefined, name: RunDefaultOption): unknown {
  const values = options as Record<string, any> | undefined;
  return name === 'onTitleGenerated' ? values?.memory?.onTitleGenerated : values?.[name];
}

function transformCallback(policy: unknown) {
  return normalizeToolPayloadTransformPolicy(policy as Parameters<typeof normalizeToolPayloadTransformPolicy>[0])
    ?.transformToolPayload;
}

function fromDefaults(name: RunDefaultOption, value: unknown, defaults: object | undefined) {
  if (name !== 'transform') return value === optionValue(defaults, name);
  // A call that sets only `transform.targets` merges into a new object that keeps the defaults' callback.
  const callback = transformCallback(value);
  return callback !== undefined && callback === transformCallback(optionValue(defaults, name));
}

/**
 * Where each of the run's options came from. Merging the call's options over `defaults` keeps the
 * defaults' functions, arrays and untouched objects by reference, so a value taken from `defaults` is
 * that same value. A `transform` counts as the defaults' when it keeps their callback.
 * @param options The run's options, merged over `defaults`
 * @param defaults The Agent's `defaultOptions` that the merge used
 */
export function runOptionSources(options: object | undefined, defaults: object | undefined) {
  let sources: RunOptionSources | undefined;
  for (const name of RUN_DEFAULT_OPTIONS) {
    const value = optionValue(options, name);
    if (value !== undefined) (sources ??= {})[name] = fromDefaults(name, value, defaults) ? 'defaults' : 'call';
  }
  return sources;
}

/** The serialized run options that say where the run's options came from. */
export type RunOptions = Pick<
  SerializableDurableOptions,
  'optionSources' | 'transform' | 'emptyErrorProcessorOverride'
>;

/**
 * Where the run's options came from. A run prepared before these were recorded carries only a flag for a
 * call's empty `errorProcessors`, so that is the one option it took from the call.
 */
export function runSources(options: RunOptions | undefined): RunOptionSources | undefined {
  if (options?.optionSources || !options?.emptyErrorProcessorOverride) return options?.optionSources;
  return { errorProcessors: 'call' };
}

/**
 * The report callbacks of `options` that the caller's stream fires. Those the run took from the Agent's
 * `defaultOptions` are fired by the process running the step instead.
 * @param sources Where the run's options came from
 * @param callSources Where this call's options came from, when it is not the call that started the run
 *   (a resume). A callback this call passed fires here, even when the run fires the defaults' one.
 */
export function callerReportCallbacks<T extends object>(
  options: T | undefined,
  sources: RunOptionSources | undefined,
  callSources: RunOptionSources | undefined = sources,
): Pick<T, Extract<ReportCallback, keyof T>> {
  const callbacks: Record<string, unknown> = {};
  for (const name of REPORT_CALLBACKS) {
    const firedByRun = sources?.[name] === 'defaults' && callSources?.[name] === 'defaults';
    if (!firedByRun) callbacks[name] = (options as Record<string, unknown> | undefined)?.[name];
  }
  return callbacks as Pick<T, Extract<ReportCallback, keyof T>>;
}

/** The registry slots holding the report callbacks the run took from the Agent's `defaultOptions`. */
export function defaultReportCallbacks(
  options: Partial<Record<ReportCallback, unknown>> | undefined,
  sources: RunOptionSources | undefined,
): Pick<RunRegistryEntry, (typeof RUN_DEFAULT_SLOTS)[ReportCallback]> {
  const slots: Record<string, unknown> = {};
  for (const name of REPORT_CALLBACKS) {
    if (sources?.[name] === 'defaults') slots[RUN_DEFAULT_SLOTS[name]] = options?.[name];
  }
  return slots;
}

/** The registry slot holding each option `restoreRunDefaults` restores. */
export const RUN_DEFAULT_SLOTS = {
  stopWhen: 'stopWhen',
  prepareStep: 'prepareStep',
  requireToolApproval: 'requireToolApproval',
  onIterationComplete: 'onIterationComplete',
  transform: 'toolPayloadTransform',
  mcp: 'mcp',
  onTitleGenerated: 'onTitleGenerated',
  onStepFinish: 'defaultOnStepFinish',
  onFinish: 'defaultOnFinish',
  onError: 'defaultOnError',
  onAbort: 'defaultOnAbort',
} as const satisfies Partial<Record<RunDefaultOption, keyof RunRegistryEntry>>;

type RestoredOption = keyof typeof RUN_DEFAULT_SLOTS;

export type RunDefaults = Partial<Pick<RunRegistryEntry, (typeof RUN_DEFAULT_SLOTS)[RestoredOption]>>;

function held(entry: RunRegistryEntry | undefined): RunDefaults {
  const values: Record<string, unknown> = {};
  for (const slot of Object.values(RUN_DEFAULT_SLOTS)) values[slot] = entry?.[slot];
  return values as RunDefaults;
}

/**
 * The run's decision callbacks, tool payload transform, MCP context, title callback and the defaults'
 * report callbacks in this process. Those the run took from the Agent's `defaultOptions` are resolved
 * again when this process did not prepare the run, and kept on its registry entry so later steps here
 * reuse them. One the call passed stays unset: no other process has it.
 */
export async function restoreRunDefaults({
  mastra,
  runId,
  agentId,
  agentVersionId,
  options,
  requestContext,
  logger,
}: {
  mastra?: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  /** The run's serialized options. Without their sources nothing is restored. */
  options?: RunOptions;
  /** The run's request context, built only when the defaults need resolving. */
  requestContext: () => RequestContext;
  logger?: IMastraLogger;
}): Promise<RunDefaults> {
  const entry = getRunRegistryEntry(runId, mastra);
  const sources = runSources(options);
  const missing = (Object.keys(RUN_DEFAULT_SLOTS) as RestoredOption[]).filter(
    name => sources?.[name] === 'defaults' && entry?.[RUN_DEFAULT_SLOTS[name]] === undefined,
  );
  if (!mastra || missing.length === 0) return held(entry);

  let defaults: object;
  try {
    const agent = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    defaults = (await agent.getDefaultOptions({ requestContext: requestContext() })) ?? {};
  } catch (error) {
    logger?.warn?.(
      `[DurableAgent:${agentId}] Run ${runId} could not resolve the Agent's defaultOptions in this process, so it continues without: ${missing.join(', ')}`,
      { error },
    );
    return held(entry);
  }

  const restored: Record<string, unknown> = {};
  const lost: RestoredOption[] = [];
  for (const name of missing) {
    const value = optionValue(defaults, name);
    if (value === undefined) lost.push(name);
    else if (name !== 'transform') restored[RUN_DEFAULT_SLOTS[name]] = value;
    else {
      const policy = normalizeToolPayloadTransformPolicy(
        value as Parameters<typeof normalizeToolPayloadTransformPolicy>[0],
      );
      // The run's targets, which the call may have set in place of the defaults' own.
      restored[RUN_DEFAULT_SLOTS[name]] = policy && {
        ...policy,
        targets: options?.transform?.targets ?? policy.targets,
      };
    }
  }
  if (lost.length) {
    logger?.warn?.(
      `[DurableAgent:${agentId}] Run ${runId} took ${lost.join(', ')} from the Agent's defaultOptions, which don't provide them in this process, so it continues without them`,
    );
  }

  // Another step of the run in this process may have stored them meanwhile.
  const current = getRunRegistryEntry(runId, mastra);
  if (!current) return restored as RunDefaults;
  for (const [slot, value] of Object.entries(restored)) (current as unknown as Record<string, unknown>)[slot] ??= value;
  return held(current);
}
