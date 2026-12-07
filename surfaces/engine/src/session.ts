import type { Agent } from '@mastra/core/agent';

import { listAgentThreads } from './threads';
import type { ThreadListingAgent } from './threads';

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string }
  | { kind: 'reasoning'; id: string; text: string }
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

/** A tool paused for the user, e.g. `ask_user` with `{ question, options }` or `submit_plan` with `{ path }`. */
export interface PendingSuspension {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  payload: unknown;
}

export interface TaskItem {
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm: string;
}

export interface ChatState {
  items: ChatItem[];
  /** Run active on the thread, from any client. */
  runId: string | null;
  pendingApproval: PendingApproval | null;
  /** A suspended tool waiting for the user's answer; send it with `resume()`. */
  pendingSuspension: PendingSuspension | null;
  /** Tokens seen this session: `context` is the latest step's prompt size, `output` sums generated tokens. */
  usage: { context: number; output: number; input: number; reasoning: number; cached: number; steps: number };
  /** The thread's stored title, once it has a meaningful one. */
  title: string | null;
  /** When the active run started, as seen by this client. */
  runStartedAt: number | null;
  /** When the current run last produced output, for stall warnings. */
  lastChunkAt: number | null;
  /** When the current run's text started streaming and how many characters have arrived, for tokens/sec. */
  streaming: { startedAt: number; chars: number } | null;
  /** How the last run on the thread ended. */
  lastRun: { durationMs: number; outcome: 'success' | 'failed' | 'aborted' } | null;
  /** Messages this client queued behind the active run. */
  queued: number;
  /** Observational Memory fill, refreshed after each run. `null` when unknown or OM is off. */
  memory: MemoryUsage | null;
  /** The thread's goal while it is active. */
  goal: { objective: string; startedAt: number; activeDurationMs?: number } | null;
  /** The agent's task list, from its latest `task_*` tool result. */
  tasks: TaskItem[];
}

/** The thread methods the session uses. Both `Agent` and `PlatformAgent` provide them. */
export interface ChatRunSettings {
  temperature?: number;
  maxSteps?: number;
  /** Pause every tool call until the user approves or declines it. */
  requireToolApproval?: boolean;
  /** Reasoning effort; unset keeps the agent's default. */
  thinking?: ThinkingLevel;
}

export type ThinkingLevel = 'low' | 'medium' | 'high';

const THINKING_BUDGET: Record<ThinkingLevel, number> = { low: 2048, medium: 8192, high: 24576 };

/** Reasoning options for each provider; a provider ignores the others' keys, so this works for any model. */
export function thinkingProviderOptions(level: ThinkingLevel) {
  const budget = THINKING_BUDGET[level];
  return {
    openai: { reasoningEffort: level, reasoningSummary: 'auto' as const },
    anthropic: { thinking: { type: 'enabled' as const, budgetTokens: budget } },
    google: { thinkingConfig: { thinkingBudget: budget, includeThoughts: true } },
  };
}

export interface ChatAttachment {
  filename: string;
  mediaType: string;
  /** Base64 contents. */
  data: string;
}

export type ThreadAgent = Pick<
  Agent,
  | 'subscribeToThread'
  | 'sendMessage'
  | 'queueMessage'
  | 'abortThreadStream'
  | 'approveToolCall'
  | 'declineToolCall'
  | 'sendToolApproval'
  | 'getObjective'
  | 'setObjective'
  | 'clearObjective'
  | 'getMemory'
> &
  Partial<Pick<Agent, 'listSuspendedRuns'>> & {
    /** Observational Memory fill for a thread, when the agent can report it (e.g. `PlatformAgent`). */
    memoryUsage?: (ids: { threadId: string; resourceId: string }) => Promise<MemoryUsage | undefined>;
  };

