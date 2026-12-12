import type { MemoryStorage } from '@mastra/core/storage';
import { z } from 'zod';
import { nextFireTime, parseInterval, validateInterval } from './interval.js';
import { resolveScriptCommand } from './run-script.js';
import { buildSchedule, LATE_FIRE_GRACE_MS } from './scheduler.js';
import type {
  ScheduleRunResult,
  ThreadSchedule,
  ThreadScheduleSpec,
  ThreadScheduler,
  ThreadSchedulerOptions,
} from './scheduler.js';

export type ScheduleManager = ThreadScheduler | ActiveThreadScheduler;
type Target = Pick<ThreadSchedule, 'threadId' | 'resourceId'>;
type Options = ThreadSchedulerOptions & {
  memory: MemoryStorage;
  projectPath: string;
  isSelected: (target: Target) => boolean;
};
const record = z
  .object({
    id: z.string().uuid(),
    threadId: z.string(),
    resourceId: z.string(),
    projectPath: z.string(),
    trigger: z.object({
      kind: z.literal('every'),
      interval: z.object({ ms: z.number(), label: z.string() }).refine(interval => {
        const parsed = parseInterval(interval.label);
        return 'ms' in parsed && parsed.ms === interval.ms && 'ok' in validateInterval(interval);
      }),
    }),
    prompt: z
      .string()
      .refine(text => !!text.trim())
      .optional(),
    file: z.object({ mode: z.enum(['script', 'prompt']), path: z.string(), displayPath: z.string() }).optional(),
    extraPrompt: z.string().optional(),
    createdBy: z.enum(['agent', 'user']),
    status: z.enum(['active', 'paused']),
    createdAt: z.number(),
    nextFireAt: z.number(),
  })
  .refine(value => !!value.prompt !== !!value.file);
type Saved = z.infer<typeof record>;

