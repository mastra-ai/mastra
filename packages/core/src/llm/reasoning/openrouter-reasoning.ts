import type { JSONValue } from '../../stream/types';
import type { ActiveThinkingLevel } from './thinking';

/** OpenRouter's `reasoning` for a level. Its effort, also read by the Mastra gateway, tops out at `xhigh`. */
export function openRouterReasoning(effort: ActiveThinkingLevel): Record<string, JSONValue> {
  return { reasoning: { effort: effort === 'max' ? 'xhigh' : effort } };
}
