import { withDefaultToolCallConcurrencyLimit } from '../loop/workflows/agentic-execution/tool-call-concurrency';
import { deepMerge } from '../utils';
import type { AgentExecutionOptionsBase } from './agent.types';
import { mergeSuggestNextPrompt } from './prompt-suggestion/types';

type RunOptions = Pick<AgentExecutionOptionsBase<unknown>, 'suggestNextPrompt' | 'toolCallConcurrency'>;

/** A run's options over the agent's `defaultOptions`: a deep merge, except where an option merges its own way. */
export function mergeRunOptions(
  defaultOptions: RunOptions | undefined,
  options: RunOptions | undefined,
): Record<string, unknown> {
  const merged = deepMerge<Record<string, unknown>>(
    { ...withDefaultToolCallConcurrencyLimit(defaultOptions ?? {}, options) },
    { ...options },
  );
  if ('suggestNextPrompt' in merged) {
    merged.suggestNextPrompt = mergeSuggestNextPrompt(options?.suggestNextPrompt, defaultOptions?.suggestNextPrompt);
  }
  return merged;
}
