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
  /** Resolves true once the scope is stored (or no longer needs saving), false when this attempt failed. */
  readonly saved: Promise<boolean>;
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
  /** Isolated scopes whose write hasn't been confirmed yet. Memory on these threads waits for it. */
  readonly unsaved: Map<string, UnsavedRecallScope>;
  /**
   * An identity for the thread each id currently names. Async work holds the token it started
   * with and drops its result when the token changed: the thread was deleted, or a new thread took
   * its id. Deleting a thread removes its token, so the map only holds live ids.
   */
  readonly owners: Map<string, ThreadOwnerToken>;
  /**
   * Startup threads whose scope couldn't be applied because their row couldn't be read. Memory on
   * the thread runs the retry first. A retry resolves with the scope it gave the thread, or
   * undefined when it gave none.
   */
  readonly startupRetries: Map<string, () => Promise<RecallScope | undefined>>;
}

/** A thread's identity within one controller's recall scopes, compared by reference. */
export interface ThreadOwnerToken {
  readonly threadId: string;
}

export function createThreadRecallScopes(): ThreadRecallScopes {
  return { scopes: new Map(), unsaved: new Map(), owners: new Map(), startupRetries: new Map() };
}

export interface ThreadStateOptions {
  recallScopes: ThreadRecallScopes;
  /** The recall scope a new thread is created with. */
  newThreadRecallScope: () => RecallScope;
}

/**
 * Reads a stored thread's metadata: an empty object for a thread with none, undefined when no
 * thread is stored with the id. Rejects when storage can't be read.
 */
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
 * forked from, else resource for threads created before the setting existed. Undefined when no
 * thread is stored with the id. A storage error rejects instead of falling back to shared memory.
 */
async function resolveThreadRecallScope(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  readMetadata: ReadThreadMetadata,
): Promise<RecallScope | undefined> {
  // A startup thread whose row couldn't be read gets its scope first, also when it's a clone's source.
  // The scope the retry gave it wins, because the thread can be deleted or replaced right after.
  const startupRetry = recallScopes.startupRetries.get(threadId);
  const retriedScope = startupRetry ? await startupRetry() : undefined;
  if (retriedScope) return retriedScope;
  const known = recallScopes.scopes.get(threadId);
  if (known !== undefined) {
    const scope = await Promise.resolve(known).catch(() => undefined);
    if (scope) return scope;
  }
  const metadata = await readMetadata(threadId);
  return metadata ? resolveStoredRecallScope(recallScopes, threadId, metadata, readMetadata) : undefined;
}

async function resolveStoredRecallScope(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  metadata: Record<string, unknown>,
  readMetadata: ReadThreadMetadata,
  visited = new Set<string>(),
): Promise<RecallScope> {
  const persisted = metadata[RECALL_SCOPE_KEY];
  if (isRecallScope(persisted)) return persisted;
  visited.add(threadId);
  const sourceThreadId = sourceThreadIdOf(metadata);
  if (!sourceThreadId || visited.has(sourceThreadId)) return 'resource';
  const startupRetry = recallScopes.startupRetries.get(sourceThreadId);
  const retriedScope = startupRetry ? await startupRetry() : undefined;
  if (retriedScope) return retriedScope;
  const known = recallScopes.scopes.get(sourceThreadId);
  const knownScope = known === undefined ? undefined : await Promise.resolve(known).catch(() => undefined);
  if (knownScope) return knownScope;
  // A source that is gone leaves the copy with the default.
  const sourceMetadata = await readMetadata(sourceThreadId);
  return sourceMetadata
    ? resolveStoredRecallScope(recallScopes, sourceThreadId, sourceMetadata, readMetadata, visited)
    : 'resource';
}

/** Gives the id a new owner: a thread was created with it. */
function claimThreadId(recallScopes: ThreadRecallScopes, threadId: string): ThreadOwnerToken {
  const owner: ThreadOwnerToken = { threadId };
  recallScopes.owners.set(threadId, owner);
  recallScopes.startupRetries.delete(threadId);
  return owner;
}

/** The id's current owner, registering one for a thread first seen in storage. */
function ownerOf(recallScopes: ThreadRecallScopes, threadId: string): ThreadOwnerToken {
  return recallScopes.owners.get(threadId) ?? claimThreadId(recallScopes, threadId);
}

function trackRecallScopeSave(
  recallScopes: ThreadRecallScopes,
  threadId: string,
  save: () => Promise<void>,
): Promise<boolean> {
  const entry: UnsavedRecallScope = {
    save,
    saved: save().then(
      () => true,
      error => {
        console.warn(
          `Failed to save the isolated memory scope of thread ${threadId}; retrying before its next run`,
          error,
        );
        return false;
      },
    ),
  };
  recallScopes.unsaved.set(threadId, entry);
  void entry.saved.then(saved => {
    if (saved && recallScopes.unsaved.get(threadId) === entry) recallScopes.unsaved.delete(threadId);
  });
  return entry.saved;
}

