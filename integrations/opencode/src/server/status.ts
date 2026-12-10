import { omEventFromChunk } from '@mastra/core/memory/om-events';
import type { OmEvent } from '@mastra/core/memory/om-events';
import type { Activity, Status, StatusChange, StatusStore } from './contracts.js';
import { warn } from './log.js';

/** Activity entries kept per session; the sidebar shows only the last few. */
const ACTIVITY_LIMIT = 50;

/**
 * How long a status change waits before listeners hear of it. One engine step emits a status
 * part, start and end markers and one activation marker per buffered chunk within a few
 * milliseconds; every one of them becomes an RPC event per location, so they are folded into one.
 */
const FLUSH_MS = 50;

/** Reducer state of one session beyond what {@link Status} carries. */
interface Session {
  status: Status;
  activity: Activity[];
  /** Cycle of the running blocking observation or reflection, from its start marker. */
  cycle?: { id: string; operation: 'observation' | 'reflection'; inputTokens: number };
  /** Background buffering per operation, from status parts and buffering markers. */
  buffering: { observation: boolean; reflection: boolean };
  /** The activation entry not yet sent to listeners, so a burst of chunk activations shows as one line. */
  activation?: Activation;
}

/** Activations merged into one activity entry. */
interface Activation {
  entry: Activity;
  operation: 'observation' | 'reflection';
  count: number;
  /** Message tokens removed; for a reflection, the observation tokens before compression. */
  messageTokens: number;
  observationTokens: number;
  idleMs?: number;
  /** `previous -> current` when a model change triggered the activation. */
  modelChange?: string;
}

/**
 * An activity entry with the agent whose model produced it. Widened locally until the contract's
 * activity schema carries `role`; then this becomes `Activity`.
 */
type RoleActivity = Activity & { role?: 'observer' | 'reflector' };

/**
 * The agent behind an engine operation. Read from the part itself, because the engine's event
 * parser turns a missing `operationType` into `observation`, and a failure must not name the
 * Observer when the part does not say so.
 */
function roleOf(operationType: unknown): RoleActivity['role'] {
  if (operationType === 'observation') return 'observer';
  if (operationType === 'reflection') return 'reflector';
  return undefined;
}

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
 * Creates the status store. The engine's `data-om-*` parts arrive through `writer(sessionID)`
 * and are reduced into the session's {@link Status} and activity history, the same way Mastra
 * Code's agent controller reduces them (packages/core/src/agent-controller/session.ts) after
 * `omEventFromChunk` has parsed them. Created once per process by the runtime, so every location
 * reads the same sessions. `flushMs` overrides the notification delay for tests.
 */
