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
 * Recall scopes by thread id. A thread's scope is fixed when it is created, so an entry never
 * changes. A promise stands in while a new clone's source scope is still being read.
 */
const threadRecallScopes = new Map<string, RecallScope | Promise<RecallScope>>();

export interface ThreadStateOptions {
  /** The recall scope a new thread is created with. Defaults to resource. */
  newThreadRecallScope?: () => RecallScope;
}

/** Reads a stored thread's metadata. Rejects when storage can't be read. */
export type ReadThreadMetadata = (threadId: string) => Promise<Record<string, unknown> | undefined>;

/** The recall scope loaded for a thread, or undefined before a run has loaded it. */
export function getThreadRecallScope(threadId: string | null | undefined): RecallScope | undefined {
  const scope = threadId ? threadRecallScopes.get(threadId) : undefined;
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
  threadId: string,
  readMetadata: ReadThreadMetadata,
  visited = new Set<string>(),
): Promise<RecallScope> {
  const known = threadRecallScopes.get(threadId);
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
    ? resolveThreadRecallScope(sourceThreadId, readMetadata, visited)
    : 'resource';
}

/**
 * Wraps a memory resolver so the recall scope of the thread a run is bound to is loaded from that
 * thread's stored metadata before memory resolves, and memory reads it with getThreadRecallScope.
 */
export function withThreadRecallScope<T>(
  resolve: (ctx: { requestContext: RequestContext }) => T,
  readMetadata: ReadThreadMetadata,
) {
  return async (ctx: { requestContext: RequestContext }): Promise<T> => {
    const threadId = (
      ctx.requestContext.get('controller') as Pick<AgentControllerRequestContext, 'threadId'> | undefined
    )?.threadId;
    if (threadId && getThreadRecallScope(threadId) === undefined) {
      const scope = await resolveThreadRecallScope(threadId, readMetadata);
      if (getThreadRecallScope(threadId) === undefined) threadRecallScopes.set(threadId, scope);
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
  options: ThreadStateOptions,
): Promise<void> {
  const persisted = thread.metadata?.[RECALL_SCOPE_KEY];
  if (isRecallScope(persisted)) {
    threadRecallScopes.set(thread.id, persisted);
    return;
  }
  const sourceThreadId = sourceThreadIdOf(thread.metadata);
  if (!sourceThreadId) {
    const scope = options.newThreadRecallScope?.() ?? 'resource';
    threadRecallScopes.set(thread.id, scope);
    await session.thread.setSettingOn({ threadId: thread.id, key: RECALL_SCOPE_KEY, value: scope });
    return;
  }
  const pending = resolveThreadRecallScope(sourceThreadId, async threadId => {
    return (await session.thread.getById({ threadId }))?.metadata as Record<string, unknown> | undefined;
  });
  threadRecallScopes.set(thread.id, pending);
  let scope: RecallScope;
  try {
    scope = await pending;
  } catch (error) {
    // Leave the clone to be resolved from storage on its next run.
    if (threadRecallScopes.get(thread.id) === pending) threadRecallScopes.delete(thread.id);
    throw error;
  }
  threadRecallScopes.set(thread.id, scope);
  await session.thread.setSettingOn({ threadId: thread.id, key: RECALL_SCOPE_KEY, value: scope });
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
  options: ThreadStateOptions = {},
): void {
  session.subscribe(event => {
    if (event.type === 'thread_created') {
      void applyCreatedThreadRecallScope(session, event.thread, options).catch(() => {
        // Persistence is best-effort; don't crash the TUI if storage hiccups.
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
