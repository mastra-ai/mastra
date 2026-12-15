import { randomUUID } from 'node:crypto';
import type { MastraProject, PlatformAgent, PlatformScheduleTrigger } from '@mastra/platform';
import type { DialogOptions } from '../components/dialog.js';
import type { Env } from '../components/screen.js';
import { paint } from '../components/style.js';
import { formatAgo, formatTime, wrapLines } from '../format.js';
import { formatDuration } from '../mastracode/format-duration.js';
import { BrowseScreen } from './browse.js';
import type { BrowseRow, Level } from './browse.js';
import { clean, orDash } from './infrastructure.js';

/** An agent's schedule; the list also carries workflow schedules, which this view leaves out. */
type Schedule = Extract<Awaited<ReturnType<MastraProject['schedules']['list']>>[number], { agentId: string }>;

export interface SchedulesHandlers {
  openDialog: (options: Omit<DialogOptions, 'onCancel' | 'onChange'>) => () => void;
  /** Shows the thread a schedule's fires land in. */
  onThread: (threadId: string) => void;
}

const iso = (ms: number | null | undefined) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

/** "in 3h 20m" for a future time, "due" once it has passed and the scheduler hasn't fired yet. */
export function formatUntil(ms: number | null | undefined, now = Date.now()): string {
  if (typeof ms !== 'number') return '—';
  return ms <= now ? 'due' : `in ${formatDuration(ms - now, { precision: 'm' })}`;
}

const tone = (status: string) =>
  status === 'active' ? 'ready' : status === 'paused' ? 'paused' : status === 'completed' ? 'idle' : clean(status);

/**
 * An agent's schedules: the standing work that makes it a long-running participant — a nightly
 * triage pass, a weekly release summary. Each schedule wakes the agent with its prompt in one thread
 * of the person who made it, so the runs read as a conversation. Every write asks first; nothing is
 * created, paused or deleted on a read.
 */
