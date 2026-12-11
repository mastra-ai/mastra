import type { Activity, Status, StatusChange, StatusStore } from './contracts.js';
import { warn } from './log.js';

/** Activity entries kept per session; the sidebar shows only the last few. */
const ACTIVITY_LIMIT = 50;

/** The status of a session nothing has reported on yet. */
function initialStatus(sessionID: string): Status {
  return {
    sessionID,
    managed: false,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 0,
    observationTokens: 0,
    observationThreshold: 0,
    bufferedChunks: 0,
    models: { observer: '', reflector: '' },
  };
}

/**
 * In-memory status store. WP6 replaces this file with one that reduces the engine's `data-om-*`
 * parts into status and activity; until then the writer drops them.
 */
export function createStatusStore(): StatusStore {
  const statuses = new Map<string, Status>();
  const activities = new Map<string, Activity[]>();
  const listeners = new Set<(change: StatusChange) => void>();

  /** Tells every listener; a failing listener must not stop the others or the engine. */
  const notify = (change: StatusChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        warn('A status listener failed', error);
      }
    }
  };

  return {
    writer() {
      return {
        /** Drops the part until WP6 adds the reducer. */
        async custom() {},
      };
    },
    set(sessionID, patch) {
      const status = { ...(statuses.get(sessionID) ?? initialStatus(sessionID)), ...patch, sessionID };
      statuses.set(sessionID, status);
      notify({ status });
    },
    get(sessionID) {
      return statuses.get(sessionID) ?? initialStatus(sessionID);
    },
    activity(sessionID, entry) {
      const list = activities.get(sessionID) ?? [];
      list.push(entry);
      if (list.length > ACTIVITY_LIMIT) list.splice(0, list.length - ACTIVITY_LIMIT);
      activities.set(sessionID, list);
      notify({ activity: { ...entry, sessionID } });
    },
    recent(sessionID) {
      return [...(activities.get(sessionID) ?? [])];
    },
    reset(sessionID) {
      statuses.delete(sessionID);
      activities.delete(sessionID);
      notify({ status: initialStatus(sessionID) });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
