import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';

import { tenantRows } from '../../storage/domains/knowledge/withdrawal-ledger';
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
});
