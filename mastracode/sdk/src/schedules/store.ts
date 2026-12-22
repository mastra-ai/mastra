import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryDB, InMemorySchedulesStorage } from '@mastra/core/storage';
import type { Schedule, SchedulesStorage } from '@mastra/core/storage';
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
  /** The store's schedules domain, if it has one. */
  schedules: SchedulesStorage | undefined;
  consentDir: string;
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

function supportsPartitions(schedules: SchedulesStorage): boolean {
  try {
    schedules.forTenant('mastracode');
    return true;
  } catch {
    return false;
  }
}

/** The cadence as cron, for readers of the stored row. Fires follow `nextFireTime`. */
function cronFor(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 60) return `*/${minutes} * * * *`;
  return minutes === 1440 ? '0 0 * * *' : `0 */${minutes / 60} * * *`;
}

/**
 * Runs the selected thread's schedules from the shared schedule storage.
 *
 * Each thread's rows live in their own storage partition, which the Mastra
 * scheduler skips. That scheduler claims every due row in the database, so a
 * window on one thread would use up another thread's fires. Here only the
 * selected thread has a timer, and the storage's atomic `updateScheduleNextFire`
 * lets one window win each fire.
 *
 * The target's identity also fences work across A → B → A.
 */
export class ActiveThreadScheduler {
  /** Whether schedules outlive this process. */
  readonly persistent: boolean;
  #schedules: SchedulesStorage;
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
    this.persistent = !!options.schedules && supportsPartitions(options.schedules);
    this.#schedules = this.persistent ? options.schedules! : new InMemorySchedulesStorage({ db: new InMemoryDB() });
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

