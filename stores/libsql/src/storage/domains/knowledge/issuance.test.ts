import { createHash } from 'node:crypto';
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
    input.generation = 2;
    now = 2;
    await expect(issue()).rejects.toBeInstanceOf(KnowledgeConflictError);
    now = 1;
    await expect(queue()).resolves.toEqual(queued);
    await expect(
      advanceKnowledgeIntent(store, { ...input, args: { changed: true } }, { phase: 'issue' }, policy),
    ).rejects.toMatchObject({ category: 'intent' });
    const legacy = { ...input, key: 'old', approval: 'first', generation: 1 };
    const hash = createHash('sha256')
      .update(JSON.stringify(legacy, Object.keys(legacy).sort()))
      .digest('hex');
    await store.transaction(async tx => {
      await tx.coordination!.insert('approval:first', 'original');
      await tx.coordination!.insert('intent:old', JSON.stringify({ id: 'original', hash, command: legacy }));
    });
    await expect(
      advanceKnowledgeIntent(store, { ...legacy, generation: 2 }, { phase: 'issue' }, policy),
    ).resolves.toEqual({ id: 'original', status: 'issued', send: true });
    const first = await issue();
    expect(first).toEqual({ ...queued, status: 'issued', send: true });
    await store.transaction(async tx => {
      const event = await tx.coordination?.read(`issued:${first.id}`);
      expect(await tx.coordination?.read(`event:${event}`)).toContain('"generation":2');
    });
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

it('allows only one claim across two clients with distinct keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claim-'));
  const url = pathToFileURL(join(dir, 'race.db')).href;
  const clients = ['first', 'second'].map(id => new LibSQLStore({ id, url }));
  try {
    for (const client of clients) await client.init();
    const views = clients.map(storage => new Knowledge({ storage, scopes: { 'docs:$id': {} } }));
    const { page } = await views[0]!.upsertPage({ scope: 'docs:test', name: 'One', path: 'one' });
    const stores = await Promise.all(views.map(view => view.getStorage()));
    const claim = (i: number, version: number) =>
      coordinateKnowledge(
        stores[i]!,
        { key: String(i), operation: 'edit', caller: 'owner', target: page.id, version, claim: 'one', args: {} },
        {
          policyRevision: 'v1',
          authorize: async () => true,
          apply: async tx =>
            (
              await tx.updatePage({
                id: page.id,
                expectedVersion: version,
                body: String(i),
                provenance: { author: 'owner' },
              })
            ).version,
        },
      );
    const results = await Promise.allSettled([claim(0, page.version), claim(1, page.version)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.findIndex(r => r.status === 'rejected');
    expect(results[loser]).toMatchObject({ reason: expect.any(KnowledgeConflictError) });
    // Retry against the latest version to isolate claim uniqueness from stale version rejection.
    await expect(claim(loser, page.version + 1)).rejects.toMatchObject({ category: 'claim' });
    for (const store of stores)
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
        version: page.version + 1,
        body: String(1 - loser),
      });
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
