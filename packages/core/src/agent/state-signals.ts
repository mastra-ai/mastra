import { isQueueThreadId } from '../storage/domains/memory/queue-thread';
import type { MessageList } from './message-list';
import type { MastraDBMessage } from './message-list/state/types';
import { createSignal, mastraDBMessageToSignal } from './signals';
import type { AgentStateSignalInput, CreatedAgentSignal } from './signals';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type StateSignalTracking = {
  currentCacheKey?: string;
  currentMode?: 'snapshot' | 'delta';
  version?: number;
  lastSignalId?: string;
  lastSnapshotSignalId?: string;
  updatedAt?: string;
  activeCopies?: Array<{ id: string; cacheKey?: string; mode?: 'snapshot' | 'delta'; version?: number }>;
};

export type ActiveStateSignal = CreatedAgentSignal & {
  type: 'state';
  metadata?: Record<string, unknown> & {
    state?: {
      id?: string;
      threadId?: string;
      cacheKey?: string;
      version?: number;
      mode?: 'snapshot' | 'delta';
    };
  };
};

export type StateSignalHistory = {
  activeStateSignals: ActiveStateSignal[];
  contextWindow: {
    hasSnapshot: boolean;
  };
  lastSnapshot?: ActiveStateSignal;
  deltasSinceSnapshot: ActiveStateSignal[];
};

export type ApplyStateSignalResult =
  | { skipped: true; reason: 'unchanged'; stateId: string; tracking?: StateSignalTracking }
  | { skipped: false; signal: CreatedAgentSignal; stateId: string; version: number; tracking: StateSignalTracking };

function signalCreatedAt(signal: ActiveStateSignal): number {
  const createdAt = signal.createdAt instanceof Date ? signal.createdAt : new Date(signal.createdAt);
  const timestamp = createdAt.getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

export function sortStateSignals(signals: ActiveStateSignal[]): ActiveStateSignal[] {
  return signals
    .map((signal, index) => ({ signal, index }))
    .sort((left, right) => signalCreatedAt(left.signal) - signalCreatedAt(right.signal) || left.index - right.index)
    .map(({ signal }) => signal);
}

export function dbMessagesToStateSignals(
  messages: MastraDBMessage[],
  stateId: string | undefined,
  threadId: string,
): ActiveStateSignal[] {
  return sortStateSignals(
    messages
      .filter(message => message.role === 'signal' && !isQueueThreadId(message.threadId))
      .map(message => {
        try {
          return mastraDBMessageToSignal(message);
        } catch {
          return undefined;
        }
      })
      .filter(
        (signal): signal is ActiveStateSignal =>
          signal?.type === 'state' &&
          isPlainObject(signal.metadata?.state) &&
          (!stateId || signal.metadata.state.id === stateId) &&
          signal.metadata.state.threadId === threadId,
      ),
  );
}

export function getActiveStateSignals(
  messageList: MessageList,
  stateId: string | undefined,
  threadId: string,
): ActiveStateSignal[] {
  return dbMessagesToStateSignals(messageList.get.all.db(), stateId, threadId);
}

export function deriveStateSignalHistory(activeStateSignals: ActiveStateSignal[]): StateSignalHistory {
  const sortedStateSignals = sortStateSignals(activeStateSignals);
  const lastSnapshotIndex = sortedStateSignals.findLastIndex(signal => signal.metadata?.state?.mode === 'snapshot');
  const lastSnapshot = lastSnapshotIndex >= 0 ? sortedStateSignals[lastSnapshotIndex] : undefined;
  const deltasSinceSnapshot = sortedStateSignals
    .slice(lastSnapshotIndex + 1)
    .filter(signal => signal.metadata?.state?.mode === 'delta');

  return {
    activeStateSignals: sortedStateSignals,
    contextWindow: {
      hasSnapshot: Boolean(lastSnapshot),
    },
    lastSnapshot,
    deltasSinceSnapshot,
  };
}

/**
 * Reads a lane's tracking from its rows in the context window: the newest row is the current
 * state. Nothing is read from or written to the thread.
 */
export function deriveStateSignalTracking(activeStateSignals: ActiveStateSignal[]): StateSignalTracking | undefined {
  const sorted = sortStateSignals(activeStateSignals);
  const newest = sorted.at(-1);
  if (!newest) return undefined;
  const state = newest.metadata?.state ?? {};
  const lastSnapshot = sorted.findLast(signal => signal.metadata?.state?.mode === 'snapshot');
  return {
    ...(typeof state.cacheKey === 'string' ? { currentCacheKey: state.cacheKey } : {}),
    ...(state.mode === 'snapshot' || state.mode === 'delta' ? { currentMode: state.mode } : {}),
    ...(typeof state.version === 'number' ? { version: state.version } : {}),
    lastSignalId: newest.id,
    ...(lastSnapshot ? { lastSnapshotSignalId: lastSnapshot.id } : {}),
    updatedAt: new Date(signalCreatedAt(newest)).toISOString(),
    activeCopies: sorted.map(signal => {
      const copy = signal.metadata?.state ?? {};
      return {
        id: signal.id,
        ...(typeof copy.cacheKey === 'string' ? { cacheKey: copy.cacheKey } : {}),
        ...(copy.mode === 'snapshot' || copy.mode === 'delta' ? { mode: copy.mode } : {}),
        ...(typeof copy.version === 'number' ? { version: copy.version } : {}),
      };
    }),
  };
}

export function createStateSignalInput(
  input: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string }),
  options?: { defaultId?: string; acceptedAt?: Date },
): {
  stateId: string;
  signal: Extract<CreatedAgentSignal, { type: 'state' }>;
  mode: 'snapshot' | 'delta';
  cacheKey: string;
} {
  const stateId = input.id ?? options?.defaultId;
  if (!stateId) {
    throw new Error('state signal id is required');
  }
  if (!input.cacheKey) {
    throw new Error('state signal cacheKey is required');
  }

  const mode = input.mode ?? 'snapshot';
  const { id: _stateId, cacheKey, mode: _mode, value, delta, metadata, ...signalInput } = input;
  const signal = createSignal({
    ...signalInput,
    type: 'state',
    tagName: signalInput.tagName ?? 'state',
    acceptedAt: options?.acceptedAt,
    metadata: {
      ...metadata,
      state: {
        ...(isPlainObject(metadata?.state) ? metadata.state : {}),
        id: stateId,
        cacheKey,
        mode,
      },
      ...(value !== undefined ? { value } : {}),
      ...(delta !== undefined ? { delta } : {}),
    },
  });

  return { stateId, signal, mode, cacheKey };
}

