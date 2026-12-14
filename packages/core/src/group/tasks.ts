import type { ThreadStateStorage } from '../storage/domains/thread-state/base';

export type ConversationTask = Readonly<{
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  createdBy: string;
  assignee?: string;
  result?: string;
  /** Thread the assignee works the task in. */
  threadId?: string;
}>;
export type TaskChange =
  | { content: string; assignee?: string }
  | { id: string; status?: ConversationTask['status']; result?: string; threadId?: string };

/** Shared by a conversation and its threads. Stored in the root thread's `task` ThreadState slot. */
export class TaskBoard {
  #tasks: ConversationTask[] = [];
  #writes = Promise.resolve();
  #listeners = new Set<(task: ConversationTask) => void>();
  readonly ready: Promise<void>;

  constructor(
    readonly threadId: string,
    private readonly state?: ThreadStateStorage,
  ) {
    this.ready = this.#load();
  }

  get tasks() {
    return this.#tasks.slice();
  }

  onChange(listener: (task: ConversationTask) => void) {
    this.#listeners.add(listener);
  }

  async #load() {
    if (!this.state) return;
    this.#tasks = (await this.state.getState<ConversationTask[]>({ threadId: this.threadId, type: 'task' })) ?? [];
  }

  /** Serialized read-modify-write so concurrent turns don't drop each other's updates. */
  apply(actor: string, change: TaskChange) {
    const write = this.#writes.then(async () => {
      await this.ready;
      await this.#load();
      let task: ConversationTask;
      if ('content' in change) {
        task = Object.freeze({ id: crypto.randomUUID(), status: 'pending', createdBy: actor, ...change });
        this.#tasks = [...this.#tasks, task];
      } else {
        const current = this.#tasks.find(t => t.id === change.id);
        if (!current) throw new Error(`Unknown task: ${change.id}`);
        task = Object.freeze({ ...current, ...change });
        this.#tasks = this.#tasks.map(t => (t.id === task.id ? task : t));
      }
      await this.state?.setState({ threadId: this.threadId, type: 'task', value: this.#tasks });
      for (const listener of this.#listeners) listener(task);
      return task;
    });
    this.#writes = write.then(
      () => {},
      () => {},
    );
    return write;
  }
}