export class Schedules extends BrowseScreen {
  #busy = false;
  #notice = '';
  /** The rows' schedules by ID, as last read. */
  #schedules = new Map<string, Schedule>();

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly agent: PlatformAgent,
    private readonly resourceId: string,
    private readonly handlers: SchedulesHandlers,
  ) {
    super(env, {
      crumb: `Schedules · ${clean(agent.name)}`,
      noun: 'schedules',
      empty: 'No schedules. Ctrl+N gives this agent standing work, such as a nightly triage pass.',
      widths: [16, 7, 12],
      header: ['name', 'status', 'cadence', 'next'],
      load: async () => ({
        rows: (await project.schedules.list({ agentId: agent.id }))
          .filter((row): row is Schedule => 'agentId' in row)
          .map(row => this.#row(row)),
      }),
      keys: [
        { key: 'ctrl+n', label: 'Ctrl+N new', always: true, run: () => this.#create() },
        {
          key: ' ',
          label: 'Space pause/resume',
          applies: row => this.#schedule(row)?.status !== 'completed',
          run: row => this.#toggle(this.#schedule(row)),
        },
        { key: 'f', label: 'f fire now', run: row => this.#fireNow(this.#schedule(row)) },
        { key: 'x', label: 'x delete', run: row => this.#delete(this.#schedule(row)) },
        {
          key: 't',
          label: 't thread',
          applies: row => Boolean(this.#schedule(row)?.threadId),
          run: row => this.handlers.onThread(this.#schedule(row)!.threadId!),
        },
      ],
    });
    this.visible = true;
  }

  #schedule(row: BrowseRow | undefined) {
    return row ? this.#schedules.get(row.id) : undefined;
  }

  protected note(): string {
    return this.#notice || 'Standing work: each fire wakes the agent with its prompt in one thread of yours.';
  }

  override handleKey(data: string): boolean {
    if (this.#busy) return true;
    if (this.#notice && !this.editor) this.#notice = '';
    return super.handleKey(data);
  }

  #say(text: string) {
    this.#notice = text;
    this.changed();
  }

  #row(schedule: Schedule): BrowseRow {
    this.#schedules.set(schedule.id, schedule);
    const name = clean(schedule.name ?? schedule.id);
    const cadence = schedule.cron ? clean(schedule.cron) : `once ${formatTime(iso(schedule.runAt))}`;
    const zone = schedule.timezone ? ` (${clean(schedule.timezone)})` : '';
    return {
      id: schedule.id,
      name,
      status: tone(schedule.status),
      cells: [
        name,
        clean(schedule.status),
        cadence,
        schedule.status === 'active' ? formatUntil(schedule.nextFireAt) : '—',
      ],
      details: [
        ['ID', clean(schedule.id)],
        ['Status', clean(schedule.status)],
        ['Cadence', `${cadence}${zone}`],
        ['Next fire', schedule.status === 'active' ? `${formatTime(iso(schedule.nextFireAt))} UTC` : '—'],
        ['Last fire', schedule.lastFireAt ? formatAgo(iso(schedule.lastFireAt)) : 'never'],
        ['Thread', orDash(schedule.threadId)],
      ],
      more: width => [
        '',
        paint('Prompt', { color: this.env.theme.muted }),
        ...wrapLines(clean(schedule.prompt), width),
      ],
      open: () => this.#history(schedule),
      openLabel: 'Enter fires',
    };
  }

  #history(schedule: Schedule): Level {
    return {
      crumb: 'fires',
      noun: 'fires',
      empty: 'No fires yet.',
      widths: [20, 12],
      header: ['fired', 'outcome', 'run'],
      load: async () => ({
        rows: (await this.project.schedules.listTriggers(schedule.id)).map(trigger => this.#fire(trigger)),
      }),
    };
  }

  #fire(trigger: PlatformScheduleTrigger): BrowseRow {
    const fired = formatTime(iso(trigger.actualFireAt));
    const late = trigger.actualFireAt - trigger.scheduledFireAt;
    return {
      id: trigger.id ?? `${trigger.scheduledFireAt}`,
      name: fired,
      status: trigger.error ? 'failed' : 'ready',
      cells: [fired, clean(trigger.outcome), orDash(trigger.runId)],
      details: [
        ['Due', `${formatTime(iso(trigger.scheduledFireAt))} UTC`],
        ['Fired', `${fired} UTC${late >= 60_000 ? `, ${formatDuration(late, { precision: 'm' })} late` : ''}`],
        ['Outcome', clean(trigger.outcome)],
        ['Run', orDash(trigger.runId)],
        ...(trigger.error ? ([['Error', clean(trigger.error)]] as [string, string][]) : []),
      ],
    };
  }

  #create() {
    const close = this.handlers.openDialog({
      title: `Schedule ${clean(this.agent.name)}`,
      note: 'A standing task: the agent wakes on this cadence and works the prompt in one thread of yours.',
      fields: [
        { id: 'name', label: 'Name', required: true, placeholder: 'nightly-triage' },
        { id: 'cron', label: 'Cadence (cron)', required: true, placeholder: '0 6 * * 1-5' },
        { id: 'prompt', label: 'Prompt', required: true, placeholder: 'Triage the issues opened since the last run' },
        { id: 'timezone', label: 'Time zone (optional)', placeholder: 'UTC, or an IANA zone like Europe/Berlin' },
      ],
      submitLabel: 'Schedule',
      onSubmit: async ({ values }) => {
        const threadId = `schedule-${randomUUID()}`;
        // The schedule first, so the server checks the cadence and zone before anything exists.
        const schedule = await this.project.schedules.create({
          agentId: this.agent.id,
          name: values.name!,
          cron: values.cron!,
          prompt: values.prompt!,
          ...(values.timezone ? { timezone: values.timezone } : {}),
          resourceId: this.resourceId,
          threadId,
        });
        // A fire into a missing thread deletes its schedule, so the thread must exist before the first.
        try {
          await this.agent.createThread({
            resourceId: this.resourceId,
            threadId,
            title: `Schedule · ${values.name!}`,
          });
        } catch (error) {
          await this.project.schedules.delete(schedule.id).catch(() => {});
          throw error;
        }
        close();
        this.#say(`Scheduled ${clean(schedule.name ?? schedule.id)}; next fire ${formatUntil(schedule.nextFireAt)}.`);
        this.refreshCurrent();
      },
    });
  }

  #toggle(schedule: Schedule | undefined) {
    if (!schedule || this.#busy) return;
    const name = clean(schedule.name ?? schedule.id);
    const pausing = schedule.status === 'active';
    this.#confirm(
      pausing ? `Pause ${name}?` : `Resume ${name}?`,
      pausing
        ? 'The scheduler skips it until resumed. A run already going keeps going.'
        : 'Its next fire is counted from now; fires missed while paused are not run.',
      pausing ? 'Pause' : 'Resume',
      async () => {
        await (pausing ? this.project.schedules.pause(schedule.id) : this.project.schedules.resume(schedule.id));
        this.#say(pausing ? `Paused ${name}.` : `Resumed ${name}.`);
      },
    );
  }

  #fireNow(schedule: Schedule | undefined) {
    if (!schedule || this.#busy) return;
    const name = clean(schedule.name ?? schedule.id);
    this.#confirm(
      `Fire ${name} now?`,
      'The agent runs the prompt once now, in the schedule’s thread; the cadence is unchanged.',
      'Fire',
      async () => {
        await this.project.schedules.run(schedule.id);
        this.#say(`Fired ${name}; Enter shows its fires, t its thread.`);
      },
    );
  }

  #delete(schedule: Schedule | undefined) {
    if (!schedule || this.#busy) return;
    const name = clean(schedule.name ?? schedule.id);
    this.#confirm(
      `Delete ${name}?`,
      'The schedule is removed for good; its thread and past runs stay.',
      'Delete',
      async () => {
        await this.project.schedules.delete(schedule.id);
        this.#say(`Deleted ${name}.`);
      },
    );
  }

  /** Asks in a dialog, then runs one write; a failure stays in the dialog. */
  #confirm(title: string, note: string, submitLabel: string, write: () => Promise<void>) {
    const close = this.handlers.openDialog({
      title,
      note,
      submitLabel,
      onSubmit: async () => {
        this.#busy = true;
        try {
          await write();
        } finally {
          this.#busy = false;
        }
        close();
        if (!this.disposed) this.refreshCurrent();
      },
    });
  }
}
