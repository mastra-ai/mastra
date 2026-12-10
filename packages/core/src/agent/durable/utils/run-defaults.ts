import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import { normalizeToolPayloadTransformPolicy } from '../../../tools/payload-transform';
import { getRunRegistryEntry, getStepSegment } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { resolveRunAgent } from './resolve-runtime';

/**
 * Run options that change how a run executes but can't be serialized. A run takes each either from the
 * Agent's `defaultOptions`, which any process can resolve again, or from the call, whose value only the
 * process that started the run has.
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

/**
 * Where each of the run's options came from. Merging the call's options over `defaults` keeps the
 * defaults' functions, arrays and untouched objects by reference, so a value taken from `defaults` is
 * that same value.
 * @param options The run's options, merged over `defaults`
 * @param defaults The Agent's `defaultOptions` that the merge used
 */
export function runOptionSources(options: object | undefined, defaults: object | undefined) {
  let sources: RunOptionSources | undefined;
  for (const name of RUN_DEFAULT_OPTIONS) {
    const value = optionValue(options, name);
    if (value !== undefined) (sources ??= {})[name] = value === optionValue(defaults, name) ? 'defaults' : 'call';
  }
  return sources;
}

/** Whether the run takes any of its options from the Agent's `defaultOptions`. */
export function usesRunDefaults(sources: RunOptionSources | undefined) {
  return Object.values(sources ?? {}).includes('defaults');
}

/** The registry slot holding each option `restoreRunDefaults` restores. */
const SLOTS = {
  stopWhen: 'stopWhen',
  prepareStep: 'prepareStep',
  requireToolApproval: 'requireToolApproval',
  onIterationComplete: 'onIterationComplete',
  transform: 'toolPayloadTransform',
  mcp: 'mcp',
  onTitleGenerated: 'onTitleGenerated',
} as const satisfies Partial<Record<RunDefaultOption, keyof RunRegistryEntry>>;

type RestoredOption = keyof typeof SLOTS;

export type RunDefaults = Partial<Pick<RunRegistryEntry, (typeof SLOTS)[RestoredOption]>>;

function held(entry: RunRegistryEntry | undefined): RunDefaults {
  const values: Record<string, unknown> = {};
  for (const slot of Object.values(SLOTS)) values[slot] = entry?.[slot];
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
 * The run's decision callbacks, tool payload transform, MCP context and title callback in this process.
 * Those the run took from the Agent's `defaultOptions` are resolved again when this process did not
 * prepare the run or holds them for another segment's caller, and kept on its registry entry so later
 * steps of the segment here reuse them. One the call passed stays unset: no other process has it.
 */
export async function restoreRunDefaults({
  mastra,
  runId,
  agentId,
  agentVersionId,
  sources,
  requestContext,
  stepContext,
  logger,
}: {
  mastra?: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  sources: RunOptionSources | undefined;
  /** The run's request context, built only when the defaults need resolving. */
  requestContext: () => RequestContext;
  /** The step's own request context, which names the segment it runs in. */
  stepContext: RequestContext | undefined;
  logger?: IMastraLogger;
}): Promise<RunDefaults> {
  const entry = getRunRegistryEntry(runId, mastra);
  const stale = heldForAnotherSegment(entry, runId, stepContext);
  const missing = (Object.keys(SLOTS) as RestoredOption[]).filter(
    name => sources?.[name] === 'defaults' && (stale || entry?.[SLOTS[name]] === undefined),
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
    if (stale) for (const name of missing) delete entry![SLOTS[name]];
    return held(entry);
  }

  const restored: Record<string, unknown> = {};
  const lost: RestoredOption[] = [];
  for (const name of missing) {
    const value = optionValue(defaults, name);
    if (value === undefined) lost.push(name);
    else restored[SLOTS[name]] = name === 'transform' ? normalizeToolPayloadTransformPolicy(value as any) : value;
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
    const slot = SLOTS[name];
    // Another step of the segment in this process may have stored them meanwhile.
    if (stale) slots[slot] = restored[slot];
    else slots[slot] ??= restored[slot];
  }
  current.defaultsSegment = getStepSegment(runId, stepContext) ?? current.defaultsSegment;
  return held(current);
}
