import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentBuildTask } from './build-queue.js';
import { QueuedEnvironmentBuilds } from './build-queue.js';
import type { ScheduleService } from './build-schedule.js';

const runEnvironmentBuild = vi.fn();
const checkEnvironmentBuild = vi.fn();
vi.mock('./build.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./build.js')>()),
  runEnvironmentBuild: (...args: unknown[]) => runEnvironmentBuild(...args),
}));
vi.mock('./build-workflow.js', () => ({
  checkEnvironmentBuild: (...args: unknown[]) => checkEnvironmentBuild(...args),
}));

function setup(
  now = new Date('2026-11-30T00:00:00Z'),
  saveTrigger?: () => Promise<'manual' | undefined>,
  schedules?: ScheduleService,
) {
  const enqueued: { task: EnvironmentBuildTask; name?: string; delaySeconds?: number }[] = [];
  const settled: unknown[] = [];
  const builds = new QueuedEnvironmentBuilds({
    queue: { enqueue: async input => void enqueued.push(input) },
    deps: async () => ({
      sandbox: undefined,
      projects: {
        getById: vi.fn(),
        claimBuildAttempt: vi.fn(),
        claimBuildStart: vi.fn(),
        renewBuildStart: vi.fn(),
        releaseBuildStart: vi.fn(),
        pinActiveTemplate: vi.fn(),
      },
      sourceControl: undefined,
    }),
    now: () => now,
    onSettled: (_id, result) => settled.push(result),
    ...(saveTrigger ? { saveTrigger } : {}),
    ...(schedules ? { schedules } : {}),
  });
  return { builds, enqueued, settled };
}

