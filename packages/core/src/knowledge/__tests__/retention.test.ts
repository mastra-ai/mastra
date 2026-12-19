import { beforeEach, describe, expect, it } from 'vitest';
import type { RetentionSnapshot } from '../../storage';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';

const provenance = { author: 'agent:test' };
const day = 86400000;
describe('retention dry run', () => {
  let rawStore: KnowledgeStorage;
  let store: KnowledgeStorage;
  let snapshot: RetentionSnapshot;
  let deletedAt: number;
  let id: string;
  beforeEach(async () => {
    const raw = (await new InMemoryStore().getStore('knowledge'))!;
    rawStore = raw;
    await raw.init();
    await raw.withdrawals!.init();
    await raw.importers!.init();
    const { withWithdrawalChecks } = await import('../../storage/domains/knowledge/withdrawal');
    store = await withWithdrawalChecks(raw, id => id);
    await store.transaction(tx => tx.withdrawals!.provision('tenant'));
    const { scope } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    const page = await store.createPage({ parentId: scope.id, name: 'Old', provenance });
    id = page.id;
    const removed = await store.deletePage({ id, expectedVersion: page.version, deletedBy: provenance.author });
    deletedAt = removed.deletedAt!.getTime();
    snapshot = {
      stamp: await store.transaction(tx => tx.withdrawals!.readStamp()),
      policyRevision: 'p1',
      holdRevision: 'h1',
      historyHead: 'root',
      witnessHead: 'root',
      incarnation: 'first',
      verified: true,
      now: deletedAt + 2 * day,
      days: 1,
      effectiveAt: deletedAt,
      groups: [
        {
          id: 'g',
          category: 'trash',
          eventAt: deletedAt,
          notBefore: deletedAt + day,
          held: false,
          pinned: false,
          handled: false,
          manifest: 'digest',
          members: [
            { entity: { kind: 'page', id }, version: removed.version, deletedAt: removed.deletedAt!.getTime() },
          ],
        },
      ],
    };
  });
  async function scan(cutoff = deletedAt + day) {
    const { previewRetention } = await import('../../storage');
    return store.transaction(tx => previewRetention(tx, snapshot, cutoff));
  }
  it('verifies tombstones without requesting live page content and never infers deletion from absence', async () => {
    const { previewRetention } = await import('../../storage');
    const group = snapshot.groups[0]!;
    snapshot.groups = [
      group,
      {
        ...group,
        id: 'missing',
        members: [{ ...group.members[0]!, entity: { kind: 'page', id: 'absent' } }],
      },
    ];
    const preview = await store.transaction(tx =>
      previewRetention(
        new Proxy(tx, {
          get(target, key) {
            if (key === 'getPage') throw new Error('Retention requested live page content');
            return Reflect.get(target, key);
          },
        }),
        snapshot,
        snapshot.now,
      ),
    );
    expect(preview.groups).toEqual([
      { id: 'g', reason: 'candidate' },
      { id: 'missing', reason: 'unknown' },
    ]);
    expect(await rawStore.transaction(tx => previewRetention(tx, snapshot, snapshot.now))).toEqual(preview);
  });
  it.each(['member', 'source'])(
    'protects an already-withdrawn %s even with a fresh stamp on raw storage',
    async target => {
      const { previewRetention } = await import('../../storage');
      const entity = snapshot.groups[0]!.members[0]!.entity;
      snapshot.stamp = await rawStore.transaction(async tx => {
        const ledger = tx.withdrawals!;
        if (target === 'source') await ledger.link(entity, 'ticket');
        await ledger.mark({
          groupId: 'withdrawn',
          entities: target === 'member' ? [entity] : [],
          sources: target === 'source' ? ['ticket'] : [],
        });
        return ledger.readStamp();
      });
      const raw = await rawStore.transaction(tx => previewRetention(tx, snapshot, snapshot.now));
      expect(raw.groups).toEqual([{ id: 'g', reason: 'protected' }]);
      expect(await scan(snapshot.now)).toEqual(raw);
      expect(await rawStore.transaction(tx => tx.withdrawals!.readStamp())).toEqual(snapshot.stamp);
    },
  );
  it('starts retention at tree completion and verifies each earlier tombstone separately', async () => {
    const { scope } = await store.materializeScope({
      address: 'org:tree',
      declaration: 'org:$orgId',
      name: 'Tree',
      provenance,
    });
    const parent = await store.createPage({ parentId: scope.id, name: 'Parent', provenance });
    const child = await store.createPage({ parentId: parent.id, name: 'Child', provenance });
    const remove = async (page: typeof parent) => {
      const row = await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: provenance.author });
      return {
        entity: { kind: 'page' as const, id: row.id },
        version: row.version,
        deletedAt: row.deletedAt!.getTime(),
      };
    };
    const first = await remove(child);
    await new Promise(resolve => setTimeout(resolve, 10));
    const last = await remove(parent);
    expect(last.deletedAt).toBeGreaterThan(first.deletedAt);
    const completion = last.deletedAt + 1;
    const group = snapshot.groups[0]!;
    group.members = [first, last];
    group.eventAt = completion;
    snapshot.now = completion + day;
    expect((await scan(snapshot.now - 1)).groups[0]?.reason).toBe('waiting');
    expect((await scan(snapshot.now)).groups[0]?.reason).toBe('candidate');
    group.eventAt = first.deletedAt;
    expect((await scan(snapshot.now)).groups[0]?.reason).toBe('stale');
  });
  it('rejects a mismatched member time even when the stored time matches completion', async () => {
    snapshot.groups[0]!.members[0]!.deletedAt = deletedAt - 1;
    expect((await scan()).groups[0]?.reason).toBe('stale');
  });
  it('uses the exact cutoff without changing retained rows or the stamp', async () => {
    expect((await scan(deletedAt + day - 1)).groups[0]?.reason).toBe('waiting');
    const first = await scan();
    expect(first.groups[0]?.reason).toBe('candidate');
    expect(await scan()).toEqual(first);
    expect((await scan(deletedAt + day + 1)).groups[0]?.reason).toBe('candidate');
    expect((await rawStore.getPage({ id, read: 'all' }))?.deletedAt?.getTime()).toBe(deletedAt);
    expect(await store.transaction(tx => tx.withdrawals!.readStamp())).toEqual(snapshot.stamp);
  });
  it('keeps incomplete, pinned, held and previously handled groups separate from candidates', async () => {
    const g = snapshot.groups[0]!;
    snapshot.groups = [
      { ...g, id: 'a', eventAt: null },
      { ...g, id: 'b', pinned: true },
      { ...g, id: 'c', held: true },
      { ...g, id: 'd', handled: true },
      { ...g, id: 'e', members: [{ ...g.members[0]!, version: 999 }] },
      { ...g, id: 'f', category: 'evidence' },
    ];
    expect((await scan()).groups.map(row => row.reason)).toEqual([
      'unknown',
      'pinned',
      'held',
      'handled',
      'stale',
      'protected',
    ]);
  });
  it('does not backfill, shorten the recorded minimum or run a disabled policy', async () => {
    snapshot.effectiveAt = deletedAt + 1;
    expect((await scan()).groups[0]?.reason).toBe('legacy');
    snapshot.effectiveAt = deletedAt;
    snapshot.groups[0]!.notBefore = deletedAt + 2 * day;
    expect((await scan()).groups[0]?.reason).toBe('waiting');
    snapshot.days = null;
    expect((await scan()).groups[0]?.reason).toBe('disabled');
  });
  it('refuses stale previews after a hold, policy change, inventory change or withdrawal', async () => {
    const preview = await scan();
    const { recheckRetention } = await import('../../storage');
    const check = () => store.transaction(tx => recheckRetention(tx, snapshot, preview));
    await expect(check()).resolves.toBeUndefined();
    for (const change of [
      { holdRevision: 'h2' },
      { policyRevision: 'p2' },
      { groups: [{ ...snapshot.groups[0]!, held: true }] },
      { groups: [{ ...snapshot.groups[0]!, manifest: 'other' }] },
    ]) {
      const prior = snapshot;
      snapshot = { ...prior, ...change };
      await expect(check()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      snapshot = prior;
    }
    await store.transaction(tx => tx.withdrawals!.mark({ groupId: 'new', sources: ['other'], entities: [] }));
    await expect(check()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });
  it('pages tied timestamps by stable group id and refuses stale cursors', async () => {
    const g = snapshot.groups[0]!;
    snapshot.groups = [
      { ...g, id: 'b', held: true },
      { ...g, id: 'a', held: true },
    ];
    const { previewRetention } = await import('../../storage');
    const next = (cursor?: string) =>
      store.transaction(tx => previewRetention(tx, snapshot, deletedAt + day, { limit: 1, cursor }));
    const first = await next();
    expect(first.groups[0]?.id).toBe('a');
    expect(first.nextCursor).toBeTruthy();
    const second = await next(first.nextCursor);
    expect(second.groups[0]?.id).toBe('b');
    expect(second.nextCursor).toBeUndefined();
    snapshot.holdRevision = 'next';
    await expect(next(first.nextCursor)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });
  it('rejects a rewound or unverified inventory even with the same local stamp', async () => {
    snapshot.witnessHead = 'later';
    await expect(scan()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    snapshot.witnessHead = 'root';
    snapshot.verified = false;
    await expect(scan()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });
  it('rechecks the deleted note version after restore without advancing the ledger', async () => {
    const { scope } = await store.materializeScope({
      address: 'org:example',
      declaration: 'org:$orgId',
      name: 'Example',
      provenance,
    });
    const note = await store.addNote({
      pageId: scope.id,
      text: 'note',
      mentions: [],
      stampScopeIds: [scope.id],
      provenance,
    });
    const removed = await store.removeNote({ id: note.id, deletedBy: provenance.author, provenance });
    const eventAt = removed.deletedAt!.getTime();
    snapshot.now = eventAt + day;
    snapshot.groups = [
      {
        ...snapshot.groups[0]!,
        eventAt,
        notBefore: eventAt + day,
        members: [
          { entity: { kind: 'note', id: note.id }, version: removed.version, deletedAt: removed.deletedAt!.getTime() },
        ],
      },
    ];
    const preview = await scan(snapshot.now);
    expect(preview.groups[0]?.reason).toBe('candidate');
    await store.restoreNote({ id: note.id, provenance });
    const { recheckRetention } = await import('../../storage');
    await expect(store.transaction(tx => recheckRetention(tx, snapshot, preview))).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
  });
});
