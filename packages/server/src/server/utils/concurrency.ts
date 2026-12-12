/**
 * Runs `task` over `items`, `limit` of them at a time, and waits for all of them.
 *
 * Core runs its own version of this internally but does not publish it, and this server supports
 * cores older than any helper it might publish, so the list keeps its own rather than depend on
 * one.
 *
 * A task that rejects stops the worker that ran it and rejects this call once the running tasks
 * settle; the tasks themselves are handed the item and are expected to handle their own failures
 * when a partial result is acceptable.
 */
export async function forEachWithConcurrency<T>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  if (workers === 0) return;

  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      await task(items[index]!, index);
    }
  };

  await Promise.all(Array.from({ length: workers }, run));
}
