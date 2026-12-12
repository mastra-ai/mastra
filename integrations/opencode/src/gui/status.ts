import type { RpcCallOptions } from '@opencode/client';
import { createKeyed } from '@opencode/plugin/gui';
import type { ServerRef } from '@opencode/plugin/gui';
import { createRoot, createSignal, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import { MastraOm } from '../rpc.js';
import type { RpcSessionActivity } from '../rpc.js';
import { answered, pluginRpc, serverMissing } from '../ui/rpc-client.js';
import type { MastraOmClient } from '../ui/rpc-client.js';
import { createStatusSource } from '../ui/status-source.js';
import type { SessionView, StatusPort, StatusSource } from '../ui/status-source.js';

// One status source per server: each server answers for its own sessions, at their directories.

/** Settings tab values have no plugin prefix (app/src/runtime/plugin/settings-page-view.tsx). */
export const SETTINGS_PAGE = 'mastra-om';

/** The first event of every connection (client/src/solid/connection.ts). */
const RECONNECTED = 'server.connected';

/**
 * `rpc.<id>.<name>` (client/src/promise/rpc.ts). The app hands every event of its stream to
 * `ServerRef.data.on` by type, and that emitter outlives reconnects
 * (app/src/runtime/server/client.tsx); `events.on` would not.
 */
function rpcEventType<Name extends keyof (typeof MastraOm)['events'] & string>(
  name: Name,
): `rpc.${(typeof MastraOm)['id']}.${Name}` {
  return `rpc.${MastraOm.id}.${name}`;
}

/** The session's directory is its location (plugin/src/gui/host-apis.ts). */
export function sessionLocation(directory: string): RpcCallOptions {
  return { location: { directory } };
}

/** The server `ctx.client` reaches (plugin/src/gui/core.ts). */
export function isAppServer(server: Pick<ServerRef, 'builtin'>): boolean {
  return server.builtin;
}

export interface SessionTarget {
  readonly server: ServerRef;
  readonly sessionID: string;
  readonly directory: string;
}

export interface StatusStore {
  /** Reads a session's view for as long as the current owner lives. */
  use(target: Accessor<SessionTarget | undefined>): Accessor<SessionView | undefined>;
  /** Not reactive. */
  current(target: SessionTarget): SessionView | undefined;
  refresh(target: SessionTarget): Promise<void>;
  refreshAll(): Promise<void>;
  /** Listens to a server's events without reading a session, for toasts of tabs never routed. */
  follow(server: ServerRef): void;
  rpc(target: SessionTarget): MastraOmClient;
}

function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return a.server.id === b.server.id && a.sessionID === b.sessionID && a.directory === b.directory;
}

/** Call once in setup: the sources end with the plugin's owner. */
export function createStatusStore(onActivity?: (server: ServerRef, entry: RpcSessionActivity) => void): StatusStore {
  const sources = new Map<string, StatusSource>();
  onCleanup(() => {
    for (const source of sources.values()) source.dispose();
    sources.clear();
  });

  const sourceOf = (server: ServerRef): StatusSource => {
    let source = sources.get(server.id);
    if (source === undefined) {
      source = createStatusSource(serverPort(server), { activity: entry => onActivity?.(server, entry) });
      sources.set(server.id, source);
    }
    return source;
  };

  return {
    use(target) {
      const [view, setView] = createSignal<SessionView | undefined>(undefined);
      // Owned by the reader (the pill's setup or the menu's render), so the watch ends with it.
      createKeyed(
        target,
        current => {
          setView(undefined);
          onCleanup(sourceOf(current.server).watch(current.sessionID, current.directory, next => setView(next)));
        },
        { equals: sameTarget, otherwise: () => setView(undefined) },
      );
      return view;
    },
    current: target => sources.get(target.server.id)?.current(target.sessionID),
    refresh: target => sourceOf(target.server).refresh(target.sessionID),
    refreshAll: async () => {
      await Promise.all([...sources.values()].map(source => source.refreshAll()));
    },
    follow: server => void sourceOf(server),
    rpc: target => pluginRpc(target.server.client),
  };
}

// The app's emitter calls listeners directly; a throw must not reach it.
function guarded<E>(handler: (event: E) => void): (event: E) => void {
  return event => {
    try {
      handler(event);
    } catch (error) {
      console.error('[mastra-om] desktop event handler failed', error);
    }
  };
}

// Reads `client` and `data` at each use: a restarted server gets new ones under the same ref.
function serverPort(server: ServerRef): StatusPort {
  // The root detaches the listener from the pill or menu that first asked for the server.
  const follow = (subscribe: (data: ServerRef['data']) => () => void): (() => void) =>
    createRoot(dispose => {
      createKeyed(
        () => server.data,
        data => onCleanup(subscribe(data)),
      );
      return dispose;
    });

  return {
    fetch: (sessionID, directory, signal) =>
      pluginRpc(server.client)['status.get']({ sessionID }, { ...sessionLocation(directory), signal }),
    missing: serverMissing,
    answered: directory => answered(server.client, sessionLocation(directory).location),
    subscribe(handlers) {
      const offStatus = follow(data =>
        data.on(
          rpcEventType('status.changed'),
          guarded(event => handlers.status(event.data.status)),
        ),
      );
      const offActivity = follow(data =>
        data.on(
          rpcEventType('activity'),
          guarded(event => handlers.activity(event.data)),
        ),
      );
      return () => {
        offStatus();
        offActivity();
      };
    },
    onReconnect: handler =>
      follow(data =>
        data.on(
          RECONNECTED,
          guarded(() => handler()),
        ),
      ),
    every(ms, run) {
      const timer = setInterval(run, ms);
      return () => clearInterval(timer);
    },
  };
}
