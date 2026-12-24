import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

/**
 * Process-wide queue for observational memory storage commits, keyed per thread or resource
 * (the `BufferingCoordinator.getLockKey` scheme).
 *
 * Storage alone keeps every commit correct (other processes never see this queue). The queue
 * adds a deterministic order inside one process: one commit at a time per key, and a waiting
 * reflection commit runs before waiting normal commits, so a due reflection is not held behind
 * a backlog of chunk writes. A running op is never preempted.
 *
 * Ops hold the storage commit, the head read it needs, and in-memory work on that head (such as
 * recomposing observation text against it). No model calls, indexing, or other slow I/O.
 *
 * An op still running after `OM_COMMIT_STALL_MS` (a storage call that never settles, e.g. a
 * Postgres row-lock wait with no `lock_timeout`) releases its key with a warning, so later
 * commits for that thread or resource proceed. The stalled op is not cancelled and its caller
 * keeps waiting for it. If it later lands, it races the newer commits the way a commit from
 * another process does, and storage's generation fencing keeps that correct.
 *
 * Each op runs in the async context of the caller that enqueued it (tracing spans, logger
 * correlation), not the context of the op it waited behind.
 */

export type OMCommitPriority = 'reflection' | 'normal';

/** How long an op may hold its key before later ops on that key stop waiting for it. */
export const OM_COMMIT_STALL_MS = 60_000;

/** The per-thread / per-resource key shared by the commit queue and `BufferingCoordinator`. */
export function getOMLockKey(
  scope: 'thread' | 'resource',
  threadId: string | null | undefined,
  resourceId: string | null | undefined,
): string {
  if (scope === 'resource' && resourceId) {
    return `resource:${resourceId}`;
  }
  return `thread:${threadId ?? 'unknown'}`;
}

interface KeyQueue {
  /** Identifies the op currently holding the key; null when idle. */
  running: symbol | null;
  reflection: Array<() => void>;
  normal: Array<() => void>;
}

interface QueueRegistry {
  queues: Map<string, KeyQueue>;
  /** The keys held by the ops running in the current async context, with the token of each run. */
  heldKeys: AsyncLocalStorage<ReadonlyMap<string, symbol>>;
}

// Kept on globalThis so two loaded copies of this module (CJS + ESM, or duplicate installs) share one queue.
const REGISTRY = Symbol.for('@mastra/memory/om-commit-queue');
const registry: QueueRegistry = ((globalThis as Record<symbol, QueueRegistry | undefined>)[REGISTRY] ??= {
  queues: new Map(),
  heldKeys: new AsyncLocalStorage(),
});
const { queues, heldKeys } = registry;

function holdsKey(key: string): boolean {
  const token = heldKeys.getStore()?.get(key);
  // A token from a finished run (e.g. a fire-and-forget task started inside an op) no longer holds the key.
  return token !== undefined && queues.get(key)?.running === token;
}

function runNext(key: string, queue: KeyQueue): void {
  const next = queue.reflection.shift() ?? queue.normal.shift();
  if (!next) {
    queue.running = null;
    queues.delete(key);
    return;
  }
  next();
}

/**
 * Runs `op` once every earlier op on `key` has settled (reflection-priority ops first among those
 * still waiting) and resolves or rejects with its result. A rejection reaches only this caller.
 *
 * Aborting `abortSignal` while the op is still queued rejects the caller and skips the op. Once the
 * op has started, the caller waits for its result, so work after a landed commit still runs.
 *
 * Enqueueing on a key from inside an op that holds the same key, directly or through nested ops
 * on other keys, would deadlock, so it rejects.
 */
export function runOMCommit<T>(
  key: string,
  op: () => Promise<T>,
  { priority = 'normal', abortSignal }: { priority?: OMCommitPriority; abortSignal?: AbortSignal } = {},
): Promise<T> {
  if (holdsKey(key)) {
    return Promise.reject(
      new Error(`Re-entrant observational memory commit on "${key}": an op cannot enqueue on the key it holds.`),
    );
  }

  if (abortSignal?.aborted) return Promise.reject(abortSignal.reason);
  let started = false;
  const work = new Promise<T>((resolve, reject) => {
    let queue = queues.get(key);
    if (!queue) {
      queue = { running: null, reflection: [], normal: [] };
      queues.set(key, queue);
    }
    const owner = queue;

    // Bound to the enqueuing caller's async context.
    const start = AsyncResource.bind(() => {
      const token = Symbol(key);
      owner.running = token;
      // Keep the keys the caller's own ops hold, so a nested op cannot enqueue on them either.
      const held = new Map(heldKeys.getStore());
      held.set(key, token);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(stallTimer);
        runNext(key, owner);
      };
      const stallTimer = setTimeout(() => {
        console.warn(
          `[observational-memory] Commit on "${key}" has not settled after ${OM_COMMIT_STALL_MS}ms; ` +
            'releasing the key so later commits can run. The stalled storage call is still pending.',
        );
        release();
      }, OM_COMMIT_STALL_MS);
      stallTimer.unref?.();
      // Release the key before settling the caller, so the caller observes it free.
      heldKeys
        .run(held, () =>
          Promise.resolve().then(() => {
            abortSignal?.throwIfAborted();
            started = true;
            return op();
          }),
        )
        .then(
          value => {
            release();
            resolve(value);
          },
          error => {
            release();
            reject(error);
          },
        );
    });

    (priority === 'reflection' ? owner.reflection : owner.normal).push(start);
    if (owner.running === null) runNext(key, owner);
  });
  if (!abortSignal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!started) reject(abortSignal.reason);
    };
    abortSignal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => abortSignal.removeEventListener('abort', onAbort));
  });
}

/**
 * Runs a write of the observation-buffering flag (`setBufferingObservationFlag`) for the thread or
 * resource `key`. Flag writes run in order among themselves, on a queue of their own, so the commits
 * a step makes (saving pending tokens, appending a chunk, activating) never queue behind one. Only
 * the step's end waits for this queue, alongside its pending-token write, so the next step sees the
 * flag even when it runs in another process.
 *
 * Nothing else writes the flag or `lastBufferedAtTokens` after a record is created, and storage
 * redirects a write to a retired record onto its head, so a flag write landing between another
 * commit's writes is the same race a flag write from another process already makes.
 */
export function runOMFlagWrite<T>(
  key: string,
  op: () => Promise<T>,
  options?: { abortSignal?: AbortSignal },
): Promise<T> {
  return runOMCommit(getOMFlagWriteKey(key), op, options);
}

/**
 * The queue key `runOMFlagWrite` uses for the thread or resource `key`. The marker goes first because
 * IDs can hold any text: every `getOMLockKey` key starts with `thread:` or `resource:`, so none can
 * equal a flag key.
 */
export function getOMFlagWriteKey(key: string): string {
  return `buffering-flag:${key}`;
}

/** Whether the current async context runs inside an op holding `key`. Test-only. */
export function isInOMCommit(key: string): boolean {
  return holdsKey(key);
}

/** Number of keys with running or waiting ops. Test-only. */
export function activeOMCommitKeys(): number {
  return queues.size;
}

/** Ops waiting (not running) on `key`, by priority. Test-only. */
export function waitingOMCommits(key: string): { reflection: number; normal: number } {
  const queue = queues.get(key);
  return { reflection: queue?.reflection.length ?? 0, normal: queue?.normal.length ?? 0 };
}
