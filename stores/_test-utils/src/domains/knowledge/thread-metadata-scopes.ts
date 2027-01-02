import { Agent } from '@mastra/core/agent';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MockMemory } from '@mastra/core/memory';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A model that reads Knowledge once, then answers. */
function readThenAnswer() {
  let step = 0;
  return {
    specificationVersion: 'v2' as const,
    provider: 'test',
    modelId: 'read-then-answer',
    supportedUrls: {},
    doGenerate: async () => {
      const read = step++ === 0;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: read ? ('tool-calls' as const) : ('stop' as const),
        usage,
        content: read
          ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'knowledge_read', input: '{}' }]
          : [{ type: 'text' as const, text: 'Done.' }],
        warnings: [],
      };
    },
  };
}

/**
 * Scopes a host stores on a thread (`mastra__knowledgeScopes`) through a real adapter are held by the
 * thread's next run. Anything the Knowledge does not declare, and every identity scope, is dropped.
 */
export function createKnowledgeThreadMetadataScopeTests(
  createStorage: () => Promise<MastraCompositeStore> | MastraCompositeStore,
): void {
  describe('Knowledge scopes stored on thread metadata', () => {
    let storage: MastraCompositeStore;

    beforeEach(async () => {
      storage = await createStorage();
      await storage.init();
    });

    const heldAfterSaving = async (metadata: Record<string, unknown> | undefined) => {
      const memory = new MockMemory({ storage });
      const threadId = `thread-${Math.random().toString(36).slice(2)}`;
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId: 'slack:U123',
          title: 'scopes',
          createdAt: new Date(),
          updatedAt: new Date(),
          ...(metadata ? { metadata } : {}),
        },
      });
      const knowledge = new Knowledge({
        storage,
        tools: true,
        scopes: { ...knowledgeMemoryScopes(), 'kb:$kbId': {}, 'org:$orgId': { access: [] } },
      });
      const agent = new Agent({
        id: 'a1b2',
        name: 'a1b2',
        instructions: 'x',
        model: readThenAnswer() as never,
        knowledge,
        memory,
        scopes: ['org:org_2x9'],
      });
      const result = await agent.generate('who am I', {
        maxSteps: 2,
        memory: { resource: 'slack:U123', thread: threadId },
      });
      const read = result.steps.flatMap(step => step.content).find((part: any) => part.type === 'tool-result') as any;
      const output = read.output?.value ?? read.output;
      return (output.scopes as Array<{ address: string }>).map(scope => scope.address).sort();
    };

    it('holds a declared scope the host saved on the thread', async () => {
      expect(await heldAfterSaving({ mastra__knowledgeScopes: ['kb:docs'] })).toContain('kb:docs');
    });

    it('holds nothing extra when the thread has no such metadata', async () => {
      expect(await heldAfterSaving(undefined)).not.toContain('kb:docs');
    });

    it('drops undeclared, malformed and identity scopes without failing the run', async () => {
      const held = await heldAfterSaving({
        mastra__knowledgeScopes: [
          'nope:x',
          'org:other',
          'resource:slack%3AU999',
          'thread:t9',
          'agent:evil',
          'kb:docs',
          7,
        ],
      });
      expect(held).toContain('kb:docs');
      for (const dropped of ['nope:x', 'org:other', 'resource:slack%3AU999', 'thread:t9', 'agent:evil']) {
        expect(held).not.toContain(dropped);
      }
    });
  });
}
