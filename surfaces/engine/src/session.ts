import type { Agent } from '@mastra/core/agent';

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string }
  | {
      kind: 'tool';
      id: string;
      toolName: string;
      args: unknown;
      status: 'running' | 'awaiting-approval' | 'done' | 'error' | 'declined';
      result?: unknown;
    }
  | { kind: 'error'; id: string; text: string };

export interface PendingApproval {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
}

export interface ChatState {
  items: ChatItem[];
  /** Run active on the thread, from any client. */
  runId: string | null;
  pendingApproval: PendingApproval | null;
}

/** The thread methods the session uses. Both `Agent` and `PlatformAgent` provide them. */
export type ThreadAgent = Pick<
  Agent,
  'subscribeToThread' | 'sendMessage' | 'queueMessage' | 'abortThreadStream' | 'approveToolCall' | 'declineToolCall'
>;

export interface AgentChatSessionOptions {
  /** A local `Agent` or a `PlatformAgent`; only its thread methods are used. */
  agent: ThreadAgent;
  resourceId: string;
  threadId: string;
  /** Number of stored messages to load on attach. Defaults to 40. */
  historySize?: number;
}

type Listener = (state: ChatState) => void;

/**
 * Chat state for one agent thread, driven only by the Agent thread API. Every client subscribed to the
 * thread sees the same items, so messages sent elsewhere appear here too.
 */
export class AgentChatSession {
  readonly agent: ThreadAgent;
  readonly resourceId: string;
  readonly threadId: string;
  #historySize: number;
  #state: ChatState = { items: [], runId: null, pendingApproval: null };
  #listeners = new Set<Listener>();
  #unsubscribe?: () => void;
  #ready?: Promise<void>;
  #seenUserMessages = new Set<string>();
  /** Messages shown before the thread echoes them back, oldest first. */
  #optimistic: { id: string; text: string }[] = [];

  constructor(options: AgentChatSessionOptions) {
    this.agent = options.agent;
    this.resourceId = options.resourceId;
    this.threadId = options.threadId;
    this.#historySize = options.historySize ?? 40;
  }

  get state(): ChatState {
    return this.#state;
  }

