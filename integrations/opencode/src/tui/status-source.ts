import { serverMissing } from '../host/tui-rpc.js';
import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import { emptyView, withActivity, withFailure, withFetched, withStatus } from './view-state.js';
import type { SessionView } from './view-state.js';

// The per-session memory status the footer, the sidebar and the dialogs read. It fetches
// `status.get` when a session is first watched and after every reconnect, then applies the
// `status.changed` and `activity` events of that session. No Solid import: views wrap it in a
// signal, and Vitest drives it with an in-memory port.

/** The RPC calls and events the status source uses. */
export interface StatusPort {
  /** `status.get` for the session, sent to the session's own location. */
  fetch(sessionID: string): Promise<{ status: RpcStatus; activity: RpcActivity[] }>;
  onStatus(handler: (status: RpcStatus) => void): () => void;
  onActivity(handler: (entry: RpcSessionActivity) => void): () => void;
  /** Called on the first connection and every reconnect of the host's event stream. */
  onReconnect(handler: () => void): () => void;
}

/**
 * Callbacks for every event, whether or not its session is watched, and for every fetched
 * status; used for toasts.
 */
export interface StatusHooks {
  status?(status: RpcStatus): void;
  activity?(entry: RpcSessionActivity): void;
}

export interface StatusSource {
  /**
   * Calls `listener` with the session's view now and after every change, until the returned
   * function is called. The first watcher of a session starts its fetch.
   */
  watch(sessionID: string, listener: (view: SessionView) => void): () => void;
  /** The session's view while something watches it. */
  current(sessionID: string): SessionView | undefined;
  /** Fetches a watched session again, such as after `/memory clear`. */
  refresh(sessionID: string): Promise<void>;
  dispose(): void;
}

interface Entry {
  view: SessionView;
  readonly listeners: Set<(view: SessionView) => void>;
  /** Counts `status.changed` events, so a fetch can tell whether one arrived while it ran. */
  statusEvents: number;
  /** Counts fetches, so only the newest answer applies. */
  fetches: number;
}

/** Creates the status source. Nothing it does throws into the caller or the event stream. */
export function createStatusSource(port: StatusPort, hooks: StatusHooks = {}): StatusSource {
  const sessions = new Map<string, Entry>();

  /** Stores a new view and tells the session's listeners. */
  const update = (entry: Entry, view: SessionView) => {
    if (view === entry.view) return;
    entry.view = view;
    for (const listener of [...entry.listeners]) safely(() => listener(view));
  };

  /** Fetches one session; a newer fetch or a dropped session discards the answer. */
  const load = async (sessionID: string) => {
    const entry = sessions.get(sessionID);
    if (entry === undefined) return;
    const fetch = ++entry.fetches;
    const statusEvents = entry.statusEvents;
    const current = () => sessions.get(sessionID) === entry && entry.fetches === fetch;
    try {
      const result = await port.fetch(sessionID);
      // An inert server part never publishes events, so its status reaches the hooks only here.
      safely(() => hooks.status?.(result.status));
      if (!current()) return;
      update(entry, withFetched(entry.view, result, entry.statusEvents !== statusEvents));
    } catch (error) {
      if (!current()) return;
      update(entry, withFailure(entry.view, serverMissing(error) ? 'unavailable' : 'failed'));
    }
  };

  const offStatus = port.onStatus(status => {
    safely(() => hooks.status?.(status));
    const entry = sessions.get(status.sessionID);
    if (entry === undefined) return;
    entry.statusEvents++;
    update(entry, withStatus(entry.view, status));
  });
  const offActivity = port.onActivity(activity => {
    safely(() => hooks.activity?.(activity));
    const entry = sessions.get(activity.sessionID);
    if (entry !== undefined) update(entry, withActivity(entry.view, activity));
  });
  // Changes published while the stream was down are lost, so every watched session fetches again.
  const offReconnect = port.onReconnect(() => {
    for (const sessionID of sessions.keys()) void load(sessionID);
  });

  return {
    watch(sessionID, listener) {
      let entry = sessions.get(sessionID);
      const fresh = entry === undefined;
      if (entry === undefined) {
        entry = { view: emptyView(sessionID), listeners: new Set(), statusEvents: 0, fetches: 0 };
        sessions.set(sessionID, entry);
      }
      const watched = entry;
      // A wrapper, so the same listener can watch twice and stop once per watch.
      const own = (view: SessionView) => listener(view);
      watched.listeners.add(own);
      safely(() => own(watched.view));
      if (fresh) void load(sessionID);
      return () => {
        watched.listeners.delete(own);
        // Forget unwatched sessions, so switching through many sessions keeps nothing around.
        if (watched.listeners.size === 0 && sessions.get(sessionID) === watched) sessions.delete(sessionID);
      };
    },
    current: sessionID => sessions.get(sessionID)?.view,
    refresh: sessionID => load(sessionID),
    dispose() {
      offStatus();
      offActivity();
      offReconnect();
      sessions.clear();
    },
  };
}

/** Runs a callback whose failure must not stop the others or reach the event stream. */
function safely(run: () => void) {
  try {
    run();
  } catch (error) {
    console.error('[mastra-om] TUI status listener failed', error);
  }
}
