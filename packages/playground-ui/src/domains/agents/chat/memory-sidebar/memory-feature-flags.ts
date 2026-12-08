import type { GetMemoryConfigResponse } from '@mastra/client-js';
import { getRecentMessagesSettings } from './recent-messages';

export interface MemoryFeatureFlags {
  recentMessages: ReturnType<typeof getRecentMessagesSettings>;
  semanticRecallOn: boolean;
  workingMemoryOn: boolean;
  observationalOn: boolean;
}

/** Reduces an agent's memory configuration to the on/off flags the sidebar renders. */
export function getMemoryFeatureFlags(config: GetMemoryConfigResponse['config'] | undefined): MemoryFeatureFlags {
  return {
    recentMessages: getRecentMessagesSettings(config?.lastMessages, config?.messageHistory),
    semanticRecallOn: Boolean(config?.semanticRecall),
    workingMemoryOn: Boolean(config?.workingMemory?.enabled),
    observationalOn: Boolean(config?.observationalMemory?.enabled),
  };
}
