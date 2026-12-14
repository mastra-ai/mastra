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
  expect((await restored.getConversation(brand.id)).messages).toEqual([]);
  expect((await restored.getConversation(launch.id)).messages[0]?.content).toBe('Private draft');
  expect(await restored.listConversations()).toHaveLength(2);
  const other = await mastra.groups.create({ ...scope, name: 'Other', participants: { writer: { id: writer.id } } });
  expect(await other.listConversations()).toEqual([]);
  await expect(other.getConversation(launch.id)).rejects.toThrow('Conversation not found');
  await expect(mastra.groups.get(group.id, { resourceId: 'two' })).rejects.toThrow('Group not found');
});
