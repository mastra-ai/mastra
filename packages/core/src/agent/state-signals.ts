import type { MastraMemory } from '../memory/memory';
import { isQueueThreadId } from '../storage/domains/memory/queue-thread';
import type { MessageList } from './message-list';
import type { MastraDBMessage } from './message-list/state/types';
import { createSignal, mastraDBMessageToSignal, STATE_SIGNAL_ID_KEY, STATE_SIGNAL_MODE_KEY } from './signals';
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

export function getStateSignalsMetadata(threadMetadata?: Record<string, unknown>): Record<string, StateSignalTracking> {
  if (!threadMetadata) return {};
  const mastra = threadMetadata.mastra;
  if (!isPlainObject(mastra)) return {};
  const stateSignals = mastra.stateSignals;
  return isPlainObject(stateSignals) ? (stateSignals as Record<string, StateSignalTracking>) : {};
}

/**
 * Tracking for one state lane, read off its rows: the newest row gives the current cache key,
 * mode and version. Nothing is written to thread metadata.
 */
export function deriveStateSignalTracking(signals: ActiveStateSignal[]): StateSignalTracking | undefined {
  const sorted = sortStateSignals(signals);
  const latest = sorted.at(-1);
  if (!latest) return undefined;
  const latestState = latest.metadata?.state ?? {};
  const lastSnapshot = sorted.findLast(signal => signal.metadata?.state?.mode === 'snapshot');
  return {
    ...(typeof latestState.cacheKey === 'string' ? { currentCacheKey: latestState.cacheKey } : {}),
    ...(latestState.mode === 'snapshot' || latestState.mode === 'delta' ? { currentMode: latestState.mode } : {}),
    ...(typeof latestState.version === 'number' ? { version: latestState.version } : {}),
    lastSignalId: latest.id,
    ...(lastSnapshot ? { lastSnapshotSignalId: lastSnapshot.id } : {}),
    updatedAt: new Date(signalCreatedAt(latest)).toISOString(),
    activeCopies: sorted.map(signal => {
      const state = signal.metadata?.state ?? {};
      return {
        id: signal.id,
        ...(typeof state.cacheKey === 'string' ? { cacheKey: state.cacheKey } : {}),
        ...(state.mode === 'snapshot' || state.mode === 'delta' ? { mode: state.mode } : {}),
        ...(typeof state.version === 'number' ? { version: state.version } : {}),
      };
    }),
  };
}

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

