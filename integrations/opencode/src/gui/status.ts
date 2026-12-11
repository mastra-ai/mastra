import { createKeyed } from '@opencode/plugin/gui';
import type { ServerRef } from '@opencode/plugin/gui';
import { createRoot, createSignal, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import { RECONNECTED, rpcEventType, sessionLocation } from '../host/gui-host.js';
import { pluginRpc, serverMissing } from '../host/gui-rpc.js';
import type { MastraOmClient } from '../host/gui-rpc.js';
import { sessionActivitySchema, statusSchema } from '../rpc.js';
import type { RpcSessionActivity } from '../rpc.js';
import { createStatusSource } from './status-source.js';
import type { StatusPort, StatusSource } from './status-source.js';
import type { SessionView } from './view-state.js';

// The Solid side of the status source: one source per server, made on first use under the
// plugin's owner, and a reader that follows the routed session. Each server answers for its own
// sessions, so a session is always asked on its own server and at its own directory.

/** A session to read, and where to ask about it. */
export interface SessionTarget {
  readonly server: ServerRef;
  readonly sessionID: string;
  /** The session's directory, whose location answers for it. */
  readonly directory: string;
}

/** The window's memory status of sessions on every server; see {@link createStatusStore}. */
export interface StatusStore {
  /**
   * Reads a session's view for as long as the current owner lives. Undefined while `target` gives
   * no session and until the source reports the first view.
   */
  use(target: Accessor<SessionTarget | undefined>): Accessor<SessionView | undefined>;
  /** Fetches a session again, such as after a clear. Never rejects. */
  refresh(target: SessionTarget): Promise<void>;
  /** The plugin's RPC client on a session's server. Build it where you call it. */
  rpc(target: SessionTarget): MastraOmClient;
}

/** Whether two targets name the same session at the same directory on the same server. */
export function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return a.server.id === b.server.id && a.sessionID === b.sessionID && a.directory === b.directory;
}

/**
 * Creates the store. Call it once in setup, under the plugin's owner: the sources and their event
 * listeners end with that owner. `onActivity` receives every activity event of each server the
 * store reads, for toasts.
 */
export function createStatusStore(onActivity?: (server: ServerRef, entry: RpcSessionActivity) => void): StatusStore {
  const sources = new Map<string, StatusSource>();
  onCleanup(() => {
    for (const source of sources.values()) source.dispose();
    sources.clear();
  });

  /** The source of a server, made on first use. */
  const sourceOf = (server: ServerRef): StatusSource => {
    let source = sources.get(server.id);
    if (source === undefined) {
      source = createStatusSource(serverPort(server), {
        activity: entry => onActivity?.(server, entry),
      });
      sources.set(server.id, source);
    }
    return source;
  };

  return {
    use(target) {
      const [view, setView] = createSignal<SessionView | undefined>(undefined);
      createKeyed(
        target,
        current => {
          setView(undefined);
          const stop = sourceOf(current.server).watch(current.sessionID, current.directory, next => setView(next));
          onCleanup(stop);
        },
        { equals: sameTarget, otherwise: () => setView(undefined) },
      );
      return view;
    },
    refresh: target => sourceOf(target.server).refresh(target.sessionID),
    rpc: target => pluginRpc(target.server.client),
  };
}

/**
 * The port of one server. Reads `client` and `data` from the ref at each use: a restarted or
 * re-authenticated server gets new ones under the same ref.
 */
export function serverPort(server: ServerRef): StatusPort {
  /** Listens to one event type on the server's live event feed, across feed replacements. */
  const listen = (type: string, handler: (data: unknown) => void): (() => void) =>
    createRoot(dispose => {
      createKeyed(
        () => server.data,
        data => {
          const off = data.on(type as `rpc.${string}`, (event: { data: unknown }) => {
            try {
              handler(event.data);
            } catch (error) {
              console.error('[mastra-om] desktop event handler failed', error);
            }
          });
          onCleanup(off);
        },
      );
      return dispose;
    });

  return {
    fetch: (sessionID, directory, signal) =>
      pluginRpc(server.client)['status.get']({ sessionID }, { ...sessionLocation(directory), signal }),
    missing: serverMissing,
    onStatus: handler =>
      listen(rpcEventType('status.changed'), data => {
        // Events cross the wire untyped; a malformed one from another plugin version is skipped.
        const parsed = statusSchema.safeParse((data as { status?: unknown } | undefined)?.status);
        if (parsed.success) handler(parsed.data);
      }),
    onActivity: handler =>
      listen(rpcEventType('activity'), data => {
        const parsed = sessionActivitySchema.safeParse(data);
        if (parsed.success) handler(parsed.data);
      }),
    onReconnect: handler => listen(RECONNECTED, () => handler()),
    every(ms, run) {
      const timer = setInterval(run, ms);
      return () => clearInterval(timer);
    },
  };
}
