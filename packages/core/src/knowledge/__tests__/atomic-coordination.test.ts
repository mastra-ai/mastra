import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { advanceKnowledgeIntent, coordinateKnowledge, Knowledge, KnowledgeUnsupportedCapabilityError } from '../index';

it('rejects an unqualified transaction store before invoking application code', async () => {
  const kb = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } });
  const store = await kb.getStorage();
  const authorize = vi.fn(async () => true),
    apply = vi.fn(async () => null);
  await expect(
    coordinateKnowledge(
      store,
      { caller: 'one', operation: 'edit', target: 'page', version: 1, key: 'a', args: {} },
      { authorize, apply, policyRevision: 'v1' },
    ),
  ).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  expect(authorize).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});

it('rejects invalid lease generations and unsupported issuance before reading policy', async () => {
  const store = await new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } }).getStorage();
  const current = vi.fn(async () => ({ allowed: true, generation: 1, expiresAt: 200 }));
  const command = {
    key: 'test',
    caller: 'one',
    operation: 'send',
    target: 'page',
    version: 1,
    approval: 'approval',
    generation: 1,
    args: {},
  };
  for (const generation of [0, -1, 1.5, NaN])
    await expect(
      advanceKnowledgeIntent(store, { ...command, generation }, { phase: 'queue' }, { current, policyRevision: 'v1' }),
    ).rejects.toThrow();
  for (const phase of ['queue', 'issue', 'uncertain'] as const)
    await expect(
      advanceKnowledgeIntent(store, command, { phase }, { current, policyRevision: 'v1' }),
    ).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  expect(current).not.toHaveBeenCalled();
});
