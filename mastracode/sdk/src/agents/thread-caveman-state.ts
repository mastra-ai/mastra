import type { AgentControllerRequestContext, AgentControllerThread, Session } from '@mastra/core/agent-controller';
import { RequestContext } from '@mastra/core/request-context';

/** Where a thread's memory reaches: `'thread'` keeps observations and recall inside it. */
export type MemoryScope = 'thread' | 'resource';

const isMemoryScope = (value: unknown): value is MemoryScope => value === 'thread' || value === 'resource';

/** Reads a stored thread's metadata: undefined when no thread is stored with the id. */
export type ReadThreadMetadata = (threadId: string) => Promise<Record<string, unknown> | undefined>;

/** In-flight or failed `memoryScope` write tracked per controller so runs never bypass an unfinished or failed stamp. */
export interface PendingMemoryScopeWrite {
  promise: Promise<void>;
  retry: () => Promise<void>;
}

export type PendingMemoryScopeWrites = Map<string, PendingMemoryScopeWrite>;

export interface ThreadMemoryScopeOptions {
  /** Memory scope given to a newly created thread. */
  newThreadMemoryScope: () => MemoryScope;
  /** Per-controller map of in-flight or failed scope writes. */
  pendingWrites?: PendingMemoryScopeWrites;
}

interface ThreadStateSetting {
  key: string;
  isValid(value: unknown): boolean;
  seedMissingFromCurrentState?: boolean;
  clearValueWhenMissing?: unknown;
  /** Default true. Set false for immutable per-thread metadata stamped on creation instead of on `state_changed`. */
  persistOnStateChange?: boolean;
}

const THREAD_STATE_SETTINGS: ThreadStateSetting[] = [
  {
    key: 'cavemanObservations',
    isValid: (value: unknown): value is boolean => typeof value === 'boolean',
    seedMissingFromCurrentState: true,
  },
  {
    key: 'observeAttachments',
    isValid: (value: unknown): value is 'auto' | boolean => value === 'auto' || typeof value === 'boolean',
    seedMissingFromCurrentState: true,
  },
  {
    key: 'sandboxAllowedPaths',
    isValid: (value: unknown): value is string[] =>
      Array.isArray(value) && value.every(item => typeof item === 'string'),
    clearValueWhenMissing: [],
  },
  {
    key: 'memoryScope',
    isValid: isMemoryScope,
    clearValueWhenMissing: 'resource',
    persistOnStateChange: false,
  },
];

function trackMemoryScopeWrite(
  pendingWrites: PendingMemoryScopeWrites | undefined,
  threadId: string,
  write: () => Promise<void>,
): Promise<void> {
  const promise = write();
  if (!pendingWrites) return promise;
  const entry: PendingMemoryScopeWrite = { promise, retry: write };
  pendingWrites.set(threadId, entry);
  // Only delete once the write commits. A failed write stays tracked so the next run retries it
  // and fails closed if storage writes are still failing, rather than opening shared recall.
  void promise.then(
    () => {
      if (pendingWrites.get(threadId) === entry) pendingWrites.delete(threadId);
    },
    () => {},
  );
  return promise;
}

async function flushMemoryScopeWrite(
  pendingWrites: PendingMemoryScopeWrites | undefined,
  threadId: string,
): Promise<void> {
  const entry = pendingWrites?.get(threadId);
  if (!entry) return;
  try {
    await entry.promise;
  } catch {
    await entry.retry();
    if (pendingWrites?.get(threadId) === entry) pendingWrites.delete(threadId);
  }
}

function getStateValue(session: Session<Record<string, unknown>>, setting: ThreadStateSetting): unknown {
  const value = session.state.get()[setting.key];
  return setting.isValid(value) ? value : undefined;
}

function stateValuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  return left === right;
}

function sourceThreadIdOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const clone = metadata?.clone;
  if (clone && typeof clone === 'object' && 'sourceThreadId' in clone && typeof clone.sourceThreadId === 'string') {
    return clone.sourceThreadId;
  }
  return metadata?.forkedSubagent === true && typeof metadata.parentThreadId === 'string'
    ? metadata.parentThreadId
    : undefined;
}

/**
 * Resolves a thread's stored `memoryScope`, walking `clone.sourceThreadId` / forked subagent
 * `parentThreadId` links until a stamped ancestor is found (or defaulting to `'resource'`).
 */
