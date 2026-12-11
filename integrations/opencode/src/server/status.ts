import { omEventFromChunk } from '@mastra/core/memory/om-events';
import type { OmEvent } from '@mastra/core/memory/om-events';
import type { Activity, Status, StatusChange, StatusStore, Thresholds } from './contracts.js';
import { warn } from './log.js';

/** Activity entries kept per session; the sidebar shows only the last few. */
const ACTIVITY_LIMIT = 50;

/** Longest error text kept in an activity entry and in `lastError`. */
const ERROR_LIMIT = 200;

/**
 * How long a status change waits before listeners hear of it. One engine step emits a status
 * part, start and end markers and one activation marker per buffered chunk within a few
 * milliseconds; every one of them becomes an RPC event per location, so they are folded into one.
 */
const FLUSH_MS = 50;

type Operation = 'observation' | 'reflection';
type Role = NonNullable<Activity['role']>;

/**
 * This store with a member the `StatusStore` contract does not have. Only this store knows every
 * session, which a settings change needs; see {@link hasRequested}.
 */
export interface StatusStoreExtras extends StatusStore {
  /**
   * Writes the changed requested thresholds into the status of every session the store knows
   * whose memory is not off, so the footer follows a settings change before the next model call
   * reports the effective values. Keys left out keep their value, which may be one the
   * context-window guard clamped.
   */
  requested(thresholds: Partial<Thresholds>): void;
}

/** Whether `store` is this package's store, so a caller holding the contract type can use it. */
export function hasRequested(store: StatusStore): store is StatusStoreExtras {
  return 'requested' in store;
}

/** A running blocking observation or reflection. */
interface BlockingCycle {
  operation: Operation;
  inputTokens: number;
  /**
   * Set by a failure the engine retries. The retry opens a new cycle id and never closes this
   * one (reflector-runner.ts:658-688), so the next start of the same operation drops it.
   */
  superseded?: boolean;
}

/** Reducer state of one session beyond what {@link Status} carries. */
interface Session {
  status: Status;
  activity: Activity[];
  /**
   * Open blocking observations and reflections by cycle id, from their start markers. An end or
   * failure closes only its own cycle, and one for a cycle this session never opened (such as a
   * late part of a cycle that began before a reset) changes nothing.
   */
  blocking: Map<string, BlockingCycle>;
  /** Open background buffering cycles by cycle id, with the same rule as {@link blocking}. */
  buffering: Map<string, Operation>;
  /** The activation entry not yet sent to listeners, so a burst of chunk activations shows as one line. */
  activation?: Activation;
}

/** Activations merged into one activity entry. */
interface Activation {
  entry: Activity;
  operation: Operation;
  count: number;
  /** Message tokens removed; for a reflection, the observation tokens before compression. */
  messageTokens: number;
  observationTokens: number;
  idleMs?: number;
  /** `previous -> current` when a model change triggered the activation. */
  modelChange?: string;
}

/**
 * The agent behind an engine operation. Read from the part itself, because the engine's event
 * parser turns a missing `operationType` into `observation`, and a failure must not name the
 * Observer when the part does not say so.
 */
function roleOf(operationType: unknown): Role | undefined {
  if (operationType === 'observation') return 'observer';
  if (operationType === 'reflection') return 'reflector';
  return undefined;
}

/** What a role's operation is called in activity text, lower case. */
function operationName(role: Role | undefined): string {
  if (role === 'observer') return 'observation';
  if (role === 'reflector') return 'reflection';
  return 'memory update';
}

/**
 * The first non-empty line of an error, cut to {@link ERROR_LIMIT}. Provider errors can be
 * multi-line JSON, which the sidebar and the toast cannot show.
 */
export function errorLine(error: string): string {
  const line = error.split(/\r?\n/).find(text => text.trim() !== '') ?? error;
  return line.trim().slice(0, ERROR_LIMIT);
}

