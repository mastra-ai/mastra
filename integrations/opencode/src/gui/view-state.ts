import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';

// What the desktop part knows about one session's memory, and the pure steps that change it. The
// status source applies fetch answers and RPC events through these, so ordering rules live here.
// Same rules as the TUI's src/tui/view-state.ts; the two should become one file once both parts
// are merged.

/** How many activity entries a session keeps; the menu shows fewer. */
export const ACTIVITY_LIMIT = 20;

/**
 * `loading` until the first fetch answers; `unavailable` when the session's server has no usable
 * server part; `failed` when the fetch failed for another reason, such as a dropped connection.
 */
export type Availability = 'loading' | 'ready' | 'unavailable' | 'failed';

export interface SessionView {
  readonly sessionID: string;
  readonly availability: Availability;
  readonly status?: RpcStatus;
  /** Oldest first. */
  readonly activity: readonly RpcActivity[];
}

/** A session nothing has answered for yet. */
export function emptyView(sessionID: string): SessionView {
  return { sessionID, availability: 'loading', activity: [] };
}

/**
 * Applies a `status.get` answer. `statusChangedMeanwhile` is true when a `status.changed` event
 * arrived after the fetch started: that event is newer than the answer, so its status stays. The
 * activity lists are merged either way, because an event may or may not be in the answer.
 */
export function withFetched(
  view: SessionView,
  result: { status: RpcStatus; activity: readonly RpcActivity[] },
  statusChangedMeanwhile: boolean,
): SessionView {
  const status = statusChangedMeanwhile && view.status !== undefined ? view.status : result.status;
  return {
    sessionID: view.sessionID,
    availability: 'ready',
    status,
    activity: mergeActivity(view.activity, result.activity),
  };
}

/** Applies a `status.changed` event; events for other sessions leave the view unchanged. */
export function withStatus(view: SessionView, status: RpcStatus): SessionView {
  if (status.sessionID !== view.sessionID) return view;
  return { ...view, availability: 'ready', status };
}

/** Applies an `activity` event; events for other sessions leave the view unchanged. */
export function withActivity(view: SessionView, entry: RpcSessionActivity): SessionView {
  if (entry.sessionID !== view.sessionID) return view;
  return { ...view, activity: mergeActivity(view.activity, [entry]) };
}

/**
 * Applies a failed fetch. Without a server part the old status is dropped, since nothing will
 * update it. Another failure keeps what was shown, because the server part may still be running.
 */
export function withFailure(view: SessionView, kind: 'unavailable' | 'failed'): SessionView {
  if (kind === 'unavailable')
    return { sessionID: view.sessionID, availability: 'unavailable', activity: view.activity };
  if (view.status !== undefined) return view;
  return { ...view, availability: 'failed' };
}

/**
 * Both lists in time order without duplicates, cut to {@link ACTIVITY_LIMIT}. An entry has no id,
 * so time, kind and text identify it; the same entry arrives twice when an event races a fetch.
 */
export function mergeActivity(current: readonly RpcActivity[], incoming: readonly RpcActivity[]): RpcActivity[] {
  const seen = new Set<string>();
  const merged: RpcActivity[] = [];
  for (const entry of [...current, ...incoming]) {
    const key = `${entry.at}\u0000${entry.kind}\u0000${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // `role` tells the menu which agent's model a failure concerns; the event's `sessionID` goes.
    merged.push({
      at: entry.at,
      kind: entry.kind,
      text: entry.text,
      ...(entry.role === undefined ? {} : { role: entry.role }),
    });
  }
  // A stable sort keeps arrival order for entries with the same time.
  merged.sort((a, b) => a.at - b.at);
  return merged.slice(-ACTIVITY_LIMIT);
}
