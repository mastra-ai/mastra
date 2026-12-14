import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { advanceKnowledgeIntent, coordinateKnowledge, Knowledge, KnowledgeConflictError } from '@mastra/core/knowledge';
import { expect, it } from 'vitest';
import { LibSQLStore } from '../../index';

it('consumes one approval and never reissues a committed attempt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'issuance-'));
  const storage = new LibSQLStore({ id: 'test', url: pathToFileURL(join(dir, 'test.db')).href });
  try {
    await storage.init();
    const kb = new Knowledge({ storage, scopes: { 'docs:$id': {} } });
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope: 'docs:test', path: 'one', name: 'One' });
    const input = {
      key: 'a',
      caller: 'owner',
      target: page.id,
      version: page.version,
      generation: 1,
      approval: 'single',
      operation: 'deliver',
      args: {},
    };
    let now = 1,
      generation = 1;
    const policy = {
      policyRevision: 'v1',
      now: () => now,
      current: async () => ({ allowed: true, generation, expiresAt: 2 }),
    };
    const queue = () => advanceKnowledgeIntent(store, input, { phase: 'queue' }, policy);
    const issue = () => advanceKnowledgeIntent(store, input, { phase: 'issue' }, policy);
    let reads = 0;
    await expect(
      advanceKnowledgeIntent(
        store,
        input,
        { phase: 'queue' },
        { ...policy, current: async () => ({ ...(await policy.current()), allowed: ++reads === 1 }) },
      ),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
    const queued = await queue();
    expect(queued.status).toBe('queued');
    await expect(
      advanceKnowledgeIntent(store, { ...input, key: 'b' }, { phase: 'queue' }, policy),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
    generation = 2;
    await expect(issue()).rejects.toBeInstanceOf(KnowledgeConflictError);
    generation = 1;
    now = 2;
    await expect(issue()).rejects.toBeInstanceOf(KnowledgeConflictError);
    now = 1;
    await expect(queue()).resolves.toEqual(queued);
    const first = await issue();
    expect(first).toEqual({ ...queued, status: 'issued', send: true });
    await expect(issue()).resolves.toEqual({ ...first, send: false });
    await advanceKnowledgeIntent(store, input, { phase: 'uncertain' }, policy);
    await expect(issue()).resolves.toEqual({ ...queued, status: 'uncertain' });
    const settle = (providerReceipt: string) =>
      advanceKnowledgeIntent(store, input, { phase: 'reconcile', providerReceipt }, policy);
    await expect(settle('ack')).resolves.toEqual({ ...queued, status: 'reconciled' });
    await expect(settle('other')).rejects.toBeInstanceOf(KnowledgeConflictError);
    await expect(issue()).resolves.toEqual({ ...queued, status: 'reconciled' });
  } finally {
    await storage.close();
    await rm(dir, { force: true, recursive: true });
  }
});

it('rolls back a refused claim and replays a committed receipt without another edit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coordination-'));
  const storage = new LibSQLStore({ id: 'test', url: pathToFileURL(join(dir, 'test.db')).href });
  try {
    await storage.init();
    const kb = new Knowledge({ storage, scopes: { 'docs:$id': {} } });
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope: 'docs:test', path: 'one', name: 'One', body: 'initial' });
    const input = {
      key: 'a',
      caller: 'owner',
      target: page.id,
      version: page.version,
      claim: 'one',
      operation: 'edit',
      args: {},
    };
    let refuse = true,
      allowed = true;
    const write = () =>
      coordinateKnowledge(store, input, {
        policyRevision: 'editor-1',
        authorize: async () => allowed,
        apply: async tx => {
          const updated = await tx.updatePage({
            id: page.id,
            expectedVersion: page.version,
            body: 'changed',
            provenance: { author: 'owner' },
          });
          if (refuse) throw new KnowledgeConflictError('private detail');
          return updated.version;
        },
      });
    await expect(write()).rejects.toBeInstanceOf(KnowledgeConflictError);
    expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ version: page.version, body: 'initial' });
    refuse = false;
    const receipt = await write();
    expect(receipt.result).toBe(page.version + 1);
    await expect(write()).resolves.toEqual(receipt);
    await store.transaction(async tx => {
      expect(await tx.coordination?.read('claim:one')).toBe(receipt.id);
      expect(await tx.coordination?.read(`event:${receipt.id}`)).toContain('edit');
    });
    allowed = false;
    await expect(write()).rejects.toBeInstanceOf(KnowledgeConflictError);
    expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
      version: page.version + 1,
      body: 'changed',
    });
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
