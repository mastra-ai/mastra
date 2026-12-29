import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import { normalizeToolPayloadTransformPolicy } from '../../../tools/payload-transform';
import { getRunRegistryEntry, getStepSegment } from '../run-registry';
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
  if (name === 'onTitleGenerated') return values?.memory?.onTitleGenerated;
  // The deprecated `toolPayloadProjection` still sets the transform, as on the process that starts the run.
  if (name === 'transform') return values?.transform ?? values?.toolPayloadProjection;
  return values?.[name];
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

/**
 * Where a resumed run's options came from, for a failure the resuming process reports. An option stays
 * the defaults' only when the resume took it from them too: `callerReportCallbacks` has the resume's
 * reader fire every other callback.
 * @param sources Where the run's options came from
 * @param callSources Where the resume's options came from
 */
export function resumedRunSources(sources: RunOptionSources | undefined, callSources: RunOptionSources | undefined) {
  if (!sources) return undefined;
  const resumed: RunOptionSources = {};
  for (const name of RUN_DEFAULT_OPTIONS) {
    const source = sources[name];
    if (source) resumed[name] = source === 'defaults' && callSources?.[name] === 'defaults' ? 'defaults' : 'call';
  }
  return resumed;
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

/**
 * Has the resumed run fire the report callbacks the resume took from the Agent's `defaultOptions`. The
 * registry entry holds those resolved for the caller that started the run, and a failure before the
 * resumed run's first step reports through it.
 * @param sources Where the run's options came from
 * @param resumeSources Where the resume's options came from
 * @param resumeDefaults The Agent's `defaultOptions` the resume resolved
 */
export function adoptResumeReportCallbacks(
  entry: RunRegistryEntry,
  sources: RunOptionSources | undefined,
  resumeSources: RunOptionSources | undefined,
  resumeDefaults: Partial<Record<ReportCallback, unknown>> | undefined,
) {
  entry.optionSources = resumedRunSources(sources, resumeSources);
  Object.assign(entry, defaultReportCallbacks(resumeDefaults, entry.optionSources));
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
 * Whether the options this process restored from the Agent's `defaultOptions` were resolved for another
 * segment's caller, for example before the run was resumed with another request context.
 */
export function heldForAnotherSegment(
  entry: RunRegistryEntry | undefined,
  runId: string,
  stepContext: RequestContext | undefined,
): boolean {
  const stepSegment = getStepSegment(runId, stepContext);
  return entry?.defaultsSegment !== undefined && stepSegment !== undefined && entry.defaultsSegment !== stepSegment;
}

/**
 * The run's decision callbacks, tool payload transform, MCP context, title callback and the defaults'
 * report callbacks in this process. Those the run took from the Agent's `defaultOptions` are resolved
 * again when this process did not prepare the run or holds them for another segment's caller, and kept
 * on its registry entry so later steps of the segment here reuse them. One the call passed stays unset:
 * no other process has it.
 */
export async function restoreRunDefaults({
  mastra,
  runId,
  agentId,
  agentVersionId,
  options,
  requestContext,
  stepContext,
  logger,
  entry = getRunRegistryEntry(runId, mastra),
}: {
  mastra?: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  /** The run's serialized options. Without their sources nothing is restored. */
  options: RunOptions | undefined;
  /** The run's request context, built only when the defaults need resolving. */
  requestContext: () => RequestContext;
  /** The step's own request context, which names the segment it runs in. */
  stepContext: RequestContext | undefined;
  logger?: IMastraLogger;
  /** The run's registry entry, when the caller read it before the registry dropped it. */
  entry?: RunRegistryEntry;
}): Promise<RunDefaults> {
  const sources = runSources(options);
  const stale = heldForAnotherSegment(entry, runId, stepContext);
  const missing = (Object.keys(RUN_DEFAULT_SLOTS) as RestoredOption[]).filter(
    name => sources?.[name] === 'defaults' && (stale || entry?.[RUN_DEFAULT_SLOTS[name]] === undefined),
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
    // Not with those another segment's caller resolved.
    if (stale) for (const name of missing) delete entry![RUN_DEFAULT_SLOTS[name]];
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

  const current = getRunRegistryEntry(runId, mastra);
  if (!current) return restored as RunDefaults;
  const slots = current as unknown as Record<string, unknown>;
  for (const name of missing) {
    const slot = RUN_DEFAULT_SLOTS[name];
    // Another step of the segment in this process may have stored them meanwhile.
    if (stale) slots[slot] = restored[slot];
    else slots[slot] ??= restored[slot];
  }
  current.defaultsSegment = getStepSegment(runId, stepContext) ?? current.defaultsSegment;
  return held(current);
}