async function readMemoryScope(
  threadId: string,
  readMetadata: ReadThreadMetadata,
  visited = new Set<string>(),
): Promise<MemoryScope> {
  visited.add(threadId);
  const metadata = await readMetadata(threadId);
  if (isMemoryScope(metadata?.memoryScope)) return metadata.memoryScope;
  const sourceId = sourceThreadIdOf(metadata);
  return sourceId && !visited.has(sourceId) ? readMemoryScope(sourceId, readMetadata, visited) : 'resource';
}

async function findThread(
  session: Session<Record<string, unknown>>,
  threadId: string,
): Promise<AgentControllerThread | undefined> {
  const threads = await session.thread.list({ allResources: true });
  return threads.find(t => t.id === threadId);
}

/**
 * Restores MastraCode-owned per-thread state for the given thread:
 * - If the thread already has a valid value in metadata, mirror it into controller state.
 * - Otherwise, persist the current session.state value to the thread so future
 *   sessions see the user's last-selected setting.
 */
async function restoreSettingsForThread(
  session: Session<Record<string, unknown>>,
  threadId: string,
  pendingWrites?: PendingMemoryScopeWrites,
): Promise<void> {
  await flushMemoryScopeWrite(pendingWrites, threadId).catch(() => {
    // Keep restore best-effort; a failed scope write stays tracked and fails closed on the next run.
  });
  const thread = await findThread(session, threadId);
  if (session.thread.getId() !== threadId) return;

  const updates: Record<string, unknown> = {};
  const settingsToSeed: Array<{ key: string; value: unknown }> = [];

  for (const setting of THREAD_STATE_SETTINGS) {
    const persisted = thread?.metadata?.[setting.key];

    if (setting.isValid(persisted)) {
      if (getStateValue(session, setting) !== persisted) {
        updates[setting.key] = persisted;
      }
      continue;
    }

    if (setting.clearValueWhenMissing !== undefined) {
      const current = getStateValue(session, setting);
      if (current !== undefined && !stateValuesEqual(current, setting.clearValueWhenMissing)) {
        updates[setting.key] = setting.clearValueWhenMissing;
      }
      continue;
    }

    if (setting.seedMissingFromCurrentState) {
      const current = getStateValue(session, setting);
      if (current !== undefined) {
        settingsToSeed.push({ key: setting.key, value: current });
      }
    }
  }

  if (Object.keys(updates).length > 0) {
    if (session.thread.getId() !== threadId) return;
    await session.state.set(updates);
  }

  for (const setting of settingsToSeed) {
    if (session.thread.getId() !== threadId) return;
    await session.thread.setSetting(setting);
  }
}

async function persistCreatedThreadMemoryScope(
  session: Session<Record<string, unknown>>,
  thread: Pick<AgentControllerThread, 'id' | 'metadata'>,
  capturedScope: MemoryScope,
): Promise<void> {
  const stored = thread.metadata?.memoryScope;
  let scope: MemoryScope;
  if (isMemoryScope(stored)) {
    scope = stored;
  } else {
    const sourceId = sourceThreadIdOf(thread.metadata);
    scope = sourceId
      ? await readMemoryScope(sourceId, async id => (await session.thread.getById({ threadId: id }))?.metadata)
      : capturedScope;
  }
  // Use setSettingsOn (which rejects on storage write failure) bound to the originating thread id
  // so a failed write fails closed and a rapid switch never stamps another thread.
  await session.thread.setSettingsOn({ threadId: thread.id, settings: { memoryScope: scope } });
  if (session.thread.getId() === thread.id) {
    await session.state.set({ memoryScope: scope });
  }
}

/**
 * Stamps `memoryScope` on a newly created startup thread before `createSession()` resolves (and
 * before peer ownership claims advertise the thread). Leaves resumed/older threads untouched.
 */
export async function stampStartupThreadMemoryScope(
  session: Session<Record<string, unknown>>,
  createdSince: Date,
  options: ThreadMemoryScopeOptions,
): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId) return;
  // Capture the preference at creation time so a retry after a failed write keeps the same scope
  // even if the user toggles the setting before storage recovers.
  const capturedScope = options.newThreadMemoryScope();
  await trackMemoryScopeWrite(options.pendingWrites, threadId, async () => {
    const thread = await session.thread.getById({ threadId });
    if (!thread?.createdAt || isMemoryScope(thread.metadata?.memoryScope)) return;
    if (new Date(thread.createdAt).getTime() < createdSince.getTime()) return;
    await session.thread.setSettingsOn({ threadId, settings: { memoryScope: capturedScope } });
    if (session.thread.getId() === threadId) {
      await session.state.set({ memoryScope: capturedScope });
    }
  });
}

