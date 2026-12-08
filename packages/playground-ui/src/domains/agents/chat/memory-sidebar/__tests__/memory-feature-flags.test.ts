import type { GetMemoryConfigResponse } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';
import { getMemoryFeatureFlags } from '../memory-feature-flags';

const allFeaturesOn: GetMemoryConfigResponse['config'] = {
  lastMessages: 20,
  semanticRecall: { topK: 3 },
  workingMemory: { enabled: true },
  observationalMemory: { enabled: true },
};

describe('getMemoryFeatureFlags', () => {
  it('turns every feature off while the configuration is unknown', () => {
    expect(getMemoryFeatureFlags(undefined)).toEqual({
      recentMessages: {
        enabled: false,
        maxMessages: undefined,
        description: 'Recent message history is not included in context.',
      },
      semanticRecallOn: false,
      workingMemoryOn: false,
      observationalOn: false,
    });
  });

  it('turns every feature off when the agent reports no configuration', () => {
    expect(getMemoryFeatureFlags(null)).toMatchObject({
      semanticRecallOn: false,
      workingMemoryOn: false,
      observationalOn: false,
    });
  });

  it('reads each feature from the configuration', () => {
    expect(getMemoryFeatureFlags(allFeaturesOn)).toEqual({
      recentMessages: { enabled: true, maxMessages: 20, description: 'Includes the last 20 messages in context.' },
      semanticRecallOn: true,
      workingMemoryOn: true,
      observationalOn: true,
    });
  });

  it('keeps working memory off when its block is present but disabled', () => {
    expect(getMemoryFeatureFlags({ workingMemory: { enabled: false } }).workingMemoryOn).toBe(false);
  });
});
