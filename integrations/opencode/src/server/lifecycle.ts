import type { Register, Runtime } from './contracts.js';

/**
 * Registers the `experimental.idle` and `fork` hooks and the `session.revert.committed` handler.
 * A stub until WP8 replaces this file.
 */
export const register: Register = async () => {};

/** Observes a backlog session in batches. A stub until WP8 replaces this file. */
export async function attachBacklog(
  _runtime: Runtime,
  _sessionID: string,
  _onProgress: (done: number, total: number) => void,
): Promise<void> {
  throw new Error('unavailable');
}
