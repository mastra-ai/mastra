import { Mastra } from '@mastra/core/mastra';
import { expect, it, vi } from 'vitest';
import { discoveryPair as pair } from './__tests__/intake-discovery.js';
import { DiscoveryWorker, discoveryCron } from './intake-discovery-workflow.js';
import { PlatformGithubIntegration } from './platform/github/integration.js';

it('arbitrates one clock across clients and fences writes and release from an expired owner', async () => {
  const { left, right } = await pair();
  const winners = await Promise.all([left.acquire('github', 'a', 100), right.acquire('github', 'b', 100)]);
  expect(winners.filter(Boolean)).toHaveLength(1);
  const owner = winners.find(Boolean)!.owner;
  expect(await right.acquire('github', 'next', 60101)).toBeTruthy();
  await expect(left.renew('github', owner, 60102)).rejects.toThrow('ownership');
  expect(await left.release('github', owner)).toBe(0);
  expect((await right.clock('github'))?.owner).toBe('next');
});

it('retries one target, preserves siblings and records one failure per due interval', async () => {
  const { source, launch } = await pair();
  const calls: string[] = [];
  source.scan = async (_, id, check) => {
    await check();
    calls.push(id);
    if (id === 'bad') throw Error('private-error');
  };
  source.completed = vi.fn();
  const result = await launch(true);
  expect(result.status).toBe('failed');
  expect(JSON.stringify(result)).not.toContain('private-error');
  expect(calls).toEqual(['bad', 'bad', 'bad', 'good']);
  await launch(true);
  expect(source.completed).toHaveBeenCalledExactlyOnceWith('issues', false);
  expect(calls).toHaveLength(4);
});

it('coalesces overlapping requests but retains a new request during the import and never replays it periodically', async () => {
  const { source, submit, launch, right } = await pair();
  const first = await submit('link');
  expect((await submit('link')).id).toBe(first.id);
  const seen: string[] = [];
  source.backlog = async row => {
    seen.push(row.id);
    if (seen.length === 1) await submit('link');
  };
  const run = await launch(false);
  expect(run.status).toBe('success');
  expect(JSON.stringify(run)).not.toContain('private-');
  const [next] = await right.due('github');
  expect(next?.id).not.toBe(first.id);
  expect(next?.generation).toBe(first.generation);
  await launch(false);
  await launch(true);
  expect(await right.due('github')).toEqual([]);
  expect(seen).toEqual([first.id, next?.id]);
  expect((await submit('link')).generation).not.toBe(first.generation);
  expect(discoveryCron([60000, 300000])).toBe('*/1 * * * *');
  expect(discoveryCron([90000, 300000])).toBeUndefined();
});

it('keeps exact mixed fallback intervals independent of the wall-clock minute', async () => {
  const { source, left, launch } = await pair();
  source.intervals = { issues: 60000, open: 90000 };
  const now = 1800000045000;
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    source.completed = vi.fn();
    expect((await launch(true)).status).toBe('success');
    expect((await left.clock('github'))?.next).toEqual({ issues: now + 60000, open: now + 90000 });
    time.mockReturnValue(now + 59999);
    await launch(true);
    expect(source.completed).toHaveBeenCalledTimes(2);
    time.mockReturnValue(now + 60000);
    await launch(true);
    expect(source.completed).toHaveBeenCalledTimes(3);
    expect(source.completed).toHaveBeenLastCalledWith('issues', true);
  } finally {
    time.mockRestore();
  }
});

it('renews ownership throughout a slow provider call but not between scans', async () => {
  const { source, left, right, launch } = await pair();
  source.targets = async () => ['slow'];
  const renew = vi.spyOn(left, 'renew');
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    let competitor;
    source.scan = async () => {
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(20000);
        await left.clock('github');
      }
      competitor = await right.acquire('github', 'other');
    };
    const result = await launch(true);
    expect(competitor).toBeUndefined();
    expect(result.status).toBe('success');
    const count = renew.mock.calls.length;
    expect(count).toBeGreaterThanOrEqual(4);
    await vi.advanceTimersByTimeAsync(120000);
    expect(renew).toHaveBeenCalledTimes(count);
    expect((await left.clock('github'))?.owner).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['handoff', 'unavailable'])('stops all later operations on renewal failure: %s', async mode => {
  const { source, left, right, launch } = await pair();
  source.intervals = { merge_close: 60000, issues: 60000 };
  source.targets = async () => ['repo'];
  const release = vi.spyOn(left, 'release');
  const seen: string[] = [];
  source.scan = async (op, _, check) => {
    seen.push(op);
    if (mode === 'handoff') await right.acquire('github', 'other', Date.now() + 61000);
    else vi.spyOn(left, 'renew').mockRejectedValueOnce(Error('offline'));
    await check();
    seen.push('write');
  };
  expect((await launch(true)).status).toBe('failed');
  expect(seen).toEqual(['merge_close']);
  expect(release).not.toHaveBeenCalled();
});

