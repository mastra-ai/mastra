import type { RpcActivity, RpcStatus } from '../rpc.js';

// The pure steps both status sources apply fetch answers and events through.

export const ACTIVITY_LIMIT = 20;

/** `unavailable`: no server part at the location; `failed`: the fetch failed otherwise. */
type Availability = 'loading' | 'ready' | 'unavailable' | 'failed';

export interface SessionView {
  readonly sessionID: string;
  readonly availability: Availability;
  readonly status?: RpcStatus;
  /** Oldest first. */
  readonly activity: readonly RpcActivity[];
}

export function emptyView(sessionID: string): SessionView {
  return { sessionID, availability: 'loading', activity: [] };
}

/** A `status.changed` that arrived while the fetch ran is newer than its answer, so it stays. */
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

export function withStatus(view: SessionView, status: RpcStatus): SessionView {
  if (status.sessionID !== view.sessionID) return view;
  return { ...view, availability: 'ready', status };
}

export function withActivity(view: SessionView, entry: RpcActivity & { sessionID: string }): SessionView {
  if (entry.sessionID !== view.sessionID) return view;
  return { ...view, activity: mergeActivity(view.activity, [entry]) };
}

/** Without a server part the old status goes; another failure keeps what was shown. */
export function withFailure(view: SessionView, kind: 'unavailable' | 'failed'): SessionView {
  if (kind === 'unavailable')
    return { sessionID: view.sessionID, availability: 'unavailable', activity: view.activity };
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
