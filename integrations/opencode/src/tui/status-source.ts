import { serverMissing } from '../host/rpc-client.js';
import type { EventHandlers } from '../host/tui-rpc.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import { createStatusSource as createShared } from '../ui/status-source.js';
import type { StatusHooks } from '../ui/status-source.js';
import type { SessionView } from '../ui/view-state.js';

export type { StatusHooks };

export interface StatusPort {
  /** `status.get` sent to the session's own location. */
  fetch(sessionID: string): Promise<{ status: RpcStatus; activity: RpcActivity[] }>;
  subscribe(handlers: EventHandlers): () => void;
  onReconnect(handler: () => void): () => void;
}

export interface StatusSource {
  watch(sessionID: string, listener: (view: SessionView) => void): () => void;
  current(sessionID: string): SessionView | undefined;
  refresh(sessionID: string): Promise<void>;
  dispose(): void;
}

/** The shared source with one location per session, chosen by `port.fetch`. */
export function createStatusSource(port: StatusPort, hooks: StatusHooks = {}): StatusSource {
  const source = createShared(
    {
      fetch: sessionID => port.fetch(sessionID),
      missing: serverMissing,
      subscribe: handlers => port.subscribe(handlers),
      onReconnect: handler => port.onReconnect(handler),
    },
    hooks,
  );
  return {
    watch: (sessionID, listener) => source.watch(sessionID, '', listener),
    current: source.current,
    refresh: source.refresh,
    dispose: source.dispose,
  };
}
