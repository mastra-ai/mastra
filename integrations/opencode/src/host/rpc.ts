import type { RpcRegistration } from '@opencode/plugin/promise/rpc';
import type { MastraOmRpc } from '../rpc.js';
import type { StatusStore } from '../server/contracts.js';
import { warn } from '../server/log.js';

// OpenCode behaviour the RPC relies on (`@opencode/plugin` 2.5.1):
// - Every location forwards every change, so a client may get one event per location and dedupes
//   (packages/core/src/rpc.ts, `register`).
// - A thrown handler error reaches the caller as `rpc.internal` without its message
//   (packages/core/src/rpc.ts, `call`).
// - Input is parsed with the method's schema before the handler runs (packages/core/src/rpc.ts, `call`).
// - An optional field present as undefined fails response encoding
//   (packages/server/src/middleware/schema-error.ts).
// - The newest registration of a contract answers calls (packages/core/src/rpc.ts, `call`).

/** A failed send is logged and dropped; the TUI fetches the full status again on mount. */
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