/** Only the selected thread has a timer. Its identity also fences work across A → B → A. */
export class ActiveThreadScheduler {
  unsubscribe?: () => void;
  #pending = false;
  setPending(pending: boolean) {
    if (this.#pending === pending) return;
    this.#pending = pending;
    // /new defers creating the next thread until its first message.
    if (this.#target) this.activate(this.#target.threadId, this.#target.resourceId);
  }
  #target?: Target;
  #timer?: ReturnType<typeof setTimeout>;
  #busy = new Set<string>();
  #options: Options;
  constructor(options: Options) {
    this.#options = options;
  }

  activate(threadId: string | null, resourceId: string) {
    clearTimeout(this.#timer);
    this.#target = undefined;
    if (!threadId) return;
    this.#target = { threadId, resourceId };
    if (!this.#pending) this.#arm(this.#target, Date.now());
  }
  stop() {
    this.unsubscribe?.();
    clearTimeout(this.#timer);
    this.#target = undefined;
  }
  #current(target: Target) {
    return !this.#pending && this.#target === target && this.#options.isSelected(target);
  }

  #records(metadata: Record<string, unknown> | undefined, target: Target) {
    const values = metadata?.mastraCodeSchedules;
    if (!Array.isArray(values)) return [];
    return values.flatMap(value => {
      const result = record.safeParse(value);
      if (!result.success) return [];
      const s = result.data;
      return s.threadId === target.threadId &&
        s.resourceId === target.resourceId &&
        s.projectPath === this.#options.projectPath
        ? [s]
        : [];
    });
  }

  // LibSQL runs this callback inside a retryable write transaction. Only use
  // the result of the final attempt, and never run scripts in the callback.
  async #update(target: Target, change: (records: Saved[]) => boolean) {
    let changed = false;
    const thread = await this.#options.memory.updateThreadMetadata({
      id: target.threadId,
      resourceId: target.resourceId,
      update: thread => {
        changed = false;
        if (!this.#current(target) || thread.resourceId !== target.resourceId) return;
        const records = this.#records(thread.metadata, target);
        const previous = thread.metadata?.mastraCodeSchedules;
        const other = Array.isArray(previous)
          ? previous.filter(item => item?.projectPath !== this.#options.projectPath)
          : [];
        changed = change(records);
        if (changed) return { mastraCodeSchedules: [...other, ...records] };
      },
    });
    return !!thread && changed;
  }

  async create(spec: ThreadScheduleSpec, target: Target) {
    const active = this.#target;
    const schedule = buildSchedule(spec, target, Date.now());
    const saved = record.parse({ ...schedule, projectPath: this.#options.projectPath });
    if (
      !active ||
      active.threadId !== target.threadId ||
      active.resourceId !== target.resourceId ||
      !(await this.#update(active, records => {
        records.push(saved);
        return true;
      }))
    )
      throw new Error('Schedules require the active thread.');
    return schedule;
  }
  async #read(target: Target) {
    if (!this.#current(target)) return [];
    const thread = await this.#options.memory.getThreadById(target);
    if (!this.#current(target) || thread?.resourceId !== target.resourceId) return [];
    return this.#records(thread.metadata, target);
  }
  async list(filter: { threadId?: string } = {}): Promise<ThreadSchedule[]> {
    const target = this.#target;
    if (!target || (filter.threadId && filter.threadId !== target.threadId)) return [];
    return (await this.#read(target)).map(({ projectPath: _, ...schedule }) => ({
      ...schedule,
      nextFireAt: nextFireTime(schedule.trigger.interval.ms, Date.now()),
    }));
  }
  async #edit(id: string, status?: ThreadSchedule['status']) {
    const target = this.#target;
    if (!target) return false;
    return this.#update(target, records => {
      const index = records.findIndex(s => s.id === id);
      const s = records[index];
      if (!s) return false;
      if (!status) records.splice(index, 1);
      else if (s.status !== status) {
        s.status = status;
        s.nextFireAt = nextFireTime(s.trigger.interval.ms, Date.now());
      }
      return true;
    });
  }
  pause(id: string) {
    return this.#edit(id, 'paused');
  }
  resume(id: string) {
    return this.#edit(id, 'active');
  }
  delete(id: string) {
    return this.#edit(id);
  }
  isFiring(id: string) {
    return this.#busy.has(id);
  }

  // Poll only this thread, including when empty: another window can create or
  // resume a schedule and quit before the next minute boundary.
  #arm(target: Target, after: number) {
    const boundary = nextFireTime(60_000, after);
    this.#timer = setTimeout(
      () => {
        if (this.#target !== target) return;
        const now = Date.now();
        this.#arm(target, Math.max(now, boundary));
        if (!this.#current(target) || now - boundary >= LATE_FIRE_GRACE_MS) return;
        void this.#tick(target, boundary).catch(error => console.warn('Could not check thread schedules:', error));
      },
      Math.max(0, boundary - Date.now()),
    );
    this.#timer.unref?.();
  }
  async #tick(target: Target, boundary: number) {
    const due = (s: Saved) =>
      s.status === 'active' &&
      s.nextFireAt <= boundary &&
      nextFireTime(s.trigger.interval.ms, boundary - 1) === boundary;
    const schedules = (await this.#read(target)).filter(due);
    await Promise.all(
      schedules.map(async schedule => {
        if (this.isFiring(schedule.id)) return;
        const claimed = await this.#update(target, records => {
          const current = records.find(s => s.id === schedule.id);
          if (!current || !due(current) || Date.now() - boundary >= LATE_FIRE_GRACE_MS) return false;
          current.nextFireAt = nextFireTime(current.trigger.interval.ms, boundary);
          return true;
        });
        if (!claimed) return;
        const result = await this.#fire(target, schedule.id, true);
        if (result.status === 'failed') this.#options.onError?.(result.error, schedule);
      }),
    );
  }
  async run(id: string): Promise<ScheduleRunResult> {
    return this.#target ? this.#fire(this.#target, id, false) : { status: 'not-found' };
  }
  async #fire(target: Target, id: string, timed: boolean): Promise<ScheduleRunResult> {
    if (this.isFiring(id)) return { status: 'busy' };
    this.#busy.add(id);
    const valid = () => this.#current(target);
    const find = async () => (await this.#read(target)).find(s => s.id === id && (!timed || s.status === 'active'));
    try {
      const schedule = await find();
      if (!schedule || !valid()) return { status: 'not-found' };
      if (schedule.file?.mode === 'script') resolveScriptCommand(schedule.file.path);
      const prompt = await this.#options.assemblePrompt(schedule);
      if (!(await find()) || !valid()) return { status: 'not-found' };
      await this.#options.deliver(schedule, prompt, valid);
      return { status: 'fired' };
    } catch (error) {
      return { status: 'failed', error };
    } finally {
      this.#busy.delete(id);
    }
  }
}