/** The status of a session nothing has reported on yet. */
export function initialStatus(sessionID: string): Status {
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
 * Creates the status store. The engine's `data-om-*` parts arrive through `writer(sessionID)`
 * and are reduced into the session's {@link Status} and activity history, the same way Mastra
 * Code's agent controller reduces them (packages/core/src/agent-controller/session.ts) after
 * `omEventFromChunk` has parsed them. Created once per process by the runtime, so every location
 * reads the same sessions. `flushMs` overrides the notification delay for tests.
 */
export function createStatusStore({ flushMs = FLUSH_MS }: { flushMs?: number } = {}): StatusStoreExtras {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(change: StatusChange) => void>();
  /** The status to send per session changed since the last flush. */
  const dirty = new Map<string, Status>();
  /**
   * Activity entries waiting for the next flush, in arrival order. They are the stored objects,
   * so an activation merged into an entry before the flush goes out merged.
   */
  let queued: Array<{ sessionID: string; entry: Activity }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** The reducer state of a session, created on first use. */
  const session = (sessionID: string): Session => {
    let state = sessions.get(sessionID);
    if (state === undefined) {
      state = { status: initialStatus(sessionID), activity: [], blocking: new Map(), buffering: new Map() };
      sessions.set(sessionID, state);
    }
    return state;
  };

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

  /**
   * Sends the latest status of every changed session, then the queued activity. Only the last
   * status of a burst is sent, since each one carries the whole state; activity entries are
   * events of their own and are all sent.
   */
  const flush = () => {
    timer = undefined;
    // Only a session with queued activity can hold an unsent activation.
    for (const { sessionID } of queued) {
      const state = sessions.get(sessionID);
      if (state !== undefined) state.activation = undefined;
    }
    const statuses = [...dirty.values()];
    dirty.clear();
    const activities = queued;
    queued = [];
    for (const status of statuses) notify({ status });
    for (const { sessionID, entry } of activities) notify({ activity: { ...entry, sessionID } });
  };

  /** Starts the burst timer. One timer per burst, not per part, since the writer runs for every progress part. */
  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(flush, flushMs);
    // A pending flush must not keep a host shutting down alive.
    timer.unref?.();
  };

  /**
   * Applies a patch as a new status object, since `get` hands the current one out and a holder
   * must not see it change. An undefined value removes the field, because the host cannot encode
   * an optional field present as undefined (src/host/rpc.ts).
   */
  const update = (state: Session, patch: Partial<Status>) => {
    const next: Status = { ...state.status, ...patch, sessionID: state.status.sessionID };
    for (const key of Object.keys(patch) as Array<keyof Status>) {
      if (patch[key] === undefined) delete next[key];
    }
    state.status = next;
    dirty.set(next.sessionID, next);
    schedule();
  };

  /** Appends an entry to the session's history and queues it for listeners. */
  const record = (state: Session, entry: Activity) => {
    state.activity.push(entry);
    if (state.activity.length > ACTIVITY_LIMIT) state.activity.splice(0, state.activity.length - ACTIVITY_LIMIT);
    queued.push({ sessionID: state.status.sessionID, entry });
    schedule();
  };

  /** The phase the footer shows: a blocking cycle wins over background buffering. */
  const phaseOf = (state: Session): Status['phase'] => {
    for (const cycle of state.blocking.values()) if (cycle.operation === 'reflection') return 'reflecting';
    if (state.blocking.size > 0) return 'observing';
    return state.buffering.size > 0 ? 'buffering' : 'idle';
  };

  /** Opens a blocking cycle, dropping the cycles of the same operation that a retry replaces. */
  const open = (state: Session, cycleId: string, cycle: BlockingCycle) => {
    for (const [id, other] of state.blocking) {
      if (other.superseded && other.operation === cycle.operation) state.blocking.delete(id);
    }
    state.blocking.set(cycleId, cycle);
    update(state, { phase: phaseOf(state) });
  };

  /** Records a final failure of a cycle, worded by its operation, with the agent as `role`. */
  const fail = (state: Session, raw: Record<string, unknown>, message: string, background: boolean, now: number) => {
    const role = roleOf(raw.operationType);
    const name = operationName(role);
    const error = errorLine(message);
    const tokens =
      !background && typeof raw.tokensAttempted === 'number' && raw.tokensAttempted > 0
        ? ` (${formatTokens(raw.tokensAttempted)} tokens)`
        : '';
    const text = background
      ? `Background ${name} failed: ${error}`
      : `${name.charAt(0).toUpperCase()}${name.slice(1)} failed${tokens}: ${error}`;
    update(state, { phase: phaseOf(state), lastError: { message: error, at: now } });
    record(state, { at: now, kind: 'failure', text, ...(role ? { role } : {}) });
  };

  /** Applies one parsed engine event. `raw` is the part's data, for fields the parser drops. */
  const reduce = (state: Session, event: OmEvent, raw: Record<string, unknown>) => {
    const status = state.status;
    const now = Date.now();
    switch (event.type) {
      case 'om_status': {
        const { active, buffered } = event.windows;
        // The turn driver emits this part after `step.prepare()` returns, under the session's
        // mutex, so no blocking cycle of this session is running. A cycle still open here lost
        // its end part: the engine rethrows an abort without a failed marker
        // (observation-strategies/base.ts:228, reflector-runner.ts:1748).
        state.blocking.clear();
        // The status part reads the record's buffering flags, so it settles cycles whose end
        // part never came.
        for (const [cycleId, operation] of state.buffering) {
          const running = operation === 'observation' ? buffered.observations.status : buffered.reflection.status;
          if (running !== 'running') state.buffering.delete(cycleId);
        }
        update(state, {
          pendingTokens: active.messages.tokens,
          messageThreshold: active.messages.threshold,
          observationTokens: active.observations.tokens,
          observationThreshold: active.observations.threshold,
          bufferedChunks: buffered.observations.chunks,
          phase: phaseOf(state),
        });
        return;
      }
      case 'om_observation_start':
        open(state, event.cycleId, { operation: 'observation', inputTokens: event.tokensToObserve });
        return;
      case 'om_reflection_start':
        open(state, event.cycleId, {
          operation: 'reflection',
          inputTokens: event.tokensToReflect || status.observationTokens,
        });
        return;
      case 'om_observation_end': {
        if (!state.blocking.delete(event.cycleId)) return;
        // The end marker carries this cycle's observation tokens, not the record's total; the
        // next status part replaces the estimate.
        update(state, {
          phase: phaseOf(state),
          pendingTokens: 0,
          observationTokens: status.observationTokens + event.observationTokens,
          lastError: undefined,
        });
        record(state, {
          at: now,
          kind: 'observation',
          role: 'observer',
          text: `Observed ${formatTokens(event.tokensObserved)} -> ${formatTokens(event.observationTokens)} tokens${ratio(event.tokensObserved, event.observationTokens)} in ${formatDuration(event.durationMs)}`,
        });
        return;
      }
      case 'om_reflection_end': {
        const cycle = state.blocking.get(event.cycleId);
        if (cycle === undefined) return;
        state.blocking.delete(event.cycleId);
        update(state, { phase: phaseOf(state), observationTokens: event.compressedTokens, lastError: undefined });
        record(state, {
          at: now,
          kind: 'reflection',
          role: 'reflector',
          text: `Reflected ${formatTokens(cycle.inputTokens)} -> ${formatTokens(event.compressedTokens)} observation tokens in ${formatDuration(event.durationMs)}`,
        });
        return;
      }
      case 'om_observation_failed':
      case 'om_reflection_failed':
        if (raw.retrying === true) {
          // Not final: the phase stays until the retry's own cycle starts and replaces this one.
          const cycle = state.blocking.get(event.cycleId);
          if (cycle !== undefined) cycle.superseded = true;
          return;
        }
        if (!state.blocking.delete(event.cycleId)) return;
        fail(state, raw, event.error, false, now);
        return;
      case 'om_buffering_start':
        state.buffering.set(event.cycleId, event.operationType);
        update(state, { phase: phaseOf(state) });
        return;
      case 'om_buffering_end':
        if (!state.buffering.delete(event.cycleId)) return;
        // Background buffering finishes between steps, when no status part follows to count the
        // new chunk, so it is counted here and the next status part corrects it.
        update(state, {
          phase: phaseOf(state),
          ...(event.operationType === 'observation' ? { bufferedChunks: status.bufferedChunks + 1 } : {}),
        });
        return;
      case 'om_buffering_failed':
        if (!state.buffering.delete(event.cycleId)) return;
        fail(state, raw, event.error, true, now);
        return;
      case 'om_activation':
        activate(state, event, now);
        break;
      default:
        // Title updates and parts a newer engine adds have nothing to show here.
        break;
    }
  };

  /**
   * Applies an activation. The engine emits one marker per activated chunk; markers of the same
   * operation that arrive before the next flush are merged into one entry, as Mastra Code merges
   * consecutive activation markers (mastracode/tui/src/tui/handlers/om.ts). Buffering cycles stay
   * open: one started at the beginning of the step can still be running, and its own end part or
   * the next status part closes it.
   */
  const activate = (state: Session, event: Extract<OmEvent, { type: 'om_activation' }>, now: number) => {
    const status = state.status;
    if (event.operationType === 'reflection') {
      update(state, { phase: phaseOf(state), observationTokens: event.observationTokens });
    } else {
      update(state, {
        phase: phaseOf(state),
        pendingTokens: Math.max(0, status.pendingTokens - event.tokensActivated),
        observationTokens: status.observationTokens + event.observationTokens,
        bufferedChunks: Math.max(0, status.bufferedChunks - event.chunksActivated),
      });
    }
    const idleMs = event.triggeredBy === 'ttl' ? event.activateAfterIdle : undefined;
    const modelChange =
      event.triggeredBy === 'provider_change' && event.previousModel && event.currentModel
        ? `${event.previousModel} -> ${event.currentModel}`
        : undefined;

    const pending = state.activation;
    if (pending !== undefined && pending.operation === event.operationType && event.operationType === 'observation') {
      pending.count += 1;
      pending.messageTokens += event.tokensActivated;
      pending.observationTokens += event.observationTokens;
      pending.idleMs ??= idleMs;
      pending.modelChange ??= modelChange;
      // The entry was queued and stored by reference, so rewriting it updates both.
      pending.entry.text = activationText(pending);
      return;
    }
    const next: Activation = {
      operation: event.operationType,
      count: 1,
      messageTokens: event.tokensActivated,
      observationTokens: event.observationTokens,
      idleMs,
      modelChange,
      entry: { at: now, kind: 'activation', role: event.operationType === 'reflection' ? 'reflector' : 'observer', text: '' },
    };
    next.entry.text = activationText(next);
    state.activation = next;
    record(state, next.entry);
  };

  return {
    /**
     * The engine's turn writer for a session. It holds only the store and the id, so the engine
     * can keep calling it from background buffering after the hook that created it returned.
     */
    writer(sessionID) {
      return {
        /**
         * Reduces one engine part. Resolves even for malformed or unknown parts and never
         * rejects, because a rejection from background work would surface as an unhandled one.
         */
        async custom(part) {
          try {
            if (typeof part !== 'object' || part === null) return;
            const { type, data } = part as { type?: unknown; data?: unknown };
            if (typeof type !== 'string') return;
            const event = omEventFromChunk({ type, data }, sessionID);
            if (event === undefined) return;
            reduce(session(sessionID), event, data as Record<string, unknown>);
          } catch (error) {
            warn('Reading a memory progress part failed', error);
          }
        },
      };
    },

    /**
     * Merges a patch from another module. Setting the phase to `idle` also closes every open
     * cycle, since the caller knows nothing runs and a lost end part would otherwise bring the
     * old phase back with the next part. A patch that only removes fields does not create a
     * session the store has never seen.
     */
    set(sessionID, patch) {
      let state = sessions.get(sessionID);
      if (state === undefined) {
        if (Object.values(patch).every(value => value === undefined)) return;
        state = session(sessionID);
      }
      if (patch.phase === 'idle') {
        state.blocking.clear();
        state.buffering.clear();
        state.activation = undefined;
      }
      update(state, patch);
    },

    /** The session's status; a session the store has never seen gets the initial one. */
    get(sessionID) {
      return sessions.get(sessionID)?.status ?? initialStatus(sessionID);
    },

    /** Records an entry from another module, such as a revert. */
    activity(sessionID, entry) {
      // Copied, because stored entries are queued by reference and the caller still holds this one.
      record(session(sessionID), { ...entry });
    },

    /** Copies of the session's history, oldest first, so a caller cannot change stored entries. */
    recent(sessionID) {
      return (sessions.get(sessionID)?.activity ?? []).map(entry => ({ ...entry }));
    },

    /** Adds a listener; the returned function removes it. */
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Forgets the session. Its queued activity is dropped and listeners get the initial status;
     * a part of a cycle opened before the reset finds no open cycle and changes nothing.
     */
    reset(sessionID) {
      sessions.delete(sessionID);
      queued = queued.filter(item => item.sessionID !== sessionID);
      dirty.set(sessionID, initialStatus(sessionID));
      schedule();
    },

    /** See {@link StatusStoreExtras.requested}. */
    requested(thresholds) {
      const patch: Partial<Status> = {
        ...(thresholds.messageTokens !== undefined ? { messageThreshold: thresholds.messageTokens } : {}),
        ...(thresholds.observationTokens !== undefined ? { observationThreshold: thresholds.observationTokens } : {}),
      };
      if (Object.keys(patch).length === 0) return;
      for (const state of sessions.values()) {
        // A session with memory off runs no engine, so it has no thresholds to follow.
        if (state.status.reason === undefined) update(state, patch);
      }
    },
  };
}