export async function applyStateSignal({
  input,
  threadId,
  messageList,
  activeStateSignals,
  defaultId,
  acceptedAt,
  beforeAddSignal,
  writeSignal,
}: {
  input: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string });
  threadId: string;
  messageList?: MessageList;
  activeStateSignals?: ActiveStateSignal[];
  defaultId?: string;
  acceptedAt?: Date;
  beforeAddSignal?: () => void;
  writeSignal?: (signal: CreatedAgentSignal) => Promise<void> | void;
}): Promise<ApplyStateSignalResult> {
  const { stateId, signal, cacheKey, mode } = createStateSignalInput(input, { defaultId, acceptedAt });
  const activeSignals =
    activeStateSignals ?? (messageList ? getActiveStateSignals(messageList, stateId, threadId) : []);
  // The newest row of the lane in the context window is its current state. Without a window
  // (an external send) there is no current state, so the value is always stored.
  const tracking = deriveStateSignalTracking(activeSignals);
  if (tracking?.currentCacheKey === cacheKey && tracking.currentMode === mode) {
    return { skipped: true, reason: 'unchanged', stateId, tracking };
  }

  const version = (tracking?.version ?? 0) + 1;
  const updatedSignal = createSignal({
    ...signal,
    metadata: {
      ...signal.metadata,
      state: {
        ...(isPlainObject(signal.metadata?.state) ? signal.metadata.state : {}),
        id: stateId,
        threadId,
        cacheKey,
        version,
        mode,
      },
    },
  });

  beforeAddSignal?.();
  if (messageList) {
    messageList.addSignal(updatedSignal);
  }
  await writeSignal?.(updatedSignal);

  return {
    skipped: false,
    signal: updatedSignal,
    stateId,
    version,
    tracking: deriveStateSignalTracking([...activeSignals, updatedSignal as ActiveStateSignal])!,
  };
}
