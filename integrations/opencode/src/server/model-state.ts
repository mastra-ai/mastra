import type { HostModelRef } from '../host/model-path.js';
import type { GenerateEvent } from '../host/session-hooks.js';
import type { Role, Runtime } from './contracts.js';

export interface PreparedRequest {
  role: Role;
  helperID: string;
  system: GenerateEvent['system'];
  messages: GenerateEvent['messages'];
  options: GenerateEvent['options'];
  /** Set by the hook once the request is in place; a reply to an unconsumed request is discarded. */
  consumed: boolean;
}

export interface HelperEntry {
  helperID: string;
  ref: HostModelRef;
}

interface HelperState {
  /** By storage key, as a promise so concurrent calls create one helper. */
  entries: Map<string, Promise<HelperEntry>>;
  /** Helper ids by storage key, to find the entry of a deleted helper. */
  ids: Map<string, string>;
  /** Observed sessions deleted while this process ran, so a late creation does not store a key. */
  deleted: Set<string>;
}

/** Fingerprints of requests the engine abandoned on its idle timeout, with the time. */
type TimedOut = Map<string, number>;

// OpenCode evaluates the module once per location, and one location's shim meets another's
// `generate` hook, so this state lives on `runtime.shared`.

export function nonces(runtime: Runtime): Map<string, PreparedRequest> {
  return runtime.shared('mastra-om.nonces', () => new Map<string, PreparedRequest>());
}

export function helperState(runtime: Runtime): HelperState {
  return runtime.shared<HelperState>('mastra-om.helpers', () => ({
    entries: new Map(),
    ids: new Map(),
    deleted: new Set(),
  }));
}

export function timedOut(runtime: Runtime): TimedOut {
  return runtime.shared<TimedOut>('mastra-om.timed-out', () => new Map());
}
