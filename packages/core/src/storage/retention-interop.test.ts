import { createRequire } from 'node:module';
import type { RetentionSnapshot } from '@mastra/core/storage';
import { expect, it } from 'vitest';

const esm = await import('@mastra/core/storage');
const cjs: typeof esm = createRequire(import.meta.url)('@mastra/core/storage');
const provenance = { author: 'agent:test' };
const day = 86400000;

it.each([
  { format: 'ESM', host: esm, adapter: cjs },
  { format: 'CommonJS', host: cjs, adapter: esm },
])(
  'previews stored and withdrawn tombstones from the other module format with a $format host',
  async ({ host, adapter }) => {
    expect(host.KnowledgeWithdrawalLedger).not.toBe(adapter.KnowledgeWithdrawalLedger);
    const store = (await new adapter.InMemoryStore().getStore('knowledge'))!;
    await store.init();
    await store.withdrawals!.init();
    await store.importers!.init();
    await store.transaction(tx => tx.withdrawals!.provision('tenant'));
    const { scope } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    const page = await store.createPage({ parentId: scope.id, name: 'Old', provenance });
    const id = page.id;
    const removed = await store.deletePage({ id, expectedVersion: page.version, deletedBy: provenance.author });
    const deletedAt = removed.deletedAt!.getTime();
    const snapshot: RetentionSnapshot = {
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
    const preview = () => store.transaction(tx => host.previewRetention(tx, snapshot, snapshot.now));
    expect((await preview()).groups).toEqual([{ id: 'g', reason: 'candidate' }]);
    snapshot.stamp = await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.mark({ groupId: 'withdrawn', entities: [{ kind: 'page', id }], sources: [] });
      return ledger.readStamp();
    });
    expect((await preview()).groups).toEqual([{ id: 'g', reason: 'protected' }]);
  },
);
