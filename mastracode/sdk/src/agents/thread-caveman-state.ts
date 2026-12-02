import type { AgentControllerRequestContext, AgentControllerThread, Session } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';

interface ThreadStateSetting {
  key: string;
  isValid(value: unknown): boolean;
  seedMissingFromCurrentState?: boolean;
  clearValueWhenMissing?: unknown;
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
];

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
async function restoreSettingsForThread(session: Session<Record<string, unknown>>, threadId: string): Promise<void> {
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

/** Where a thread's memory reaches: thread keeps its observations and recall inside it. */
export type RecallScope = 'thread' | 'resource';

const RECALL_SCOPE_KEY = 'recallScope';

const isRecallScope = (value: unknown): value is RecallScope => value === 'thread' || value === 'resource';

/** A write of a thread's isolated scope that hasn't been confirmed in storage yet. */
interface UnsavedRecallScope {
  readonly done: Promise<void>;
  readonly save: () => Promise<void>;
}

/**
 * One controller's thread recall scopes. Thread ids are only unique within one storage, so each
 * controller keeps its own.
 */
export interface ThreadRecallScopes {
  /**
   * Scopes by thread id. A thread's scope is fixed when it is created, so an entry never changes.
   * A promise stands in while a new clone's source scope is still being read.
   */
  readonly scopes: Map<string, RecallScope | Promise<RecallScope>>;
  /** Isolated scopes whose write hasn't been confirmed yet. Runs on these threads wait for it. */
  readonly unsaved: Map<string, UnsavedRecallScope>;
}

export function createThreadRecallScopes(): ThreadRecallScopes {
  return { scopes: new Map(), unsaved: new Map() };
}

export interface ThreadStateOptions {
  recallScopes: ThreadRecallScopes;
  /** The recall scope a new thread is created with. */
  newThreadRecallScope: () => RecallScope;
}

/** Reads a stored thread's metadata. Rejects when storage can't be read. */
export type ReadThreadMetadata = (threadId: string) => Promise<Record<string, unknown> | undefined>;

/** The recall scope loaded for a thread, or undefined before a run has loaded it. */
export function getThreadRecallScope(
  recallScopes: ThreadRecallScopes | undefined,
  threadId: string | null | undefined,
): RecallScope | undefined {
  const scope = threadId ? recallScopes?.scopes.get(threadId) : undefined;
  return typeof scope === 'string' ? scope : undefined;
}

/** The thread a clone or forked subagent was copied from. */
function sourceThreadIdOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const clone = metadata?.clone;
  const cloneSource =
    clone && typeof clone === 'object' ? (clone as { sourceThreadId?: unknown }).sourceThreadId : undefined;
  if (typeof cloneSource === 'string') return cloneSource;
  return metadata?.forkedSubagent === true && typeof metadata.parentThreadId === 'string'
    ? metadata.parentThreadId
    : undefined;
}

/**
 * A stored thread's recall scope: its own metadata, else the scope of the thread it was cloned or
 * forked from, else resource for threads created before the setting existed. A storage error
 * rejects instead of falling back to shared memory.
 */
async function resolveThreadRecallScope(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  readMetadata: ReadThreadMetadata,
  visited = new Set<string>(),
): Promise<RecallScope> {
  const known = recallScopes.scopes.get(threadId);
  if (known !== undefined) {
    const scope = await Promise.resolve(known).catch(() => undefined);
    if (scope) return scope;
  }
  const metadata = await readMetadata(threadId);
  const persisted = metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(persisted)) return persisted;
  visited.add(threadId);
  const sourceThreadId = sourceThreadIdOf(metadata);
  return sourceThreadId && !visited.has(sourceThreadId)
    ? resolveThreadRecallScope(recallScopes, sourceThreadId, readMetadata, visited)
    : 'resource';
}

function trackRecallScopeSave(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  save: () => Promise<void>,
): Promise<void> {
  const entry: UnsavedRecallScope = { done: save(), save };
  recallScopes.unsaved.set(threadId, entry);
  return entry.done.then(() => {
    if (recallScopes.unsaved.get(threadId) === entry) recallScopes.unsaved.delete(threadId);
  });
}

/**
 * Writes a new thread's scope to its metadata. Core's setSettingOn drops storage errors, so the
 * row is read back. An isolated scope that didn't land stays tracked until a run saves it: without
 * it, the thread would share memory after a restart. A shared scope needs no tracking because a
 * thread with no stored scope already shares memory.
 */
function saveRecallScope(
  session: Session<Record<string, unknown>>,
  recallScopes: ThreadRecallScopes,
  threadId: string,
  scope: RecallScope,
): Promise<void> {
  const save = async () => {
    await session.thread.setSettingOn({ threadId, key: RECALL_SCOPE_KEY, value: scope });
    const stored = await session.thread.getById({ threadId });
    // No row means the controller has no storage, so there is nothing to lose on restart.
    if (stored && stored.metadata?.[RECALL_SCOPE_KEY] !== scope) {
      throw new Error(`Thread ${threadId}'s memory scope was not saved`);
    }
  };
  return scope === 'thread' ? trackRecallScopeSave(recallScopes, threadId, save) : save();
}

