import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';

import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge/base';
import { KnowledgeWithdrawnError, tenantRows } from '../../storage/domains/knowledge/withdrawal-ledger';
import { InMemoryStore } from '../../storage/mock';
import { Erasure } from '../erasure';
import type { PurgeHost, PurgeEvent } from '../erasure';

const provenance = { author: 'host' };
describe('protected ordinary deletion groups', () => {
  let store: KnowledgeStorage;
  let control: (<T>(run: () => Promise<T>) => Promise<T>) | undefined;
  beforeEach(async () => {
    const raw = (await new InMemoryStore().getStore('knowledge'))!;
    await raw.init();
    await raw.withdrawals!.init();
    await raw.importers!.init();
    await raw.transaction(tx => tx.withdrawals!.provision('tenant'));
    store = raw;
  });
  async function fixture() {
    const { scope } = await store.materializeScope({
      address: 'org:demo',
      declaration: 'org:$id',
      name: 'demo',
      provenance,
    });
    const page = await store.createPage({ parentId: scope.id, name: 'root', provenance });
    const history: PurgeEvent[] = [];
    const host: PurgeHost = {
      store,
      namespaceId: 'tenant',
      org: 'org',
      instance: 'instance',
      keyId: 'one',
      ...generateKeyPairSync('ed25519'),
      identityKey: randomBytes(32),
      history: async () => structuredClone(history),
      append: async (_, event) => {
        history.push(event);
      },
      authorize: async actor => actor === 'admin',
      held: async () => false,
      capture: async () => ({
        id: 'group',
        root: page.id,
        complete: true,
        pages: [{ id: page.id, version: page.version + 1 }],
        aliases: [],
        revision: '1',
      }),
      invalidate: async () => {},
      parts: async () => [],
      erasePart: async () => {},
      manifests: [],
    };
    return { host, history, page, scope };
  }
  it('refuses purge acceptance while the host holds the restore fence through commit', async () => {
    const { host, page, history } = await fixture();
    await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'admin' });
    const purge = new Erasure(host);
    const preview = await purge.preview('admin', 'group');
    const lock = Object.assign(host, {
      withRecoveryFence:
        control ??
        (async <T>(run: () => Promise<T>) => {
          if (held) throw Error('restore in progress');
          held = true;
          try {
            return await run();
          } finally {
            held = false;
          }
        }),
    });
    let held = false;
    await lock.withRecoveryFence(async () => {
      await purge.assertRestorable([{ kind: 'page', id: page.id }]);
      await expect(purge.accept('admin', preview)).rejects.toThrow('restore in progress');
      expect(history).toHaveLength(0);
    });
    await purge.accept('admin', preview);
    await expect(purge.assertRestorable([{ kind: 'page', id: page.id }])).rejects.toThrow();
  });
  it('rolls back a withdrawal marker when recovery invalidation fails', async () => {
    const { page } = await fixture();
    const entity = { kind: 'page' as const, id: page.id };
    await expect(
      store.transaction(async tx => {
        const ledger = tx.withdrawals!.inTransaction(tx);
        Object.assign(tenantRows.get(ledger)!, {
          invalidateRecovery: async () => {
            throw Error('recovery unavailable');
          },
        });
        await ledger.mark({ groupId: 'withdraw', entities: [entity], sources: [] });
      }),
    ).rejects.toThrow('recovery unavailable');
    await store.transaction(async tx => {
      await tx.withdrawals!.check([entity]);
      expect((await tx.withdrawals!.readStamp()).generation).toBe('0');
    });
  });
  async function recovery(independent = false) {
    const { Restore } = await import('../restore');
    const { host, page, scope, history } = await fixture();
    const child = await store.createPage({ parentId: page.id, name: 'nested', body: 'secret', provenance });
    const note = await store.addNote({
      pageId: child.id,
      text: 'private',
      stampScopeIds: [scope.id],
      mentions: [],
      provenance,
    });
    const prior = await store.createPage({ parentId: independent ? page.id : scope.id, name: 'prior', provenance });
    await store.deletePage({ id: prior.id, expectedVersion: prior.version, deletedBy: 'admin' });
    await store.sequences!.markSequence({ pageId: child.id, orderBy: 'position' });
    const item = await store.sequences!.upsertItem({
      sequenceId: child.id,
      externalId: 'one',
      writtenBy: 'host',
      body: 'secret',
      resolvedSchema: null,
    });
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!.inTransaction(tx);
      for (const id of [page.id, scope.id, child.id]) await ledger.capture({ kind: 'page', id });
      await ledger.capture({ kind: 'note', id: note.id });
      await ledger.capture({ kind: 'item', id: child.id, externalId: 'one' });
    });
    const authority = Object.assign(host, {
      withRecoveryFence: control!,
      policy: async () => 'revision',
      writerGuard: async () => {},
      verifyMembers: async () => true,
      allowPin: async () => false,
    });
    const restore = new Restore(authority);
    host.capture = (tx, id) => restore.capture(tx, id);
    await restore.init();
    const group = await restore.plan('admin', page.id, page.version, Date.now() + 600000);
    const deleted = async () => {
      expect(await restore.remove('admin', group, 1)).toBe('pending');
      await expect(restore.preview('admin', group)).rejects.toThrow();
      expect(await restore.remove('admin', group, 1)).toBe('complete');
      expect(await restore.remove('admin', group, 1)).toBe('complete');
      return restore.preview('admin', group);
    };
    return { restore, group, deleted, host: authority, page, child, scope, note, prior, item, history };
  }
  it('requires a supported recovery store and restores only captured members exactly once', async () => {
    if (!control) {
      await expect(recovery()).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
      return;
    }
    const { restore, deleted, child, note, prior, item, host, group, history } = await recovery();
    const preview = await deleted();
    const purge = new Erasure(host);
    const token = await purge.preview('admin', group);
    const confirm = () => restore.confirm('admin', preview, 'request');
    await expect(restore.confirm('other', preview, 'request')).rejects.toThrow();
    host.verifyMembers = async () => {
      await expect(purge.accept('admin', token)).rejects.toThrow('restore in progress');
      return true;
    };
    const receipt = await confirm();
    expect(history).toHaveLength(0);
    expect(await confirm()).toEqual(receipt);
    expect(JSON.stringify(receipt)).not.toMatch(/secret|private|admin|nested/);
    expect(await store.getPage({ id: child.id, read: 'all' })).toMatchObject({
      body: 'secret',
      version: child.version + 2,
    });
    expect(await store.getNote({ id: note.id, read: 'all' })).toMatchObject({ text: 'private', version: note.version });
    expect((await store.getPage({ id: prior.id, read: 'all' }))?.deletedAt).toBeTruthy();
    expect(
      (await store.sequences!.getItemsByExternalId({ sequenceId: child.id, externalIds: ['one'] })).get('one'),
    ).toMatchObject({ id: item.item.id, version: item.item.version });
    await expect(purge.accept('admin', token)).rejects.toThrow();
  });
  it('leaves independently deleted children outside the restored group', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, prior } = await recovery(true);
    await restore.confirm('admin', await deleted(), 'request');
    expect((await store.getPage({ id: prior.id, read: 'all' }))?.deletedAt).toBeTruthy();
  });
  it('withdrawal of a parent-hidden note invalidates an approved restore atomically', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, note, group } = await recovery();
    const preview = await deleted();
    await store.transaction(tx =>
      tx
        .withdrawals!.inTransaction(tx)
        .mark({ groupId: 'withdraw', entities: [{ kind: 'note', id: note.id }], sources: [] }),
    );
    await expect(restore.confirm('admin', preview, 'request')).rejects.toBeInstanceOf(KnowledgeWithdrawnError);
    await expect(restore.preview('admin', group)).rejects.toBeInstanceOf(KnowledgeWithdrawnError);
  });
  it('rejects an accepted and a completed purge without reviving removed content', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, page, group, host } = await recovery();
    const preview = await deleted();
    const purge = new Erasure(host);
    const job = await purge.accept('admin', await purge.preview('admin', group));
    await expect(restore.confirm('admin', preview, 'request')).rejects.toThrow();
    await purge.resume(job);
    await expect(restore.confirm('admin', preview, 'request')).rejects.toThrow();
    expect(await store.getPage({ id: page.id, read: 'all' })).toBeNull();
  });
  it('rejects stale rights and path reuse without partial restoration', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, page, scope, host, child } = await recovery();
    const preview = await deleted();
    host.policy = async () => 'changed';
    await expect(restore.confirm('admin', preview, 'request')).rejects.toThrow();
    host.policy = async () => 'revision';
    await store.createPage({ parentId: scope.id, name: page.name, key: page.key!, provenance });
    await expect(restore.confirm('admin', preview, 'request')).rejects.toThrow();
    for (const id of [page.id, child.id]) expect((await store.getPage({ id, read: 'all' }))?.deletedAt).toBeTruthy();
  });
  it('rejects an unfenced purge coordinator after recovery has been provisioned', async ctx => {
    if (!control) return ctx.skip();
    const { deleted, host, group } = await recovery();
    await deleted();
    const purge = new Erasure(host);
    const preview = await purge.preview('admin', group);
    const legacy = { ...host, withRecoveryFence: undefined };
    await expect(new Erasure(legacy).accept('admin', preview)).rejects.toThrow();
  });
  it('rejects crossing an instance boundary with an otherwise valid preview', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, host } = await recovery();
    const preview = await deleted();
    host.instance = 'other';
    await expect(restore.confirm('admin', preview, 'retry')).rejects.toThrow();
  });
  it('rolls back the entire group when reauthorization fails before commit', async ctx => {
    if (!control) return ctx.skip();
    const { restore, deleted, host, page, child } = await recovery();
    const preview = await deleted();
    let calls = 0;
    host.authorize = async () => ++calls === 1;
    await expect(restore.confirm('admin', preview, 'retry')).rejects.toThrow();
    for (const id of [page.id, child.id]) expect((await store.getPage({ id, read: 'all' }))?.deletedAt).toBeTruthy();
    host.authorize = async () => true;
    await restore.confirm('admin', preview, 'retry');
  });
});