  // Worktrees of one repository share threads, so the partition covers the whole
  // thread and `#parse` keeps each project to its own schedules.
  #partition({ threadId, resourceId }: Target) {
    const key = JSON.stringify([resourceId, threadId]);
    return this.#schedules.forTenant(`mastracode_${createHash('sha256').update(key).digest('hex')}`);
  }

  #parse(row: Schedule | null, { threadId, resourceId }: Target): Saved | undefined {
    if (!row || row.metadata?.projectPath !== this.#options.projectPath) return;
    // Parsing also fixes the key order, which JSON columns don't keep and the grant digest depends on.
    return record.safeParse({
      ...row.metadata,
      id: row.id,
      status: row.status,
      nextFireAt: row.nextFireAt,
      threadId,
      resourceId,
    }).data;
  }

  #grantPath(target: Target, id: string, projectPath: unknown = this.#options.projectPath) {
    const key = JSON.stringify([projectPath, target.resourceId, target.threadId, id]);
    return join(this.#options.consentDir, createHash('sha256').update(key).digest('hex'));
  }

  // The local creation flow authorizes a recurring file path, not a copy of
  // its contents. Pause/resume and boundary claims change only these two fields.
  #grantDigest(schedule: Saved) {
    const { status: _status, nextFireAt: _next, ...definition } = schedule;
    return createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  }

  #authorized(schedule: Saved) {
    if (!schedule.file) return true;
    try {
      return readFileSync(this.#grantPath(schedule, schedule.id), 'utf8') === this.#grantDigest(schedule);
    } catch {
      return false;
    }
  }

  async create(spec: ThreadScheduleSpec, target: Target) {
    const active = this.#target;
    const schedule = buildSchedule(spec, target, Date.now());
    const saved = record.parse({ ...schedule, projectPath: this.#options.projectPath });
    if (
      !active ||
      active.threadId !== target.threadId ||
      active.resourceId !== target.resourceId ||
      !this.#current(active)
    ) {
      throw new Error('Schedules require the active thread.');
    }
    // Only local creation (confirmed /schedules or execute-authorized tool)
    // writes a grant. Never infer approval from a stored creator or status.
    const grant = saved.file ? this.#grantPath(saved, saved.id) : undefined;
    if (grant) {
      mkdirSync(this.#options.consentDir, { recursive: true, mode: 0o700 });
      writeFileSync(grant, this.#grantDigest(saved), { flag: 'wx', mode: 0o600 });
    }
    try {
      const { trigger, prompt, file, extraPrompt, createdBy, createdAt } = saved;
      await this.#partition(target).createSchedule({
        id: saved.id,
        target: { type: 'agent', agentId: 'code-agent', prompt: prompt ?? '', ...target },
        cron: cronFor(trigger.interval.ms),
        status: saved.status,
        nextFireAt: saved.nextFireAt,
        createdAt,
        updatedAt: createdAt,
        metadata: { projectPath: saved.projectPath, trigger, prompt, file, extraPrompt, createdBy, createdAt },
      });
    } catch (error) {
      if (grant) rmSync(grant, { force: true });
      throw error;
    }
    return schedule;
  }
  async #read(target: Target) {
    if (!this.#current(target)) return [];
    const rows = await this.#partition(target).listSchedules();
    if (!this.#current(target)) return [];
    return rows.flatMap(row => this.#parse(row, target) ?? []).sort((a, b) => a.createdAt - b.createdAt);
  }
  async list(filter: { threadId?: string } = {}): Promise<ThreadSchedule[]> {
    const target = this.#target;
    if (!target || (filter.threadId && filter.threadId !== target.threadId)) return [];
    return (await this.#read(target)).map(saved => {
      const { projectPath: _, ...schedule } = saved;
      return {
        ...schedule,
        ...(!this.#authorized(saved) ? { blockedLocally: true } : {}),
        nextFireAt: nextFireTime(schedule.trigger.interval.ms, Date.now()),
      };
    });
  }
  async #setStatus(id: string, status: ThreadSchedule['status']) {
    const target = this.#target;
    if (!target || !this.#current(target)) return false;
    const partition = this.#partition(target);
    const schedule = this.#parse(await partition.getSchedule(id), target);
    if (!schedule) return false;
    if (schedule.status === status) return true;
    try {
      await partition.updateSchedule(id, {
        status,
        ...(status === 'active' ? { nextFireAt: nextFireTime(schedule.trigger.interval.ms, Date.now()) } : {}),
      });
      return true;
    } catch (error) {
      // Another window deleted it after the read; an update never brings a row back.
      if (!(await partition.getSchedule(id))) return false;
      throw error;
    }
  }
  pause(id: string) {
    return this.#setStatus(id, 'paused');
  }
  resume(id: string) {
    return this.#setStatus(id, 'active');
  }
  async delete(id: string) {
    const target = this.#target;
    if (!target || !this.#current(target)) return false;
    const schedule = this.#parse(await this.#partition(target).getSchedule(id), target);
    if (!schedule) return false;
    await this.#remove(target, id, schedule.projectPath);
    return true;
  }
  /** Remove a deleted thread's schedules, including those created from other worktrees. */
  async deleteThread(threadId: string, resourceId: string) {
    const target = { threadId, resourceId };
    for (const { id, metadata } of await this.#partition(target).listSchedules()) {
      await this.#remove(target, id, metadata?.projectPath);
    }
  }
  async #remove(target: Target, id: string, projectPath: unknown) {
    await this.#partition(target).deleteSchedule(id);
    rmSync(this.#grantPath(target, id, projectPath), { force: true });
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
        if (this.isFiring(schedule.id) || !this.#authorized(schedule)) return;
        if (!this.#current(target) || Date.now() - boundary >= LATE_FIRE_GRACE_MS) return;
        const claimed = await this.#partition(target).updateScheduleNextFire(
          schedule.id,
          schedule.nextFireAt,
          nextFireTime(schedule.trigger.interval.ms, boundary),
          Date.now(),
          `${schedule.id}_${boundary}`,
        );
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
      if (!this.#authorized(schedule))
        throw new Error('Schedule file not authorized on this device. Recreate the schedule locally.');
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
