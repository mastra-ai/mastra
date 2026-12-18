import type { Agent } from '../agent';
import type { Classifier } from '../classifier';
import { getOrCreateSpan, SpanType } from '../observability';
import { deliver, persist } from './delivery';
import { ConversationEvents } from './events';
import { retryPrompt, turnPrompt } from './prompts';
import { maxTurns, routers } from './routing';
import type { RouteInput, Router, StopCondition } from './routing';
import { checkReply } from './should-reply';
import type { ReplyCheck } from './should-reply';
import { stores } from './storage';
import type { Stores, Location } from './storage';
import { TaskBoard } from './tasks';
import type { ConversationTask, TaskChange } from './tasks';
import { actions } from './tools';
import type {
  Action,
  Agents,
  Config,
  ConversationMessage,
  Link,
  Participant,
  Participants,
  Participation,
  State,
  Turn,
} from './types';
type PostOptions = { sender: string; content: string; stopWhen?: StopCondition | StopCondition[] } & Turn;
type Posted = { message: ConversationMessage; done: Promise<ConversationMessage[]>; cancel: () => void };
type Run = Turn & {
  messages: ConversationMessage[];
  turns: number;
  stopWhen: StopCondition[];
  /** Tasks whose threads are running; re-worked on resume. */
  working: Set<string>;
  /** Set when an agent asked the humans a question; the run stays stored until a human replies. */
  waiting?: { handle: string; messageId: string };
  checkpoint?: () => Promise<void>;
  /** Task work that outlives the post that started it; it keeps no checkpoint. */
  background?: boolean;
  /** A completed task whose creator takes the next turn to tell the conversation. */
  report?: ConversationTask;
};
/** Stored in the conversation thread's `run` ThreadState slot while agents are still taking turns. */
export type InterruptedRun = {
  postId: string;
  latestId: string;
  queue: string[];
  turns: number;
  spoke: string[];
  working: string[];
  waiting?: { handle: string; messageId: string };
};
const RUN_STATE_TYPE = 'run';
/** The latest background post per task thread: a thread takes one post at a time, in order. */
const queues = new Map<string, Promise<void>>();
function participant(
  handle: string,
  entry: Participants[string],
): Required<Omit<Participant, 'shouldReply' | 'reply'>> & Pick<Participant, 'shouldReply' | 'reply'> {
  if (!('agent' in entry)) return { agent: entry, participation: 'mention' };
  const participation = entry.participation ?? (entry.shouldReply ? 'observe' : 'mention');
  if (entry.shouldReply && participation !== 'observe')
    throw new Error(
      `@${handle} sets shouldReply but participation is '${participation}'; shouldReply only applies to observers`,
    );
  return { agent: entry.agent, participation, shouldReply: entry.shouldReply, reply: entry.reply };
}
const list = (stop?: StopCondition | StopCondition[]) => (stop === undefined ? undefined : [stop].flat());
/** Experimental. The host authorizes membership changes and authenticates human senders. Use one writer per room. */
export class Conversation {
  readonly id: string;
  #events = new ConversationEvents();
  subscribe = this.#events.subscribe;
  #agents = new Map<string, Agent>();
  #messages: ConversationMessage[] = [];
  #context: ConversationMessage[] = [];
  #parent?: Link;
  #stores?: Stores;
  #busy = false;
  #writes = Promise.resolve();
  #slots = new Map<string, Promise<void>>();
  #lastTime = 0;
  #policies = new Map<string, Participation>();
  #replyChecks = new Map<string, ReplyCheck>();
  #resolveClassifier?: (id: string) => Classifier;
  #replies = new Map<string, 'text' | 'tool'>();
  #router: Router = routers.mentions();
  #stopWhen: StopCondition[] = [maxTurns(8)];
  #backgroundTasks = false;
  #background = new Set<Promise<void>>();
  #resolved = false;
  #children: Conversation[] = [];
  #owner?: Conversation;
  #rootId?: string;
  #board?: TaskBoard;
  #taskBoard(): TaskBoard {
    if (!this.#board) {
      this.#board =
        (this.#owner ? this.#owner.#taskBoard() : undefined) ??
        new TaskBoard(this.#rootId ?? this.id, this.#stores?.state);
      this.#board.onChange(task => this.#events.emit({ type: 'task.updated', task }));
    }
    return this.#board;
  }
  get threads() {
    return this.#children.slice();
  }
  get resolved() {
    return this.#resolved;
  }
  participation(handle: string) {
    return this.#policies.get(handle) ?? 'mention';
  }

  #groupId?: string;
  get groupId() {
    return this.#groupId;
  }
  #ready?: Promise<void>;
  constructor({
    id = crypto.randomUUID(),
    groupId,
    agents = {},
    participants = {},
    storage,
    resourceId,
    title,
    router,
    stopWhen,
    backgroundTasks,
    resolveClassifier,
  }: { id?: string; title?: string } & Config & (Location | { storage?: undefined; resourceId?: undefined })) {
    this.id = id;
    this.#groupId = groupId;
    if (router) this.#router = router;
    this.#resolveClassifier = resolveClassifier;
    this.#stopWhen = list(stopWhen) ?? this.#stopWhen;
    this.#backgroundTasks = backgroundTasks ?? false;
    for (const [handle, entry] of Object.entries(participants)) {
      const { agent, participation, shouldReply, reply } = participant(handle, entry);
      this.#validate(handle);
      this.#agents.set(handle, agent);
      if (participation !== 'mention') this.#policies.set(handle, participation);
      if (shouldReply) this.#replyChecks.set(handle, shouldReply);
      if (reply) this.#replies.set(handle, reply);
    }
    for (const [handle, agent] of Object.entries(agents)) {
      this.#validate(handle);
      this.#agents.set(handle, agent);
    }
    if (storage) this.#ready = stores({ storage, resourceId }).then(db => this.#persist(db, title));
  }

  static async create(options: Location & Config & { title?: string; id?: string }) {
    const room = new Conversation({
      id: options.id ?? crypto.randomUUID(),
      agents: options.agents,
      participants: options.participants,
      router: options.router,
      stopWhen: options.stopWhen,
      backgroundTasks: options.backgroundTasks,
      resolveClassifier: options.resolveClassifier,
    });
    room.#groupId = options.groupId;
    await room.#persist(await stores(options), options.title);
    return room;
  }

  async #persist(db: Stores, title?: string) {
    const now = new Date();
    await db.memory.saveThread({
      thread: {
        id: this.id,
        resourceId: db.resourceId,
        // SQL stores require a title; side threads and untitled conversations don't have one.
        title: title ?? '',
        createdAt: now,
        updatedAt: now,
        metadata: {
          kind: 'conversation',
          ...(this.#groupId && { groupId: this.#groupId }),
          ...(this.#parent && { parentThreadId: this.#parent.threadId, parentMessageId: this.#parent.messageId }),
        },
      },
    });
    this.#stores = db;
    try {
      await this.#saveMembers(this.#agents);
    } catch (error) {
      await db.memory.deleteThread({ threadId: this.id });
      throw error;
    }
  }

  static async load(options: Location & Config & { id: string }) {
    const db = await stores(options);
    const room = new Conversation({
      id: options.id,
      agents: {},
      router: options.router,
      stopWhen: options.stopWhen,
      backgroundTasks: options.backgroundTasks,
      resolveClassifier: options.resolveClassifier,
    });
    room.#stores = db;
    const seen = new Set<string>();
    let threadId = room.id;
    let anchor: string | undefined;
    while (true) {
      if (seen.has(threadId)) throw new Error('Circular conversation ancestry');
      seen.add(threadId);
      const thread = await db.memory.getThreadById({ threadId });
      if (!thread || thread.resourceId !== db.resourceId || thread.metadata?.kind !== 'conversation')
        throw new Error('Conversation not found');
      if (threadId === room.id && typeof thread.metadata.groupId === 'string') room.#groupId = thread.metadata.groupId;
      const { messages } = await db.memory.listMessages({
        threadId,
        perPage: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
      });
      const transcript = messages.map((message): ConversationMessage => {
        const metadata = message.content.metadata;
        const sender = metadata?.conversationSender;
        if (
          typeof sender !== 'string' ||
          typeof message.content.content !== 'string' ||
          !['assistant', 'user'].includes(message.role)
        )
          throw new Error('Invalid conversation message');
        const source =
          typeof metadata?.sourceThreadId === 'string' && typeof metadata.sourceMessageId === 'string'
            ? Object.freeze({ threadId: metadata.sourceThreadId, messageId: metadata.sourceMessageId })
            : undefined;
        return Object.freeze({
          id: message.id,
          role: message.role === 'assistant' ? 'agent' : 'human',
          sender,
          content: message.content.content,
          ...(source && { source }),
          ...(typeof metadata?.taskId === 'string' && { taskId: metadata.taskId }),
        });
      });
      if (anchor !== undefined) {
        const index = transcript.findIndex(m => m.id === anchor);
        if (index < 0) throw new Error('Parent message not found');
        room.#context.unshift(...transcript.slice(0, index + 1));
      } else {
        room.#messages = transcript;
        room.#lastTime = messages.at(-1)?.createdAt.getTime() ?? 0;
      }
      const { parentThreadId, parentMessageId } = thread.metadata;
      if (parentThreadId === undefined && parentMessageId === undefined) break;
      if (typeof parentThreadId !== 'string' || typeof parentMessageId !== 'string')
        throw new Error('Invalid conversation parent');
      if (threadId === room.id) room.#parent = Object.freeze({ threadId: parentThreadId, messageId: parentMessageId });
      threadId = parentThreadId;
      anchor = parentMessageId;
    }
    room.#rootId = threadId;
    const state = await db.state.getState<State>({ threadId: room.id, type: 'conversation' });
    if (!state) throw new Error('Missing conversation state');
    room.#resolved = state.resolved ?? false;
    for (const [handle, id] of Object.entries(state.handles)) {
      const entry = options.participants?.[handle];
      const configured = entry && participant(handle, entry);
      const agent = configured?.agent ?? options.agents?.[handle] ?? (await options.resolveAgent?.(id));
      const mode = state.policies?.[handle];
      if (mode === 'observe' || mode === 'always') room.#policies.set(handle, mode);
      if (configured?.shouldReply) room.#replyChecks.set(handle, configured.shouldReply);
      if (configured?.reply) room.#replies.set(handle, configured.reply);
      if (!agent || agent.id !== id) throw new Error(`Missing agent for @${handle}`);
      room.#validate(handle);
      room.#agents.set(handle, agent);
    }
    return room;
  }

  get messages() {
    return this.#messages.slice();
  }
  get context() {
    return [...this.#context, ...this.#messages];
  }
  get handles() {
    return [...this.#agents.keys()];
  }
  getAgent(handle: string) {
    return this.#agents.get(handle);
  }
  get parent() {
    return this.#parent;
  }

  #validate(handle: string) {
    if (!/^[a-z][a-z0-9_-]*$/.test(handle) || this.#agents.has(handle))
      throw new Error(`Invalid or taken handle: ${handle}`);
  }

  async #saveMembers(agents: Map<string, Agent>) {
    const handles = Object.fromEntries(Array.from(agents, ([handle, agent]) => [handle, agent.id]));
    const policies = Object.fromEntries(Array.from(agents.keys(), handle => [handle, this.participation(handle)]));
    await this.#stores?.state.setState<State>({
      threadId: this.id,
      type: 'conversation',
      value: { handles, policies, resolved: this.#resolved },
    });
    this.#agents = agents;
  }

  async #exclusive<T>(work: () => Promise<T>) {
    if (this.#busy) throw new Error('Conversation is busy');
    this.#busy = true;
    try {
      await this.#ready;
      return await work();
    } finally {
      this.#busy = false;
    }
  }

  invite(handle: string, agent: Agent) {
    return this.#exclusive(async () => {
      this.#validate(handle);
      await this.#saveMembers(new Map(this.#agents).set(handle, agent));
    });
  }

