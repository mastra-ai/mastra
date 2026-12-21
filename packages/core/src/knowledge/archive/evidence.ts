import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import type { Resolver } from '../../storage/domains/knowledge/withdrawal-ledger';
import { collect } from './collect';
import type { KnowledgeArchiveAuthority } from './export';
import { check } from './v1';
type Target = { kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string };
export type Entity = Target & { version: number };
export type Stamp = { namespaceId: string; generation: string; withdrawalWatermark: string };
export type Config = { scopes: Record<string, unknown>; schemas: Record<string, unknown> };
export type Ref = { namespaceId: string; entity: Target; version: number };
export function receiptReader(tx: KnowledgeStorage, resolve?: Resolver) {
  const ledger = tx.withdrawals;
  check(ledger && typeof ledger.inTransaction === 'function');
  return ledger.inTransaction(tx, resolve);
}

// Only these two operations cross the checked-store boundary, never a transaction callback.
export function snapshotOperations(store: KnowledgeStorage, resolve?: Resolver) {
  async function verified(tx: KnowledgeStorage, stamp: Stamp) {
    await tx.lockStructure();
    const reader = receiptReader(tx, resolve);
    const actual = await reader.readStamp();
    check(
      actual.namespaceId === stamp.namespaceId &&
        actual.generation === stamp.generation &&
        actual.withdrawalWatermark === stamp.withdrawalWatermark,
    );
    await reader.assertCurrent({ ...stamp });
    return reader;
  }
  return {
    collect(stamp: Stamp, authority: KnowledgeArchiveAuthority, config: Config, deadlineAt: number) {
      return store.archiveSnapshot(
        async tx => collect(tx, await verified(tx, stamp), authority, stamp, config, deadlineAt),
        { deadlineAt },
      );
    },
    verify(stamp: Stamp, deadlineAt: number) {
      return store.archiveSnapshot(
        async tx => {
          await verified(tx, stamp);
        },
        { deadlineAt },
      );
    },
  };
}
