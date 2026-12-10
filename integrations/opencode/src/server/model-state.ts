import type { GenerateEvent } from '../host/session-hooks.js';
import type { Runtime } from './contracts.js';

/** The request a model shim call prepared for the `generate` hook to put in place. */
export interface PreparedRequest {
  /** The helper session the call runs on; a nonce seen on another session is not ours. */
  helperID: string;
  system: GenerateEvent['system'];
  messages: GenerateEvent['messages'];
  options: GenerateEvent['options'];
}

/** Helper session bookkeeping shared by every location. */
export interface HelperState {
  /** Helper ids by storage key, as a promise so concurrent calls create one helper. */
  pending: Map<string, Promise<string>>;
  /** Observed sessions deleted while this process ran, so a late creation does not store a key. */
  deleted: Set<string>;
}

const SHARED = Symbol.for('mastra-om.shared');

/**
 * One value per key for the whole process. OpenCode evaluates the module once per location, and
 * the shim built by one location's module meets the `generate` hook of another, so module scope
 * would split this state.
 *
 * Stand-in for `runtime.shared(key, init)` until the runtime gains it; switching is a change to
 * this function only.
 */
function shared<T>(_runtime: Runtime, key: string, init: () => T): T {
  const holder = globalThis as typeof globalThis & { [SHARED]?: Map<string, unknown> };
  const store = (holder[SHARED] ??= new Map());
  if (!store.has(key)) store.set(key, init());
  return store.get(key) as T;
}

/** Requests waiting for the `generate` hook, by nonce. */
export function nonces(runtime: Runtime): Map<string, PreparedRequest> {
  return shared(runtime, 'mastra-om.nonces', () => new Map<string, PreparedRequest>());
}

/** Helper session bookkeeping. */
export function helperState(runtime: Runtime): HelperState {
  return shared(runtime, 'mastra-om.helpers', () => ({ pending: new Map(), deleted: new Set() }));
}