/**
 * Waits for a thread's pending isolated-scope write and retries one that failed. Rejects when the
 * scope still can't be saved, so the run stops instead of leaving a thread that would share
 * memory after a restart.
 */
async function ensureRecallScopeSaved(recallScopes: ThreadRecallScopes, threadId: string): Promise<void> {
  const entry = recallScopes.unsaved.get(threadId);
  if (!entry) return;
  const saved = await entry.done.then(
    () => true,
    () => false,
  );
  // Another run already retried; wait for that attempt instead.
  if (recallScopes.unsaved.get(threadId) !== entry) return ensureRecallScopeSaved(recallScopes, threadId);
  if (saved) {
    recallScopes.unsaved.delete(threadId);
    return;
  }
  try {
    await trackRecallScopeSave(recallScopes, threadId, entry.save);
  } catch (error) {
    throw new Error(
      "Couldn't save this thread's isolated memory setting, so the run stopped instead of risking shared memory after a restart. Try again once storage is available.",
      { cause: error },
    );
  }
}

/**
 * Wraps a memory resolver so the recall scope of the thread a run is bound to is loaded from that
 * thread's stored metadata before memory resolves, and memory reads it with getThreadRecallScope.
 * A run on a new isolated thread also waits until the thread's scope is stored.
 */
export function withThreadRecallScope<T>(
  resolve: (ctx: { requestContext: RequestContext }) => T,
  readMetadata: ReadThreadMetadata,
  recallScopes: ThreadRecallScopes,
) {
  return async (ctx: { requestContext: RequestContext }): Promise<T> => {
    const threadId = (
      ctx.requestContext.get('controller') as Pick<AgentControllerRequestContext, 'threadId'> | undefined
    )?.threadId;
    if (threadId) {
      if (getThreadRecallScope(recallScopes, threadId) === undefined) {
        const scope = await resolveThreadRecallScope(recallScopes, threadId, readMetadata);
        if (getThreadRecallScope(recallScopes, threadId) === undefined) recallScopes.scopes.set(threadId, scope);
      }
      await ensureRecallScopeSaved(recallScopes, threadId);
    }
    return resolve(ctx);
  };
}

/**
 * Fixes a new thread's recall scope and writes it to the thread's metadata: a clone keeps its
 * source's scope, any other new thread takes newThreadRecallScope. The scope is registered before
 * thread.create() or thread.clone() returns, so the thread's first run already uses it.
 */
async function applyCreatedThreadRecallScope(
  session: Session<Record<string, unknown>>,
  thread: Pick<AgentControllerThread, 'id' | 'metadata'>,
  { recallScopes, newThreadRecallScope }: ThreadStateOptions,
): Promise<void> {
  const persisted = thread.metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(persisted)) {
    recallScopes.scopes.set(thread.id, persisted);
    return;
  }
  const sourceThreadId = sourceThreadIdOf(thread.metadata);
  if (!sourceThreadId) {
    const scope = newThreadRecallScope();
    recallScopes.scopes.set(thread.id, scope);
    await saveRecallScope(session, recallScopes, thread.id, scope);
    return;
  }
  const pending = resolveThreadRecallScope(recallScopes, sourceThreadId, async threadId => {
    return (await session.thread.getById({ threadId }))?.metadata as Record<string, unknown> | undefined;
  });
  recallScopes.scopes.set(thread.id, pending);
  let scope: RecallScope;
  try {
    scope = await pending;
  } catch (error) {
    // Leave the clone to be resolved from storage on its next run.
    if (recallScopes.scopes.get(thread.id) === pending) recallScopes.scopes.delete(thread.id);
    throw error;
  }
  recallScopes.scopes.set(thread.id, scope);
  await saveRecallScope(session, recallScopes, thread.id, scope);
}

/**
 * Gives the current thread a new thread's recall scope when it was created at or after
 * createdSince. The startup thread is created before the subscription exists, so it misses
 * thread_created.
 */
export async function applyRecallScopeToStartupThread(
  session: Session<Record<string, unknown>>,
  createdSince: Date,
  options: ThreadStateOptions,
): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId) return;
  const thread = await session.thread.getById({ threadId });
  if (!thread || new Date(thread.createdAt).getTime() < createdSince.getTime()) return;
  await applyCreatedThreadRecallScope(session, thread, options);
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
  options?: ThreadStateOptions,
): void {
  session.subscribe(event => {
    if (event.type === 'thread_created' && options) {
      void applyCreatedThreadRecallScope(session, event.thread, options).catch(() => {
        // Don't crash the TUI if storage hiccups. A failed isolated-scope write is retried before
        // the thread's next run, and that run fails if the scope still can't be saved.
      });
    }
    if (event.type === 'thread_changed' || event.type === 'thread_created') {
      const threadId = event.type === 'thread_changed' ? event.threadId : event.thread.id;
      void restoreSettingsForThread(session, threadId).catch(() => {
        // Persistence is best-effort; don't crash the TUI if storage hiccups.
      });
      return;
    }

    if (event.type === 'state_changed') {
      for (const setting of THREAD_STATE_SETTINGS) {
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
export async function restoreOMThreadStateForCurrentThread(session: Session<Record<string, unknown>>): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId) return;
  await restoreSettingsForThread(session, threadId);
}
