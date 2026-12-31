import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeScheduleSource, LATE_FIRE_GRACE_MS, scheduleSignalAttributes, shortScheduleId } from './scheduler.js';
import { ThreadScheduler } from './store.js';

const target = { threadId: 'thread-1', resourceId: 'resource-1' };
const every = (ms: number, label: string) => ({ kind: 'every' as const, interval: { ms, label } });
const every5m = { trigger: every(5 * 60_000, '5m'), prompt: 'ping' };

function setup() {
  const deliver = vi.fn(async (_schedule: unknown, _assembled: { prompt: string }) => {});
  const onError = vi.fn();
  const assemblePrompt = vi.fn(
    async (schedule: { prompt?: string }): Promise<{ prompt: string }> => ({
      prompt: schedule.prompt ?? '',
    }),
  );
  const scheduler = new ThreadScheduler({
    assemblePrompt,
    deliver,
    onError,
    schedules: undefined,
    consentDir: '/unused',
    projectPath: '/project',
    isSelected: () => true,
  });
  scheduler.activate(target.threadId, target.resourceId);
  return { scheduler, deliver, onError, assemblePrompt };
}

describe('ThreadScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 10, 7, 30));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires on clock boundaries and re-arms', async () => {
    const { scheduler, deliver } = setup();
    const schedule = await scheduler.create(every5m, target);
    expect(schedule.nextFireAt).toBe(new Date(2026, 0, 15, 10, 10).getTime());

    await vi.advanceTimersByTimeAsync(2.5 * 60_000 - 1);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: schedule.id, ...target }),
      { prompt: 'ping' },
      expect.any(Function),
    );

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(3);
    expect((await scheduler.list())[0]!.nextFireAt).toBe(new Date(2026, 0, 15, 10, 25).getTime());
  });

  it('lists the selected thread in creation order', async () => {
    const { scheduler } = setup();
    const a = await scheduler.create(every5m, target);
    await vi.advanceTimersByTimeAsync(1);
    const b = await scheduler.create({ ...every5m, prompt: 'pong' }, target);
    await expect(scheduler.create(every5m, { ...target, threadId: 'other' })).rejects.toThrow(/active thread/);
    expect((await scheduler.list({ threadId: 'thread-1' })).map(s => s.id)).toEqual([a.id, b.id]);
    expect(await scheduler.list({ threadId: 'other' })).toEqual([]);
  });

  it('delete stops future fires', async () => {
    const { scheduler, deliver } = setup();
    const schedule = await scheduler.create(every5m, target);
    expect(await scheduler.delete(schedule.id)).toBe(true);
    expect(await scheduler.delete(schedule.id)).toBe(false);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('pause skips fires and resume re-arms from now', async () => {
    const { scheduler, deliver } = setup();
    const schedule = await scheduler.create(every5m, target);
    await scheduler.pause(schedule.id);
    expect((await scheduler.list())[0]!.status).toBe('paused');
    await vi.advanceTimersByTimeAsync(20 * 60_000); // now 10:27:30
    expect(deliver).not.toHaveBeenCalled();

    await scheduler.resume(schedule.id);
    expect((await scheduler.list())[0]).toMatchObject({
      status: 'active',
      nextFireAt: new Date(2026, 0, 15, 10, 30).getTime(),
    });
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('run fires immediately without changing the cadence', async () => {
    const { scheduler, deliver } = setup();
    const schedule = await scheduler.create(every5m, target);
    await expect(scheduler.run(schedule.id)).resolves.toEqual({ status: 'fired' });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await scheduler.list())[0]!.nextFireAt).toBe(schedule.nextFireAt);
    await expect(scheduler.run('missing')).resolves.toEqual({ status: 'not-found' });
  });

  it('does not stack timer fires while a slow fire is still running', async () => {
    const { scheduler, deliver, assemblePrompt } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve({ prompt: 'slow' });
        }),
    );
    await scheduler.create({ trigger: every(60_000, '1m'), prompt: 'ping' }, target);
    await vi.advanceTimersByTimeAsync(30_000); // 10:08 fire starts and hangs
    await vi.advanceTimersByTimeAsync(60_000); // 10:09 boundary skipped
    expect(assemblePrompt).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledWith(expect.anything(), { prompt: 'slow' }, expect.any(Function));
    await vi.advanceTimersByTimeAsync(60_000); // 10:10 fires normally
    expect(assemblePrompt).toHaveBeenCalledTimes(2);
  });

  it('reports delivery failures and keeps firing', async () => {
    const { scheduler, deliver, onError } = setup();
    deliver.mockRejectedValueOnce(new Error('agent missing'));
    const schedule = await scheduler.create(every5m, target);
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'agent missing' }),
      expect.objectContaining({ id: schedule.id }),
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('does not deliver a fire whose schedule was deleted while its prompt was assembling', async () => {
    const { scheduler, deliver, assemblePrompt } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'late' }))));
    const schedule = await scheduler.create(every5m, target);
    const run = scheduler.run(schedule.id);
    await vi.advanceTimersByTimeAsync(0);
    await scheduler.delete(schedule.id);
    release();
    await run;
    expect(deliver).not.toHaveBeenCalled();
  });

  it('rejects unsupported intervals when called directly', async () => {
    const { scheduler } = setup();
    for (const ms of [0, -60_000, Number.NaN, Number.POSITIVE_INFINITY, 30_000, 90_000, 7 * 60_000, 2 * 86_400_000]) {
      await expect(scheduler.create({ trigger: every(ms, 'x'), prompt: 'ping' }, target)).rejects.toThrow(
        /Invalid schedule interval/,
      );
    }
    expect(await scheduler.list()).toEqual([]);
  });

  it('records who created a schedule', async () => {
    const { scheduler } = setup();
    expect((await scheduler.create(every5m, target)).createdBy).toBe('user');
    expect((await scheduler.create({ ...every5m, createdBy: 'agent' }, target)).createdBy).toBe('agent');
  });

  it('reports busy instead of overlapping two manual runs', async () => {
    const { scheduler, assemblePrompt, deliver } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'a' }))));
    const schedule = await scheduler.create(every5m, target);
    const first = scheduler.run(schedule.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isFiring(schedule.id)).toBe(true);
    await expect(scheduler.run(schedule.id)).resolves.toEqual({ status: 'busy' });
    release();
    await expect(first).resolves.toEqual({ status: 'fired' });
    expect(scheduler.isFiring(schedule.id)).toBe(false);
    expect(assemblePrompt).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('reports busy for a manual run while a timer fire is running, and skips the timer during a manual run', async () => {
    const { scheduler, assemblePrompt } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'a' }))));
    const schedule = await scheduler.create(every5m, target);
    await vi.advanceTimersByTimeAsync(2.5 * 60_000); // 10:10 timer fire hangs
    await expect(scheduler.run(schedule.id)).resolves.toEqual({ status: 'busy' });
    release();
    await vi.advanceTimersByTimeAsync(0);

    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'b' }))));
    const manual = scheduler.run(schedule.id); // hangs across the 10:15 boundary
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(assemblePrompt).toHaveBeenCalledTimes(2);
    release();
    await expect(manual).resolves.toEqual({ status: 'fired' });
  });

  it('skips a fire whose timer ran long after its boundary', async () => {
    const { scheduler, deliver } = setup();
    await scheduler.create(every5m, target); // due 10:10
    vi.setSystemTime(Date.now() + 17 * 60_000 + 30_000); // machine slept: the 10:10 timer runs at 10:27:30
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect((await scheduler.list())[0]!.nextFireAt).toBe(new Date(2026, 0, 15, 10, 30).getTime());
  });

  it('still fires a timer that is only slightly late', async () => {
    const { scheduler, deliver } = setup();
    await scheduler.create(every5m, target);
    vi.setSystemTime(Date.now() + LATE_FIRE_GRACE_MS - 1_000);
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('reports a manual run that never reached the agent as failed, without onError', async () => {
    const { scheduler, deliver, onError, assemblePrompt } = setup();
    const schedule = await scheduler.create(every5m, target);
    deliver.mockRejectedValueOnce(new Error('thread blocked'));
    await expect(scheduler.run(schedule.id)).resolves.toEqual({
      status: 'failed',
      error: expect.objectContaining({ message: 'thread blocked' }),
    });
    assemblePrompt.mockRejectedValueOnce(new Error('no prompt'));
    await expect(scheduler.run(schedule.id)).resolves.toMatchObject({ status: 'failed' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a manual run whose schedule was deleted mid-fire as not found', async () => {
    const { scheduler, assemblePrompt } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'x' }))));
    const schedule = await scheduler.create(every5m, target);
    const run = scheduler.run(schedule.id);
    await vi.advanceTimersByTimeAsync(0);
    await scheduler.delete(schedule.id);
    release();
    await expect(run).resolves.toEqual({ status: 'not-found' });
  });

  it('fires a paused schedule manually without resuming it', async () => {
    const { scheduler, deliver } = setup();
    const schedule = await scheduler.create(every5m, target);
    await scheduler.pause(schedule.id);
    await expect(scheduler.run(schedule.id)).resolves.toEqual({ status: 'fired' });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await scheduler.list())[0]!.status).toBe('paused');
  });

  it('rejects an empty prompt', async () => {
    const { scheduler } = setup();
    await expect(scheduler.create({ trigger: every(60_000, '1m'), prompt: '  ' }, target)).rejects.toThrow(/empty/);
  });

  it('stop drops a fire still assembling and clears its rearmed timer', async () => {
    const { scheduler, deliver, assemblePrompt } = setup();
    let release!: () => void;
    assemblePrompt.mockImplementationOnce(() => new Promise(resolve => (release = () => resolve({ prompt: 'late' }))));
    await scheduler.create(every5m, target);
    await vi.advanceTimersByTimeAsync(2.5 * 60_000);
    expect(assemblePrompt).toHaveBeenCalledOnce();
    scheduler.stop();
    expect(await scheduler.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    release();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect(assemblePrompt).toHaveBeenCalledOnce();
  });

  it('stop clears every schedule', async () => {
    const { scheduler, deliver } = setup();
    await scheduler.create(every5m, target);
    scheduler.stop();
    expect(await scheduler.list()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('describeScheduleSource', () => {
  it('describes prompt, script, and prompt-file schedules', () => {
    expect(describeScheduleSource({ prompt: 'check' })).toBe('"check"');
    expect(
      describeScheduleSource({
        file: { path: '/w/c.sh', displayPath: './c.sh', mode: 'script' },
        extraPrompt: 'Report',
      }),
    ).toBe('run ./c.sh + "Report"');
    expect(describeScheduleSource({ file: { path: '/w/p.md', displayPath: 'p.md', mode: 'prompt' } })).toBe(
      'read p.md',
    );
  });

  it('keeps a multi-line prompt on one line', () => {
    expect(describeScheduleSource({ prompt: 'Check CI\n\n  then\treport\r\nfailures ' })).toBe(
      '"Check CI then report failures"',
    );
  });

  it('keeps a multi-line script extra prompt on one line', () => {
    expect(
      describeScheduleSource({
        file: { path: '/w/c.sh', displayPath: './c.sh', mode: 'script' },
        extraPrompt: 'Summarize\nthe output\n\nbriefly',
      }),
    ).toBe('run ./c.sh + "Summarize the output briefly"');
  });

  it('shortens ids to 8 characters', () => {
    expect(shortScheduleId('0f75d166-0763-4c11-9fdc-9280aa16535c')).toBe('0f75d166');
  });
});

describe('scheduleSignalAttributes', () => {
  it('carries what the transcript header needs', () => {
    const schedule = {
      id: '0f75d166-0763-4c11-9fdc-9280aa16535c',
      threadId: 't',
      resourceId: 'r',
      trigger: every(300_000, '5m'),
      file: { path: '/w/c.sh', displayPath: './c.sh', mode: 'script' as const },
      createdBy: 'agent' as const,
      status: 'active' as const,
      nextFireAt: 0,
      createdAt: 0,
    };
    expect(scheduleSignalAttributes(schedule, { outcome: 'exit 3' })).toEqual({
      source: 'schedule',
      scheduleId: schedule.id,
      scheduleCadence: '5m',
      scheduleSource: 'run ./c.sh',
      scheduleCreatedBy: 'agent',
      scheduleOutcome: 'exit 3',
    });
  });
});