  onChange(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Subscribes to the thread. Resolves once stored history has loaded. */
  start(): Promise<void> {
    this.#ready ??= this.#start();
    return this.#ready;
  }

  async #start() {
    const subscription = await this.agent.subscribeToThread({
      resourceId: this.resourceId,
      threadId: this.threadId,
      withInitialHistory: { perPage: this.#historySize },
      withRunStatus: true,
    });
    this.#unsubscribe = subscription.unsubscribe;
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done) this.#apply(first.value as Chunk);
    void (async () => {
      try {
        for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
          this.#apply(next.value as Chunk);
        }
      } catch (error) {
        this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(error) });
      }
    })();
  }

  /** Sends a message. While a run is active it is queued to run next. */
  async send(text: string): Promise<void> {
    const local = { id: `local:${crypto.randomUUID()}`, text };
    this.#optimistic.push(local);
    this.#push({ kind: 'user', id: local.id, text });
    const target = { resourceId: this.resourceId, threadId: this.threadId };
    const result = this.#state.runId ? this.agent.queueMessage(text, target) : this.agent.sendMessage(text, target);
    try {
      const accepted = await result.accepted;
      // A local wake hands us the run's output; drain it so the run isn't held back by backpressure.
      if (accepted.action === 'wake') void accepted.output.consumeStream().catch(() => {});
    } catch (error) {
      this.#dropOptimistic(local.id);
      this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(error) });
    }
  }

  #dropOptimistic(id: string) {
    this.#optimistic = this.#optimistic.filter(o => o.id !== id);
    this.#set({ items: this.#state.items.filter(item => item.id !== id) });
  }

  abort(): boolean {
    return this.agent.abortThreadStream({ resourceId: this.resourceId, threadId: this.threadId });
  }

  async respondToApproval(approved: boolean): Promise<void> {
    const pending = this.#state.pendingApproval;
    if (!pending) return;
    this.#set({ pendingApproval: null });
    const options = {
      runId: pending.runId,
      toolCallId: pending.toolCallId,
      memory: { thread: this.threadId, resource: this.resourceId },
    };
    try {
      const output = approved ? await this.agent.approveToolCall(options) : await this.agent.declineToolCall(options);
      void output.consumeStream().catch(() => {});
    } catch (error) {
      this.#set({ pendingApproval: pending });
      this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(error) });
    }
  }

  close(): void {
    this.#unsubscribe?.();
    this.#listeners.clear();
  }

  #apply(chunk: Chunk) {
    switch (chunk.type) {
      case 'thread-history': {
        const items = chunk.payload.messages.flatMap(historyItems);
        for (const item of items) if (item.kind === 'user') this.#seenUserMessages.add(item.id);
        this.#set({ items, runId: chunk.payload.activeRunId ?? null });
        return;
      }
      case 'data-user-message': {
        const data = chunk.data as { id: string; contents: unknown };
        if (this.#seenUserMessages.has(data.id)) return;
        this.#seenUserMessages.add(data.id);
        const text = contentsText(data.contents);
        const local = this.#optimistic.find(o => o.text === text);
        if (local) {
          this.#optimistic = this.#optimistic.filter(o => o !== local);
          this.#set({ items: this.#state.items.map(item => (item.id === local.id ? { ...item, id: data.id } : item)) });
        } else {
          this.#push({ kind: 'user', id: data.id, text });
        }
        this.#set({ runId: chunk.runId || this.#state.runId });
        return;
      }
      case 'start':
        if (chunk.runId) this.#set({ runId: chunk.runId });
        return;
      case 'text-delta': {
        const id = `${chunk.runId}:${chunk.payload.id}`;
        const last = this.#state.items.at(-1);
        if (last?.kind === 'assistant' && last.id === id) {
          this.#replaceLast({ ...last, text: last.text + chunk.payload.text });
        } else {
          this.#push({ kind: 'assistant', id, text: chunk.payload.text });
        }
        return;
      }
      case 'tool-call':
        this.#upsertTool(chunk.payload.toolCallId, {
          kind: 'tool',
          id: chunk.payload.toolCallId,
          toolName: chunk.payload.toolName,
          args: chunk.payload.args,
          status: 'running',
        });
        return;
      case 'tool-call-approval':
        this.#updateTool(chunk.payload.toolCallId, { status: 'awaiting-approval' });
        this.#set({
          pendingApproval: {
            runId: chunk.runId,
            toolCallId: chunk.payload.toolCallId,
            toolName: chunk.payload.toolName,
            args: chunk.payload.args,
          },
        });
        return;
      case 'tool-call-resumed':
        this.#updateTool(chunk.payload.toolCallId, { status: 'running' });
        if (this.#state.pendingApproval?.toolCallId === chunk.payload.toolCallId) this.#set({ pendingApproval: null });
        return;
      case 'tool-result':
        this.#updateTool(chunk.payload.toolCallId, {
          status: chunk.payload.isError ? 'error' : 'done',
          result: chunk.payload.result,
        });
        return;
      case 'tool-error':
        this.#updateTool(chunk.payload.toolCallId, { status: 'error', result: chunk.payload.error });
        return;
      case 'tool-output-denied':
        this.#updateTool(chunk.payload.toolCallId, { status: 'declined' });
        return;
      case 'error':
        this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(chunk.payload.error) });
        return;
      case 'thread-run-status':
        if (chunk.payload.status !== 'suspended') this.#set({ runId: null, pendingApproval: null });
        else this.#set({ runId: null });
    }
  }

  #upsertTool(id: string, item: Extract<ChatItem, { kind: 'tool' }>) {
    const index = this.#state.items.findIndex(i => i.kind === 'tool' && i.id === id);
    if (index === -1) return this.#push(item);
    const items = [...this.#state.items];
    items[index] = item;
    this.#set({ items });
  }

  #updateTool(id: string, patch: Partial<Extract<ChatItem, { kind: 'tool' }>>) {
    if (patch.status !== 'running' && this.#state.pendingApproval?.toolCallId === id)
      this.#set({ pendingApproval: null });
    const index = this.#state.items.findIndex(i => i.kind === 'tool' && i.id === id);
    if (index === -1) return;
    const items = [...this.#state.items];
    items[index] = { ...(items[index] as Extract<ChatItem, { kind: 'tool' }>), ...patch };
    this.#set({ items });
  }

  #push(item: ChatItem) {
    this.#set({ items: [...this.#state.items, item] });
  }

  #replaceLast(item: ChatItem) {
    this.#set({ items: [...this.#state.items.slice(0, -1), item] });
  }

  #set(patch: Partial<ChatState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener(this.#state);
  }
}

// Loose view of the thread stream: the session reads a handful of chunk types and ignores the rest.
type Chunk = { type: string; runId: string; payload?: any; data?: unknown } & Record<string, any>;

interface StoredMessage {
  id: string;
  role: string;
  type?: string;
  content: { parts?: StoredPart[] };
}

type StoredPart =
  | { type: 'text'; text: string }
  | {
      type: 'tool-invocation';
      toolInvocation: {
        state: string;
        toolCallId: string;
        toolName: string;
        args: unknown;
        result?: unknown;
        approval?: { approved?: boolean };
      };
    }
  | { type: string };

function historyItems(message: StoredMessage): ChatItem[] {
  const parts = message.content.parts ?? [];
  if (message.role === 'user' || (message.role === 'signal' && message.type === 'user')) {
    const text = parts.flatMap(p => (p.type === 'text' ? [(p as { text: string }).text] : [])).join('');
    return [{ kind: 'user', id: message.id, text }];
  }
  if (message.role !== 'assistant') return [];
  const items: ChatItem[] = [];
  parts.forEach((part, index) => {
    if (part.type === 'text') {
      items.push({ kind: 'assistant', id: `${message.id}:${index}`, text: (part as { text: string }).text });
    } else if (part.type === 'tool-invocation') {
      const call = (part as Extract<StoredPart, { type: 'tool-invocation' }>).toolInvocation;
      items.push({
        kind: 'tool',
        id: call.toolCallId,
        toolName: call.toolName,
        args: call.args,
        status: call.state === 'result' ? 'done' : call.approval?.approved === false ? 'declined' : 'awaiting-approval',
        result: call.result,
      });
    }
  });
  return items;
}

function contentsText(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents.map(part => (part && typeof part === 'object' && 'text' in part ? String(part.text) : '')).join('');
  }
  return '';
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}
