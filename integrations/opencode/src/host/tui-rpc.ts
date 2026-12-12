import type { RpcEventPayload } from '@opencode/client';
import type { MastraOm, RpcSessionActivity, RpcStatus } from '../rpc.js';
import type { MastraOmClient } from './rpc-client.js';

export interface EventHandlers {
  status(status: RpcStatus): void;
  activity(entry: RpcSessionActivity): void;
}

/**
 * Subscriptions end when the shared stream drops (packages/client/src/shared-events.ts:55-65), so
 * callers subscribe again on every `server.connected`. Uses `events.subscribe` because `events.on`
 * logs each drop as an error (packages/client/src/promise/rpc.ts:131-142). Handlers must not throw.
 */
export function subscribeEvents(events: MastraOmClient['events'], handlers: EventHandlers): () => void {
  const controller = new AbortController();
  const follow = async <Name extends 'status.changed' | 'activity'>(
    name: Name,
    handle: (event: RpcEventPayload<typeof MastraOm, Name>) => void,
  ) => {
    try {
      for await (const event of events.subscribe(name, { signal: controller.signal })) handle(event);
    } catch {
      // Dropped stream; the reconnect resubscribes.
    }
  };
  void follow('status.changed', event => handlers.status(event.data.status));
  void follow('activity', event => handlers.activity(event.data));
  return () => controller.abort();
}