export function createStatusStore({ flushMs = FLUSH_MS }: { flushMs?: number } = {}): StatusStore {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(change: StatusChange) => void>();
  /** Sessions whose status changed since the last flush. */
  const dirty = new Set<string>();
  /**
   * Activity entries waiting for the next flush, in arrival order. They are the stored objects,
   * so an activation merged into an entry before the flush goes out merged.
   */
  const queued: Array<{ sessionID: string; entry: Activity }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** The reducer state of a session, created on first use. */
  const session = (sessionID: string): Session => {
    let state = sessions.get(sessionID);
    if (state === undefined) {
      state = { status: initialStatus(sessionID), activity: [], buffering: { observation: false, reflection: false } };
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
    for (const state of sessions.values()) state.activation = undefined;
    const statuses = [...dirty].map(sessionID => session(sessionID).status);
    dirty.clear();
    const activities = queued.splice(0);
    for (const status of statuses) notify({ status });
    for (const { sessionID, entry } of activities) notify({ activity: { ...entry, sessionID } });
  };

  /** Schedules a flush unless one is pending. */
  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(flush, flushMs);
    // A pending flush must not keep a host shutting down alive.
    timer.unref?.();
  };

  /** Replaces the session's status and schedules its notification. */
  const update = (state: Session, patch: Partial<Status>) => {
    const next: Record<string, unknown> = { ...state.status, ...patch, sessionID: state.status.sessionID };
    // An undefined value removes the field. The host's encoder rejects an optional field that is
    // present with the value undefined, which fails `status.get` and drops the event.
    for (const [key, value] of Object.entries(next)) if (value === undefined) delete next[key];
    state.status = next as Status;
    dirty.add(state.status.sessionID);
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
    if (state.cycle?.operation === 'reflection') return 'reflecting';
    if (state.cycle?.operation === 'observation') return 'observing';
    return state.buffering.observation || state.buffering.reflection ? 'buffering' : 'idle';
  };

  /** Applies one parsed engine event. `raw` is the part's data, for fields the parser drops. */
  const reduce = (state: Session, event: OmEvent, raw: Record<string, unknown>) => {
    const status = state.status;
    const now = Date.now();
    switch (event.type) {
      case 'om_status': {
        const { active, buffered } = event.windows;
        state.buffering.observation = buffered.observations.status === 'running';
        state.buffering.reflection = buffered.reflection.status === 'running';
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
        state.cycle = { id: event.cycleId, operation: 'observation', inputTokens: event.tokensToObserve };
        update(state, { phase: phaseOf(state) });
        return;
      case 'om_reflection_start':
        state.cycle = {
          id: event.cycleId,
          operation: 'reflection',
          inputTokens: event.tokensToReflect || status.observationTokens,
        };
        update(state, { phase: phaseOf(state) });
        return;
      case 'om_observation_end': {
        state.cycle = undefined;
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
          text: `Observed ${formatTokens(event.tokensObserved)} -> ${formatTokens(event.observationTokens)} tokens${ratio(event.tokensObserved, event.observationTokens)} in ${formatDuration(event.durationMs)}`,
        });
        return;
      }
      case 'om_reflection_end': {
        const before = state.cycle?.operation === 'reflection' ? state.cycle.inputTokens : status.observationTokens;
        state.cycle = undefined;
        update(state, { phase: phaseOf(state), observationTokens: event.compressedTokens, lastError: undefined });
        record(state, {
          at: now,
          kind: 'reflection',
          text: `Reflected ${formatTokens(before)} -> ${formatTokens(event.compressedTokens)} obs tokens in ${formatDuration(event.durationMs)}`,
        });
        return;
      }
      case 'om_observation_failed':
      case 'om_reflection_failed': {
        // A retried attempt is not final; the cycle stays open and its end or last failure follows.
        if (raw.retrying === true) return;
        state.cycle = undefined;
        const role = roleOf(raw.operationType);
        const operation = role === 'reflector' ? 'Reflection' : role === 'observer' ? 'Observation' : 'Memory update';
        const tokens =
          typeof raw.tokensAttempted === 'number' && raw.tokensAttempted > 0
            ? ` (${formatTokens(raw.tokensAttempted)} tokens)`
            : '';
        update(state, { phase: phaseOf(state), lastError: { message: event.error, at: now } });
        const entry: RoleActivity = {
          at: now,
          kind: 'failure',
          text: `${operation} failed${tokens}: ${event.error}`,
          ...(role ? { role } : {}),
        };
        record(state, entry);
        return;
      }
      case 'om_buffering_start':
        state.buffering[event.operationType] = true;
        update(state, { phase: phaseOf(state) });
        return;
      case 'om_buffering_end':
        state.buffering[event.operationType] = false;
        // Background buffering finishes between steps, when no status part follows to count the
        // new chunk, so it is counted here and the next status part corrects it.
        update(state, {
          phase: phaseOf(state),
          ...(event.operationType === 'observation' ? { bufferedChunks: status.bufferedChunks + 1 } : {}),
        });
        return;
      case 'om_buffering_failed': {
        state.buffering[event.operationType] = false;
        const role = roleOf(raw.operationType);
        const operation = role === 'reflector' ? 'reflection' : role === 'observer' ? 'observation' : 'memory update';
        update(state, { phase: phaseOf(state), lastError: { message: event.error, at: now } });
        const entry: RoleActivity = {
          at: now,
          kind: 'failure',
          text: `Background ${operation} failed: ${event.error}`,
          ...(role ? { role } : {}),
        };
        record(state, entry);
        return;
      }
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
   * consecutive activation markers (mastracode/tui/src/tui/handlers/om.ts).
   */
  const activate = (state: Session, event: Extract<OmEvent, { type: 'om_activation' }>, now: number) => {
    const status = state.status;
    state.buffering[event.operationType] = false;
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
      entry: { at: now, kind: 'activation', text: '' },
    };
    next.entry.text = activationText(next);
    state.activation = next;
    record(state, next.entry);
  };

  return {
    writer(sessionID) {
      return {
        /**
         * Reduces one engine part. Resolves even for malformed or unknown parts and never
         * rejects: the engine calls it from background buffering long after the hook that
         * created the writer returned, and a rejection there would surface as an unhandled one.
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
    set(sessionID, patch) {
      update(session(sessionID), patch);
    },
    get(sessionID) {
      return sessions.get(sessionID)?.status ?? initialStatus(sessionID);
    },
    activity(sessionID, entry) {
      // Copied, because stored entries are queued by reference and the caller still holds this one.
      record(session(sessionID), { ...entry });
    },
    recent(sessionID) {
      return (sessions.get(sessionID)?.activity ?? []).map(entry => ({ ...entry }));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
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
export function formatTokens(tokens: number): string {
  if (tokens === 0) return '0';
  const k = tokens / 1000;
  return k % 1 === 0 ? `${k}k` : `${k.toFixed(1)}k`;
}

/** The compression ratio suffix, left out when either side is zero. */
function ratio(input: number, output: number): string {
  return input > 0 && output > 0 ? ` (${Math.round(input / output)}x compression)` : '';
}

/** Durations as Mastra Code prints marker durations: "340ms", "4.2s", "3m 5s". */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (Math.round(safe) < 1000) return `${Math.round(safe)}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