/** Observational Memory fill: unobserved message tokens and observation tokens, each against its threshold. */
export interface MemoryUsage {
  messageTokens: number;
  messageThreshold: number;
  observationTokens: number;
  observationThreshold: number;
}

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
  #state: ChatState = {
    items: [],
    runId: null,
    pendingApproval: null,
    pendingSuspension: null,
    tasks: [],
    usage: { context: 0, output: 0, input: 0, reasoning: 0, cached: 0, steps: 0 },
    title: null,
    runStartedAt: null,
    lastChunkAt: null,
    streaming: null,
    lastRun: null,
    queued: 0,
    goal: null,
    memory: null,
  };
  #listeners = new Set<Listener>();
  #unsubscribe?: () => void;
  #ready?: Promise<void>;
  #seenUserMessages = new Set<string>();
  /** Messages shown before the thread echoes them back, oldest first. */
  #optimistic: { id: string; text: string }[] = [];

  #closed = false;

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

  get #ids() {
    return { threadId: this.threadId, resourceId: this.resourceId };
  }

  /** The thread's goal: an objective the agent keeps working toward across turns. */
  async getGoal() {
    const goal = await this.agent.getObjective(this.#ids);
    this.#set({
      goal:
        goal?.status === 'active'
          ? { objective: goal.objective, startedAt: goal.startedAt, activeDurationMs: goal.activeDurationMs }
          : null,
    });
    return goal;
  }

  async setGoal(objective: string) {
    const goal = await this.agent.setObjective(objective, this.#ids);
    this.#set({ goal: { objective, startedAt: goal?.startedAt ?? Date.now() } });
    return goal;
  }

  async clearGoal() {
    const result = await this.agent.clearObjective(this.#ids);
    this.#set({ goal: null });
    return result;
  }

  /** Reloads the thread's title, goal, and memory fill, which the server can change after a run. */
  async refreshMeta(): Promise<void> {
    await Promise.all([
      (async () => {
        const threads = await listAgentThreads(this.agent, this.resourceId);
        const title = threads.find(t => t.id === this.threadId)?.title?.trim();
        this.#set({ title: title && !isGenericTitle(title) ? title : null });
      })(),
      this.getGoal(),
      (async () => {
        // The server saves the run's message tokens shortly after the run ends, so poll until the fill moves.
        const before = this.#state.memory;
        for (const delay of [0, 1000, 2000, 4000, 8000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          if (this.#closed) return;
          const memory = (await this.agent.memoryUsage?.(this.#ids)) ?? null;
          this.#set({ memory });
          if (
            memory?.messageTokens !== before?.messageTokens ||
            memory?.observationTokens !== before?.observationTokens
          )
            return;
        }
      })(),
    ]).catch(() => {});
  }

  /** Picks up a tool still waiting for the user (e.g. after reopening the thread, or if the live event was missed). */
  async #restoreSuspension(): Promise<void> {
    if (this.#state.pendingSuspension || !this.agent.listSuspendedRuns) return;
    try {
      const { runs } = await this.agent.listSuspendedRuns(this.#ids);
      for (const run of runs) {
        const call = run.toolCalls?.find(c => !c.requiresApproval && c.toolCallId);
        if (!call?.toolCallId) continue;
        this.#updateTool(call.toolCallId, { status: 'awaiting-approval' });
        this.#set({
          pendingSuspension: {
            runId: run.runId,
            toolCallId: call.toolCallId,
            toolName: call.toolName ?? 'tool',
            args: call.args,
            payload: call.suspendPayload,
          },
        });
        return;
      }
    } catch {}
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
    void this.refreshMeta();
    void this.#restoreSuspension();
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

  /** Settings applied to runs this session starts. */
  runSettings: ChatRunSettings = {};

  /**
   * Sends a message, with any files attached. While a run is active the message steers that run,
   * unless `followUp` is set, in which case it is queued to run after it.
   */
  async send(text: string, attachments: ChatAttachment[] = [], options: { followUp?: boolean } = {}): Promise<void> {
    const local = { id: `local:${crypto.randomUUID()}`, text };
    this.#optimistic.push(local);
    const shown = attachments.length ? `${text}\n\n${attachments.map(a => `📎 ${a.filename}`).join('\n')}` : text;
    this.#push({ kind: 'user', id: local.id, text: shown });
    const { temperature, maxSteps, requireToolApproval, thinking } = this.runSettings;
    const streamOptions = {
      ...(thinking && { providerOptions: thinkingProviderOptions(thinking) }),
      ...(maxSteps !== undefined && { maxSteps }),
      ...(requireToolApproval && { requireToolApproval }),
      ...(temperature !== undefined && { modelSettings: { temperature } }),
    };
    const target = {
      resourceId: this.resourceId,
      threadId: this.threadId,
      ...(Object.keys(streamOptions).length && { ifIdle: { streamOptions } }),
    };
    const message = attachments.length
      ? [
          { type: 'text' as const, text },
          // Most models refuse text files as file parts, so their contents go inline.
          ...attachments.map(a =>
            a.mediaType.startsWith('text/') || a.mediaType === 'application/json'
              ? {
                  type: 'text' as const,
                  text: `<file name="${a.filename}">\n${Buffer.from(a.data, 'base64').toString('utf8')}\n</file>`,
                }
              : { type: 'file' as const, data: a.data, mediaType: a.mediaType, filename: a.filename },
          ),
        ]
      : text;
    const running = Boolean(this.#state.runId);
    const queued = running && Boolean(options.followUp);
    if (queued) this.#set({ queued: this.#state.queued + 1 });
    else if (!running) this.#set({ runStartedAt: Date.now(), lastChunkAt: Date.now(), streaming: null });
    const result = queued ? this.agent.queueMessage(message, target) : this.agent.sendMessage(message, target);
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
      if (!approved) this.#updateTool(pending.toolCallId, { status: 'declined' });
      // The thread subscription relays a resumed run's chunks except a further approval request,
      // which only arrives on the resume stream.
      void (async () => {
        for await (const chunk of output.fullStream)
          if (chunk.type === 'tool-call-approval') this.#apply(chunk as Chunk);
      })().catch(() => {});
    } catch (error) {
      this.#set({ pendingApproval: pending });
      this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(error) });
    }
  }

  /** Answers the pending suspended tool, e.g. `resume('yes')` for `ask_user`; the run continues on the thread. */
  async resume(resumeData: unknown): Promise<void> {
    const pending = this.#state.pendingSuspension;
    if (!pending) return;
    this.#set({ pendingSuspension: null });
    try {
      await this.agent.sendToolApproval({
        threadId: this.threadId,
        resourceId: this.resourceId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
        approved: true,
        resumeData,
      });
    } catch (error) {
      this.#set({ pendingSuspension: pending });
      this.#push({ kind: 'error', id: crypto.randomUUID(), text: errorText(error) });
    }
  }

  close(): void {
    this.#closed = true;
    this.#unsubscribe?.();
    this.#listeners.clear();
  }

  #apply(chunk: Chunk) {
    if (this.#state.runId && chunk.type !== 'thread-run-status')
      this.#state = { ...this.#state, lastChunkAt: Date.now() };
    switch (chunk.type) {
      case 'thread-history': {
        const items = chunk.payload.messages.flatMap(historyItems);
        for (const item of items) if (item.kind === 'user') this.#seenUserMessages.add(item.id);
        const runId = chunk.payload.activeRunId ?? null;
        this.#set({ items, runId, runStartedAt: runId ? Date.now() : null, tasks: latestTasks(items) ?? [] });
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
      case 'step-finish': {
        const usage = chunk.payload.output.usage;
        const prev = this.#state.usage;
        this.#set({
          streaming: null,
          usage: {
            context: usage.inputTokens ?? prev.context,
            output: prev.output + (usage.outputTokens ?? 0),
            input: prev.input + (usage.inputTokens ?? 0),
            reasoning: prev.reasoning + (usage.reasoningTokens ?? 0),
            cached: prev.cached + (usage.cachedInputTokens ?? 0),
            steps: prev.steps + 1,
          },
        });
        return;
      }
      case 'start':
        if (chunk.runId) this.#set({ runId: chunk.runId, runStartedAt: this.#state.runStartedAt ?? Date.now() });
        return;
      case 'text-delta': {
        const now = Date.now();
        const streaming = this.#state.streaming ?? { startedAt: now, chars: 0 };
        this.#state = {
          ...this.#state,
          lastChunkAt: now,
          streaming: { ...streaming, chars: streaming.chars + chunk.payload.text.length },
        };
        const id = `${chunk.runId}:${chunk.payload.id}`;
        const last = this.#state.items.at(-1);
        if (last?.kind === 'assistant' && last.id === id) {
          this.#replaceLast({ ...last, text: last.text + chunk.payload.text });
        } else {
          this.#push({ kind: 'assistant', id, text: chunk.payload.text });
        }
        return;
      }
      case 'reasoning-delta': {
        const id = `${chunk.runId}:reasoning:${chunk.payload.id}`;
        const last = this.#state.items.at(-1);
        if (last?.kind === 'reasoning' && last.id === id) {
          this.#replaceLast({ ...last, text: last.text + chunk.payload.text });
        } else {
          this.#push({ kind: 'reasoning', id, text: chunk.payload.text });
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
      case 'tool-call-suspended':
        this.#updateTool(chunk.payload.toolCallId, { status: 'awaiting-approval' });
        this.#set({
          pendingSuspension: {
            runId: chunk.runId,
            toolCallId: chunk.payload.toolCallId,
            toolName: chunk.payload.toolName,
            args: chunk.payload.args,
            payload: chunk.payload.suspendPayload,
          },
        });
        return;
      case 'tool-call-resumed':
        this.#updateTool(chunk.payload.toolCallId, { status: 'running' });
        if (this.#state.pendingSuspension?.toolCallId === chunk.payload.toolCallId)
          this.#set({ pendingSuspension: null });
        if (this.#state.pendingApproval?.toolCallId === chunk.payload.toolCallId) this.#set({ pendingApproval: null });
        return;
      case 'tool-result':
        // A declined call still gets a tool-result telling the model it wasn't approved.
        if (
          this.#state.items.some(i => i.kind === 'tool' && i.id === chunk.payload.toolCallId && i.status === 'declined')
        )
          return;
        this.#updateTool(chunk.payload.toolCallId, {
          status: chunk.payload.isError ? 'error' : 'done',
          result: chunk.payload.result,
        });
        {
          const tasks = taskList(chunk.payload.toolName, chunk.payload.result);
          if (tasks) this.#set({ tasks });
        }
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
      case 'thread-run-status': {
        const { status } = chunk.payload;
        const started = this.#state.runStartedAt;
        const outcome = status === 'success' ? 'success' : status === 'failed' ? 'failed' : 'aborted';
        this.#set({
          runId: null,
          runStartedAt: null,
          lastChunkAt: null,
          streaming: null,
          ...(status !== 'suspended' && { pendingApproval: null, pendingSuspension: null }),
          ...(started && status !== 'suspended' && { lastRun: { durationMs: Date.now() - started, outcome } }),
          // The next queued message runs once this run ends.
          ...(status !== 'suspended' && { queued: Math.max(0, this.#state.queued - 1) }),
        });
        // The server titles threads and judges goals after runs.
        if (status !== 'suspended') void this.refreshMeta();
        else void this.#restoreSuspension();
      }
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

const INLINED_FILE = /^<file name="([^"]*)">\n[\s\S]*\n<\/file>$/;

function historyItems(message: StoredMessage): ChatItem[] {
  const parts = message.content.parts ?? [];
  if (message.role === 'user' || (message.role === 'signal' && message.type === 'user')) {
    const texts = parts.flatMap(p => (p.type === 'text' ? [(p as { text: string }).text] : []));
    // Inlined text attachments show as their file name, as they did when sent.
    const files = texts.flatMap(t => INLINED_FILE.exec(t)?.slice(1) ?? []);
    const prose = texts.filter(t => !INLINED_FILE.test(t)).join('');
    const text = files.length ? `${prose}\n\n${files.map(f => `📎 ${f}`).join('\n')}` : prose;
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

/** The task list a `task_*` tool returned, if `toolName` is one. */
function taskList(toolName: string, result: unknown): TaskItem[] | undefined {
  if (!toolName.startsWith('task_') || !result || typeof result !== 'object') return undefined;
  const tasks = (result as { tasks?: unknown }).tasks;
  return Array.isArray(tasks) ? (tasks as TaskItem[]) : undefined;
}

function latestTasks(items: ChatItem[]): TaskItem[] | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind !== 'tool' || item.status !== 'done') continue;
    const tasks = taskList(item.toolName, item.result);
    if (tasks) return tasks;
  }
  return undefined;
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

/** Placeholder titles that say nothing about the thread. */
function isGenericTitle(title: string): boolean {
  const lower = title.toLowerCase();
  return lower === 'new thread' || lower === 'new conversation' || lower.startsWith('untitled');
}