/**
 * Subscribes a session to stamp `memoryScope` on every created/cloned thread and clean up tracked
 * writes when a thread is deleted. Attached from `controller.onSessionCreated` so direct SDK
 * sessions get the same isolation as `wireSessionConcerns` sessions.
 */
export function attachThreadMemoryScopePersistence(
  session: Session<Record<string, unknown>>,
  options: ThreadMemoryScopeOptions,
): void {
  session.subscribe(event => {
    if (event.type === 'thread_deleted') {
      options.pendingWrites?.delete(event.threadId);
      return;
    }
    if (event.type === 'thread_created') {
      // Capture the preference at creation time so retries preserve the scope the thread was created with.
      const capturedScope = options.newThreadMemoryScope();
      void trackMemoryScopeWrite(options.pendingWrites, event.thread.id, () =>
        persistCreatedThreadMemoryScope(session, event.thread, capturedScope),
      ).catch(error => {
        console.warn(`Failed to save the memory scope of thread ${event.thread.id}`, error);
      });
    }
  });
}

/**
 * Awaits the thread's persisted `memoryScope` before dynamic memory resolves, because
 * MastraCode's thread-state restore is fire-and-forget and peer-woken or forked threads may run
 * without becoming the session's active thread. Rejects on storage errors instead of falling back
 * to shared memory.
 */
export function withThreadMemoryScope<T>(
  resolve: (ctx: { requestContext: RequestContext }) => T,
  readMetadata: ReadThreadMetadata,
  pendingWrites?: PendingMemoryScopeWrites,
) {
  return async (ctx: { requestContext: RequestContext }): Promise<T> => {
    const controller = ctx.requestContext.get('controller') as
      | AgentControllerRequestContext<Record<string, unknown>>
      | undefined;
    const threadId = controller?.threadId;
    if (!threadId) return resolve(ctx);

    await flushMemoryScopeWrite(pendingWrites, threadId);
    const scope = await readMemoryScope(threadId, readMetadata);
    if (controller.getState?.()?.memoryScope === scope) return resolve(ctx);

    const requestContext = new RequestContext(ctx.requestContext.entries());
    const baseState = controller.getState?.() ?? {};
    requestContext.set('controller', {
      ...controller,
      state: { ...baseState, memoryScope: scope },
      getState: () => ({ ...(controller.getState?.() ?? {}), memoryScope: scope }),
    });
    return resolve({ requestContext });
  };
}

/**
 * Wires MastraCode-owned state into controller thread events so it persists
 * per-thread and new threads inherit the most recent value.
 *
 * This is intentionally implemented in mastracode rather than core: these
 * settings are mastracode-specific concepts, so persistence stays scoped to
 * the host.
 */
export function attachOMThreadStatePersistence(
  session: Session<Record<string, unknown>>,
  pendingWrites?: PendingMemoryScopeWrites,
): void {
  session.subscribe(event => {
    if (event.type === 'thread_changed' || event.type === 'thread_created') {
      const threadId = event.type === 'thread_changed' ? event.threadId : event.thread.id;
      void restoreSettingsForThread(session, threadId, pendingWrites).catch(() => {
        // Persistence is best-effort; don't crash the TUI if storage hiccups.
      });
      return;
    }

    if (event.type === 'state_changed') {
      for (const setting of THREAD_STATE_SETTINGS) {
        if (setting.persistOnStateChange === false) continue;
        if (!event.changedKeys.includes(setting.key)) continue;
        const value = event.state[setting.key];
        if (!setting.isValid(value)) continue;
        void session.thread.setSetting({ key: setting.key, value }).catch(() => {
          // Persistence is best-effort; don't crash the TUI if storage hiccups.
        });
      }
    }
  });
}

/**
 * Eagerly restores MastraCode-owned OM settings for the currently-selected
 * thread. Called once at TUI startup after the initial thread is selected,
 * since the subscription set up later misses the startup `thread_changed` event.
 */
export async function restoreOMThreadStateForCurrentThread(
  session: Session<Record<string, unknown>>,
  pendingWrites?: PendingMemoryScopeWrites,
): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId) return;
  await restoreSettingsForThread(session, threadId, pendingWrites);
}
