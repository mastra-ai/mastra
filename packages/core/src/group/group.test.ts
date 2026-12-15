import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage/mock';

it('restores a group without mixing its conversations or exposing it to another resource', async () => {
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: 'ok' },
          { type: 'text-end', id: 'x' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    }),
  });
  const mastra = new Mastra({ agents: { writer }, storage: new InMemoryStore({ id: 'groups' }) });
  const scope = { resourceId: 'one' };
  const group = await mastra.groups.create({
    ...scope,
    name: 'Marketing',
    participants: { writer: { id: writer.id } },
  });
  const launch = await group.createConversation({ title: 'Launch' });
  await launch.post({ sender: 'You', content: 'Private draft', wait: true });
  const restored = await mastra.groups.get(group.id, scope);
  const brand = await restored.createConversation({ title: 'Brand' });
  expect(brand.handles).toEqual(['writer']);
  expect((await restored.getConversation(brand.id)).messages).toEqual([]);
  expect((await restored.getConversation(launch.id)).messages[0]?.content).toBe('Private draft');
  expect(await restored.listConversations()).toHaveLength(2);
  const other = await mastra.groups.create({ ...scope, name: 'Other', participants: { writer: { id: writer.id } } });
  expect(await other.listConversations()).toEqual([]);
  await expect(other.getConversation(launch.id)).rejects.toThrow('Conversation not found');
  await expect(mastra.groups.get(group.id, { resourceId: 'two' })).rejects.toThrow('Group not found');
});
