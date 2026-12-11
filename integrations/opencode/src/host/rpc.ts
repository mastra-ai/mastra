import type { RpcRegistration } from '@opencode/plugin/promise/rpc';
import type { MastraOmRpc } from '../rpc.js';
import type { StatusStore } from '../server/contracts.js';
import { warn } from '../server/log.js';

// How the plugin's RPC behaves in the host. Paths refer to the OpenCode repository at
// `@opencode/plugin` 2.5.1.
//
// - `registration.events.emit` publishes with the registering location as the event's location
//   (packages/core/src/rpc.ts, `register`), and a client subscription only receives events of its
//   own location (packages/core/src/bus.ts, `local`). A TUI therefore hears only the location it
//   subscribed through, so every location forwards every status change, not just one of them.
// - A handler that throws or rejects is logged by the host as "rpc handler failed" and reaches the
//   caller as `rpc.internal` with the message "RPC call failed" (packages/core/src/rpc.ts, `call`).
//   Only errors built with the call's `error` factory keep their type and message.
// - The host parses a call's input with the method's input schema before the handler runs and
//   answers `rpc.invalid_input` when it does not match (packages/core/src/rpc.ts, `call`), so
//   handlers rely on the input shape without checking it again.
// - A result or event must survive the host's JSON encoding. An optional field present with the
//   value undefined passes the zod schema but fails the HTTP response encoding, and the caller
//   gets "Server failed to encode its response" (packages/server/src/middleware/schema-error.ts).
//   The status store therefore removes a field instead of setting it to undefined.
// - Several registrations of one contract may exist; the newest answers calls
//   (packages/core/src/rpc.ts, `registrations.get(rpcID)?.at(-1)`), and disposing one leaves the
//   others in place.

/**
 * Sends every status change and activity entry of the store as RPC events through this
 * location's registration. Returns the unsubscribe. An event that fails to send is logged and
 * dropped: the TUI fetches the full status again on mount, so a lost event heals on its own.
 */
export function forwardStatus(status: StatusStore, registration: RpcRegistration<MastraOmRpc>): () => void {
  return status.subscribe(change => {
    if (change.status !== undefined) {
      void registration.events
        .emit('status.changed', { status: change.status })
        .catch((error: unknown) => warn('Sending a memory status event failed', error));
    }
    if (change.activity !== undefined) {
      void registration.events
        .emit('activity', change.activity)
        .catch((error: unknown) => warn('Sending a memory activity event failed', error));
    }
  });
}
