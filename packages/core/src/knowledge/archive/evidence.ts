import { check } from './v1';
type Target = { kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string };
export type Entity = Target & { version: number };
export type Stamp = { namespaceId: string; generation: string; withdrawalWatermark: string };
export type Config = { scopes: Record<string, unknown>; schemas: Record<string, unknown> };
export type Ref = { namespaceId: string; entity: Target; version: number };
type Receipt = Ref & {
  origin: 'native' | 'imported' | 'derived';
  sources: readonly { sourceRef: string; sourceVersion: string | null }[];
  derivedFrom: readonly Ref[];
};
type Eligibility = { state: 'live'; receipt: Receipt } | { state: 'withdrawn' | 'deleted' | 'unknown' | 'stale' };
// This is deliberately unavailable on stores with only the marker ledger.
interface ReceiptReader {
  readStamp(): Promise<Stamp>;
  readReceipts(input: { stamp: Stamp; refs: Ref[] }): Promise<readonly Eligibility[]>;
  assertCurrent(stamp: Stamp): Promise<void>;
}
export function receiptReader(value: unknown): asserts value is ReceiptReader {
  check(
    value &&
      typeof value === 'object' &&
      'readStamp' in value &&
      typeof value.readStamp === 'function' &&
      'readReceipts' in value &&
      typeof value.readReceipts === 'function' &&
      'assertCurrent' in value &&
      typeof value.assertCurrent === 'function',
  );
}
