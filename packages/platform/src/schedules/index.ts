import type { MastraClient } from '@mastra/client-js';
import type { AgentSchedule, AnySchedule, CreateAgentScheduleInput, ListSchedulesFilter } from '@mastra/core/schedules';

/** Filters for {@link PlatformSchedules.list} — core's `ListSchedulesFilter`, including `status`. */
export type PlatformScheduleListParams = ListSchedulesFilter;

/**
 * One audit row of a schedule's trigger history: when it was due, when it actually fired, and what
 * the fire did. The shape is core's `ScheduleTrigger` storage record, serialized.
 */
export interface PlatformScheduleTrigger {
  id?: string;
  scheduleId: string;
  /** Run the fire produced, when it got far enough to start one. */
  runId: string | null;
  scheduledFireAt: number;
  actualFireAt: number;
  outcome: string;
  error?: string;
  /** `schedule-fire` (tick loop), `queue-drain`, or `manual`. Defaults to `schedule-fire`. */
  triggerKind?: string;
  parentTriggerId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * A Mastra Platform project's agent schedules — the standing instructions that run a managed agent
 * on a cadence (long-running SDLC participants: a nightly triage pass, a weekly report).
 *
 * Served by the project's Managed Agents runtime at core's schedule routes, so the shapes match
 * `mastra.schedules`. Reading needs `agents:read`; everything that changes a schedule runs its
 * agent later, so it needs `agents:execute`. The public API has no partial update — to re-shape a
 * schedule, delete and recreate it; `pause`/`resume` cover the lifecycle in between.
 *
 * @example
 * ```ts
 * const schedule = await project.schedules.create({
 *   agentId: agent.id,
 *   cron: '0 9 * * 1',
 *   prompt: 'Summarize last week’s failing runs.',
 *   name: 'weekly-report',
 * });
 * await project.schedules.pause(schedule.id);
 * ```
 */
export class PlatformSchedules {
  readonly #client: MastraClient;

  constructor(client: MastraClient) {
    this.#client = client;
  }

  #path(scheduleId?: string, suffix = ''): string {
    return scheduleId === undefined ? '/schedules' : `/schedules/${encodeURIComponent(scheduleId)}${suffix}`;
  }

  /**
   * Lists the project's schedules, optionally narrowed to one agent, thread, resource, name, or
   * status. `signal` cancels the request.
   */
  async list(params: PlatformScheduleListParams = {}, options: { signal?: AbortSignal } = {}): Promise<AnySchedule[]> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
    const search = query.toString();
    const { schedules } = await this.#client.request<{ schedules: AnySchedule[] }>(
      search ? `${this.#path()}?${search}` : this.#path(),
      options.signal ? { signal: options.signal } : {},
    );
    return schedules;
  }

  /**
   * Creates an agent schedule: `cron` for a cadence or `runAt` for a one-off, and the `prompt` the
   * agent wakes to. The caller needs execute access to the agent — the scheduler runs it later.
   * Each run starts a new conversation for the caller, so there is no `threadId` or `resourceId` to
   * give; a repeating schedule ends after 30 days unless `endAt` asks for up to 90.
   */
  async create(input: Omit<CreateAgentScheduleInput, 'threadId' | 'resourceId'>): Promise<AgentSchedule> {
    return this.#client.request<AgentSchedule>(this.#path(), { method: 'POST', body: input });
  }

  /** Reads one schedule by id. */
  async get(scheduleId: string): Promise<AnySchedule> {
    return this.#client.request<AnySchedule>(this.#path(scheduleId));
  }

  /** Permanently deletes a schedule. 404 when it does not exist. */
  async delete(scheduleId: string): Promise<void> {
    await this.#client.request(this.#path(scheduleId), { method: 'DELETE' });
  }

  /** Pauses a schedule; the scheduler skips it until resumed. Idempotent. */
  async pause(scheduleId: string): Promise<AnySchedule> {
    return this.#client.request<AnySchedule>(this.#path(scheduleId, '/pause'), { method: 'POST' });
  }

  /** Resumes a paused schedule and recomputes its next fire from now — no backlog fires. Idempotent. */
  async resume(scheduleId: string): Promise<AnySchedule> {
    return this.#client.request<AnySchedule>(this.#path(scheduleId, '/resume'), { method: 'POST' });
  }

  /** Reads a schedule's trigger history — one audit row per fire attempt, with its outcome. */
  async listTriggers(scheduleId: string): Promise<PlatformScheduleTrigger[]> {
    const { triggers } = await this.#client.request<{ triggers: PlatformScheduleTrigger[] }>(
      this.#path(scheduleId, '/triggers'),
    );
    return triggers;
  }
}