/** The text of a merged activation entry, worded like Mastra Code's activation marker. */
function activationText(activation: Omit<Activation, 'entry'>): string {
  if (activation.operation === 'reflection') {
    // For a reflection the marker's activated tokens are the observations before compression.
    const before = activation.messageTokens;
    const after = activation.observationTokens;
    const delta = before - after;
    const change = delta > 0 ? ` (-${formatTokens(delta)})` : delta < 0 ? ` (+${formatTokens(-delta)})` : '';
    return `Activated reflection: ${formatTokens(before)} -> ${formatTokens(after)} obs tokens${change}`;
  }
  const label = activation.count > 1 ? `${activation.count} observations` : 'observations';
  const reason =
    activation.modelChange !== undefined
      ? ` (model changed ${activation.modelChange})`
      : activation.idleMs !== undefined
        ? ` (${formatDuration(activation.idleMs)} idle timeout)`
        : '';
  return `Activated ${label}: -${formatTokens(activation.messageTokens)} msg tokens, +${formatTokens(activation.observationTokens)} obs tokens${reason}`;
}

/** Token counts as Mastra Code prints them: 7234 is "7.2k", 0 is "0". */
function formatTokens(tokens: number): string {
  if (tokens === 0) return '0';
  const k = tokens / 1000;
  return k % 1 === 0 ? `${k}k` : `${k.toFixed(1)}k`;
}

/** The compression ratio suffix, left out when either side is zero. */
function ratio(input: number, output: number): string {
  return input > 0 && output > 0 ? ` (${Math.round(input / output)}x compression)` : '';
}

/** Durations as Mastra Code prints marker durations: "340ms", "4.2s", "3m 5s". */
function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (Math.round(safe) < 1000) return `${Math.round(safe)}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
