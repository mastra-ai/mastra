import type { HostModelRef } from '../host/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import type { Role, Runtime } from './contracts.js';

/** The request a model shim call prepared for the `generate` hook to put in place. */
export interface PreparedRequest {
  role: Role;
  /** The helper session the call runs on; a nonce seen on another session is not ours. */
  helperID: string;
  system: GenerateEvent['system'];
  messages: GenerateEvent['messages'];
  options: GenerateEvent['options'];
  /** Set by the hook once the request is in place; a reply to an unconsumed request is discarded. */
  consumed: boolean;
}

/** A role's helper session for one observed session, with the model it was last set to. */
export interface HelperEntry {
  helperID: string;
  ref: HostModelRef;
}

/** Helper session bookkeeping shared by every location. */
export interface HelperState {
  /** Helpers by storage key, as a promise so concurrent calls create one helper. */
  entries: Map<string, Promise<HelperEntry>>;
  /** Helper ids by storage key, once known, to find the entry of a deleted helper. */
  ids: Map<string, string>;
  /** Observed sessions deleted while this process ran, so a late creation does not store a key. */
  deleted: Set<string>;
}

/**
 * Fingerprints of requests whose attempt the engine abandoned on its idle timeout, so the
 * engine's retry of the same request fails at once instead of running the call again.
 */
export type TimedOut = Map<string, number>;

// OpenCode evaluates the module once per location, and one location's shim meets another's
// `generate` hook, so this state lives on `runtime.shared`.

/** Requests waiting for the `generate` hook, by nonce. */
export function nonces(runtime: Runtime): Map<string, PreparedRequest> {
  return runtime.shared('mastra-om.nonces', () => new Map<string, PreparedRequest>());
}

/** Helper session bookkeeping. */
export function helperState(runtime: Runtime): HelperState {
  return runtime.shared<HelperState>('mastra-om.helpers', () => ({
    entries: new Map(),
    ids: new Map(),
    deleted: new Set(),
  }));
}

/** Requests abandoned on the engine's idle timeout, with the time they were abandoned. */
export function timedOut(runtime: Runtime): TimedOut {
  return runtime.shared<TimedOut>('mastra-om.timed-out', () => new Map());
}