/**
 * Writes a new thread's scope to its metadata. Core's setSettingOn drops storage errors, so the
 * row is read back, and a missing row counts as unsaved. An isolated scope that didn't land stays
 * tracked and is retried before the thread next resolves memory, so its first run waits for the
 * write and a later run retries it. A shared scope needs no tracking because a thread with no
 * stored scope already shares memory.
 *
 * Known gaps, both needing core changes:
 * - Persisting the scope in the row core writes when it creates the thread needs a core hook.
 *   Without one, if every write fails and the process exits before a retry succeeds, the thread is
 *   stored with no scope and shares memory when it is resumed. A run waits for the write attempt
 *   but goes ahead, isolated in this process, when the attempt fails, so the thread can already
 *   hold messages by then.
 * - Core's setSettingOn reads the thread row and then upserts it, outside thread deletion. A
 *   thread deleted from another session between that read and write comes back. This applies to
 *   every thread setting write, and retries here only add writes while the thread is in use.
 *   Likewise, a thread deleted and recreated with the same id by another process, which sends no
 *   thread_deleted here, can receive a pending retry's scope.
 * - A clone learns its source's scope after core has copied the source, by source id. When the
 *   source is deleted or its id reused before that scope is in hand (before the clone's
 *   thread_created, or while a failed startup read is retried), the clone reads a missing row and
 *   shares memory, or reads the replacement's scope. Copying the source's stored metadata isn't
 *   enough, because a source whose scope write is still pending or retried has none stored yet.
 *   Exact inheritance needs core to bind the source's effective scope to the row it copies.
 */
function saveRecallScope(
  session: Session<Record<string, unknown>>,
  recallScopes: ThreadRecallScopes,
  threadId: string,
  scope: RecallScope,
): Promise<unknown> {
  const save = () => writeRecallScope(session, recallScopes, threadId, scope);
  return scope === 'thread' ? trackRecallScopeSave(recallScopes, threadId, save) : save().catch(() => {});
}

async function writeRecallScope(
  session: Session<Record<string, unknown>>,
  recallScopes: ThreadRecallScopes,
  threadId: string,
  scope: RecallScope,
): Promise<void> {
  // The thread was deleted, or replaced by a new thread with the same id and its own scope.
  if (recallScopes.scopes.get(threadId) !== scope) return;
  await session.thread.setSettingOn({ threadId, key: RECALL_SCOPE_KEY, value: scope });
  const stored = await session.thread.getById({ threadId });
  if (stored?.metadata?.[RECALL_SCOPE_KEY] !== scope) {
    throw new Error(`Thread ${threadId}'s memory scope was not saved`);
  }
}

/**
 * Waits for a thread's pending isolated-scope write and retries one that failed. The first caller
 * to see a failed attempt starts the retry and callers waiting on the same attempt join it, so
 * concurrent callers share one retry. A failure doesn't throw: memory
 * resolves during thread creation, cloning and deletion too, and those must keep working. The
 * thread's in-process scope stays isolated meanwhile.
 */
async function ensureRecallScopeSaved(recallScopes: ThreadRecallScopes, threadId: string): Promise<void> {
  const entry = recallScopes.unsaved.get(threadId);
  if (!entry || (await entry.saved)) return;
  const current = recallScopes.unsaved.get(threadId);
  if (current === entry) await trackRecallScopeSave(recallScopes, threadId, entry.save);
  else await current?.saved;
}

/**
 * Wraps a memory resolver so the recall scope of the thread a run is bound to is loaded from that
 * thread's stored metadata before memory resolves, and memory reads it with getThreadRecallScope.
 * Memory on a new isolated thread also waits for, and if needed retries, the thread's scope write.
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
      // A startup thread whose row couldn't be read gets its scope first. Rejects while storage
      // still can't be read, like a scope read below.
      const ownerBeforeStartup = recallScopes.owners.get(threadId);
      const startupRetry = recallScopes.startupRetries.get(threadId);
      if (startupRetry) await startupRetry();
      // Start over when the thread was deleted or its id reused while its scope was read or saved,
      // so memory never resolves with an earlier thread's scope.
      let replaced = ownerBeforeStartup !== undefined && recallScopes.owners.get(threadId) !== ownerBeforeStartup;
      for (; ; replaced = true) {
        const owner = ownerOf(recallScopes, threadId);
        if (getThreadRecallScope(recallScopes, threadId) === undefined) {
          const scope = await resolveThreadRecallScope(recallScopes, threadId, readMetadata);
          if (recallScopes.owners.get(threadId) !== owner) continue;
          if (scope === undefined) {
            // No thread is stored with the id. Nothing is cached for it, so a thread created with
            // the id later is read fresh. The thread was deleted while its memory loaded: stop
            // instead of running it, possibly isolated, with shared memory.
            if (replaced) throw new Error(`Thread ${threadId} was deleted while its memory was loading`);
            // Otherwise memory shares, as for any thread without a scope.
            break;
          }
          if (getThreadRecallScope(recallScopes, threadId) === undefined) recallScopes.scopes.set(threadId, scope);
        }
        await ensureRecallScopeSaved(recallScopes, threadId);
        if (recallScopes.owners.get(threadId) === owner) break;
      }
    }
    return resolve(ctx);
  };
}

/**
 * Fixes a new thread's recall scope and writes it to the thread's metadata: a clone keeps its
 * source's scope, any other new thread takes newThreadRecallScope. The scope is registered before
 * thread.create() or thread.clone() returns, so the thread's first run already uses it. Resolves
 * with the scope, or undefined when a clone's source couldn't be read yet.
 */
