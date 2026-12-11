import type { RpcEventPayload } from '@opencode/client';
import type { MastraOm, RpcSessionActivity, RpcStatus } from '../rpc.js';
import type { MastraOmClient } from './rpc-client.js';

// How the TUI part receives the server part's RPC events. Line numbers refer to the OpenCode
// repository at @opencode/plugin 2.5.1. Calls and their errors go through src/host/rpc-client.ts,
// which the desktop part shares. No `node:*` import: the TUI bundle loads this.

/** Receivers for the two RPC events. */
export interface EventHandlers {
  status(status: RpcStatus): void;
  activity(entry: RpcSessionActivity): void;
}

/**
 * Subscribes to `status.changed` and `activity` and returns one function that ends both.
 *
 * A subscription lives only as long as the client's shared event stream: `events.on` runs one
 * `for await` over it (packages/client/src/promise/rpc.ts:131-142), and when the stream drops
 * every subscriber is finished (packages/client/src/shared-events.ts:55-65). The host reconnects
 * on a new stream (packages/client/src/solid/connection.ts:99) that old subscribers are not part
 * of. Callers must therefore subscribe again on every `server.connected`.
 *
 * The loops run here over `events.subscribe` instead of through `events.on`, whose loop logs every
 * end of the stream as an error (rpc.ts:138-140), once per reconnect. A stream that ends, with or
 * without an error, is the disconnect the reconnect recovers from, so it is not logged; an aborted
 * subscription ends without an error (rpc.ts:62-83). Handlers
 * must not throw: a throw ends the loop like a dropped stream.
 */
export function subscribeEvents(events: MastraOmClient['events'], handlers: EventHandlers): () => void {
  const controller = new AbortController();
  /** Feeds one event's payloads to its handler until the stream ends or the caller stops. */
  const follow = async <Name extends 'status.changed' | 'activity'>(
    name: Name,
    handle: (event: RpcEventPayload<typeof MastraOm, Name>) => void,
  ) => {
    try {
      for await (const event of events.subscribe(name, { signal: controller.signal })) handle(event);
    } catch {
      // The stream dropped; `server.connected` follows and the caller subscribes again.
    }
  };
  void follow('status.changed', event => handlers.status(event.data.status));
  void follow('activity', event => handlers.activity(event.data));
  return () => controller.abort();
}
