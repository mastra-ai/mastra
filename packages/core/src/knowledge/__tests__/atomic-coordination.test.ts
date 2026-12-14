import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { coordinateKnowledge, Knowledge, KnowledgeUnsupportedCapabilityError } from '../index';

it('rejects an unqualified transaction store before invoking application code', async () => {
  const kb = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } });
  const store = await kb.getStorage();
  const authorize = vi.fn(async () => true),
    apply = vi.fn(async () => null);
  await expect(
    coordinateKnowledge(
      store,
      { caller: 'one', operation: 'edit', target: 'page', version: 1, key: 'a', args: {} },
      { authorize, apply },
    ),
  ).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  expect(authorize).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});
