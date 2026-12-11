import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import { emptyView, withActivity, withFailure, withFetched, withStatus } from '../ui/view-state.js';
import type { SessionView } from '../ui/view-state.js';

// The memory status of the sessions one server answers for. It fetches `status.get` when a
// session is first watched, after every reconnect of the server's event stream and on a slow
// timer, and applies the `status.changed` and `activity` events of watched sessions in between.
// No Solid import: src/gui/status.ts wraps it in signals, and Vitest drives it with an in-memory
// port.

/** How often a watched session is fetched again, for events the stream dropped without a reconnect. */
export const REFRESH_INTERVAL = 60_000;

/** The RPC calls, events and timer the status source uses, for one server. */
export interface StatusPort {
  /** `status.get` for the session, sent to the location of its directory. */
  fetch(
    sessionID: string,
    directory: string,
    signal: AbortSignal,
  ): Promise<{ status: RpcStatus; activity: RpcActivity[] }>;
  /** Whether a fetch failed because the server has no usable server part. */
  missing(error: unknown): boolean;
  /** Called when an event of a watched session shows that its directory's server part runs. */
  answered(directory: string): void;
  onStatus(handler: (status: RpcStatus) => void): () => void;
  onActivity(handler: (entry: RpcSessionActivity) => void): () => void;
  /** Called on every connection of the server's event stream. */
  onReconnect(handler: () => void): () => void;
  /** Runs `run` every `ms` milliseconds until the returned function is called. */
  every(ms: number, run: () => void): () => void;
}

export interface StatusSource {
  /**
   * Calls `listener` with the session's view now and after every change, until the returned
   * function is called. The first watcher of a session starts its fetch; a watcher with another
   * directory, as after the session moved, fetches again from there.
   */
  watch(sessionID: string, directory: string, listener: (view: SessionView) => void): () => void;
  /** The session's view while something watches it. */
  current(sessionID: string): SessionView | undefined;
  /** Fetches a watched session again, such as after a clear. Never rejects. */
  refresh(sessionID: string): Promise<void>;
  /** Fetches every watched session again, such as after a threshold change. Never rejects. */
  refreshAll(): Promise<void>;
  dispose(): void;
}

interface Entry {
  view: SessionView;
  directory: string;
  readonly listeners: Set<(view: SessionView) => void>;
  /** Counts `status.changed` events, so a fetch can tell whether one arrived while it ran. */
  statusEvents: number;
  /** Aborts the running fetch when a newer one starts or the session is dropped. */
  fetch?: AbortController;
}

/** Callbacks for every activity event of the server, whether or not its session is watched. */
export interface StatusHooks {
  activity?(entry: RpcSessionActivity): void;
}

/** Creates the status source. Nothing it does throws into the caller, the timer or the event stream. */
export function createStatusSource(port: StatusPort, hooks: StatusHooks = {}): StatusSource {
  const sessions = new Map<string, Entry>();
  let disposed = false;

  /** Stores a new view and tells the session's listeners. */
  const update = (entry: Entry, view: SessionView) => {
    if (view === entry.view) return;
    entry.view = view;
    for (const listener of [...entry.listeners]) safely(() => listener(view));
  };

  /** Fetches one session; a newer fetch or a dropped session aborts and discards the answer. */
  const load = async (sessionID: string) => {
    const entry = sessions.get(sessionID);
    if (entry === undefined) return;
    entry.fetch?.abort();
    const controller = new AbortController();
    entry.fetch = controller;
    const statusEvents = entry.statusEvents;
    const current = () => !controller.signal.aborted && sessions.get(sessionID) === entry;
    try {
      const result = await port.fetch(sessionID, entry.directory, controller.signal);
      if (!current()) return;
      update(entry, withFetched(entry.view, result, entry.statusEvents !== statusEvents));
    } catch (error) {
      if (!current()) return;
      // A server without the server part is the unmanaged state, not an error.
      update(entry, withFailure(entry.view, port.missing(error) ? 'unavailable' : 'failed'));
    } finally {
      if (entry.fetch === controller) entry.fetch = undefined;
    }
  };

  /** Drops a session that nothing watches anymore. */
  const drop = (sessionID: string, entry: Entry) => {
    if (sessions.get(sessionID) !== entry) return;
    entry.fetch?.abort();
    sessions.delete(sessionID);
  };

  const offStatus = port.onStatus(status => {
    const entry = sessions.get(status.sessionID);
    if (entry === undefined) return;
    safely(() => port.answered(entry.directory));
    entry.statusEvents++;
    update(entry, withStatus(entry.view, status));
  });
  const offActivity = port.onActivity(activity => {
    safely(() => hooks.activity?.(activity));
    const entry = sessions.get(activity.sessionID);
    if (entry === undefined) return;
    safely(() => port.answered(entry.directory));
    update(entry, withActivity(entry.view, activity));
  });
  /** Fetches every watched session again; resolves once every answer is applied. */
  const reloadAll = async () => {
    await Promise.all([...sessions.keys()].map(sessionID => load(sessionID)));
  };
  // Changes published while the stream was down are lost, so every watched session fetches again.
  const offReconnect = port.onReconnect(() => void reloadAll());
  const offTimer = port.every(REFRESH_INTERVAL, () => void reloadAll());

  return {
    watch(sessionID, directory, listener) {
      let entry = sessions.get(sessionID);
      const fresh = entry === undefined || entry.directory !== directory;
      if (entry === undefined) {
        entry = { view: emptyView(sessionID), directory, listeners: new Set(), statusEvents: 0 };
        if (!disposed) sessions.set(sessionID, entry);
      }
      entry.directory = directory;
      const watched = entry;
      // A wrapper, so the same listener can watch twice and stop once per watch.
      const own = (view: SessionView) => listener(view);
      watched.listeners.add(own);
      safely(() => own(watched.view));
      if (fresh) void load(sessionID);
      return () => {
        watched.listeners.delete(own);
        // Forget unwatched sessions, so switching through many sessions keeps nothing around.
        if (watched.listeners.size === 0) drop(sessionID, watched);
      };
    },
    current: sessionID => sessions.get(sessionID)?.view,
    refresh: sessionID => load(sessionID),
    refreshAll: reloadAll,
    dispose() {
      disposed = true;
      offStatus();
      offActivity();
      offReconnect();
      offTimer();
      for (const [sessionID, entry] of [...sessions]) drop(sessionID, entry);
    },
  };
}

/** Runs a callback whose failure must not stop the others or reach the event stream. */
function safely(run: () => void) {
  try {
    run();
  } catch (error) {
    console.error('[mastra-om] desktop status listener failed', error);
  }
}
