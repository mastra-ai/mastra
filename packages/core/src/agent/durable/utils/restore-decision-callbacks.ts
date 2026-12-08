import type { Mastra } from '../../../mastra';
import type { RequestContext } from '../../../request-context';
import { isDurableAgentLike } from '../../types';
import type { DECISION_CALLBACKS } from '../call-scoped-options';
import { fallbackFor } from '../call-scoped-options';
import { getRunRegistryEntry } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { resolveRunAgent } from './resolve-runtime';

export type DecisionCallbacks = Pick<RunRegistryEntry, (typeof DECISION_CALLBACKS)[number]>;

function pick(source: Partial<DecisionCallbacks> | undefined): DecisionCallbacks {
  return {
    stopWhen: source?.stopWhen,
    prepareStep: source?.prepareStep,
    requireToolApproval: source?.requireToolApproval,
    onIterationComplete: source?.onIterationComplete,
  };
}

async function restoreFromDefaults(options: {
  mastra: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  names: string[];
  requestContext: () => RequestContext;
  logger?: { warn?: (...args: any[]) => void };
}): Promise<Partial<DecisionCallbacks> | undefined> {
  const { mastra, runId, agentId, agentVersionId, names, requestContext, logger } = options;
  const unavailable = (missing: string[], reason: string) =>
    logger?.warn?.(
      `[DurableAgent:${agentId}] Run ${runId} started with ${missing.join(', ')} from the Agent's defaultOptions, ` +
        `but ${reason}. Steps here ${missing.map(name => `${fallbackFor(name)} for ${name}`).join('; ')}.`,
    );
  try {
    const resolved = await resolveRunAgent(mastra, agentId, runId, agentVersionId);
    const agent = isDurableAgentLike(resolved) && resolved.agent !== resolved ? resolved.agent : resolved;
    const defaults = ((await agent.getDefaultOptions({ requestContext: requestContext() })) ?? {}) as Record<
      string,
      unknown
    >;
    const restored: Partial<Record<string, unknown>> = {};
    for (const name of names) {
      const value = defaults[name];
      if (typeof value === 'function' || (typeof value === 'object' && value !== null)) restored[name] = value;
    }
    const missing = names.filter(name => !(name in restored));
    if (missing.length) unavailable(missing, 'they no longer provide them in this process');
    return restored as Partial<DecisionCallbacks>;
  } catch (error) {
    unavailable(names, `they could not be resolved in this process (${error})`);
    return undefined;
  }
}

/**
 * The run's decision callbacks (`stopWhen`, `prepareStep`, `requireToolApproval`,
 * `onIterationComplete`) in this process. Preparation parks them on the run's registry entry. A
 * process that did not prepare the run resolves the Agent's `defaultOptions` again, with the run's
 * request context, and takes the callbacks the run took from them; the result is cached on the
 * entry. Callbacks passed to the call that started the run exist only in that process and stay
 * unset here.
 */
export async function resolveRunDecisionCallbacks(options: {
  mastra?: Mastra;
  runId: string;
  agentId: string;
  agentVersionId?: string;
  /** The workflow input's `callbacksFromDefaults`. */
  fromDefaults?: string[];
  /** The run's request context; called only when the callbacks are restored. */
  requestContext: () => RequestContext;
  logger?: { warn?: (...args: any[]) => void };
}): Promise<DecisionCallbacks> {
  const { mastra, runId, fromDefaults } = options;
  // Preparation always sets the key; without it this process never saw the run's callbacks.
  const entry = getRunRegistryEntry(runId, mastra);
  if (entry && 'stopWhen' in entry) return pick(entry);

  const restored = pick(
    mastra && fromDefaults?.length ? await restoreFromDefaults({ ...options, mastra, names: fromDefaults }) : undefined,
  );
  // A sibling step may have filled the entry meanwhile.
  const current = getRunRegistryEntry(runId, mastra);
  if (!current) return restored;
  if (!('stopWhen' in current)) Object.assign(current, restored);
  return pick(current);
}
