import { randomUUID } from 'node:crypto';

import type { AgentControllerEvent as ClientEvent, AgentControllerModeInfo } from '@mastra/client-js';
import type {
  AgentControllerDisplayState,
  AgentControllerEvent,
  AgentControllerEventListener,
  AgentControllerRequestStateUpdater,
  AgentControllerThread,
  PermissionRules,
  Session,
  ToolCategory,
} from '@mastra/core/agent-controller';
import { defaultDisplayState } from '@mastra/core/agent-controller';

import type { FactoryAddress } from './client.js';
import { createFactoryClient, FACTORY_CONTROLLER_ID } from './client.js';

type RemoteHandle = ReturnType<ReturnType<ReturnType<typeof createFactoryClient>['getAgentController']>['session']>;
type RemoteMode = AgentControllerModeInfo;
type Files = Array<{ data: string; mediaType: string; filename?: string }>;

const MAP_FIELDS = [
  'activeTools',
  'toolInputBuffers',
  'pendingSuspensions',
  'pendingApprovals',
  'activeSubagents',
  'modifiedFiles',
] as const;

/** The wire flattens the display state's Maps to objects; restore them. */
function hydrateDisplayState(wire: Record<string, unknown>): AgentControllerDisplayState {
  const state: Record<string, unknown> = { ...defaultDisplayState(), ...wire };
  for (const field of MAP_FIELDS) {
    const value = wire[field];
    state[field] = value instanceof Map ? value : new Map(Object.entries((value as object | undefined) ?? {}));
  }
  return state as unknown as AgentControllerDisplayState;
}

/** The wire flattens errors to `{ name, message }`; restore them. */
function hydrateEvent(event: ClientEvent): AgentControllerEvent {
  const out: Record<string, unknown> = { ...event };
  if (out.displayState && typeof out.displayState === 'object') {
    out.displayState = hydrateDisplayState(out.displayState as Record<string, unknown>);
  }
  const error = out.error as { name?: string; message?: string } | undefined;
  if (error && typeof error === 'object' && !(error instanceof Error)) {
    out.error = Object.assign(new Error(error.message ?? 'Remote error'), { name: error.name ?? 'Error' });
  }
  return out as unknown as AgentControllerEvent;
}

function toThread(
  thread: { id: string; title?: string; resourceId?: string; createdAt?: unknown; updatedAt?: unknown },
  resourceId: string,
): AgentControllerThread {
  const date = (value: unknown) => (value ? new Date(value as string) : new Date());
  return {
    id: thread.id,
    resourceId: thread.resourceId ?? resourceId,
    title: thread.title ?? '',
    createdAt: date(thread.createdAt),
    updatedAt: date(thread.updatedAt),
  } as AgentControllerThread;
}

/**
 * Reads a thread's messages oldest first, as a session's thread reads return them.
 * With a limit the route returns that page oldest first already. Without one its default
 * order is newest first, so the whole thread is asked for in ascending order.
 */
