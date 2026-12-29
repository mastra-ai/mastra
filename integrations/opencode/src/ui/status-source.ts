import type { RpcEventPayload } from '@opencode/client';
import type { MastraOm, RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import { ACTIVITY_FALLBACK } from '../texts.js';
import type { MastraOmClient } from './rpc-client.js';

// The memory status of the sessions one server answers for, shared by the TUI and the desktop
// part. No OpenTUI, Solid or `node:*` import: both bundles load it.

const ACTIVITY_LIMIT = 20;

/** How often the desktop refetches watched sessions, for events lost without a reconnect. */
const REFRESH_INTERVAL = 60_000;

/**
 * `unavailable`: no server part at the location; `mismatch`: its answer has another shape, so it
 * runs another version of the plugin; `failed`: the fetch failed otherwise.
 */
type Availability = 'loading' | 'ready' | 'unavailable' | 'mismatch' | 'failed';

export interface SessionView {
  readonly sessionID: string;
  readonly availability: Availability;
  readonly status?: RpcStatus;
  /** Oldest first. */
  readonly activity: readonly RpcActivity[];
}

/** Payloads arrive unread: the client does not validate events. */
export interface RawHandlers {
  status(payload: unknown): void;
  activity(payload: unknown): void;
}

export interface StatusPort {
  /** `status.get` for the session at its directory; the answer is read here. */
  fetch(sessionID: string, directory: string, signal: AbortSignal): Promise<unknown>;
  /** Whether a fetch failed because the location has no server part. */
  missing(error: unknown): boolean;
  /** Called again after every reconnect: a dropped stream ends the subscription. */
  subscribe(handlers: RawHandlers): () => void;
  onReconnect(handler: () => void): () => void;
  every?(ms: number, run: () => void): () => void;
}

export interface StatusHooks {
  /** Every fetched or published status, watched or not; an inert server part publishes nothing. */
  status?(status: RpcStatus): void;
  activity?(entry: RpcSessionActivity): void;
}

export interface StatusSource {
  /** The first watcher of a session, or one at another directory, starts a fetch. */
  watch(sessionID: string, directory: string, listener: (view: SessionView) => void): () => void;
  current(sessionID: string): SessionView | undefined;
  refresh(sessionID: string): Promise<void>;
  refreshAll(): Promise<void>;
  dispose(): void;
}

interface Entry {
  view: SessionView;
  directory: string;
  readonly listeners: Set<(view: SessionView) => void>;
  /** Lets a fetch tell whether a newer `status.changed` arrived while it ran. */
  statusEvents: number;
  fetch?: AbortController;
}

/** Nothing it does throws into the caller, a timer or the event stream. */
export function createStatusSource(port: StatusPort, hooks: StatusHooks = {}): StatusSource {
  const sessions = new Map<string, Entry>();
  let disposed = false;

  const update = (entry: Entry, view: SessionView) => {
    if (view === entry.view) return;
    entry.view = view;
    for (const listener of [...entry.listeners]) safely(() => listener(view));
  };

  const load = async (sessionID: string) => {
    const entry = sessions.get(sessionID);
    if (entry === undefined) return;
    entry.fetch?.abort();
    const controller = new AbortController();
    entry.fetch = controller;
    const statusEvents = entry.statusEvents;
    // Replaced only by an activity event (`withActivity`), so a change means one arrived meanwhile.
    const activity = entry.view.activity;
    const current = () => !controller.signal.aborted && sessions.get(sessionID) === entry;
    try {
      const answer = await port.fetch(sessionID, entry.directory, controller.signal);
      const result = known(isStatusAnswer, answer, 'status.get');
      if (result !== undefined) safely(() => hooks.status?.(result.status));
      if (!current()) return;
      update(
        entry,
        result === undefined
          ? withFailure(entry.view, 'mismatch')
          : withFetched(entry.view, result, entry.statusEvents !== statusEvents, entry.view.activity !== activity),
      );
    } catch (error) {
      if (current()) update(entry, withFailure(entry.view, port.missing(error) ? 'unavailable' : 'failed'));
    } finally {
      if (entry.fetch === controller) entry.fetch = undefined;
    }
  };

  const drop = (sessionID: string, entry: Entry) => {
    if (sessions.get(sessionID) !== entry) return;
    entry.fetch?.abort();
    sessions.delete(sessionID);
  };

  // A throw here would end the host's event loop for this subscription.
  const handlers: RawHandlers = {
    status: payload =>
      safely(() => {
        const status = known(isStatus, payload, 'status.changed');
        if (status === undefined) return;
        safely(() => hooks.status?.(status));
        const entry = sessions.get(status.sessionID);
        if (entry === undefined) return;
        entry.statusEvents++;
        update(entry, withStatus(entry.view, status));
      }),
    activity: payload =>
      safely(() => {
        const activity = known(isSessionActivity, payload, 'activity');
        if (activity === undefined) return;
        safely(() => hooks.activity?.(activity));
        const entry = sessions.get(activity.sessionID);
        if (entry === undefined) return;
        update(entry, withActivity(entry.view, activity));
      }),
  };

  const reloadAll = async () => {
    await Promise.all([...sessions.keys()].map(sessionID => load(sessionID)));
  };

  let unsubscribe = port.subscribe(handlers);
  // Changes published while the stream was down are lost.
  const offReconnect = port.onReconnect(() =>
    safely(() => {
      unsubscribe();
      unsubscribe = port.subscribe(handlers);
      void reloadAll();
    }),
  );
  const offTimer = port.every?.(REFRESH_INTERVAL, () => void reloadAll());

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
        if (watched.listeners.size === 0) drop(sessionID, watched);
      };
    },
    current: sessionID => sessions.get(sessionID)?.view,
    refresh: sessionID => load(sessionID),
    refreshAll: reloadAll,
    dispose() {
      disposed = true;
      unsubscribe();
      offReconnect();
      offTimer?.();
      for (const [sessionID, entry] of [...sessions]) drop(sessionID, entry);
    },
  };
}

