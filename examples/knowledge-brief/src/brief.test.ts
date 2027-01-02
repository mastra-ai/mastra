import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { knowledgeBrief } from './brief';

async function setup(real = true) {
  const knowledge = new Knowledge({
    id: 'brief-test',
    storage: real ? new LibSQLStore({ id: 'brief-store', url: ':memory:' }) : new InMemoryStore(),
    scopes: {
      ...knowledgeMemoryScopes(),
      'agent:$agentId': {},
      'team:$teamId': { access: [{ principal: 'agent:a', role: 'viewer' }] },
      'private:$teamId': {},
    },
    tools: { read: true },
    pinnedContext: false,
  });
  await knowledge.upsertPage({ scope: 'team:x', path: 'guide', name: 'Guide', body: 'orchard public guide' });
  await knowledge.upsertPage({ scope: 'private:y', path: 'secret', name: 'Secret', body: 'PRIVATE_SENTINEL' });
  return knowledge;
}
async function run(knowledge: Knowledge, options: Parameters<typeof knowledgeBrief>[0]) {
  const prompts: string[] = [];
  const agent = new Agent({
    id: 'a',
    name: 'a',
    instructions: 'Answer from your brief.',
    scopes: ['agent:a'],
    knowledge,
    inputProcessors: [knowledgeBrief(options)],
    model: new MockLanguageModelV2({
      doGenerate: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        return {
          finishReason: 'stop',
          content: [{ type: 'text', text: 'Done' }],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        };
      },
    }),
  });
  await agent.generate('orchard', { memory: { thread: 't', resource: 'r' } });
  return prompts.join('\n');
}

describe('Knowledge brief through Agent tools', () => {
  it('preserves pins and reads fresh once per turn, not per step', async () => {
    const storage = new LibSQLStore({ id: 'lifecycle', url: ':memory:' });
    const knowledge = new Knowledge({
      storage,
      scopes: { ...knowledgeMemoryScopes(), 'team:$teamId': { access: [{ principal: 'self', role: 'owner' }] } },
      tools: true,
      pinnedContext: true,
    });
    await knowledge.upsertPage({ scope: 'team:x', path: 'pin', name: 'Pin', body: 'PIN_SENTINEL' });
    await knowledge.upsertPage({ scope: 'team:x', path: 'guide', name: 'Guide', body: 'FIRST_VERSION' });
    const tools = knowledge.createTools({ write: true, principals: ['team:x'] });
    await tools.knowledge_pin!.execute!({ op: 'pin', page: 'team:x#pin', audience: ['team:x'] }, {});
    const prompts: string[] = [];
    let calls = 0;
    const agent = new Agent({
      id: 'lifecycle',
      name: 'lifecycle',
      instructions: 'Read the brief.',
      knowledge,
      memory: new Memory({ storage }),
      scopes: ['team:x'],
      inputProcessors: [knowledgeBrief({ refs: ['team:x#guide'], budgetTokens: 200 })],
      tools: {
        advance: createTool({
          id: 'advance',
          description: 'Advance',
          inputSchema: z.object({}),
          execute: async () => {
            await knowledge.upsertPage({ scope: 'team:x', path: 'guide', name: 'Guide', body: 'SECOND_VERSION' });
            return 'updated';
          },
        }),
      },
      model: new MockLanguageModelV2({
        doGenerate: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return {
            finishReason: calls++ === 0 ? 'tool-calls' : 'stop',
            content:
              calls === 1
                ? [{ type: 'tool-call', toolCallId: 'advance-1', toolName: 'advance', input: '{}' }]
                : [{ type: 'text', text: 'Done' }],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          };
        },
      }),
    });
    await agent.generate('first', { memory: { thread: 'lifecycle-thread', resource: 'r' }, maxSteps: 2 });
    expect(prompts).toHaveLength(2);
    for (const text of prompts) {
      expect(text).toContain('PIN_SENTINEL');
      expect(text.split('Knowledge brief (')).toHaveLength(2);
      expect(text).toContain('FIRST_VERSION');
      expect(text).not.toContain('SECOND_VERSION');
    }
    await agent.generate('next', { memory: { thread: 'lifecycle-thread', resource: 'r' } });
    expect(prompts[2]).toContain('SECOND_VERSION');
    expect(prompts[2]).not.toContain('FIRST_VERSION');
  });
  it.each([true, false])('includes only readable refs (real LibSQL: %s)', async real => {
    const text = await run(await setup(real), { refs: ['team:x#guide', 'private:y#secret'], budgetTokens: 1500 });
    expect(text).toContain('orchard public guide');
    expect(text).not.toContain('PRIVATE_SENTINEL');
    expect(text).not.toContain('private:y#secret');
  });
  it('keeps whole sections in ref order within the budget', async () => {
    const knowledge = await setup();
    for (const key of ['first', 'second', 'third']) {
      await knowledge.upsertPage({
        scope: 'team:x',
        path: key,
        name: key,
        body: `${key}_START ${'orchard apples green '.repeat(200)} ${key}_END`,
      });
    }
    const text = await run(knowledge, { refs: ['team:x#first', 'team:x#second', 'team:x#third'], budgetTokens: 1500 });
    expect(text).toContain('first_START');
    expect(text).toContain('first_END');
    expect(text).not.toContain('second_START');
    expect(text).not.toContain('third_START');
  });
  it('deduplicates a ref that also appears in search results', async () => {
    const text = await run(await setup(), { refs: ['team:x#guide'], search: { limit: 3 }, budgetTokens: 1500 });
    expect(text.split('orchard public guide')).toHaveLength(2);
  });
});
