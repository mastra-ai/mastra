import { ACCOUNT_SWITCH_PART_TYPE, parseAccountSwitchPart } from '@mastra/core/llm/reasoning';

import { drawsModelFallback } from './modelFallback';
import type { DataMessagePart } from '@/domains/chat/transcript/components/transcript-parts';

/** A call that moved on: to another subscription of its provider, or to the route's next model. */
export function drawsRoutingSwitch(part: DataMessagePart): boolean {
  if (part.type === ACCOUNT_SWITCH_PART_TYPE) return parseAccountSwitchPart(part.data) !== null;
  return drawsModelFallback(part);
}