function emptyView(sessionID: string): SessionView {
  return { sessionID, availability: 'loading', activity: [] };
}

/** A `status.changed` that arrived while the fetch ran is newer than its answer, so it stays. */
function withFetched(
  view: SessionView,
  result: { status: RpcStatus; activity: readonly RpcActivity[] },
  statusChangedMeanwhile: boolean,
  activityMeanwhile: boolean,
): SessionView {
  const status = statusChangedMeanwhile && view.status !== undefined ? view.status : result.status;
  return {
    sessionID: view.sessionID,
    availability: 'ready',
    status,
    // The fetched list replaces the shown one (a clear empties it) unless an entry came meanwhile.
    activity: mergeActivity(activityMeanwhile ? view.activity : [], result.activity),
  };
}

function withStatus(view: SessionView, status: RpcStatus): SessionView {
  if (status.sessionID !== view.sessionID) return view;
  return { ...view, availability: 'ready', status };
}

function withActivity(view: SessionView, entry: RpcActivity & { sessionID: string }): SessionView {
  if (entry.sessionID !== view.sessionID) return view;
  return { ...view, activity: mergeActivity(view.activity, [entry]) };
}

/** Without a server part of this version the old status goes; another failure keeps what was shown. */
function withFailure(view: SessionView, kind: 'unavailable' | 'mismatch' | 'failed'): SessionView {
  if (kind !== 'failed') return { sessionID: view.sessionID, availability: kind, activity: view.activity };
  if (view.status !== undefined) return view;
  return { ...view, availability: 'failed' };
}

/** Entries have no id: time, kind and text identify one that arrived by event and by fetch. */
function mergeActivity(current: readonly RpcActivity[], incoming: readonly RpcActivity[]): RpcActivity[] {
  const seen = new Set<string>();
  const merged: RpcActivity[] = [];
  for (const entry of [...current, ...incoming]) {
    const key = `${entry.at}\u0000${entry.kind}\u0000${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Drops an event's `sessionID`.
    merged.push({
      at: entry.at,
      kind: entry.kind,
      text: entry.text,
      ...(entry.role === undefined ? {} : { role: entry.role }),
    });
  }
  merged.sort((a, b) => a.at - b.at);
  return merged.slice(-ACTIVITY_LIMIT);
}

/**
 * The TUI's event feed. Subscriptions end when the shared stream drops (client/src/shared-events.ts),
 * so callers subscribe again on every `server.connected`. Uses `events.subscribe` because
 * `events.on` logs each drop as an error (client/src/promise/rpc.ts). Handlers must not throw.
 */
export function subscribeEvents(events: MastraOmClient['events'], handlers: RawHandlers): () => void {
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

const PHASES: readonly unknown[] = ['idle', 'buffering', 'observing', 'reflecting'] satisfies RpcStatus['phase'][];
const REASONS: readonly unknown[] = [
  undefined,
  'child',
  'backlog',
  'detached',
  'disabled',
  'invalid-options',
  'error',
] satisfies RpcStatus['reason'][];

// The server checks what it sends against its own schemas, so these only tell apart a server part
// of another plugin version: what the UI computes with or has no words for.
function isStatus(value: unknown): value is RpcStatus {
  const status = value as Partial<RpcStatus> | null | undefined;
  return (
    typeof status?.sessionID === 'string' &&
    typeof status.managed === 'boolean' &&
    typeof status.pendingTokens === 'number' &&
    typeof status.observationTokens === 'number' &&
    PHASES.includes(status.phase) &&
    REASONS.includes(status.reason)
  );
}

function isActivity(value: unknown): value is RpcActivity {
  const entry = value as Partial<RpcActivity> | null | undefined;
  return typeof entry?.at === 'number' && typeof entry.text === 'string' && String(entry.kind) in ACTIVITY_FALLBACK;
}

function isSessionActivity(value: unknown): value is RpcSessionActivity {
  return isActivity(value) && typeof (value as Partial<RpcSessionActivity>).sessionID === 'string';
}

function isStatusAnswer(value: unknown): value is { status: RpcStatus; activity: RpcActivity[] } {
  const answer = value as { status?: unknown; activity?: unknown } | null | undefined;
  return isStatus(answer?.status) && Array.isArray(answer?.activity) && answer.activity.every(isActivity);
}

function known<T>(check: (value: unknown) => value is T, payload: unknown, event: string): T | undefined {
  if (check(payload)) return payload;
  console.error(`[mastra-om] Ignored a ${event} payload this plugin version cannot read`);
  return undefined;
}

function safely(run: () => void) {
  try {
    run();
  } catch (error) {
    console.error('[mastra-om] memory status update failed', error);
  }
}
