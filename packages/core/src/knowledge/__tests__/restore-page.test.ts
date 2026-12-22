import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, knowledgeMemoryScopes } from '../index';

it('does not emulate restoration with an upsert on unsupported stores', async () => {
  const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: knowledgeMemoryScopes() });
  const { page } = await knowledge.upsertPage({ scope: 'org:demo', path: 'page', name: 'Page' });
  const deleted = await knowledge.removePage({ id: page.id });
  await expect(
    knowledge.restoreDeletedPage({
      id: page.id,
      expectedVersion: deleted!.version,
      author: 'host',
      check: async () => 'allow',
    }),
  ).rejects.toMatchObject({ name: 'KnowledgeUnsupportedCapabilityError' });
  expect((await (await knowledge.getStorage()).getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeTruthy();
});
