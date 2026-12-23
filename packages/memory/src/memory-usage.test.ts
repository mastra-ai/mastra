import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, it, expect, vi } from 'vitest';
import { Memory } from './index';

// The fake embedder reports a different count for each spec version.
const TOKEN_COUNTS: Record<string, number> = { v1: 33, v2: 55, v3: 42 };

// Helper to create a Memory instance with specific embedder version
function createMemoryWithEmbedder(specVersion: 'v1' | 'v2' | 'v3') {
  const tokens = TOKEN_COUNTS[specVersion]!;
  return new Memory({
    storage: new InMemoryStore(),
    vector: {
      upsert: vi.fn().mockResolvedValue('id'),
      createIndex: vi.fn().mockResolvedValue({ indexName: 'test-index' }),
      query: vi.fn().mockResolvedValue([]),
      describeIndex: vi.fn(),
    } as any,
    embedder: {
      specificationVersion: specVersion,
      provider: 'test',
      modelId: 'test-model',
      doEmbed: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2]], usage: { tokens }, warnings: [] }),
    } as any,
    options: {
      semanticRecall: true,
    },
  });
}

const testMessages: MastraDBMessage[] = [
  {
    id: 'msg-1',
    threadId: 'thread-1',
    role: 'user',
    content: { format: 2, parts: [{ type: 'text', text: 'Hello usage' }] },
    createdAt: new Date(),
  },
];

describe('Memory Token Usage', () => {
  describe('saveMessages usage tracking', () => {
    it.each([
      ['should track usage with v3 spec embedder (ai-v6)', 'v3', 42],
      ['should track usage with v2 spec embedder (ai-sdk-v5)', 'v2', 55],
      ['should track usage with v1 spec embedder (ai-sdk-v4)', 'v1', 33],
    ] as const)('%s', async (_title, input, expected) => {
      const memory = createMemoryWithEmbedder(input);
      const result = await memory.saveMessages({
        messages: testMessages,
        memoryConfig: { semanticRecall: true },
      });

      expect(result.usage).toBeDefined();
      expect(result.usage?.tokens).toBe(expected);
    });
  });

  describe('recall usage tracking', () => {
    it.each([
      ['should track usage from recall with v3 spec', 'v3', 42],
      ['should track usage from recall with v2 spec', 'v2', 55],
      ['should track usage from recall with v1 spec', 'v1', 33],
    ] as const)('%s', async (_title, input, expected) => {
      const memory = createMemoryWithEmbedder(input);
      const result = await memory.recall({
        threadId: 'thread-1',
        vectorSearchString: 'search query',
        threadConfig: {
          semanticRecall: {
            scope: 'thread',
            topK: 10,
            messageRange: 2,
          },
        },
      });

      expect(result.usage).toBeDefined();
      expect(result.usage?.tokens).toBe(expected);
    });
  });

  describe('edge cases', () => {
    it('should return undefined usage when semanticRecall is disabled', async () => {
      const memory = createMemoryWithEmbedder('v3');
      const result = await memory.saveMessages({
        messages: testMessages,
        memoryConfig: { semanticRecall: false },
      });

      expect(result.usage).toBeUndefined();
    });
  });
});
