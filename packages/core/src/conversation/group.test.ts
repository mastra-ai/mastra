import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage/mock';

it('restores a group without mixing its conversations or exposing it to another resource', async () => {
  const writer = new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: 'openai/gpt-4.1-mini' });
  const mastra = new Mastra({ agents: { writer }, storage: new InMemoryStore({ id: 'groups' }) });
  const scope = { resourceId: 'one' };
  const group = await mastra.groups.create({
    ...scope,
    name: 'Marketing',
    participants: { writer: { id: writer.id } },
  });
  const launch = await group.startConversation({ title: 'Launch' });
  await launch.send({ sender: 'You', content: 'Private draft' });
  const restored = await mastra.groups.get(group.id, scope);
  const brand = await restored.startConversation({ title: 'Brand' });
  expect(brand.members).toEqual(['writer']);
  expect((await mastra.conversations.get(brand.id, scope)).messages).toEqual([]);
  expect((await mastra.conversations.get(launch.id, scope)).messages[0]?.content).toBe('Private draft');
  expect((await mastra.conversations.list(scope)).filter(room => room.groupId === group.id)).toHaveLength(2);
  await expect(mastra.groups.get(group.id, { resourceId: 'two' })).rejects.toThrow('Group not found');
});
