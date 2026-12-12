import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { Agent } from '../../agent';
import { InMemoryStore } from '../../storage';
import { createCodeMode } from '../../tools/code-mode';
import type { CodeModeTransport } from '../../tools/code-mode';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, knowledgeAgentScopes } from '../index';

function callOnce(toolName: string, input: unknown) {
  let step = 0;
  return new MockLanguageModelV2({
    doGenerate: async () => {
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if (step++ > 0) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop' as const,
          usage,
          content: [{ type: 'text' as const, text: 'Done.' }],
          warnings: [],
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls' as const,
        usage,
        content: [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName, input: JSON.stringify(input) }],
        warnings: [],
      };
    },
  });
}

describe('Knowledge tools called from Code Mode', () => {
  it('act as the calling agent: its own scope, its Memory scopes, and author agent:<id>', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore({ id: 'code-mode-identity' }),
      tools: true,
      scopes: { ...knowledgeMemoryScopes(), ...knowledgeAgentScopes() },
    });

    const nested: Array<{ error?: unknown; result?: any }> = [];
    // Stands in for the sandbox: the guest program calls two Knowledge tools.
    const transport: CodeModeTransport = {
      requiresSandbox: false,
      run: async ({ dispatch }) => {
        for (const [tool, args] of [
          ['knowledge_read', {}],
          [
            'knowledge_page',
            { op: 'write', scope: 'thread:thread-1', name: 'Notes', key: 'notes', body: 'Remember this.' },
          ],
        ] as const) {
          try {
            nested.push({ result: await dispatch(tool, args) });
          } catch (error) {
            nested.push({ error });
          }
        }
        return { success: true, logs: [] };
      },
    };
    const { tool: code } = createCodeMode({ tools: knowledge.createTools() }, transport);

    const agent = new Agent({
      id: 'a1b2',
      name: 'a1b2',
      instructions: 'x',
      model: callOnce('code', { code: 'ignored' }),
      tools: { code },
    });
    await agent.generate('remember', { maxSteps: 2, memory: { resource: 'slack:U123', thread: 'thread-1' } });

    const [read, written] = nested;
    expect(read!.error).toBeUndefined();
    const held = (read!.result.scopes as Array<{ address: string }>).map(scope => scope.address).sort();
    expect(held).toEqual(expect.arrayContaining(['agent:a1b2', 'resource:slack%3AU123', 'thread:thread-1']));

    expect(written!.error).toBeUndefined();
    const store = await knowledge.getStorage();
    const page = await store.getPage({
      id: written!.result.page.id,
      read: await knowledge.readScopeFor(['thread:thread-1']),
    });
    expect(page?.createdBy.author).toBe('agent:a1b2');
  });
});
