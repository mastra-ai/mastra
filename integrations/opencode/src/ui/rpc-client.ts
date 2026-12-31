import type { RpcClient } from '@opencode/client';
import type { MastraOm } from '../rpc.js';

// What both UIs share of calling the server part. Types only from `../rpc.js`: the desktop window
// cannot load its schemas.

export type MastraOmClient = RpcClient<typeof MastraOm>;

// The host's one-shot CLI commands wait as long for a location's plugins (cli/src/services/plugin-startup.ts).
const LOAD_WAIT = 5_000;
const RETRY_WAIT = 250;

/**
 * A cold location answers `rpc.unavailable` until its plugins load, instead of waiting
 * (core/src/rpc.ts), so a call that meets it is sent again for up to {@link LOAD_WAIT}.
 */
export async function retryCold<T>(call: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOAD_WAIT;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (rpcError(error).type !== 'rpc.unavailable' || Date.now() >= deadline) throw error;
      await new Promise<void>(resolve => setTimeout(() => resolve(), RETRY_WAIT));
    }
  }
}

/**
 * `rpc.unavailable`: nothing registered the id; `rpc.method_not_found`: an older server part lacks
 * the method (core/src/rpc.ts).
 */
export function serverMissing(error: unknown): boolean {
  const type = rpcError(error).type;
  return type === 'rpc.unavailable' || type === 'rpc.method_not_found';
}

/** The promise client rejects with a plain object (client/src/promise/rpc.ts). */
export function rpcError(error: unknown): { type?: string; message?: string; data?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  const record: { type?: unknown; message?: unknown; data?: unknown } = error;
  return {
    ...(typeof record.type === 'string' ? { type: record.type } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...('data' in record ? { data: record.data } : {}),
  };
}

/** The reason of the typed `unavailable` error, `''` without one, undefined for other errors. */
export function unavailableReason(error: unknown): string | undefined {
  const { type, data } = rpcError(error);
  if (type !== 'unavailable') return undefined;
  const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : undefined;
  return typeof reason === 'string' ? reason : '';
}