describe('QueuedEnvironmentBuilds', () => {
  it('enqueues a start for a saved change instead of building in process', async () => {
    const { builds, enqueued } = setup();
    builds.onEnvironmentSaved('p1');
    await Promise.resolve();
    expect(enqueued).toEqual([{ task: { kind: 'start', projectId: 'p1', trigger: 'settings' } }]);
    expect(runEnvironmentBuild).not.toHaveBeenCalled();
  });

  it('lets the host pick the trigger a save starts, or skip it', async () => {
    const manual = setup(undefined, async () => 'manual');
    manual.builds.onEnvironmentSaved('p1');
    await vi.waitFor(() =>
      expect(manual.enqueued).toEqual([{ task: { kind: 'start', projectId: 'p1', trigger: 'manual' } }]),
    );
    const none = setup(undefined, async () => undefined);
    none.builds.onEnvironmentSaved('p1');
    await new Promise(r => setImmediate(r));
    expect(none.enqueued).toEqual([]);
  });

  it('starts a build and queues a delayed check, re-queued while pending, settled once done', async () => {
    const { builds, enqueued, settled } = setup();
    runEnvironmentBuild.mockResolvedValueOnce({ outcome: 'started', buildId: 'b1', heads: { r: 'sha' } });
    await expect(builds.start('p1', 'manual')).resolves.toMatchObject({ buildId: 'b1' });
    const check = enqueued[0]!;
    expect(check).toMatchObject({ task: { kind: 'check', buildId: 'b1' }, delaySeconds: 15 });

    checkEnvironmentBuild.mockResolvedValueOnce({ status: 'pending' });
    await builds.handle(check.task);
    expect(enqueued[1]).toEqual({ ...check, name: 'check-b1-1', task: { ...check.task, attempt: 1 } });

    checkEnvironmentBuild.mockResolvedValueOnce({ outcome: 'started', buildId: 'b1', status: 'ready' });
    await builds.handle(check.task);
    expect(settled).toEqual([{ outcome: 'started', buildId: 'b1', status: 'ready' }]);
    await Promise.resolve();
    expect(enqueued[2]).toEqual({
      task: { kind: 'start', projectId: 'p1', trigger: 'settings', settledBuildId: 'b1' },
    });
  });

  it('goes quiet after a build settles and the save behind it changed nothing', async () => {
    const { builds, enqueued } = setup();
    checkEnvironmentBuild.mockResolvedValueOnce({ outcome: 'started', buildId: 'b1', status: 'ready' });
    await builds.handle({
      kind: 'check',
      projectId: 'p1',
      buildId: 'b1',
      heads: { r: 'sha' },
      startedAt: '2026-11-30T00:00:00Z',
    });
    await vi.waitFor(() => expect(enqueued).toHaveLength(1));
    runEnvironmentBuild.mockResolvedValueOnce({
      outcome: 'skipped',
      reason: 'unchanged',
      buildId: 'b1',
      heads: { r: 'sha' },
    });
    await builds.handle(enqueued[0]!.task);
    expect(enqueued).toHaveLength(1);
  });

  it('still polls a newer recorded build when the save behind an older settled one replays', async () => {
    const { builds, enqueued } = setup();
    runEnvironmentBuild.mockResolvedValueOnce({
      outcome: 'skipped',
      reason: 'unchanged',
      buildId: 'b2',
      heads: { r: 'sha2' },
    });
    await builds.handle({ kind: 'start', projectId: 'p1', trigger: 'settings', settledBuildId: 'b1' });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ task: { kind: 'check', buildId: 'b2', heads: { r: 'sha2' } } });
  });

  it('gives up on a build that outlives the wait', async () => {
    const { builds, settled, enqueued } = setup(new Date('2026-11-30T01:00:00Z'));
    checkEnvironmentBuild.mockResolvedValueOnce({ status: 'pending' });
    await builds.handle({
      kind: 'check',
      projectId: 'p1',
      buildId: 'b1',
      heads: {},
      startedAt: '2026-11-30T00:00:00Z',
    });
    expect(settled).toEqual([expect.objectContaining({ status: 'unknown' })]);
    expect(enqueued.every(e => e.task.kind === 'start')).toBe(true);
  });

  it('polls the recorded build when a replayed settings save finds nothing changed', async () => {
    const { builds, enqueued } = setup();
    runEnvironmentBuild.mockResolvedValueOnce({
      outcome: 'skipped',
      reason: 'unchanged',
      buildId: 'b1',
      heads: { r: 'sha' },
    });
    await builds.handle({ kind: 'start', projectId: 'p1', trigger: 'settings' });
    expect(enqueued.map(e => e.task)).toEqual([
      expect.objectContaining({ kind: 'check', buildId: 'b1', heads: { r: 'sha' } }),
    ]);
  });

  it('polls a recorded running build again when a replayed start finds it', async () => {
    const { builds, enqueued } = setup();
    runEnvironmentBuild.mockResolvedValueOnce({
      outcome: 'skipped',
      reason: 'in_progress',
      buildId: 'b1',
      heads: { r: 'sha' },
    });
    await builds.handle({ kind: 'start', projectId: 'p1', trigger: 'manual' });
    expect(enqueued).toMatchObject([{ task: { kind: 'check', buildId: 'b1', heads: { r: 'sha' } } }]);
  });

  it('settles a build once when several starts land while it runs', async () => {
    const live = new Set<string>();
    const tasks: EnvironmentBuildTask[] = [];
    const settled: unknown[] = [];
    const builds = new QueuedEnvironmentBuilds({
      queue: {
        enqueue: async ({ task, name }) => {
          if (name && live.has(name)) return;
          if (name) live.add(name);
          tasks.push(task);
        },
      },
      deps: async () => ({
        sandbox: undefined,
        projects: {
          getById: vi.fn(),
          claimBuildAttempt: vi.fn(),
          claimBuildStart: vi.fn(),
          renewBuildStart: vi.fn(),
          releaseBuildStart: vi.fn(),
          pinActiveTemplate: vi.fn(),
        },
        sourceControl: undefined,
      }),
      now: () => new Date('2026-11-30T00:00:00Z'),
      onSettled: (_id, result) => settled.push(result),
      saveTrigger: async () => undefined,
    });
    runEnvironmentBuild.mockResolvedValue({
      outcome: 'skipped',
      reason: 'in_progress',
      buildId: 'b1',
      heads: { r: 'sha' },
    });
    for (let i = 0; i < 3; i++) await builds.handle({ kind: 'start', projectId: 'p1', trigger: 'manual' });
    runEnvironmentBuild.mockReset();
    expect(tasks.filter(t => t.kind === 'check')).toHaveLength(1);

    checkEnvironmentBuild.mockResolvedValueOnce({ status: 'pending' });
    await builds.handle(tasks[0]!);
    checkEnvironmentBuild.mockResolvedValueOnce({ outcome: 'started', buildId: 'b1', status: 'ready' });
    await builds.handle(tasks[1]!);
    expect(tasks.map(t => (t.kind === 'check' ? t.attempt : t.kind))).toEqual([0, 1]);
    expect(settled).toHaveLength(1);
  });

  it('rejects a queued start the queue refuses, and names it when asked', async () => {
    const names: (string | undefined)[] = [];
    const builds = new QueuedEnvironmentBuilds({
      queue: {
        enqueue: async input => {
          names.push(input.name);
          throw new Error('queue down');
        },
      },
      deps: vi.fn(),
    });
    await expect(builds.enqueue('p1', 'schedule', { name: 'occ-1' })).rejects.toThrow('queue down');
    expect(names).toEqual(['occ-1']);
  });

  it('retries a settings start later when another run is starting a build', async () => {
    const { builds, enqueued } = setup();
    runEnvironmentBuild.mockResolvedValueOnce({ outcome: 'skipped', reason: 'starting' });
    await builds.handle({ kind: 'start', projectId: 'p1', trigger: 'settings' });
    expect(enqueued).toEqual([{ task: { kind: 'start', projectId: 'p1', trigger: 'settings' }, delaySeconds: 30 }]);
  });

  it('has no history when the sandbox keeps none', async () => {
    const { builds } = setup();
    expect(await builds.history('p1')).toBeUndefined();
  });

  it('offers schedules only when the host gives it somewhere to keep them', () => {
    expect(setup().builds.scheduleAvailable).toBe(false);
    const schedules: ScheduleService = {
      create: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      update: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      delete: vi.fn(),
    };
    const { builds } = setup(undefined, undefined, schedules);
    expect(builds.scheduleAvailable).toBe(true);
    expect(builds.schedules()).toBe(schedules);
  });
});