  remove(handle: string) {
    return this.#exclusive(async () => {
      const agents = new Map(this.#agents);
      if (!agents.delete(handle)) return false;
      await this.#saveMembers(agents);
      this.#policies.delete(handle);
      return true;
    });
  }

  async thread({
    messageId,
    handles = this.handles,
    title,
  }: {
    messageId: string;
    handles?: string[];
    title?: string;
  }) {
    await this.#ready;
    const index = this.#messages.findIndex(m => m.id === messageId);
    if (index < 0) throw new Error('Parent message not found');
    const agents = Object.fromEntries(
      handles.map(handle => {
        const agent = this.#agents.get(handle);
        if (!agent) throw new Error(`Unknown participant: ${handle}`);
        return [handle, agent];
      }),
    );
    const child = new Conversation({ id: crypto.randomUUID(), agents });
    child.#owner = this;
    child.#router = this.#router;
    child.#stopWhen = this.#stopWhen;
    child.#backgroundTasks = this.#backgroundTasks;
    child.#resolveClassifier = this.#resolveClassifier;
    for (const handle of handles) {
      child.#policies.set(handle, this.participation(handle));
      const check = this.#replyChecks.get(handle);
      if (check) child.#replyChecks.set(handle, check);
      const reply = this.#replies.get(handle);
      if (reply) child.#replies.set(handle, reply);
    }
    child.#groupId = this.#groupId;
    child.#parent = Object.freeze({ threadId: this.id, messageId });
    child.#context = [...this.#context, ...this.#messages.slice(0, index + 1)];
    if (this.#stores) await child.#persist(this.#stores, title);
    this.#children.push(child);
    this.#events.emit({ type: 'thread.created', threadId: child.id });
    return child;
  }

  /** Tasks on the shared board. Threads share their root conversation's board. */
  async listTasks(): Promise<ConversationTask[]> {
    await this.#ready;
    const board = this.#taskBoard();
    await board.ready;
    return board.tasks;
  }

  /** Add a shared task. The host authenticates `actor`. */
  createTask({
    actor,
    content,
    brief,
    briefing,
    activeForm,
    assignee,
  }: {
    actor: string;
    content: string;
    brief?: string;
    briefing?: ConversationTask['briefing'];
    activeForm?: string;
    assignee?: string;
  }) {
    return this.#changeTask(actor, { content, brief, briefing, activeForm, assignee });
  }

  /** Update a shared task. The host authenticates `actor`. */
  updateTask({
    actor,
    taskId,
    status,
    result,
  }: {
    actor: string;
    taskId: string;
    status: ConversationTask['status'];
    result?: string;
  }) {
    return this.#changeTask(actor, { id: taskId, status, result });
  }

  /** Completing a task closes its thread. For a task being worked, `#work` closes it after reporting back. */
  async #changeTask(actor: string, change: TaskChange, working?: ReadonlySet<string>) {
    await this.#ready;
    if (!actor.trim()) throw new Error('Actor is required');
    if ('assignee' in change && change.assignee !== undefined && !this.#agents.has(change.assignee))
      throw new Error(`Unknown participant: ${change.assignee}`);
    const task = await this.#taskBoard().apply(actor, change);
    // With background tasks a thread stays open after its task is completed, for follow-ups.
    if (!this.#backgroundTasks && task.status === 'completed' && task.threadId && !working?.has(task.id))
      await this.#close(task.threadId);
    return task;
  }

  async #close(threadId: string) {
    const thread = threadId === this.id ? this : this.#children.find(c => c.id === threadId);
    if (thread) {
      if (!thread.#resolved) await thread.#resolve();
      return;
    }
    const state = await this.#stores?.state.getState<State>({ threadId, type: 'conversation' });
    if (!state || state.resolved) return;
    await this.#stores!.state.setState<State>({ threadId, type: 'conversation', value: { ...state, resolved: true } });
    this.#events.emit({ type: 'thread.resolved', threadId });
  }

  /**
   * An assigned task gets its own thread off the message that created it; the result comes back as the task card.
   * The thread stays open for later posts until the task is completed.
   */
  async #work(task: ConversationTask, anchor: ConversationMessage, turn: Run) {
    const assignee = task.assignee!;
    turn.working.add(task.id);
    await turn.checkpoint?.();
    // Everyone in the conversation is in the task's thread, so work there can be handed on (say, to a reviewer); the router decides who answers.
    const child = await this.thread({ messageId: anchor.id });
    // The task is in progress from the moment its thread opens.
    await this.#changeTask(task.createdBy, {
      id: task.id,
      threadId: child.id,
      ...(task.status === 'pending' && { status: 'in_progress' as const }),
    });
    const opening = {
      author: task.createdBy,
      text: `@${assignee} Task: ${task.briefing === 'private' ? task.content : (task.brief ?? task.content)}`,
      target: assignee,
      taskId: task.id,
    };
    await this.#discuss(child, opening, turn, async last => {
      const done = this.#taskBoard().tasks.find(t => t.id === task.id);
      // The work stays in the thread, open for later posts, until the task is completed; only then does the result come back.
      if (done?.status !== 'completed' || this.#backgroundTasks) return false;
      const content = done.result ?? last?.content;
      if (content)
        turn.messages.push(await this.#bringBack(child, last, { sender: assignee, content, taskId: task.id }));
    }).finally(() => turn.working.delete(task.id));
    if (this.#backgroundTasks) await this.#report(task.id, child, turn);
    await turn.checkpoint?.();
  }

  /**
   * With background tasks, a completed task's result goes to whoever created the task, who tells this conversation;
   * the assignee's own posts stay in the thread. A task a person created comes back as the assignee's post.
   */
  async #report(taskId: string, child: Conversation, turn: Run) {
    const done = this.#taskBoard().tasks.find(t => t.id === taskId);
    if (done?.status !== 'completed') return;
    const last = child.#messages.findLast(m => m.role === 'agent' && m.sender === done.assignee);
    if (!this.#agents.has(done.createdBy)) {
      const content = done.result ?? last?.content;
      if (content) await this.#bringBack(child, last, { sender: done.assignee!, content, taskId });
      return;
    }
    const anchor = this.#messages.findLast(m => m.taskId === taskId) ?? this.#messages.at(-1);
    if (!anchor) return;
    await this.#run(
      [done.createdBy],
      {
        requestContext: turn.requestContext,
        tracingContext: turn.tracingContext,
        messages: [],
        turns: 0,
        stopWhen: turn.stopWhen,
        working: new Set(),
        background: true,
        report: done,
      },
      anchor,
    );
  }

  /**
   * Works an assigned task in its thread: inline by default, or in the background so this conversation takes new posts meanwhile.
   * In the background, a task created inside a thread gets its own thread in the main conversation.
   */
  async #start(task: ConversationTask, anchor: ConversationMessage, turn: Run): Promise<void> {
    if (!this.#backgroundTasks) return this.#work(task, anchor, turn);
    if (this.#parent) {
      // A task created in a thread gets its own thread in the main conversation, next to this one.
      const root = this.#root();
      if (!root) return this.#work(task, anchor, turn);
      const card = await root.#append('agent', task.createdBy, task.content, undefined, task.id);
      return root.#start(task, card, turn);
    }
    // A run of its own: the post that created the task may have finished, and its stream and abort signal with it.
    const run: Run = {
      requestContext: turn.requestContext,
      tracingContext: turn.tracingContext,
      messages: [],
      turns: 0,
      stopWhen: turn.stopWhen,
      working: new Set(),
      background: true,
    };
    const work = this.#work(task, anchor, run).catch(error =>
      this.#events.emit({ type: 'turn.failed', messageId: anchor.id, error }),
    );
    this.#background.add(work);
    void work.finally(() => this.#background.delete(work));
  }

  /** The main conversation this thread belongs to, when it was opened from it in this process. */
  #root(): Conversation | undefined {
    let room = this.#owner;
    while (room && room.#owner) room = room.#owner;
    return room;
  }

  /** Posts into a task's open thread and wakes its assignee there, in the background, after any post the thread is still handling. */
  async #postToTask(sender: string, taskId: string, content: string, turn: Run) {
    const root = this.#root() ?? this;
    const task = root.#taskBoard().tasks.find(t => t.id === taskId);
    const thread = task?.threadId ? root.#children.find(c => c.id === task.threadId) : undefined;
    if (!task || !thread || thread.#resolved) throw new Error(`Task ${taskId} has no open thread`);
    const run: Run = {
      requestContext: turn.requestContext,
      tracingContext: turn.tracingContext,
      messages: [],
      turns: 0,
      stopWhen: turn.stopWhen,
      working: new Set([task.id]),
      background: true,
    };
    const key = thread.id;
    const work = (queues.get(key) ?? Promise.resolve())
      .then(async () => {
        const open = root.#taskBoard().tasks.find(t => t.id === task.id)?.status !== 'completed';
        await thread.#exclusive(async () => {
          const message = await thread.#append('agent', sender, content);
          await thread.#run([task.assignee!], run, message, root);
        });
        // A task completed by this post is reported once, by its creator.
        if (open) await root.#report(task.id, thread, run);
      })
      .catch(error => root.#events.emit({ type: 'turn.failed', messageId: taskId, error }));
    queues.set(key, work);
    root.#background.add(work);
    void work.finally(() => {
      root.#background.delete(work);
      if (queues.get(key) === work) queues.delete(key);
    });
  }

  /** Resolves once the task work running in the background has finished. */
  async settled() {
    while (this.#background.size) await Promise.allSettled([...this.#background]);
  }

  /** Runs a side thread from its opening post. Unless the thread resolves itself, `conclude` reports back and the thread is resolved, unless `conclude` returns false. */
  async #discuss(
    child: Conversation,
    { author, text, target, taskId }: { author: string; text: string; target: string; taskId?: string },
    turn: Run,
    conclude: (last: ConversationMessage | undefined) => Promise<boolean | void>,
  ) {
    await child.#exclusive(async () => {
      const opening = await child.#append('agent', author, text, undefined, taskId);
      turn.onThread?.(child);
      await child.#run([target], turn, opening, this);
      // Resolving the thread already reported its outcome back here.
      if (child.#resolved) return;
      const resolve = await conclude(
        child.#messages.findLast(m => m.role === 'agent' && m.id !== opening.id) ?? undefined,
      );
      if (resolve !== false) await child.#resolve();
    });
  }

  /** Posts a side-thread message here, linked to its source. */
  #bringBack(
    child: Conversation,
    message: ConversationMessage | undefined,
    { sender, content, taskId }: { sender: string; content: string; taskId?: string },
  ) {
    const source = message ?? child.#messages[0]!;
    return this.#append('agent', sender, content, Object.freeze({ threadId: child.id, messageId: source.id }), taskId);
  }

  async #resolve() {
    this.#resolved = true;
    try {
      await this.#saveMembers(this.#agents);
    } catch (error) {
      this.#resolved = false;
      throw error;
    }
    const event = { type: 'thread.resolved', threadId: this.id } as const;
    this.#events.emit(event);
    if (this.#owner) this.#owner.#events.emit(event);
  }

  report(child: Conversation, messageId: string) {
    return this.#exclusive(async () => {
      if (
        child.#parent?.threadId !== this.id ||
        child.#stores?.memory !== this.#stores?.memory ||
        child.#stores?.resourceId !== this.#stores?.resourceId
      )
        throw new Error('Not a child conversation');
      const message = child.#messages.find(m => m.id === messageId);
      if (!message) throw new Error('Child message not found');
      return this.#append(
        message.role,
        message.sender,
        message.content,
        Object.freeze({ threadId: child.id, messageId }),
      );
    });
  }

  #append(...args: Parameters<Conversation['writeMessage']>) {
    const write = this.#writes.then(() => this.writeMessage(...args));
    this.#writes = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  private async writeMessage(
    role: ConversationMessage['role'],
    sender: string,
    content: string,
    source?: Link,
    taskId?: string,
  ) {
    const id = crypto.randomUUID();
    if (this.#stores) {
      this.#lastTime = Math.max(Date.now(), this.#lastTime + 1);
      await this.#stores.memory.saveMessages({
        messages: [
          {
            id,
            threadId: this.id,
            resourceId: this.#stores.resourceId,
            createdAt: new Date(this.#lastTime),
            role: role === 'human' ? 'user' : 'assistant',
            content: {
              format: 2,
              content,
              parts: [{ type: 'text', text: content }],
              metadata: {
                conversationSender: sender,
                mastra: { author: { id: sender, name: sender } },
                ...(source && { sourceThreadId: source.threadId, sourceMessageId: source.messageId }),
                ...(taskId && { taskId }),
              },
            },
          },
        ],
      });
    }
    const message = Object.freeze({ id, role, sender, content, ...(source && { source }), ...(taskId && { taskId }) });
    this.#messages.push(message);
    this.#events.emit({ type: 'message.created', message });
    if (this.#owner) this.#owner.#events.emit({ type: 'thread.message.created', threadId: this.id, message });
    return message;
  }

  /**
   * Posts a human message. Resolves once storage accepts it, with `done` settling when the run finishes;
   * pass `wait: true` to resolve with every message of the run instead. Keep the same instance for live subscriptions.
   */
  post(options: PostOptions & { wait: true }): Promise<ConversationMessage[]>;
  post(options: PostOptions & { wait?: false }): Promise<Posted>;
  async post({ wait, ...options }: PostOptions & { wait?: boolean }): Promise<Posted | ConversationMessage[]> {
    const posted = await this.#post(options);
    return wait ? posted.done : posted;
  }

  async #post({ sender, content, stopWhen, ...callbacks }: PostOptions): Promise<Posted> {
    await this.#ready;
    if (this.#resolved) throw new Error('Conversation resolved');
    if (!sender.trim() || !content.trim()) throw new Error('Sender and content are required');
    if (this.#agents.has(sender))
      throw new Error(`"${sender}" is an agent in this conversation; humans post under their own name`);
    callbacks.signal?.throwIfAborted();
    const paused = (await this.interrupted())?.waiting ? await this.interrupted() : undefined;
    const message = await this.#append('human', sender, content);
    const routed = await this.#route(message, new Set());
    // A human post answers the open question: the asker goes first, then the run picks up where it paused.
    const handles = paused
      ? [...new Set([paused.waiting!.handle, ...routed, ...paused.queue])].filter(h => this.#agents.has(h))
      : routed;
    const controller = new AbortController();
    const signal = callbacks.signal ? AbortSignal.any([controller.signal, callbacks.signal]) : controller.signal;
    const span = getOrCreateSpan({
      type: SpanType.GENERIC,
      name: `conversation '${this.id}'`,
      input: { sender, content },
      metadata: { conversationId: this.id, messageId: message.id, recipients: handles },
      tracingContext: callbacks.tracingContext,
      requestContext: callbacks.requestContext,
      mastra: [...this.#agents.values()].find(agent => agent.getMastraInstance())?.getMastraInstance(),
    });
    const turn: Run = {
      ...callbacks,
      tracingContext: span ? { currentSpan: span } : callbacks.tracingContext,
      turns: paused?.turns ?? 0,
      stopWhen: list(stopWhen) ?? this.#stopWhen,
      signal,
      messages: [message],
      working: new Set(),
    };
    const spoken = paused?.spoke.filter(h => h !== paused.waiting!.handle);
    const done = this.#track(this.#run(handles, turn, message, undefined, spoken), turn, signal);
    done.then(
      messages => span?.end({ output: messages.slice(1).map(({ sender, content }) => ({ sender, content })) }),
      error => span?.error({ error, endSpan: true }),
    );
    void done.catch(error => this.#events.emit({ type: 'turn.failed', messageId: message.id, error }));
    return { message, done, cancel: () => controller.abort() };
  }

  /** Clears the stored run when it finishes or is cancelled; a failure or crash leaves it for `resume()`. */
  #track(run: Promise<void>, turn: Run, signal: AbortSignal) {
    const clear = () => this.#stores?.state.deleteState({ threadId: this.id, type: RUN_STATE_TYPE });
    return run.then(
      async () => {
        if (!turn.waiting) await clear();
        return turn.messages;
      },
      async error => {
        if (signal.aborted) await clear();
        throw error;
      },
    );
  }

  /** The run that was still running when this conversation was last saved, if any. */
  async interrupted() {
    await this.#ready;
    return this.#stores?.state.getState<InterruptedRun>({ threadId: this.id, type: RUN_STATE_TYPE });
  }

  /**
   * Continues an run interrupted by a crash or failure. A turn that was mid-run starts over, and tasks
   * that were being worked are worked again in a new thread. Returns undefined when nothing is pending.
   */
  async resume({ stopWhen, ...callbacks }: Omit<PostOptions, 'sender' | 'content'> = {}) {
    const state = await this.interrupted();
    if (!state || state.waiting) return undefined;
    if (this.#resolved) throw new Error('Conversation resolved');
    const start = this.#messages.findIndex(m => m.id === state.postId);
    const latest = this.#messages.find(m => m.id === state.latestId);
    if (start < 0 || !latest) {
      await this.#stores?.state.deleteState({ threadId: this.id, type: RUN_STATE_TYPE });
      return undefined;
    }
    const controller = new AbortController();
    const signal = callbacks.signal ? AbortSignal.any([controller.signal, callbacks.signal]) : controller.signal;
    const turn: Run = {
      ...callbacks,
      turns: state.turns,
      stopWhen: list(stopWhen) ?? this.#stopWhen,
      signal,
      messages: this.#messages.slice(start),
      working: new Set(),
    };
    const work = async () => {
      const board = this.#taskBoard();
      await board.ready;
      for (const id of state.working) {
        const task = board.tasks.find(t => t.id === id);
        if (task?.assignee && task.status !== 'completed') await this.#work(task, latest, turn);
      }
      await this.#run(state.queue.slice(), turn, latest, undefined, state.spoke);
    };
    const done = this.#track(work(), turn, signal);
    void done.catch(error => this.#events.emit({ type: 'turn.failed', messageId: state.postId, error }));
    return { done, cancel: () => controller.abort() };
  }

  /** Runs an observer's reply check. A failing check keeps the observer from replying instead of failing the run. */
  async #passes(handle: string, message: ConversationMessage) {
    const check = this.#replyChecks.get(handle);
    if (!check) return true;
    try {
      const result = await checkReply(
        check,
        { agent: this.#agents.get(handle)!, handle, message, context: this.context },
        this.#resolveClassifier,
      );
      this.#events.emit({ type: 'participant.checked', handle, messageId: message.id, ...result });
      return result.reply;
    } catch (error) {
      this.#events.emit({ type: 'participant.checked', handle, messageId: message.id, reply: false, error });
      console.error(`Reply check for @${handle} failed`, error);
      return false;
    }
  }

  async #stopped(turn: Run) {
    for (const stop of turn.stopWhen) if (await stop({ turns: turn.turns, messages: turn.messages })) return true;
    return false;
  }

  async #route(message: ConversationMessage, spoke: ReadonlySet<string>, handoffs: readonly string[] = []) {
    const handles = this.handles;
    const input: RouteInput = {
      message,
      conversation: { id: this.id, parent: this.#parent },
      handles,
      transcript: [...this.#context, ...this.#messages.filter(m => m.id !== message.id)],
      spoke,
      handoffs,
      participation: handle => this.participation(handle),
    };
    const routed = await this.#router(input);
    const picked = [(routed === undefined ? await routers.mentions()(input) : routed) ?? []].flat();
    return [...new Set([...handoffs, ...picked])].filter(
      h => handles.includes(h) && !(message.role === 'agent' && h === message.sender),
    );
  }

  async #run(queue: string[], turn: Run, latest: ConversationMessage, owner?: Conversation, spoken?: string[]) {
    const checked = new Set<string>();
    const spoke = new Set<string>(spoken);
    const top = !owner && !this.#owner && this.#stores && !turn.background;
    if (top)
      turn.checkpoint = () =>
        this.#stores!.state.setState<InterruptedRun>({
          threadId: this.id,
          type: RUN_STATE_TYPE,
          value: {
            postId: turn.messages[0]!.id,
            latestId: latest.id,
            queue: [...queue],
            turns: turn.turns,
            spoke: [...spoke],
            working: [...turn.working],
            ...(turn.waiting && { waiting: turn.waiting }),
          },
        });
    while (true) {
      if (top) await turn.checkpoint!();
      if (await this.#stopped(turn)) return;
      turn.signal?.throwIfAborted();
      if (this.#resolved) return;
      const requested = queue.shift();
      let handle = requested;
      if (!handle) {
        for (const member of this.handles) {
          if (checked.has(member) || (latest.role === 'agent' && latest.sender === member)) continue;
          checked.add(member);
          const mode = this.participation(member);
          const replies = mode === 'always' || (mode === 'observe' && (await this.#passes(member, latest)));
          if (!replies) {
            await persist(this.#agents.get(member)!, this.#stores?.resourceId, this.id, member, latest, turn);
            continue;
          }
          handle = member;
          break;
        }
      }
      if (!handle) return;
      const agent = this.#agents.get(handle);
      if (!agent) continue;
      turn.turns++;
      const selected: Action[] = [];
      const assigned: ConversationTask[] = [];
      const completed: string[] = [];
      const handoffs: { to: string; reason?: string }[] = [];
      const report = turn.report;
      turn.report = undefined;
      // The creator's post about a completed task carries the task, so its card shows there.
      let taskId = report?.id;
      const inThread = !!(owner ?? this.#owner);
      const posting = this.#replies.get(handle) === 'tool';
      const replies: string[] = [];
      const board = this.#taskBoard();
      await board.ready;
      const tools = actions(
        action => {
          if (selected.length) throw new Error('Only one conversation action per turn');
          if (action.target && (!this.#agents.has(action.target) || action.target === handle))
            throw new Error('Invalid target');
          selected.push(action);
        },
        inThread,
        !requested,
        {
          change: async change => {
            if ('id' in change) {
              const current = board.tasks.find(t => t.id === change.id);
              const holder = current && (current.assignee ?? current.createdBy);
              if (holder && holder !== handle)
                throw new Error(`Task ${change.id} belongs to @${holder}; only they can update it.`);
            }
            const task = await this.#changeTask(handle, change, turn.working);
            taskId ??= task.id;
            if (!('id' in change) && task.assignee && task.assignee !== handle) assigned.push(task);
            if ('id' in change && task.status === 'completed' && task.result)
              completed.push(`Completed "${task.content}":\n${task.result}`);
            return board.tasks;
          },
          list: () => board.tasks,
          post: ({ id, content }) => this.#postToTask(handle, id, content, turn),
        },
        (to, reason) => {
          if (!this.#agents.has(to) || to === handle) throw new Error('Invalid handoff target');
          if (!handoffs.some(h => h.to === to)) handoffs.push({ to, reason });
        },
        posting ? content => replies.push(content) : undefined,
      );
      // A task's thread closes when its task is completed, not when an agent resolves it.
      const threadTask = board.tasks.find(t => t.threadId === this.id);
      const taskThread = !!threadTask;
      if (taskThread) {
        delete tools.group_resolve;
        delete tools.group_report;
      }
      const previous = this.#slots.get(handle);
      let release: () => void;
      const slot = new Promise<void>(resolve => {
        release = resolve;
      });
      this.#slots.set(handle, slot);
      await previous;
      this.#events.emit({ type: 'participant.started', handle });
      let reply: string;
      try {
        turn.signal?.throwIfAborted();
        if (this.#resolved) return;
        const tasks = board.tasks.map(({ brief, ...task }) =>
          task.briefing === 'private' && task.assignee !== handle ? task : { ...task, brief },
        );
        const run = (retry: boolean) =>
          deliver({
            agent,
            handle,
            resourceId: this.#stores?.resourceId,
            roomId: this.id,
            latest,
            turn,
            tools: retry ? undefined : tools,
            prompt: retry
              ? retryPrompt({ handle, transcript: this.context, respondTo: latest.id })
              : turnPrompt({
                  handle,
                  handles: this.handles,
                  addressed: !!requested,
                  thread: inThread && !taskThread,
                  posting,
                  transcript: this.context,
                  tasks,
                  respondTo: latest.id,
                  completed: report,
                  task: threadTask,
                }),
            onText: text => {
              if (requested && !posting) {
                turn.onDelta?.({ handle, text, conversation: this, replace: false });
                this.#events.emit({ type: 'message.delta', handle, text });
              }
            },
          });
        const result = await run(false);
        if (result === undefined) continue;
        reply = posting ? '' : result;
        if (requested && !posting && !selected.length && !reply.trim()) reply = (await run(true)) ?? '';
      } finally {
        release!();
        if (this.#slots.get(handle) === slot) this.#slots.delete(handle);
        this.#events.emit({ type: 'participant.finished', handle });
      }
      const action = selected[0];
      // A completed task's result is the deliverable; posting the free-text reply too would show two divergent answers.
      const delivered = !action && completed.length ? completed.join('\n\n') : undefined;
      // Posting through the tool: the last post is the turn's reply, the ones before it go first.
      if (!action && !delivered) reply = replies.pop() ?? reply;
      for (const content of replies) {
        turn.onDelta?.({ handle, text: content, conversation: this, replace: true });
        latest = await this.#append('agent', handle, content);
        if (!owner) turn.messages.push(latest);
        spoke.add(handle);
      }
      const text = delivered ?? action?.content ?? reply.trim();
      for (const h of handoffs) this.#events.emit({ type: 'handoff', from: handle, ...h });
      if (!text || (!delivered && action?.kind !== 'thread' && /^pass\.?$/i.test(text))) {
        for (const task of assigned) {
          await this.#start(task, latest, turn);
          spoke.add(task.assignee!);
        }
        continue;
      }
      if (delivered && requested) turn.onDelta?.({ handle, text, conversation: this, replace: true });
      if (action?.kind === 'thread' && action.target) {
        const child = await this.thread({ messageId: latest.id, handles: [handle, action.target] });
        await this.#discuss(child, { author: handle, text, target: action.target }, turn, async last => {
          if (last) turn.messages.push(await this.#bringBack(child, last, last));
        });
        continue;
      }
      if (!requested || action || posting) turn.onDelta?.({ handle, text, conversation: this, replace: true });
      const message = await this.#append('agent', handle, text, undefined, action ? undefined : taskId);
      latest = message;
      if (!owner) turn.messages.push(message);
      spoke.add(handle);
      for (const task of assigned) {
        await this.#start(task, message, turn);
        spoke.add(task.assignee!);
      }
      if (action?.kind === 'ask') {
        turn.waiting = { handle, messageId: message.id };
        this.#events.emit({ type: 'human.requested', handle, messageId: message.id, question: text });
        await turn.checkpoint?.();
        return;
      }
      if (action?.kind === 'resolve' || action?.kind === 'report') {
        if (owner)
          turn.messages.push(
            await owner.#append('agent', handle, text, Object.freeze({ threadId: this.id, messageId: message.id })),
          );
        else if (this.#owner) await this.#owner.report(this, message.id);
        if (action.kind === 'resolve') await this.#resolve();
        return;
      }
      checked.clear();
      // An assignee already answered through their task thread; a handoff to them would make them answer twice.
      const targets = handoffs.map(h => h.to).filter(to => !assigned.some(task => task.assignee === to));
      // With background tasks a completed task's result goes to its creator in the main conversation, so the completion wakes nobody in the task's thread.
      const quiet = this.#backgroundTasks && taskThread && !!delivered;
      if (!quiet && (!action || action.kind === 'reply'))
        for (const next of await this.#route(message, spoke, targets)) if (!queue.includes(next)) queue.push(next);
    }
  }
}
