/** What a thread schedule is, how it's built, and how it's described. */
import { randomUUID } from 'node:crypto';
import type { SchedulesStorage } from '@mastra/core/storage';
import { nextFireTime, validateInterval } from './interval.js';
import type { ParsedInterval } from './interval.js';
import type { AssembledPrompt } from './prompt.js';

/** `source` attribute on fired signals; the TUI labels these turns `schedule`. */
export const SCHEDULE_SIGNAL_SOURCE = 'schedule';

/** When a schedule fires. Only recurring `every` triggers exist today. */
export type ScheduleTrigger = { kind: 'every'; interval: ParsedInterval };

/** A file a schedule runs as a script, or re-reads and sends as the prompt, on every fire. */
export type ScheduleFile = { path: string; displayPath: string; mode: 'script' | 'prompt' };

/** What to send on each fire: `prompt` text, or a `file` (plus `extraPrompt` appended after it). */
export type ThreadScheduleSource = { prompt: string } | { file: ScheduleFile; extraPrompt?: string };

export type ThreadScheduleSpec = ThreadScheduleSource & {
  trigger: ScheduleTrigger;
  /** Who is creating it: the user via `/schedules`, or the agent via its schedule tools. Defaults to `user`. */
  createdBy?: 'user' | 'agent';
};

export type ThreadSchedule = {
  id: string;
  threadId: string;
  resourceId: string;
  trigger: ScheduleTrigger;
  prompt?: string;
  file?: ScheduleFile;
  extraPrompt?: string;
  createdBy: 'user' | 'agent';
  status: 'active' | 'paused';
  /** Next boundary this schedule fires at; only meaningful while active. */
  nextFireAt: number;
  blockedLocally?: boolean;
  createdAt: number;
};

export type ThreadSchedulerOptions = {
  /** Build the prompt for one fire (runs scripts / reads files). */
  assemblePrompt: (schedule: ThreadSchedule) => Promise<AssembledPrompt>;
  /** Hand the prompt to the agent for the schedule's thread. */
  deliver: (schedule: ThreadSchedule, assembled: AssembledPrompt, isCurrent: () => boolean) => Promise<void>;
  /** A fire failed before reaching the agent. */
  onError?: (error: unknown, schedule: ThreadSchedule) => void;
  /** The store's schedules domain, if it has one. */
  schedules: SchedulesStorage | undefined;
  /**
   * In-memory store used when `schedules` can't keep threads apart. Schedulers
   * in one process share it, so a session finds its schedules when it reopens.
   */
  fallbackSchedules?: SchedulesStorage;
  /** Where this device records which schedule files it approved. */
  consentDir: string;
  projectPath: string;
  /** Whether the session has this thread selected right now. */
  isSelected: (target: Pick<ThreadSchedule, 'threadId' | 'resourceId'>) => boolean;
};

/** How late a timer may run before its fire counts as missed (sleep, stalled event loop). */
export const LATE_FIRE_GRACE_MS = 60_000;

/**
 * Outcome of a manual `run()`. `failed` means nothing reached the agent: the
 * prompt could not be built or the agent refused it.
 */
export type ScheduleRunResult =
  | { status: 'fired' }
  | { status: 'failed'; error: unknown }
  | { status: 'busy' }
  | { status: 'not-found' };

export function buildSchedule(
  spec: ThreadScheduleSpec,
  target: Pick<ThreadSchedule, 'threadId' | 'resourceId'>,
  now: number,
): ThreadSchedule {
  const { interval } = spec.trigger;
  const check = validateInterval(interval);
  if ('error' in check) {
    throw new Error(`Invalid schedule interval: ${check.error}${check.suggestion ? ` Try ${check.suggestion}.` : ''}`);
  }
  if ('prompt' in spec && !spec.prompt.trim()) throw new Error('Schedule prompt is empty.');

  const schedule: ThreadSchedule = {
    id: randomUUID(),
    threadId: target.threadId,
    resourceId: target.resourceId,
    trigger: { kind: 'every', interval: { ...interval } },
    ...('file' in spec
      ? { file: { ...spec.file }, ...(spec.extraPrompt ? { extraPrompt: spec.extraPrompt } : {}) }
      : { prompt: spec.prompt }),
    createdBy: spec.createdBy ?? 'user',
    status: 'active',
    nextFireAt: nextFireTime(interval.ms, now),
    createdAt: now,
  };
  return schedule;
}

export function shortScheduleId(id: string): string {
  return id.slice(0, 8);
}

/** One-line human summary of what a schedule sends: `run ./check.sh + "extra"`, `read notes.md`, `"prompt"`. */
export function describeScheduleSource(schedule: Pick<ThreadSchedule, 'prompt' | 'file' | 'extraPrompt'>): string {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
  if (!schedule.file) return `"${oneLine(schedule.prompt ?? '')}"`;
  const verb = schedule.file.mode === 'script' ? 'run' : 'read';
  const extra = schedule.extraPrompt ? ` + "${oneLine(schedule.extraPrompt)}"` : '';
  return `${verb} ${schedule.file.displayPath}${extra}`;
}

/**
 * Attributes on a fired schedule signal. They carry everything the transcript
 * header needs, so reloaded history renders without the process-local entry.
 */
export function scheduleSignalAttributes(
  schedule: ThreadSchedule,
  assembled: Pick<AssembledPrompt, 'outcome'> = {},
): Record<string, string> {
  return {
    source: SCHEDULE_SIGNAL_SOURCE,
    scheduleId: schedule.id,
    scheduleCadence: schedule.trigger.interval.label,
    scheduleSource: describeScheduleSource(schedule),
    scheduleCreatedBy: schedule.createdBy,
    ...(assembled.outcome ? { scheduleOutcome: assembled.outcome } : {}),
  };
}
