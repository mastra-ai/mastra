import { TTLCache } from '@isaacs/ttlcache';
import type { Mastra } from '../../mastra';
import { unwrapMastraTracingProxy } from '../../observability/context';
import type { MastraDBMessage } from '../message-list';
import { MemoryMessageRefs } from '../message-list/memory-message-refs';

/**
 * Messages each run knows memory storage holds — recalled ones it verified and
 * ones it saved itself — shared by every step this process runs for it. Losing
 * an entry only costs a storage read (or keeps saved messages inline until the
 * next save).
 *
 * A Mastra instance's id generator names its runs and messages, so ids are only
 * unique within one instance: each instance keeps its own runs, as the run
 * registry does.
 */
const runMessageRefsByMastra = new WeakMap<Mastra, TTLCache<string, MemoryMessageRefs>>();
const hostlessRunMessageRefs = createRunMessageRefsCache();

function createRunMessageRefsCache() {
  return new TTLCache<string, MemoryMessageRefs>({
    max: 1000,
    ttl: 10 * 60 * 1000,
    updateAgeOnGet: true,
  });
}

function runMessageRefsOf(mastra: Mastra | undefined) {
  if (!mastra) return hostlessRunMessageRefs;
  const instance = unwrapMastraTracingProxy(mastra);
  let cache = runMessageRefsByMastra.get(instance);
  if (!cache) {
    cache = createRunMessageRefsCache();
    runMessageRefsByMastra.set(instance, cache);
  }
  return cache;
}

export function getRunMessageRefs(runId: string | undefined, mastra: Mastra | undefined): MemoryMessageRefs {
  const cache = runMessageRefsOf(mastra);
  let refs = runId ? cache.get(runId) : undefined;
  if (!refs) {
    refs = new MemoryMessageRefs();
    if (runId) cache.set(runId, refs);
  }
  return refs;
}

/** The run's refs if this process holds them, without creating an entry. */
export function peekRunMessageRefs(
  runId: string | undefined,
  mastra: Mastra | undefined,
): MemoryMessageRefs | undefined {
  return runId ? runMessageRefsOf(mastra).get(runId) : undefined;
}

export function releaseRunMessageRefs(runId: string | undefined, mastra: Mastra | undefined): void {
  if (runId) runMessageRefsOf(mastra).delete(runId);
}

/**
 * A `SaveQueueManager` `onSaved` callback that records the rows a run saved,
 * so its persisted transcript references them instead of repeating them. Only
 * runs that store refs hold an entry (created before the run saves its input,
 * else by the transcript store), so saves for other runs, or landing after the
 * run released its entry, are not kept.
 */
export function recordRunSavedMessages(runId: string, mastra: Mastra | undefined): (rows: MastraDBMessage[]) => void {
  return rows => {
    const refs = peekRunMessageRefs(runId, mastra);
    if (!refs) return;
    const byThread = new Map<string, MastraDBMessage[]>();
    for (const row of rows) {
      if (!row.threadId) continue;
      const key = `${row.threadId}\u0000${row.resourceId ?? ''}`;
      byThread.set(key, [...(byThread.get(key) ?? []), row]);
    }
    for (const threadRows of byThread.values()) {
      const { threadId, resourceId } = threadRows[0]!;
      refs.recordSaved(threadRows, { threadId: threadId!, resourceId });
    }
  };
}
