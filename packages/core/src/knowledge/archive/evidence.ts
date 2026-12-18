import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { check } from './v1';
type Target = { kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string };
export type Entity = Target & { version: number };
export type Stamp = { namespaceId: string; generation: string; withdrawalWatermark: string };
export type Config = { scopes: Record<string, unknown>; schemas: Record<string, unknown> };
export type Ref = { namespaceId: string; entity: Target; version: number };
export function receiptReader(tx: KnowledgeStorage) {
  const ledger = tx.withdrawals;
  check(ledger && typeof ledger.inTransaction === 'function');
  return ledger.inTransaction(tx);
}
