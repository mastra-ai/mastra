import { isDeepStrictEqual } from 'node:util';
import { formatTokens, omEventFromChunk } from '@mastra/core/memory/om-events';
import type { OmEvent } from '@mastra/core/memory/om-events';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import * as texts from '../texts.js';
import { warn } from './log.js';
import type { SessionConfig } from './turn-state.js';

export interface StatusChange {
  status?: RpcStatus;
  activity?: RpcActivity & { sessionID: string };
}

/** What the engine and the plugin report as they run; the rest of a status comes from the config. */
type LiveStatus = Omit<RpcStatus, 'managed' | 'reason' | 'messageThreshold' | 'observationThreshold' | 'models'>;

export interface StatusStore {
  /** Passed to the engine as `turn.writer`. */
  writer(sessionID: string): { custom(part: unknown): Promise<void> };
  set(sessionID: string, patch: Partial<LiveStatus>): void;
  config(sessionID: string, config: SessionConfig): void;
  /** For a session this process has no status of yet, the stored config and counts. */
  restore(sessionID: string, config: SessionConfig, live: Partial<LiveStatus>): void;
  has(sessionID: string): boolean;
  /** Publishes again every status whose config names `projectKey`, for a load of it that connected. */
  republish(projectKey: string): void;
  /** `askingProject`: the key of the project that asks, the owner while none is recorded. */
  get(sessionID: string, askingProject?: string): RpcStatus;
  activity(sessionID: string, entry: RpcActivity): void;
  /** Oldest first. */
  recent(sessionID: string): RpcActivity[];
  /** Back to the initial status with no activity, notifying subscribers. */
  reset(sessionID: string): void;
  subscribe(listener: (change: StatusChange) => void): () => void;
}

const ACTIVITY_LIMIT = 50;
const ERROR_LIMIT = 200;

/** One engine step emits several parts within milliseconds; each would be an RPC event per location. */
const FLUSH_MS = 50;

type Operation = 'observation' | 'reflection';
type Role = NonNullable<RpcActivity['role']>;

interface BlockingCycle {
  operation: Operation;
  inputTokens: number;
  /** A retry opens a new cycle id and never closes this one (reflector-runner.ts). */
  superseded?: boolean;
}

interface Session {
  status: LiveStatus;
  config: SessionConfig;
  /** When the config last turned `tooSmall`. */
  tooSmallAt?: number;
  activity: RpcActivity[];
  /** By cycle id. An end or failure for a cycle this session never opened changes nothing. */
  blocking: Map<string, BlockingCycle>;
  buffering: Map<string, Operation>;
  /** Unsent activation entry, so a burst of chunk activations shows as one line. */
  activation?: Activation;
}

interface Activation {
  entry: RpcActivity;
  operation: Operation;
  /** For a reflection: the observation tokens before compression. */
  messageTokens: number;
  observationTokens: number;
  idleMs?: number;
  modelChange?: string;
}

// Read from the raw part: the engine's parser turns a missing `operationType` into `observation`.
function roleOf(operationType: unknown): Role | undefined {
  if (operationType === 'observation') return 'observer';
  if (operationType === 'reflection') return 'reflector';
  return undefined;
}

function operationName(role: Role | undefined): string {
  return texts.OPERATION_NAMES[role ?? 'other'];
}

/** First non-empty line, at most 200 characters; provider errors can be multi-line JSON. */
export function errorLine(error: string): string {
  const text = withoutRepeat(error);
  const line = (text.split(/\r?\n/).find(part => part.trim() !== '') ?? text).trim();
  return line.length > ERROR_LIMIT ? `${line.slice(0, ERROR_LIMIT - 3).trimEnd()}...` : line;
}

/**
 * `X: X` and `X: HTTP 400: X` as `X` and `X: HTTP 400`. Mastra's formatOmError joins an error's
 * text with that of its cause; drop this when it stops.
 */
export function withoutRepeat(text: string): string {
  for (let index = text.indexOf(': '); index !== -1; index = text.indexOf(': ', index + 1)) {
    const head = text.slice(0, index);
    const rest = text.slice(index + 2);
    // A sentence before the status keeps its full stop: `Try again.: HTTP 400`.
    const tidy = head.replace(/\.(: HTTP \d{3})$/, '$1');
    if (rest === head || rest === head.replace(/: HTTP \d{3}$/, '')) return tidy;
  }
  return text;
}

export function initialStatus(sessionID: string): RpcStatus {
  return { sessionID, managed: false, phase: 'idle', pendingTokens: 0, observationTokens: 0, bufferedChunks: 0 };
}

