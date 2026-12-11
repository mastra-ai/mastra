import { z } from 'zod';
import type { EventHandlers } from '../host/tui-rpc.js';
import { serverMissing } from '../host/tui-rpc.js';
import { activitySchema, sessionActivitySchema, statusSchema } from '../rpc.js';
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
  /**
   * Subscribes to `status.changed` and `activity`; returns the unsubscribe. The subscription ends
   * when the event stream drops, so the source subscribes again on every reconnect (see
   * `subscribeEvents` in src/host/tui-rpc.ts).
   */
  subscribe(handlers: EventHandlers): () => void;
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
  /** Fetches a watched session again, such as after `/memory clear` or a settings change. */
  refresh(sessionID: string): Promise<void>;
  dispose(): void;
}

/** A `status.get` answer; unknown keys pass, so a newer server part's additions survive. */
const fetchAnswer = z.object({ status: statusSchema.loose(), activity: z.array(activitySchema.loose()) });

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
    /** Whether this fetch is still the one that counts. */
    const current = () => sessions.get(sessionID) === entry && entry.fetches === fetch;
    try {
      const result = valid(fetchAnswer, await port.fetch(sessionID), 'status.get');
      if (result === undefined) {
        if (current()) update(entry, withFailure(entry.view, 'failed'));
        return;
      }
      // An inert server part never publishes events, so its status reaches the hooks only here.
      safely(() => hooks.status?.(result.status));
      if (!current()) return;
      update(entry, withFetched(entry.view, result, entry.statusEvents !== statusEvents));
    } catch (error) {
      if (!current()) return;
      update(entry, withFailure(entry.view, serverMissing(error) ? 'unavailable' : 'failed'));
    }
  };

  // Each body runs inside `safely`: a throw, such as on a malformed payload from an older server
  // part, would end the host's event loop for this subscription for good.
  // Payloads are checked first: the client does not validate events, and a malformed status in a
  // view would break the footer. Unknown keys pass, so a newer server part's additions survive.
  const handlers: EventHandlers = {
    /** Applies `status.changed`; repeated copies of one event replace the status with itself. */
    status: payload =>
      safely(() => {
        const status = valid(statusSchema.loose(), payload, 'status.changed');
        if (status === undefined) return;
        safely(() => hooks.status?.(status));
        const entry = sessions.get(status.sessionID);
        if (entry === undefined) return;
        entry.statusEvents++;
        update(entry, withStatus(entry.view, status));
      }),
    /** Applies an `activity` entry; the view's list drops repeated copies. */
    activity: payload =>
      safely(() => {
        const activity = valid(sessionActivitySchema.loose(), payload, 'activity');
        if (activity === undefined) return;
        safely(() => hooks.activity?.(activity));
        const entry = sessions.get(activity.sessionID);
        if (entry !== undefined) update(entry, withActivity(entry.view, activity));
      }),
  };

  let unsubscribe = port.subscribe(handlers);
  // The old subscription ended with the old stream, and changes published while it was down are
  // lost, so subscribe again and fetch every watched session.
  const offReconnect = port.onReconnect(() =>
    safely(() => {
      unsubscribe();
      unsubscribe = port.subscribe(handlers);
      for (const sessionID of sessions.keys()) void load(sessionID);
    }),
  );

  return {
    /** See {@link StatusSource.watch}. */
    watch(sessionID, listener) {
      let entry = sessions.get(sessionID);
      const fresh = entry === undefined;
      if (entry === undefined) {
        entry = { view: emptyView(sessionID), listeners: new Set(), statusEvents: 0, fetches: 0 };
        sessions.set(sessionID, entry);
      }
      const watched = entry;
      /** A wrapper, so the same listener can watch twice and stop once per watch. */
      const own = (view: SessionView) => listener(view);
      watched.listeners.add(own);
      safely(() => own(watched.view));
      if (fresh) void load(sessionID);
      /** Stops this watch, and forgets the session when nothing else watches it. */
      return () => {
        watched.listeners.delete(own);
        // Forgetting unwatched sessions keeps nothing around while the user switches through many.
        if (watched.listeners.size === 0 && sessions.get(sessionID) === watched) sessions.delete(sessionID);
      };
    },
    /** The stored view; undefined for a session nothing watches. */
    current: sessionID => sessions.get(sessionID)?.view,
    /** Fetches the session again if it is watched. */
    refresh: sessionID => load(sessionID),
    /** Ends the event subscription and the reconnect listener and forgets every session. */
    dispose() {
      unsubscribe();
      offReconnect();
      sessions.clear();
    },
  };
}

/** The payload when it matches the schema; otherwise logs it and returns undefined. */
function valid<T>(schema: z.ZodType<T>, payload: unknown, event: string): T | undefined {
  const parsed = schema.safeParse(payload);
  if (parsed.success) return parsed.data;
  console.error(`[mastra-om] Ignored a malformed ${event} event`, parsed.error.issues[0]);
  return undefined;
}

/** Runs a callback whose failure must not stop the others or reach the event stream. */
function safely(run: () => void) {
  try {
    run();
  } catch (error) {
    console.error('[mastra-om] TUI status update failed', error);
  }
}