it.each(['disabled', 'filtered', 'no-store', 'api'])(
  'honors worker allowlists and scheduler fallback: %s',
  async mode => {
    const { source, left, workflow, mastra } = await pair();
    const storage = mastra.getStorage()!;
    if (mode === 'no-store') Reflect.deleteProperty(storage.stores, 'schedules');
    const worker = new DiscoveryWorker('factory-discovery-github', left, source, workflow);
    source.targets = async () => ['repo'];
    const scan = vi.fn(async () => {});
    source.scan = scan;
    vi.stubEnv(
      'MASTRA_WORKERS',
      mode === 'api'
        ? 'false'
        : mode === 'filtered'
          ? 'factory-discovery-github'
          : 'factory-discovery-github,scheduler',
    );
    const host = new Mastra({
      storage,
      workers: [worker],
      workflows: { [workflow.id]: workflow },
      scheduler: { enabled: mode !== 'disabled' },
      logger: false,
    });
    try {
      await host.startWorkers();
      if (mode === 'api') {
        expect(worker.isRunning).toBe(false);
        expect(scan).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(async () => expect((await left.clock('github'))?.next.issues).toBeGreaterThan(0));
      await worker.tick();
      expect(scan).toHaveBeenCalledTimes(1);
      if (mode === 'no-store') expect(await storage.getStore('schedules')).toBeFalsy();
      else expect(host.scheduler).toBeUndefined();
    } finally {
      await host.stopWorkers();
      vi.unstubAllEnvs();
    }
  },
);

it('retains a Connect repair request arriving during a scan without changing cadence afterwards', async () => {
  const { source, launch, right } = await pair();
  source.targets = async () => ['repo'];
  let calls = 0;
  source.scan = async () => {
    if (++calls === 1) await right.requestScan('github');
  };
  for (let n = 0; n < 3; n++) expect((await launch(true)).status).toBe('success');
  expect(calls).toBe(2);
});

it('backs off after failed target enumeration without delaying other clocks', async () => {
  const { source, launch, left } = await pair();
  source.targets = vi.fn().mockRejectedValue(Error('private'));
  expect((await launch(true)).status).toBe('failed');
  expect((await left.clock('github'))?.next.issues).toBeGreaterThan(Date.now());
  await launch(true);
  expect(source.targets).toHaveBeenCalledTimes(3);
});

it.each(['defaults', 'issues-only', 'independent'])(
  'runs Platform discovery through an hour with polling disabled: %s',
  async mode => {
    const { source, launch, left } = await pair();
    const start = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      vi.stubEnv('MASTRA_PLATFORM_GITHUB_POLLING_ENABLED', 'false');
      vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', 'https://platform.example.com');
      vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'fixture');
      if (mode === 'issues-only') vi.stubEnv('MASTRACODE_PLATFORM_GITHUB_PR_RECONCILE_ENABLED', 'false');
      if (mode === 'independent') vi.stubEnv('MASTRACODE_PLATFORM_GITHUB_ISSUE_RECONCILE_INTERVAL_MS', '1200000');
      source.intervals = new PlatformGithubIntegration().discoveryIntervals;
      const intervals = mode === 'issues-only'
        ? { issues: 3600000 }
        : { merge_close: 3600000, issues: mode === 'independent' ? 1200000 : 3600000, open: 300000 };
      expect(source.intervals).toEqual(intervals);
      source.targets = async () => ['repo'];
      const seen: string[] = [];
      source.scan = async operation => {
        seen.push(operation);
        if (mode === 'independent' && operation === 'merge_close' && Date.now() === start) throw Error('unavailable');
      };
      expect((await launch(true)).status).toBe(mode === 'independent' ? 'failed' : 'success');
      const clock = await left.clock('github');
      for (const [op, interval] of Object.entries(intervals)) expect(clock?.next[op]).toBe(start + interval);
      expect(seen.sort()).toEqual([...Object.keys(intervals), ...(mode === 'independent' ? ['merge_close', 'merge_close'] : [])].sort());
      for (const minute of [0, 4, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 59, 60]) {
        seen.length = 0;
        time.mockReturnValue(start + minute * 60000);
        expect((await launch(true)).status).toBe('success');
        const due = Object.entries(intervals).filter(([, interval]) => minute > 0 && (minute * 60000) % interval === 0);
        expect(seen.sort()).toEqual(due.map(([op]) => op).sort());
      }
    } finally {
      time.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);