async function listThreadMessages(remote: RemoteHandle, threadId: string, limit: number | undefined) {
  if (limit !== undefined) return remote.listMessages(threadId, limit);
  const { messages } = await remote.listMessages(threadId, {
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  return messages;
}

/**
 * Stands in for an in-process `Session` while the agent, tools, and storage
 * run inside a Factory. Reads are served from state mirrored off the session's
 * event stream; every action is forwarded to the Factory over HTTP.
 *
 * Only the surface the TUI drives is implemented. Anything else resolves to a
 * no-op so local-only features (thread locks) degrade instead of crash.
 */
const FACTORY_BRANCHING_UNAVAILABLE = 'Thread branching is not available when connected to a Factory session';

export class RemoteSession {
  readonly #remote: RemoteHandle;
  readonly #sessionId: string;
  /** Whose threads and memory the session works on; the Factory reports it when the session is created. */
  #resourceId: string;
  readonly #listeners = new Set<AgentControllerEventListener>();
  #unsubscribe: (() => void) | undefined;
  #threadId: string | null = null;
  #modeId = '';
  #modelId = '';
  #running = false;
  #state: Record<string, unknown> = {};
  #displayState: AgentControllerDisplayState = defaultDisplayState();
  #modes: RemoteMode[] = [];
  #permissionRules: PermissionRules = { categories: {}, tools: {} };
  #grants: { categories: ToolCategory[]; tools: string[] } = { categories: [], tools: [] };
  #pendingUserIds: string[] = [];
  readonly #userIdMap = new Map<string, string>();

  constructor(address: FactoryAddress, sessionId: string, remote?: RemoteHandle) {
    this.#sessionId = sessionId;
    this.#resourceId = sessionId;
    this.#remote = remote ?? createFactoryClient(address).getAgentController(FACTORY_CONTROLLER_ID).session(sessionId);
  }

  /** Create/resume the remote session, hydrate the mirror, and open the event stream. */
  async connect(): Promise<void> {
    const created = await this.#remote.create();
    if (created?.resourceId) this.#resourceId = created.resourceId;
    await Promise.all([this.#hydrate(), this.#refreshPermissions()]);
    const subscription = await this.#remote.subscribe({
      reconnect: true,
      onEvent: event => this.#receive(hydrateEvent(event)),
      // The server does not replay missed events; resync after a drop.
      onReconnect: () => {
        void this.#hydrate().catch(() => {});
        this.#refreshPermissionsSoon();
      },
    });
    this.#unsubscribe = subscription.unsubscribe;
  }

  /** Modes come from the controller; used to resolve the current mode's name and color. */
  setModes(modes: RemoteMode[]): void {
    this.#modes = modes;
  }

  disconnect(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  async #hydrate(): Promise<void> {
    const snapshot = await this.#remote.state();
    this.#threadId = snapshot.threadId ?? null;
    this.#modeId = snapshot.modeId;
    this.#modelId = snapshot.modelId;
    this.#running = Boolean(snapshot.running);
    // Settings (yolo, thinkingLevel, notifications, smartEditing) are session
    // state; the TUI reads them through state.get().
    if (snapshot.settings) this.#state = { ...this.#state, ...snapshot.settings };
    this.#displayState = {
      ...this.#displayState,
      ...(snapshot.tasks ? { tasks: snapshot.tasks } : {}),
      ...(snapshot.tokenUsage ? { tokenUsage: snapshot.tokenUsage } : {}),
    } as AgentControllerDisplayState;
  }

  #permissionsRead = 0;

  async #refreshPermissions(): Promise<void> {
    const read = ++this.#permissionsRead;
    const rules = await this.#remote.getPermissions();
    // Re-reads can overlap; an older response must not replace a newer one.
    if (read !== this.#permissionsRead) return;
    this.#permissionRules = {
      categories: (rules.categories ?? {}) as PermissionRules['categories'],
      tools: rules.tools ?? {},
    };
    this.#grants = { categories: rules.grants?.categories ?? [], tools: rules.grants?.tools ?? [] };
  }

  /** Grants follow the current thread and change server-side; re-read them in the background. */
  #refreshPermissionsSoon(): void {
    void this.#refreshPermissions().catch(() => {});
  }

  /** Surface a failed remote command in the transcript instead of dropping it. */
  #emitError(message: string): void {
    this.#receive({ type: 'error', error: new Error(message) } as AgentControllerEvent);
  }

  /**
   * The TUI renders a user message as soon as it is sent, keyed by the id
   * `sendSignal` returned. The Factory echoes it back under its own id, so map
   * that echo onto the local id to keep it from rendering twice.
   */
  #adoptLocalUserId(e: Record<string, any>): void {
    const message = e.message as
      | { id?: string; role?: string; content?: { metadata?: { signal?: { type?: string } } } }
      | undefined;
    const isUser =
      message?.role === 'user' || (message?.role === 'signal' && message.content?.metadata?.signal?.type === 'user');
    if (!message?.id || !isUser) return;
    let localId = this.#userIdMap.get(message.id);
    if (!localId && e.type === 'message_start') {
      localId = this.#pendingUserIds.shift();
      if (localId) this.#userIdMap.set(message.id, localId);
    }
    if (localId) e.message = { ...message, id: localId };
  }

  #receive(event: AgentControllerEvent): void {
    const e = event as AgentControllerEvent & Record<string, any>;
    if (e.type === 'message_start' || e.type === 'message_update' || e.type === 'message_end') {
      this.#adoptLocalUserId(e);
    }
    switch (e.type) {
      case 'mode_changed':
        this.#modeId = e.modeId;
        break;
      case 'model_changed':
        this.#modelId = e.modelId;
        break;
      case 'thread_changed':
        this.#threadId = e.threadId;
        this.#refreshPermissionsSoon();
        break;
      case 'thread_created':
        this.#threadId = e.thread.id;
        this.#refreshPermissionsSoon();
        break;
      case 'state_changed':
        this.#state = { ...this.#state, ...e.state };
        // Turning Auto-approve off clears the thread's "Always allow" grants.
        if ('yolo' in e.state) this.#refreshPermissionsSoon();
        break;
      case 'display_state_changed':
        this.#displayState = e.displayState;
        break;
      case 'agent_start':
        this.#running = true;
        break;
      case 'agent_end':
        this.#running = false;
        break;
    }
    for (const listener of [...this.#listeners]) {
      try {
        void Promise.resolve(listener(event)).catch(error =>
          console.error('Error in remote session event listener:', error),
        );
      } catch (error) {
        console.error('Error in remote session event listener:', error);
      }
    }
  }

  subscribe(listener: AgentControllerEventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onBeforeAgentEnd(): () => void {
    return () => {};
  }

  readonly identity = {
    getResourceId: () => this.#resourceId,
    getDefaultResourceId: () => this.#resourceId,
    getId: () => this.#sessionId,
    getOwnerId: () => this.#sessionId,
    setResourceId: () => {},
  };

  readonly thread = (() => {
    const remote = () => this.#remote;
    const resourceId = () => this.#resourceId;
    return {
      getId: () => this.#threadId,
      isSet: () => this.#threadId !== null,
      requireId: () => {
        if (!this.#threadId) throw new Error('No active thread');
        return this.#threadId;
      },
      ensureId: async () => {
        if (!this.#threadId) await this.thread.create();
        return this.#threadId!;
      },
      list: async () => (await remote().listThreads()).map(t => toThread(t, resourceId())),
      getById: async ({ threadId }: { threadId: string }) =>
        (await this.thread.list()).find(t => t.id === threadId) ?? null,
      create: async ({ title }: { title?: string } = {}) => {
        const created = await remote().createThread(title);
        const thread = toThread(created as any, resourceId());
        this.#threadId = thread.id;
        return thread;
      },
      switch: async ({ threadId }: { threadId: string }) => {
        await remote().switchThread(threadId);
        this.#threadId = threadId;
      },
      clone: async ({ sourceThreadId, title }: { sourceThreadId?: string; title?: string } = {}) => {
        const created = await remote().cloneThread({ sourceThreadId, title });
        const thread = toThread(created as any, resourceId());
        this.#threadId = thread.id;
        return thread;
      },
      rename: async ({ title }: { title: string }) => {
        if (this.#threadId) await remote().renameThread(this.#threadId, title);
      },
      // Thread branching exists only in local sessions; a Factory session has no branch endpoints.
      // Every branch surface reports the missing capability rather than an empty
      // history, which would read as "this thread has no branches".
      branch: async (): Promise<never> => {
        throw new Error(FACTORY_BRANCHING_UNAVAILABLE);
      },
      getParent: async (): Promise<never> => {
        throw new Error(FACTORY_BRANCHING_UNAVAILABLE);
      },
      getBranchInfo: async (): Promise<never> => {
        throw new Error(FACTORY_BRANCHING_UNAVAILABLE);
      },
      listBranches: async (): Promise<never> => {
        throw new Error(FACTORY_BRANCHING_UNAVAILABLE);
      },
      delete: async ({ threadId }: { threadId: string }) => {
        await remote().deleteThread(threadId);
        if (this.#threadId === threadId) this.#threadId = null;
      },
      listMessages: ({ threadId, limit }: { threadId: string; limit?: number }) =>
        listThreadMessages(remote(), threadId, limit),
      listActiveMessages: async ({ limit }: { limit?: number } = {}) =>
        this.#threadId ? listThreadMessages(remote(), this.#threadId, limit) : [],
      firstUserMessage: async () => null,
      firstUserMessages: async () => new Map(),
      // Thread settings live in the Factory; local overrides are not persisted.
      getSetting: async () => undefined,
      getSettingOn: async () => undefined,
      setSetting: async () => {},
      setSettingOn: async () => {},
      deleteSetting: async () => {},
      cleanupSubscription: () => {},
      detachFromCurrent: () => {},
      clear: () => {
        this.#threadId = null;
      },
      clearAndReleaseLock: async () => {},
      cloneToCurrentResource: async ({ sourceThreadId }: { sourceThreadId: string }) =>
        this.thread.clone({ sourceThreadId }),
      loadMetadata: async () => {},
    };
  })();

  readonly mode = {
    get: () => this.#modeId,
    hasSelection: () => Boolean(this.#modeId),
    resolve: () => this.#modes.find(mode => mode.id === this.#modeId) ?? { id: this.#modeId, name: this.#modeId },
    set: ({ modeId }: { modeId: string }) => {
      this.#modeId = modeId;
    },
    switch: async ({ modeId }: { modeId: string }) => {
      await this.#remote.switchMode(modeId);
      this.#modeId = modeId;
    },
  };

  readonly model = {
    get: () => this.#modelId,
    hasSelection: () => Boolean(this.#modelId),
    displayName: () => this.#modelId,
    set: ({ modelId }: { modelId: string }) => {
      this.#modelId = modelId;
    },
    switch: async (modelId: string, options: { thinkingLevel?: any } = {}) => {
      await this.#remote.switchModel(modelId, options);
      this.#modelId = modelId;
    },
    syncFromPersisted: async () => {},
  };

  readonly state = {
    get: () => this.#state,
    set: async (updates: Record<string, unknown>) => {
      this.#state = { ...this.#state, ...updates };
      await this.#remote.setState(updates);
    },
    setIf: async (updates: Record<string, unknown>, shouldApply: () => boolean) => {
      if (!shouldApply()) return false;
      await this.state.set(updates);
      return true;
    },
    update: async <TResult>(updater: AgentControllerRequestStateUpdater<any, TResult>): Promise<TResult> => {
      const { updates, result } = await updater(this.#state);
      if (updates) await this.state.set(updates);
      return result;
    },
  };

  readonly displayState = {
    get: () => this.#displayState,
    clearModifiedFiles: () => {
      this.#displayState = { ...this.#displayState, modifiedFiles: new Map() };
    },
    restoreTasks: () => {},
    clearPendingSuspensions: () => {},
    deletePendingSuspension: () => {},
    clearPendingApprovals: () => {},
    resetThread: () => {},
    apply: () => {},
  };

  readonly run = {
    isRunning: () => this.#running,
    getRunId: () => null,
    getTraceId: () => null,
  };

  readonly stream = { isActive: () => this.#running, isOpen: () => this.#running };

  readonly suspensions = {
    hasPending: () => this.#displayState.pendingSuspensions.size > 0,
    get: ({ toolCallId }: { toolCallId: string }) => this.#displayState.pendingSuspensions.get(toolCallId),
    has: ({ toolCallId }: { toolCallId: string }) => this.#displayState.pendingSuspensions.has(toolCallId),
    delete: () => {},
  };

  readonly permissions = {
    getRules: () => this.#permissionRules,
    setForCategory: async ({ category, policy }: { category: any; policy: any }) => {
      await this.#remote.setPermissionForCategory(category, policy);
      await this.#refreshPermissions();
    },
    setForTool: async ({ toolName, policy }: { toolName: string; policy: any }) => {
      await this.#remote.setPermissionForTool(toolName, policy);
      await this.#refreshPermissions();
    },
  };

  getCurrentRunId(): string | null {
    return null;
  }

  getTags(): Record<string, string> {
    return {};
  }

  getTokenUsage() {
    return this.#displayState.tokenUsage;
  }

  getGrants() {
    return this.#grants;
  }

  async revokeCategoryGrant(category: ToolCategory): Promise<boolean> {
    const { revoked } = await this.#remote.revokeCategoryGrant(category);
    // The revoke already happened; a failed re-read only leaves the mirror stale.
    await this.#refreshPermissions().catch(() => {});
    return revoked;
  }

  async sendMessage({ content, files }: { content: string; files?: Files }) {
    await this.#remote.sendMessage({ content, files });
  }

  async queueMessage({ content }: { content: string }) {
    await this.#remote.followUp(content);
  }

  sendSignal(input: Parameters<Session['sendSignal']>[0]) {
    const content: unknown = 'content' in input ? input.content : undefined;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map(part => (typeof part === 'string' ? part : ((part as { text?: string })?.text ?? ''))).join('')
          : JSON.stringify(content);
    const files = 'files' in input ? (input.files as Files | undefined) : undefined;
    const message = files?.length ? { content: text, files } : text;
    const id = randomUUID();
    this.#pendingUserIds.push(id);
    const sent = this.#running ? this.#remote.followUp(message) : this.#remote.sendMessage(message);
    sent.catch(() => {
      this.#pendingUserIds = this.#pendingUserIds.filter(pending => pending !== id);
    });
    const accepted = sent.then(() => ({ accepted: true as const }));
    accepted.catch(() => {});
    return { id, type: 'user' as const, accepted, persisted: sent };
  }

  async steer({ content }: { content: string }) {
    await this.#remote.steer(content);
  }

  async followUp({ content }: { content: string }) {
    await this.#remote.followUp(content);
  }

  respondToToolApproval({
    decision,
    toolCallId,
  }: {
    decision: 'approve' | 'decline' | 'always_allow_category';
    toolCallId: string;
  }) {
    void (async () => {
      const ack = await this.#remote.approveTool(toolCallId, decision !== 'decline', {
        alwaysAllowCategory: decision === 'always_allow_category',
      });
      if (ack && 'accepted' in ack && ack.accepted === false) {
        this.#emitError(`Tool approval was not applied: ${(ack as { reason?: string }).reason ?? 'rejected'}`);
      } else if (decision === 'always_allow_category') {
        this.#refreshPermissionsSoon();
      }
    })().catch(error =>
      this.#emitError(`Tool approval failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    return { accepted: true as const };
  }

  async respondToToolSuspension({ resumeData, toolCallId }: { resumeData: unknown; toolCallId?: string }) {
    const id = toolCallId ?? this.#displayState.pendingSuspensions.keys().next().value;
    if (!id) throw new Error('No pending tool suspension to respond to');
    const ack = await this.#remote.respondToToolSuspension(
      id,
      resumeData as Parameters<RemoteHandle['respondToToolSuspension']>[1],
    );
    // The server refuses an answer when it has no such suspension or another
    // response already claimed it (`not_pending`); either way nothing resumed.
    if (ack?.ok === false) return { accepted: false as const, reason: 'no_pending_suspension' as const };
    // The server takes the answer and resumes in the background; a resume that
    // fails there arrives as an `error` event on the subscription.
    return { accepted: true as const };
  }

  claimToolResponse(): boolean {
    return true;
  }

  releaseToolResponse(): void {}

  /**
   * Resolves once the Factory's abort request settles. The Factory waits for a
   * bounded abort settlement, not for the run's stream to go idle. Never
   * rejects; a failed request is reported as an error event.
   */
  abort(): Promise<void> {
    return this.#remote
      .abort()
      .catch(error => this.#emitError(`Abort failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  abortRun(): void {
    void this.abort();
  }
}
