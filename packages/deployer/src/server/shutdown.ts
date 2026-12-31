import type { Mastra } from '@mastra/core/mastra';

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const MAX_TIMER_MS = 2_147_483_647;

// Core teardown gets the drain window (for in-flight evented workflow runs)
// plus this fixed time for the teardown itself: up to 1.5s to hand back agent
// thread runs, then cleanup that must always run (e.g. DuckDB's file lock
// release). A hanging shutdown can't be allowed to block process exit.
const CORE_SHUTDOWN_TIMEOUT_MS = 6500;

// On Ctrl-C the terminal signals every process in the group, so when a parent such as
// `mastra dev` or `mastra start` forwards the signal too, this process receives it twice
// within milliseconds. Only a signal after this window is a request to force-quit.
const DUPLICATE_SIGNAL_WINDOW_MS = 250;

/**
 * Returns `server.drainTimeout` or its default, and throws if the value can't be used.
 * @internal
 */
export function getDrainTimeout(mastra: Mastra): number {
  const server = mastra.getServer();
  const drainTimeoutMs = server?.drainTimeout ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const isValid = Number.isFinite(drainTimeoutMs) && drainTimeoutMs >= 0 && drainTimeoutMs <= MAX_TIMER_MS;
  if (!isValid && server?.handleShutdownSignals !== false) {
    throw new RangeError(`server.drainTimeout must be a finite number between 0 and ${MAX_TIMER_MS} milliseconds`);
  }
  return drainTimeoutMs;
}

/**
 * Waits up to `ms` for `work` and returns whether it finished in time.
 * @internal
 */
export async function finishesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function shutdownMastra(mastra: Mastra, drainTimeoutMs: number): Promise<void> {
  // Older @mastra/core versions have no shutdown(), or ignore its options.
  if (typeof mastra.shutdown !== 'function') return;

  const timeoutMs = Math.min(drainTimeoutMs + CORE_SHUTDOWN_TIMEOUT_MS, MAX_TIMER_MS);
  const work = mastra.shutdown({ drainTimeout: drainTimeoutMs, drain: mastra.getServer()?.drain });
  if (!(await finishesWithin(work, timeoutMs))) {
    mastra.getLogger().warn('Mastra shutdown timed out; forcing exit', { timeoutMs });
  }
}

/**
 * Shuts Mastra down and exits the process on `SIGINT` or `SIGTERM`. A second signal exits right away.
 * Does nothing when `server.handleShutdownSignals` is `false`.
 *
 * `beforeShutdown` runs before `mastra.shutdown()`, which runs even if it fails.
 * @internal
 */
export function handleShutdownSignals(
  mastra: Mastra,
  { name, beforeShutdown }: { name: string; beforeShutdown?: () => void | Promise<void> },
): void {
  if (mastra.getServer()?.handleShutdownSignals === false) return;

  const drainTimeoutMs = getDrainTimeout(mastra);
  let startedAt: number | undefined;

  const onSignal = async (signal: NodeJS.Signals) => {
    if (startedAt !== undefined) {
      if (Date.now() - startedAt >= DUPLICATE_SIGNAL_WINDOW_MS) process.exit(1);
      return;
    }
    startedAt = Date.now();

    const logger = mastra.getLogger();
    logger.info(`Shutting down ${name}`, { signal });
    try {
      await beforeShutdown?.();
    } catch (error) {
      logger.error(`Error while draining ${name}`, { error });
    }
    try {
      await shutdownMastra(mastra, drainTimeoutMs);
    } catch (error) {
      logger.error('Error during Mastra shutdown', { error });
    }
    process.exit(0);
  };

  // Both listeners stay active, so the second signal can differ from the first.
  process.on('SIGINT', () => void onSignal('SIGINT'));
  process.on('SIGTERM', () => void onSignal('SIGTERM'));
}
