import type { TaskRecord, ThreadStateStorage } from '../storage/domains/thread-state/base';
import { createTaskId, formatAvailableTaskIds, mutateTaskList, TASK_STATE_TYPE } from '../tools/builtin/task-tools';

/** The standard thread task record, plus who owns it in the group. */
export type ConversationTask = Readonly<
  TaskRecord & {
    createdBy: string;
    assignee?: string;
    result?: string;
    /** Instructions for the assignee. The task's thread opens with them instead of `content`. */
    brief?: string;
    /** `thread` (default): the thread opens with the brief. `private`: only the assignee sees it, in its turn prompt. */
    briefing?: 'thread' | 'private';
    /** Thread the assignee works the task in. */
    threadId?: string;
  }
>;
export type TaskChange =
  | { content: string; brief?: string; briefing?: 'thread' | 'private'; activeForm?: string; assignee?: string }
  | {
      id: string;
      activeForm?: string;
      status?: ConversationTask['status'];
      result?: string;
      threadId?: string;
    };

/** Shared by a conversation and its threads. Stored in the root thread's `task` ThreadState slot. */
export class TaskBoard {
  #tasks: ConversationTask[] = [];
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
    this.#tasks =
      (await this.state.getState<ConversationTask[]>({ threadId: this.threadId, type: TASK_STATE_TYPE })) ?? [];
  }

  /** Shares the task tools' per-thread write queue, so every writer of this thread's list is serialized. */
  async apply(actor: string, change: TaskChange) {
    await this.ready;
    const task = this.state
      ? await mutateTaskList<ConversationTask, ConversationTask>(this.state, this.threadId, tasks => {
          const next = applyChange(tasks, actor, change);
          this.#tasks = next.tasks;
          return next;
        })
      : (() => {
          const next = applyChange(this.#tasks, actor, change);
          this.#tasks = next.tasks;
          return next.result;
        })();
    for (const listener of this.#listeners) listener(task);
    return task;
  }
}

function applyChange(tasks: ConversationTask[], actor: string, change: TaskChange) {
  if (!('id' in change)) {
    const { activeForm, ...rest } = change;
    const task: ConversationTask = Object.freeze({
      id: createTaskId(
        change.content,
        tasks.map(t => t.id),
      ),
      status: 'pending',
      activeForm: activeForm ?? `Working on: ${change.content}`,
      createdBy: actor,
      ...rest,
    });
    return { tasks: [...tasks, task], result: task };
  }
  const current = tasks.find(t => t.id === change.id);
  if (!current) throw new Error(`Unknown task: ${change.id}. ${formatAvailableTaskIds(tasks)}`);
  const task: ConversationTask = Object.freeze({ ...current, ...change });
  return { tasks: tasks.map(t => (t.id === task.id ? task : t)), result: task };
}
