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

/**
 * One controller's loaded thread recall scopes, by thread id. A thread's scope is fixed when it is
 * created, so an entry only goes away when the thread is deleted. A promise stands in while a new
 * clone's source scope is being read. Thread ids are only unique within one storage, so each
 * controller keeps its own map.
 */
export class ThreadRecallScopes extends Map<string, RecallScope | Promise<RecallScope>> {
  /**
   * Counts, per thread id, the times a thread's known scope was dropped (the thread was deleted, or
   * a clone's source lookup failed), so a scope read that started before isn't cached after.
   */
  readonly invalidations = new Map<string, number>();

  /** Drops a thread's scope and invalidates scope reads already in flight for it. */
  invalidate(threadId: string): void {
    this.delete(threadId);
    this.invalidations.set(threadId, (this.invalidations.get(threadId) ?? 0) + 1);
  }
}

export function createThreadRecallScopes(): ThreadRecallScopes {
  return new ThreadRecallScopes();
}

export interface ThreadStateOptions {
  recallScopes: ThreadRecallScopes;
  /** The recall scope a new thread is created with. */
  newThreadRecallScope: () => RecallScope;
}

/** Reads a stored thread's metadata: undefined when no thread is stored with the id. */
export type ReadThreadMetadata = (threadId: string) => Promise<Record<string, unknown> | undefined>;

/** The recall scope loaded for a thread, or undefined before a run has loaded it. */
export function getThreadRecallScope(
  recallScopes: ThreadRecallScopes | undefined,
  threadId: string | null | undefined,
): RecallScope | undefined {
  const scope = threadId ? recallScopes?.get(threadId) : undefined;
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
 * A thread's recall scope: the loaded one, else its stored metadata, else the scope of the thread
 * it was cloned or forked from, else resource (threads created before the setting existed, and
 * threads whose source is gone). A storage error rejects instead of falling back to shared memory.
 */
async function resolveRecallScope(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  readMetadata: ReadThreadMetadata,
  visited = new Set<string>(),
): Promise<RecallScope> {
  const loaded = recallScopes.get(threadId);
  if (loaded !== undefined) return loaded;
  visited.add(threadId);
  const metadata = await readMetadata(threadId);
  const stored = metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(stored)) return stored;
  const sourceThreadId = sourceThreadIdOf(metadata);
  return sourceThreadId && !visited.has(sourceThreadId)
    ? resolveRecallScope(recallScopes, sourceThreadId, readMetadata, visited)
    : 'resource';
}

/**
 * Wraps a memory resolver so the recall scope of the thread a run is bound to is loaded before
 * memory resolves. Memory reads it with getThreadRecallScope.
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
    if (threadId && getThreadRecallScope(recallScopes, threadId) === undefined) {
      const invalidations = recallScopes.invalidations.get(threadId);
      const scope = await resolveRecallScope(recallScopes, threadId, readMetadata);
      // A scope registered by thread creation while this read ran wins, and a thread deleted
      // meanwhile isn't cached.
      if (!recallScopes.has(threadId) && recallScopes.invalidations.get(threadId) === invalidations) {
        recallScopes.set(threadId, scope);
      }
      // A clone created while this read ran: wait for its source's scope.
      await recallScopes.get(threadId);
    }
    return resolve(ctx);
  };
}

/**
 * Fixes a new thread's recall scope and stamps it on the thread's metadata: a clone or forked
 * subagent keeps its source's scope, any other new thread takes newThreadRecallScope. The scope is
 * registered before thread_created returns, so the thread's first run already uses it.
 *
 * Isolated scopes are written, and so is a clone's shared scope, so a clone doesn't follow its
 * source's id after the source is deleted. Other shared threads need no write: a thread with no
 * stored scope shares memory. If a write is lost, the thread keeps its scope in this process, but a
 * later process reads it like a thread created before the setting existed.
 */
function applyNewThreadRecallScope(
  session: Session<Record<string, unknown>>,
  thread: Pick<AgentControllerThread, 'id' | 'metadata'>,
  { recallScopes, newThreadRecallScope }: ThreadStateOptions,
): Promise<void> {
  const stored = thread.metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(stored)) {
    recallScopes.set(thread.id, stored);
    return Promise.resolve();
  }
  const sourceThreadId = sourceThreadIdOf(thread.metadata);
  if (!sourceThreadId) {
    const scope = newThreadRecallScope();
    recallScopes.set(thread.id, scope);
    return scope === 'thread' ? writeRecallScope(session, thread.id, scope) : Promise.resolve();
  }
  const readMetadata: ReadThreadMetadata = async threadId =>
    (await session.thread.getById({ threadId }))?.metadata ?? undefined;
  const pending = resolveRecallScope(recallScopes, sourceThreadId, readMetadata);
  recallScopes.set(thread.id, pending);
  return pending.then(
    scope => {
      if (recallScopes.get(thread.id) !== pending) return; // deleted meanwhile
      recallScopes.set(thread.id, scope);
      return writeRecallScope(session, thread.id, scope);
    },
    error => {
      // The clone's first run reads its scope from storage instead.
      if (recallScopes.get(thread.id) === pending) recallScopes.invalidate(thread.id);
      throw error;
    },
  );
}

function writeRecallScope(
  session: Session<Record<string, unknown>>,
  threadId: string,
  scope: RecallScope,
): Promise<void> {
  return session.thread.setSettingOn({ threadId, key: RECALL_SCOPE_KEY, value: scope });
}

/**
 * Gives the current thread a new thread's recall scope when it was created at or after
 * createdSince. The startup thread is created before the thread_created subscription exists. A
 * thread this controller already has a scope for keeps it, such as one resumed in a new session.
 * When the thread can't be read and new threads are isolated, it is isolated in this process, so
 * a storage hiccup at startup doesn't give a new isolated thread shared memory.
 */
export async function applyRecallScopeToStartupThread(
  session: Session<Record<string, unknown>>,
  createdSince: Date,
  options: ThreadStateOptions,
): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId || options.recallScopes.has(threadId)) return;
  let thread: Awaited<ReturnType<typeof session.thread.getById>>;
  try {
    thread = await session.thread.getById({ threadId });
  } catch (error) {
    if (!options.recallScopes.has(threadId) && options.newThreadRecallScope() === 'thread') {
      options.recallScopes.set(threadId, 'thread');
    }
    throw error;
  }
  if (options.recallScopes.has(threadId)) return;
  if (!thread || new Date(thread.createdAt).getTime() < createdSince.getTime()) return;
  await applyNewThreadRecallScope(session, thread, options);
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
      void applyNewThreadRecallScope(session, event.thread, options).catch(error => {
        console.warn(`Failed to save the memory scope of thread ${event.thread.id}`, error);
      });
    }
    if (event.type === 'thread_deleted' && options) {
      // A new thread can reuse the id.
      options.recallScopes.invalidate(event.threadId);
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