/**
 * Reduces the engine's `data-om-*` parts into status and activity, as Mastra Code's agent
 * controller does (packages/core/src/agent-controller/session.ts). One store per process.
 * `enabled` tells whether a project key's newest load has memory on.
 */
export function createStatusStore({
  flushMs = FLUSH_MS,
  enabled = () => true,
}: { flushMs?: number; enabled?: (projectKey: string) => boolean } = {}): StatusStore {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(change: StatusChange) => void>();
  const dirty = new Set<string>();

  const statusOf = (sessionID: string, asking?: string): RpcStatus => {
    const state = sessions.get(sessionID);
    // A disabled project shows the session off without touching it, so re-enabling brings it back.
    // While nothing names the owner, the asking project is the only candidate.
    const owner = state?.config.project ?? asking;
    if (owner !== undefined && !enabled(owner)) {
      const { attach: _attach, lastError: _lastError, ...kept } = state?.status ?? initialStatus(sessionID);
      return { ...kept, managed: false, reason: 'disabled', phase: 'idle' };
    }
    if (state === undefined) return initialStatus(sessionID);
    const { status: live, config } = state;
    const tooSmall = config.tooSmall === true;
    return {
      ...live,
      managed: config.managed === true && !tooSmall,
      ...(tooSmall
        ? { reason: 'error', lastError: { message: texts.TOO_SMALL_MESSAGE, at: state.tooSmallAt ?? 0 } }
        : config.reason && { reason: config.reason }),
      ...(config.thresholds && {
        messageThreshold: config.thresholds.messageTokens,
        observationThreshold: config.thresholds.observationTokens,
      }),
      ...(config.models && { models: config.models }),
    };
  };
  // Stored objects, so an activation merged before the flush goes out merged.
  let queued: Array<{ sessionID: string; entry: RpcActivity }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const session = (sessionID: string): Session => {
    let state = sessions.get(sessionID);
    if (state === undefined) {
      const { managed: _managed, ...live } = initialStatus(sessionID);
      state = { status: live, config: {}, activity: [], blocking: new Map(), buffering: new Map() };
      sessions.set(sessionID, state);
    }
    return state;
  };

  const publish = (sessionID: string) => {
    dirty.add(sessionID);
    schedule();
  };

  const notify = (change: StatusChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        warn('A status listener failed', error);
      }
    }
  };

  const flush = () => {
    timer = undefined;
    for (const { sessionID } of queued) {
      const state = sessions.get(sessionID);
      if (state !== undefined) state.activation = undefined;
    }
    const statuses = [...dirty].map(sessionID => statusOf(sessionID));
    dirty.clear();
    const activities = queued;
    queued = [];
    for (const status of statuses) notify({ status });
    for (const { sessionID, entry } of activities) notify({ activity: { ...entry, sessionID } });
  };

  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(flush, flushMs);
    timer.unref?.();
  };

  const update = (state: Session, patch: Partial<LiveStatus>) => {
    const next: LiveStatus = { ...state.status, ...patch, sessionID: state.status.sessionID };
    // The host cannot encode an optional field present as undefined (server/src/middleware/schema-error.ts).
    for (const key of Object.keys(patch) as Array<keyof LiveStatus>) {
      if (patch[key] === undefined) delete next[key];
    }
    state.status = next;
    publish(next.sessionID);
  };

  const configure = (state: Session, config: SessionConfig) => {
    if (isDeepStrictEqual(state.config, config)) return;
    if (config.tooSmall && !state.config.tooSmall) state.tooSmallAt = Date.now();
    state.config = config;
    publish(state.status.sessionID);
  };

  const record = (state: Session, entry: RpcActivity) => {
    state.activity.push(entry);
    if (state.activity.length > ACTIVITY_LIMIT) state.activity.splice(0, state.activity.length - ACTIVITY_LIMIT);
    queued.push({ sessionID: state.status.sessionID, entry });
    schedule();
  };

  const phaseOf = (state: Session): RpcStatus['phase'] => {
    for (const cycle of state.blocking.values()) if (cycle.operation === 'reflection') return 'reflecting';
    if (state.blocking.size > 0) return 'observing';
    return state.buffering.size > 0 ? 'buffering' : 'idle';
  };

  const open = (state: Session, cycleId: string, cycle: BlockingCycle) => {
    for (const [id, other] of state.blocking) {
      if (other.superseded && other.operation === cycle.operation) state.blocking.delete(id);
    }
    state.blocking.set(cycleId, cycle);
    update(state, { phase: phaseOf(state) });
  };

  const fail = (state: Session, raw: Record<string, unknown>, message: string, background: boolean, now: number) => {
    const role = roleOf(raw.operationType);
    const name = operationName(role);
    const error = errorLine(message);
    const tokens =
      !background && typeof raw.tokensAttempted === 'number' && raw.tokensAttempted > 0
        ? texts.attemptedTokens(formatTokens(raw.tokensAttempted))
        : '';
    const text = background
      ? texts.backgroundFailed(name, error)
      : texts.operationFailed(`${name.charAt(0).toUpperCase()}${name.slice(1)}`, tokens, error);
    update(state, { phase: phaseOf(state), lastError: { message: error, at: now } });
    record(state, { at: now, kind: 'failure', text, ...(role ? { role } : {}) });
  };

  const reduce = (state: Session, event: OmEvent, raw: Record<string, unknown>) => {
    const status = state.status;
    const now = Date.now();
    switch (event.type) {
      case 'om_status': {
        const { active, buffered } = event.windows;
        // Emitted after `step.prepare()` under the session mutex, so no blocking cycle runs. One
        // still open lost its end part to an abort (observation-strategies/base.ts,
        // reflector-runner.ts).
        state.blocking.clear();
        for (const [cycleId, operation] of state.buffering) {
          const running = operation === 'observation' ? buffered.observations.status : buffered.reflection.status;
          if (running !== 'running') state.buffering.delete(cycleId);
        }
        // The thresholds come from the session's config: the engine is built from the same values.
        update(state, {
          pendingTokens: active.messages.tokens,
          observationTokens: active.observations.tokens,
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
        // The marker carries this cycle's tokens, not the total; the next status part corrects it.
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
          text: texts.observedText(formatTokens(event.tokensObserved), formatTokens(event.observationTokens)),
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
          text: shortened(cycle.inputTokens, event.compressedTokens),
        });
        return;
      }
      case 'om_observation_failed':
      case 'om_reflection_failed':
        if (raw.retrying === true) {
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
        // No status part follows background buffering, so the new chunk is counted here.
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
        break;
    }
  };

  // One marker per activated chunk; merged as Mastra Code does (mastracode/tui/src/tui/handlers/om.ts).
  // Buffering stays open: a cycle started this step may still run.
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
      pending.messageTokens += event.tokensActivated;
      pending.observationTokens += event.observationTokens;
      pending.idleMs ??= idleMs;
      pending.modelChange ??= modelChange;
      // Stored and queued by reference, so this updates both.
      pending.entry.text = activationText(pending);
      return;
    }
    const next: Activation = {
      operation: event.operationType,
      messageTokens: event.tokensActivated,
      observationTokens: event.observationTokens,
      idleMs,
      modelChange,
      entry: {
        at: now,
        kind: 'activation',
        role: event.operationType === 'reflection' ? 'reflector' : 'observer',
        text: '',
      },
    };
    next.entry.text = activationText(next);
    state.activation = next;
    record(state, next.entry);
  };

  return {
    writer(sessionID) {
      return {
        // Never rejects: the engine calls it from background work after the hook returned.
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

    /** Setting `phase: 'idle'` also closes every open cycle. A patch of only undefined values creates no session. */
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

    config(sessionID, config) {
      configure(session(sessionID), config);
    },

    restore(sessionID, config, live) {
      if (sessions.has(sessionID)) return;
      const state = session(sessionID);
      configure(state, config);
      update(state, live);
    },

    has: sessionID => sessions.has(sessionID),

    republish(projectKey) {
      for (const [sessionID, state] of sessions) if (state.config.project === projectKey) publish(sessionID);
    },
    get: statusOf,

    activity(sessionID, entry) {
      // Copied, since stored entries are queued by reference.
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

    reset(sessionID) {
      sessions.delete(sessionID);
      queued = queued.filter(item => item.sessionID !== sessionID);
      publish(sessionID);
    },
  };
}

function shortened(before: number, after: number): string {
  return texts.shortenedText(formatTokens(before), formatTokens(after));
}

function activationText(activation: Omit<Activation, 'entry'>): string {
  if (activation.operation === 'reflection') {
    return shortened(activation.messageTokens, activation.observationTokens);
  }
  const reason =
    activation.modelChange !== undefined
      ? texts.modelChangedReason(activation.modelChange)
      : activation.idleMs !== undefined
        ? texts.afterIdleReason(formatDuration(activation.idleMs))
        : '';
  return texts.replacedText(formatTokens(activation.messageTokens), formatTokens(activation.observationTokens), reason);
}

// Mastra Code's marker durations: "340ms", "4.2s", "3m 5s".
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
