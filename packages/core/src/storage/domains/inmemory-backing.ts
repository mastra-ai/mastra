import type { InMemoryDB } from './inmemory-db';

// The `InMemoryDB` behind each in-memory store, so core can check that a run's memory and workflows stores share one.
// Internal: not exported from the storage entry.
const backingDbs = new WeakMap<object, InMemoryDB>();

export function recordInMemoryBacking(store: object, db: InMemoryDB): void {
  backingDbs.set(store, db);
}

/** Also true for a subclass that overrides `pendingSignalsSharedAcrossProcesses`. */
export function hasInMemoryBacking(store: object | undefined): boolean {
  return store !== undefined && backingDbs.has(store);
}

export function sameInMemoryBacking(a: object | undefined, b: object | undefined): boolean {
  if (!a || !b) return false;

  const db = backingDbs.get(a);
  return db !== undefined && db === backingDbs.get(b);
}
