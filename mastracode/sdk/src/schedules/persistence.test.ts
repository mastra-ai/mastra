import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadScheduler } from './scheduler.js';
import { createFileScheduleStore } from './store.js';

const target = { threadId: 'thread-1', resourceId: 'resource-1' };
const every5m = { kind: 'every' as const, interval: { ms: 5 * 60_000, label: '5m' } };

let baseDir: string;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 15, 10, 7, 30));
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedules-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(baseDir, { recursive: true, force: true });
});

/** One Mastra Code process: a scheduler over the shared on-disk store. */
function openWindow(projectRoot = '/project-a', canRestore?: (s: { file?: { path: string } }) => boolean) {
  const deliver = vi.fn(async () => {});
  const scheduler = new ThreadScheduler({
    assemblePrompt: async schedule => ({ prompt: schedule.prompt ?? '' }),
    deliver,
    store: createFileScheduleStore({ baseDir, projectRoot }),
    ...(canRestore ? { canRestore } : {}),
  });
  return { scheduler, deliver };
}

describe('persistent schedules', () => {
  it('restores id, cadence, source and status after a restart', () => {
    const first = openWindow();
    const prompt = first.scheduler.create({ trigger: every5m, prompt: 'ping', createdBy: 'agent' }, target);
    const file = { path: '/p/check.sh', displayPath: './check.sh', mode: 'script' as const };
    const script = first.scheduler.create({ trigger: every5m, file, extraPrompt: 'extra' }, target);
    first.scheduler.pause(script.id);
    first.scheduler.stop();

    const second = openWindow();
    const restored = second.scheduler.list();
    expect(
      restored.map(s => [s.id, s.trigger.interval.label, s.prompt, s.file, s.extraPrompt, s.status, s.createdBy]),
    ).toEqual([
      [prompt.id, '5m', 'ping', undefined, undefined, 'active', 'agent'],
      [script.id, '5m', undefined, file, 'extra', 'paused', 'user'],
    ]);
  });

  it('resumes at the next boundary without replaying fires missed while closed', async () => {
    const first = openWindow();
    first.scheduler.create({ trigger: every5m, prompt: 'ping' }, target);
    first.scheduler.stop();

    // Closed across 10:10, 10:15 and 10:20.
    vi.setSystemTime(new Date(2026, 0, 15, 10, 22, 0));
    const second = openWindow();
    expect(second.deliver).not.toHaveBeenCalled();
    expect(second.scheduler.list()[0]!.nextFireAt).toBe(new Date(2026, 0, 15, 10, 25).getTime());

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(second.deliver).toHaveBeenCalledTimes(1);
  });

  it('pause and delete survive a restart', () => {
    const first = openWindow();
    const paused = first.scheduler.create({ trigger: every5m, prompt: 'a' }, target);
    const deleted = first.scheduler.create({ trigger: every5m, prompt: 'b' }, target);
    first.scheduler.pause(paused.id);
    first.scheduler.delete(deleted.id);
    first.scheduler.stop();

    const second = openWindow();
    expect(second.scheduler.list().map(s => [s.id, s.status])).toEqual([[paused.id, 'paused']]);
  });

  it('resume survives a restart and fires at the next boundary', async () => {
    const first = openWindow();
    const schedule = first.scheduler.create({ trigger: every5m, prompt: 'a' }, target);
    first.scheduler.pause(schedule.id);
    first.scheduler.resume(schedule.id);
    first.scheduler.stop();

    const second = openWindow();
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(second.deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers each boundary once when two windows share a project', async () => {
    const a = openWindow();
    a.scheduler.create({ trigger: every5m, prompt: 'ping' }, target);
    const b = openWindow();

    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(a.deliver.mock.calls.length + b.deliver.mock.calls.length).toBe(2);
  });

  it('does not fire a schedule another window deleted or paused', async () => {
    const a = openWindow();
    const doomed = a.scheduler.create({ trigger: every5m, prompt: 'doomed' }, target);
    const napping = a.scheduler.create({ trigger: every5m, prompt: 'nap' }, target);
    const b = openWindow();
    b.scheduler.delete(doomed.id);
    b.scheduler.pause(napping.id);

    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(a.deliver).not.toHaveBeenCalled();
    expect(b.deliver).not.toHaveBeenCalled();
    expect(a.scheduler.list().map(s => [s.id, s.status])).toEqual([[napping.id, 'paused']]);
  });

  it('keeps another project and corrupt records out of a session', () => {
    const a = openWindow('/project-a');
    a.scheduler.create({ trigger: every5m, prompt: 'mine' }, target);
    const other = openWindow('/project-b');
    expect(other.scheduler.list()).toEqual([]);

    const projectDir = path.join(baseDir, fs.readdirSync(baseDir)[0]!);
    fs.writeFileSync(path.join(projectDir, '00000000-0000-0000-0000-000000000000.json'), '{"file":{"mode":"script"}}');
    expect(openWindow('/project-a').scheduler.list()).toHaveLength(1);
  });

  it('does not load a script that is no longer trusted, and keeps it on disk', () => {
    const first = openWindow();
    const file = { path: '/p/check.sh', displayPath: './check.sh', mode: 'script' as const };
    const script = first.scheduler.create({ trigger: every5m, file }, target);
    first.scheduler.stop();

    expect(openWindow('/project-a', s => s.file?.path !== '/p/check.sh').scheduler.list()).toEqual([]);
    expect(
      openWindow()
        .scheduler.list()
        .map(s => s.id),
    ).toEqual([script.id]);
  });
});
