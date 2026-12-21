import type { InMemoryDB } from './inmemory-db';

// Internal to core and not exported from the storage entry: which in-memory database an in-memory domain keeps its
// rows in, so thread admission can tell that a run's memory fences and claims live in one process-local store.
const backingDbs = new WeakMap<object, InMemoryDB>();

export function recordInMemoryBacking(store: object, db: InMemoryDB): void {
  backingDbs.set(store, db);
}

/** Whether `store` is an in-memory domain, a subclass included, whatever it declares. */
export function hasInMemoryBacking(store: object | undefined): boolean {
  return !!store && backingDbs.has(store);
}

/** Whether `a` and `b` are in-memory domains over the same database. */
export function sameInMemoryBacking(a: object | undefined, b: object | undefined): boolean {
  if (!a || !b) return false;
  const db = backingDbs.get(a);
  return db !== undefined && db === backingDbs.get(b);
}