async function applyCreatedThreadRecallScope(
  session: Session<Record<string, unknown>>,
  thread: Pick<AgentControllerThread, 'id' | 'metadata'>,
  { recallScopes, newThreadRecallScope }: ThreadStateOptions,
): Promise<RecallScope | undefined> {
  const owner = claimThreadId(recallScopes, thread.id);
  const persisted = thread.metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(persisted)) {
    recallScopes.scopes.set(thread.id, persisted);
    return persisted;
  }
  const sourceThreadId = sourceThreadIdOf(thread.metadata);
  if (!sourceThreadId) {
    const scope = newThreadRecallScope();
    recallScopes.scopes.set(thread.id, scope);
    await saveRecallScope(session, recallScopes, thread.id, scope);
    return scope;
  }
  const readSessionMetadata: ReadThreadMetadata = async threadId => {
    const stored = await session.thread.getById({ threadId });
    return stored ? (stored.metadata ?? {}) : undefined;
  };
  // A source that is gone leaves the clone with the default.
  const readSourceScope = async () =>
    (await resolveThreadRecallScope(recallScopes, sourceThreadId, readSessionMetadata)) ?? 'resource';
  const pending = readSourceScope();
  recallScopes.scopes.set(thread.id, pending);
  let scope: RecallScope;
  try {
    scope = await pending;
  } catch {
    if (recallScopes.owners.get(thread.id) !== owner) return;
    // The clone's next run reads its scope from storage. Retry the lookup and the write too, so
    // the clone doesn't depend on its source still existing later.
    if (recallScopes.scopes.get(thread.id) === pending) recallScopes.scopes.delete(thread.id);
    // Keep the first scope read from the source, so a write retried after the source is deleted
    // still stores it.
    let resolved: RecallScope | undefined;
    await trackRecallScopeSave(recallScopes, thread.id, async () => {
      if (recallScopes.owners.get(thread.id) !== owner) return;
      resolved ??= await readSourceScope();
      if (recallScopes.owners.get(thread.id) !== owner) return;
      // The source's scope wins over a default a concurrent load cached after the source was gone.
      recallScopes.scopes.set(thread.id, resolved);
      await writeRecallScope(session, recallScopes, thread.id, resolved);
    });
    // The scope read on the retry, even when its write failed because the thread is gone.
    return resolved;
  }
  // The clone was deleted, or its id reused by a new thread, while its source was read.
  if (recallScopes.owners.get(thread.id) !== owner) return scope;
  recallScopes.scopes.set(thread.id, scope);
  await saveRecallScope(session, recallScopes, thread.id, scope);
  return scope;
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
  // A retry after a failed read applies the setting as it was at startup.
  const scope = options.newThreadRecallScope();
  const startupOptions: ThreadStateOptions = { ...options, newThreadRecallScope: () => scope };
  await applyStartupThreadScope(
    session,
    threadId,
    createdSince,
    startupOptions,
    ownerOf(options.recallScopes, threadId),
  );
}

/** Resolves with the scope given to the startup thread, or undefined when it gave none. */
async function applyStartupThreadScope(
  session: Session<Record<string, unknown>>,
  threadId: string,
  createdSince: Date,
  options: ThreadStateOptions,
  owner: ThreadOwnerToken,
): Promise<RecallScope | undefined> {
  const { recallScopes } = options;
  let thread: AgentControllerThread | null;
  try {
    thread = await session.thread.getById({ threadId });
  } catch (error) {
    // Without the row, it's unknown whether the thread is new. Its first memory use retries, for
    // this thread only, with callers sharing one attempt.
    if (recallScopes.owners.get(threadId) === owner) {
      let attempt: Promise<RecallScope | undefined> | undefined;
      recallScopes.startupRetries.set(threadId, () => {
        attempt ??= applyStartupThreadScope(session, threadId, createdSince, options, owner).finally(() => {
          attempt = undefined;
        });
        return attempt;
      });
    }
    throw error;
  }
  // The thread was deleted, or a new thread took its id, during the read: that row is stale.
  if (recallScopes.owners.get(threadId) !== owner) return undefined;
  recallScopes.startupRetries.delete(threadId);
  if (!thread || new Date(thread.createdAt).getTime() < createdSince.getTime()) return undefined;
  return applyCreatedThreadRecallScope(session, thread, options);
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
        // Failed writes and lookups are retried before the thread next resolves memory.
      });
    }
    if (event.type === 'thread_deleted' && options) {
      // Drop the deleted thread's scope so a pending retry can't write it onto a new thread that
      // reuses the id.
      options.recallScopes.owners.delete(event.threadId);
      options.recallScopes.startupRetries.delete(event.threadId);
      options.recallScopes.scopes.delete(event.threadId);
      options.recallScopes.unsaved.delete(event.threadId);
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
