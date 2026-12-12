/**
 * Durable storage for `/schedules`.
 *
 * Each schedule is one JSON file, so two Mastra Code windows on the same
 * project never overwrite each other's records. A fire boundary is claimed by
 * creating a file exclusively, so only one window delivers each boundary.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ScheduleFile, ScheduleTrigger, ThreadSchedule } from './scheduler.js';

/** Claims older than this can no longer collide with a live boundary and are removed. */
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;

/** What survives a restart. `nextFireAt` is not stored: a restored schedule resumes at the next clock boundary. */
export type StoredSchedule = Omit<ThreadSchedule, 'nextFireAt'>;

export type ScheduleStore = {
  /** Every stored schedule for this project. Unreadable or malformed records are skipped. */
  list(): StoredSchedule[];
  /** One stored schedule, or `undefined` when another window deleted it. */
  read(id: string): StoredSchedule | undefined;
  write(schedule: StoredSchedule): void;
  remove(id: string): void;
  /** True for exactly one caller per `(id, boundary)`, across processes. */
  claim(id: string, boundary: number): boolean;
};

function isFile(value: unknown): value is ScheduleFile {
  const file = value as ScheduleFile | undefined;
  return (
    !!file &&
    typeof file.path === 'string' &&
    typeof file.displayPath === 'string' &&
    (file.mode === 'script' || file.mode === 'prompt')
  );
}

function isTrigger(value: unknown): value is ScheduleTrigger {
  const trigger = value as ScheduleTrigger | undefined;
  const interval = trigger?.interval;
  return (
    trigger?.kind === 'every' &&
    !!interval &&
    typeof interval.ms === 'number' &&
    Number.isFinite(interval.ms) &&
    typeof interval.label === 'string'
  );
}

/** Narrow parsed JSON to a schedule; anything else is treated as corrupt. */
export function parseStoredSchedule(value: unknown): StoredSchedule | undefined {
  const record = value as Partial<StoredSchedule> | null;
  if (!record || typeof record !== 'object') return undefined;
  if (typeof record.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(record.id)) return undefined;
  if (typeof record.threadId !== 'string' || typeof record.resourceId !== 'string') return undefined;
  if (!isTrigger(record.trigger)) return undefined;
  if (record.createdBy !== 'user' && record.createdBy !== 'agent') return undefined;
  if (record.status !== 'active' && record.status !== 'paused') return undefined;
  if (typeof record.createdAt !== 'number') return undefined;
  const hasPrompt = typeof record.prompt === 'string' && record.prompt.trim() !== '';
  if (hasPrompt === (record.file !== undefined)) return undefined;
  if (record.file !== undefined && !isFile(record.file)) return undefined;
  if (record.extraPrompt !== undefined && typeof record.extraPrompt !== 'string') return undefined;
  return {
    id: record.id,
    threadId: record.threadId,
    resourceId: record.resourceId,
    trigger: { kind: 'every', interval: { ms: record.trigger.interval.ms, label: record.trigger.interval.label } },
    ...(hasPrompt ? { prompt: record.prompt } : {}),
    ...(record.file ? { file: { ...record.file } } : {}),
    ...(record.extraPrompt ? { extraPrompt: record.extraPrompt } : {}),
    createdBy: record.createdBy,
    status: record.status,
    createdAt: record.createdAt,
  };
}

/**
 * Stores schedules under `<baseDir>/<project hash>/`. The hash keeps one
 * project's schedules out of another project's session.
 */
export function createFileScheduleStore(options: {
  baseDir: string;
  projectRoot: string;
  now?: () => number;
}): ScheduleStore {
  const projectKey = createHash('sha256').update(path.resolve(options.projectRoot)).digest('hex').slice(0, 16);
  const dir = path.join(options.baseDir, projectKey);
  const claimsDir = path.join(dir, 'claims');
  const now = options.now ?? Date.now;
  const fileFor = (id: string) => path.join(dir, `${id}.json`);
  let lastPrune = 0;

  const read = (id: string): StoredSchedule | undefined => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    try {
      return parseStoredSchedule(JSON.parse(fs.readFileSync(fileFor(id), 'utf8')));
    } catch {
      return undefined;
    }
  };

  const prune = () => {
    const at = now();
    if (at - lastPrune < CLAIM_RETENTION_MS) return;
    lastPrune = at;
    try {
      for (const name of fs.readdirSync(claimsDir)) {
        const file = path.join(claimsDir, name);
        if (at - fs.statSync(file).mtimeMs > CLAIM_RETENTION_MS) fs.rmSync(file, { force: true });
      }
    } catch {
      // Pruning is best effort.
    }
  };

  return {
    list() {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return [];
      }
      return names
        .filter(name => name.endsWith('.json'))
        .map(name => read(name.slice(0, -'.json'.length)))
        .filter((schedule): schedule is StoredSchedule => schedule !== undefined)
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    read,
    write(schedule) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${fileFor(schedule.id)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(schedule), { mode: 0o600 });
      fs.renameSync(tmp, fileFor(schedule.id));
    },
    remove(id) {
      fs.rmSync(fileFor(id), { force: true });
    },
    claim(id, boundary) {
      fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
      prune();
      try {
        fs.closeSync(fs.openSync(path.join(claimsDir, `${id}-${boundary}`), 'wx', 0o600));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
  };
}
