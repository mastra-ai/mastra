import { createKeyed } from '@opencode/plugin/gui';
import type { ServerRef } from '@opencode/plugin/gui';
import { createRoot, createSignal, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import { RECONNECTED, rpcEventType, sessionLocation } from '../host/gui-host.js';
import { answered, pluginRpc, serverMissing } from '../host/rpc-client.js';
import type { MastraOmClient } from '../host/rpc-client.js';
import type { RpcSessionActivity } from '../rpc.js';
import { readSessionActivity, readStatus, readStatusAnswer } from '../ui/incoming.js';
import type { SessionView } from '../ui/view-state.js';
import { createStatusSource } from './status-source.js';
import type { StatusPort, StatusSource } from './status-source.js';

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
  /** The session's view while something reads it. Not reactive. */
  current(target: SessionTarget): SessionView | undefined;
  /** Fetches a session again, such as after a clear. Never rejects. */
  refresh(target: SessionTarget): Promise<void>;
  /** Fetches every read session on every server again, such as after a settings change. */
  refreshAll(): Promise<void>;
  /**
   * Starts listening to a server's events without reading a session, so activity of a session in
   * a tab that was never routed still reaches the toasts.
   */
  follow(server: ServerRef): void;
  /** The plugin's RPC client on a session's server. Build it where you call it. */
  rpc(target: SessionTarget): MastraOmClient;
}

/** Whether two targets name the same session at the same directory on the same server. */
function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
  return a.server.id === b.server.id && a.sessionID === b.sessionID && a.directory === b.directory;
}

/**
 * Creates the store. Call it once in setup, under the plugin's owner: the sources and their event
 * listeners end with that owner. `onActivity` receives every activity event of each server the
 * store follows, for toasts.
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
      // Owned by the caller's owner (the pill's setup root or the menu's render), so the watch
      // ends when the reader goes away, and each new session gets a run of its own.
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
    current: target => sources.get(target.server.id)?.current(target.sessionID),
    refresh: target => sourceOf(target.server).refresh(target.sessionID),
    refreshAll: async () => {
      await Promise.all([...sources.values()].map(source => source.refreshAll()));
    },
    follow: server => void sourceOf(server),
    rpc: target => pluginRpc(target.server.client),
  };
}

/** Runs an event listener; a throw is logged, so it never reaches the app's emitter. */
function guarded<E>(handler: (event: E) => void): (event: E) => void {
  return event => {
    try {
      handler(event);
    } catch (error) {
      console.error('[mastra-om] desktop event handler failed', error);
    }
  };
}

/**
 * The port of one server. Reads `client` and `data` from the ref at each use: a restarted or
 * re-authenticated server gets new ones under the same ref.
 */
function serverPort(server: ServerRef): StatusPort {
  /**
   * Keeps one listener on the server's live event feed, across feed replacements. The root
   * detaches the listener from the owner that first asked for the server, such as a pill or a
   * menu that closes, so it lives until the source disposes it.
   */
  const follow = (subscribe: (data: ServerRef['data']) => () => void): (() => void) =>
    createRoot(dispose => {
      createKeyed(
        () => server.data,
        data => onCleanup(subscribe(data)),
      );
      return dispose;
    });

  return {
    async fetch(sessionID, directory, signal) {
      const answer = await pluginRpc(server.client)['status.get'](
        { sessionID },
        { ...sessionLocation(directory), signal },
      );
      // The client does not validate answers; read them leniently, so a newer server part's new
      // values map to fallbacks instead of freezing the pill.
      const read = readStatusAnswer(answer);
      if ('issue' in read) throw new Error(`Unreadable memory status: ${read.issue?.message ?? 'unknown shape'}`);
      return read.value;
    },
    missing: serverMissing,
    answered: directory => answered(server.client, sessionLocation(directory).location),
    onStatus: handler =>
      follow(data =>
        data.on(
          rpcEventType('status.changed'),
          guarded(event => {
            // Events cross the wire untyped; one that cannot be read at all is skipped.
            const read = readStatus(event.data.status);
            if ('value' in read) handler(read.value);
          }),
        ),
      ),
    onActivity: handler =>
      follow(data =>
        data.on(
          rpcEventType('activity'),
          guarded(event => {
            const read = readSessionActivity(event.data);
            if ('value' in read) handler(read.value);
          }),
        ),
      ),
    onReconnect: handler => follow(data => data.on(RECONNECTED, guarded(() => handler()))),
    every(ms, run) {
      const timer = setInterval(run, ms);
      return () => clearInterval(timer);
    },
  };
}