export function mergeStateSignals(...signalGroups: ActiveStateSignal[][]): ActiveStateSignal[] {
  const signalsById = new Map<string, ActiveStateSignal>();
  for (const signal of signalGroups.flat()) {
    signalsById.set(signal.id, signal);
  }
  return sortStateSignals([...signalsById.values()]);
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
 * Load a lane's latest stored snapshot and the deltas after it. Rows written before tracking moved
 * into history carry no lookup keys; for those, the ids a legacy `mastra.stateSignals` entry on the
 * thread still names are read instead.
 */
export async function loadStoredStateSignals({
  memory,
  threadId,
  stateId,
}: {
  memory: MastraMemory;
  threadId: string;
  stateId: string;
}): Promise<ActiveStateSignal[]> {
  const memoryStore = await memory.storage.getStore('memory');
  if (!memoryStore) return [];

  const latestSnapshot = await memoryStore.listMessages({
    threadId,
    perPage: 1,
    includeTotal: false,
    orderBy: { field: 'createdAt', direction: 'DESC' },
    filter: { metadata: { [STATE_SIGNAL_ID_KEY]: stateId, [STATE_SIGNAL_MODE_KEY]: 'snapshot' } },
  });
  const snapshot = latestSnapshot.messages[0];
  const deltas = await memoryStore.listMessages({
    threadId,
    perPage: false,
    includeTotal: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
    filter: {
      metadata: { [STATE_SIGNAL_ID_KEY]: stateId, [STATE_SIGNAL_MODE_KEY]: 'delta' },
      ...(snapshot ? { dateRange: { start: new Date(snapshot.createdAt) } } : {}),
    },
  });
  const stored = [...(snapshot ? [snapshot] : []), ...deltas.messages];
  if (snapshot) return dbMessagesToStateSignals(stored, stateId, threadId);

  const thread = await memory.getThreadById({ threadId });
  const legacy = getStateSignalsMetadata(thread?.metadata)[stateId];
  const legacyIds = [...(legacy?.activeCopies ?? []).map(copy => copy.id), legacy?.lastSnapshotSignalId].filter(
    (id): id is string => typeof id === 'string',
  );
  const legacyRows =
    legacyIds.length > 0 && typeof memoryStore.listMessagesById === 'function'
      ? (await memoryStore.listMessagesById({ messageIds: [...new Set(legacyIds)] })).messages
      : [];
  return mergeStateSignals(
    dbMessagesToStateSignals(legacyRows, stateId, threadId),
    dbMessagesToStateSignals(stored, stateId, threadId),
  );
}

export async function resolveStateSignalHistory({
  messageList,
  memory,
  threadId,
  stateId,
}: {
  messageList: MessageList;
  memory: MastraMemory;
  threadId: string;
  stateId: string;
}): Promise<StateSignalHistory & { storedStateSignals: ActiveStateSignal[]; tracking?: StateSignalTracking }> {
  const localStateSignals = getActiveStateSignals(messageList, stateId, threadId);
  const localHistory = deriveStateSignalHistory(localStateSignals);
  const contextWindow = localHistory.contextWindow;

  if (localHistory.contextWindow.hasSnapshot) {
    return { ...localHistory, storedStateSignals: [], tracking: deriveStateSignalTracking(localStateSignals) };
  }

  const storedStateSignals = await loadStoredStateSignals({ memory, threadId, stateId });
  const resolvedStateSignals = mergeStateSignals(storedStateSignals, localStateSignals);

  return {
    ...deriveStateSignalHistory(resolvedStateSignals),
    contextWindow,
    storedStateSignals,
    tracking: deriveStateSignalTracking(resolvedStateSignals),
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

/**
 * State signals sent from outside a run (`Agent.sendStateSignal`) can reach storage only when the
 * run they wake or join saves. Until then this process remembers the latest one per lane, so a
 * repeat in that window is still recognised as unchanged.
 */
const MAX_UNSAVED_EXTERNAL_LANES = 1000;
const unsavedExternalStateSignals = new WeakMap<MastraMemory, Map<string, ActiveStateSignal>>();

function unsavedExternalLaneKey(threadId: string, stateId: string): string {
  return `${threadId}\u0000${stateId}`;
}

function rememberUnsavedExternalStateSignal(memory: MastraMemory, threadId: string, signal: ActiveStateSignal) {
  let lanes = unsavedExternalStateSignals.get(memory);
  if (!lanes) {
    lanes = new Map();
    unsavedExternalStateSignals.set(memory, lanes);
  }
  const key = unsavedExternalLaneKey(threadId, signal.metadata?.state?.id ?? '');
  lanes.delete(key);
  lanes.set(key, signal);
  if (lanes.size > MAX_UNSAVED_EXTERNAL_LANES) {
    const oldest = lanes.keys().next().value;
    if (oldest !== undefined) lanes.delete(oldest);
  }
}

async function loadExternalStateSignals(
  memory: MastraMemory,
  threadId: string,
  stateId: string,
): Promise<ActiveStateSignal[]> {
  const stored = await loadStoredStateSignals({ memory, threadId, stateId });
  const lanes = unsavedExternalStateSignals.get(memory);
  const unsaved = lanes?.get(unsavedExternalLaneKey(threadId, stateId));
  return unsaved ? mergeStateSignals(stored, [unsaved]) : stored;
}

/**
 * Stops counting an external state signal as sent once the run that accepted it has ended (or
 * nothing accepted it). From then on, stored rows alone decide whether a repeat is unchanged, so a
 * signal that never reached storage is sent again. A newer signal on the lane is kept.
 */
export function forgetUnsavedExternalStateSignal(memory: MastraMemory, threadId: string, signal: CreatedAgentSignal) {
  const lanes = unsavedExternalStateSignals.get(memory);
  const stateId = isPlainObject(signal.metadata?.state) ? signal.metadata.state.id : undefined;
  if (!lanes || typeof stateId !== 'string') return;
  const key = unsavedExternalLaneKey(threadId, stateId);
  if (lanes.get(key)?.id === signal.id) lanes.delete(key);
}

export async function applyStateSignal({
  input,
  memory,
  threadId,
  messageList,
  activeStateSignals,
  storedStateSignals,
  defaultId,
  acceptedAt,
  beforeAddSignal,
  writeSignal,
}: {
  input: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string });
  memory: MastraMemory;
  threadId: string;
  messageList?: MessageList;
  activeStateSignals?: ActiveStateSignal[];
  /** This lane's rows already loaded from storage because they left the context window. */
  storedStateSignals?: ActiveStateSignal[];
  defaultId?: string;
  acceptedAt?: Date;
  beforeAddSignal?: () => void;
  writeSignal?: (signal: CreatedAgentSignal) => Promise<void> | void;
}): Promise<ApplyStateSignalResult> {
  const { stateId, signal, cacheKey, mode } = createStateSignalInput(input, { defaultId, acceptedAt });
  const usesActiveWindow = Boolean(messageList || activeStateSignals);
  const activeSignals =
    activeStateSignals ?? (messageList ? getActiveStateSignals(messageList, stateId, threadId) : []);
  const windowHasSnapshot = activeSignals.some(signal => signal.metadata?.state?.mode === 'snapshot');
  const knownSignals = usesActiveWindow
    ? mergeStateSignals(
        storedStateSignals ?? (windowHasSnapshot ? [] : await loadStoredStateSignals({ memory, threadId, stateId })),
        activeSignals,
      )
    : await loadExternalStateSignals(memory, threadId, stateId);
  const tracking = deriveStateSignalTracking(knownSignals);

  const hasActiveCopy = activeSignals.some(
    signal => signal.metadata?.state?.cacheKey === cacheKey && signal.metadata?.state?.mode === mode,
  );
  const matchesCurrentState =
    tracking?.currentCacheKey === cacheKey &&
    (tracking.currentMode === mode || (!tracking.currentMode && hasActiveCopy));
  if (matchesCurrentState && (!usesActiveWindow || hasActiveCopy)) {
    return { skipped: true, reason: 'unchanged', stateId, tracking };
  }

  const previousVersion = typeof tracking?.version === 'number' ? tracking.version : 0;
  const version = matchesCurrentState ? previousVersion || 1 : previousVersion + 1;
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
  }) as ActiveStateSignal;

  beforeAddSignal?.();
  if (messageList) {
    messageList.addSignal(updatedSignal);
  }
  await writeSignal?.(updatedSignal);
  if (!usesActiveWindow) rememberUnsavedExternalStateSignal(memory, threadId, updatedSignal);

  return {
    skipped: false,
    signal: updatedSignal,
    stateId,
    version,
    tracking: deriveStateSignalTracking([...knownSignals, updatedSignal])!,
  };
}
