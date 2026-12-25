import { EventEmitterPubSub } from '@mastra/core/events';
import { expect, it, vi } from 'vitest';
import { discoveryPair } from '../__tests__/intake-discovery.js';
import { DiscoveryWorker } from '../intake-discovery-workflow.js';
import { DEFAULT_GITHUB_PR_DISCOVERY_INTERVAL_MS, DEFAULT_GITHUB_RECONCILE_INTERVAL_MS } from './reconcile-worker.js';

// Repository resolution lives with the real linked-project fixtures in rules.test.ts.
// Slow renewals, handoff and failed renewal exercise the shared workflow suite.
it.each([
  { intervals: { issues: 60000 }, step: 60000, ticks: 2, expected: { issues: 2 } },
  { intervals: { merge_close: 60000, issues: 20000 }, step: 20000, ticks: 4, expected: { merge_close: 2, issues: 4 } },
  {
    intervals: { merge_close: DEFAULT_GITHUB_RECONCILE_INTERVAL_MS, open: DEFAULT_GITHUB_PR_DISCOVERY_INTERVAL_MS },
    step: 300000,
    ticks: 13,
    expected: { merge_close: 2, open: 13 },
  },
  { intervals: { merge_close: 60000, open: 60000 }, step: 60000, ticks: 3, expected: { merge_close: 3, open: 3 } },
  { intervals: { merge_close: 3600000, open: 30000 }, step: 30000, ticks: 5, expected: { merge_close: 1, open: 5 } },
])(
  'runs independent clocks for $intervals under one lease per due tick',
  async ({ intervals, step, ticks, expected }) => {
    const { source, launch, left } = await discoveryPair();
    source.intervals = { ...intervals };
    source.targets = vi.fn(async () => ['repo']);
    const scans: Record<string, number> = {};
    source.scan = async (operation, id) => {
      expect(id).toBe('repo');
      scans[operation] = (scans[operation] ?? 0) + 1;
    };
    const release = vi.spyOn(left, 'release');
    const start = Date.now();
    const time = vi.spyOn(Date, 'now');
    try {
      for (let i = 0; i < ticks; i++) {
        time.mockReturnValue(start + i * step);
        expect((await launch(true)).status).toBe('success');
      }
      expect(scans).toEqual(expected);
      expect(source.targets).toHaveBeenCalledTimes(ticks);
      expect(release).toHaveBeenCalledTimes(ticks);
    } finally {
      time.mockRestore();
    }
  },
);

it('does not scan while another replica owns discovery', async () => {
  const { source, right, launch } = await discoveryPair();
  await right.acquire('github', 'other');
  source.targets = vi.fn(async () => ['repo']);
  await launch(true);
  expect(source.targets).not.toHaveBeenCalled();
  expect((await right.clock('github'))?.owner).toBe('other');
});

it('releases the lease after provider failure', async () => {
  const { source, right, launch } = await discoveryPair();
  source.targets = async () => ['repo'];
  source.scan = async () => {
    throw Error('unavailable');
  };
  expect((await launch(true)).status).toBe('failed');
  expect(await right.acquire('github', 'next')).toBeTruthy();
});

it('runs on boot and at the configured cadence until stopped, even without a scheduler', async () => {
  const { source, left, workflow, mastra } = await discoveryPair();
  source.intervals = { merge_close: 90000 };
  source.targets = async () => ['repo'];
  const worker = new DiscoveryWorker('factory-discovery-github', left, source, workflow);
  const storage = mastra.getStorage()!;
  await worker.init({ mastra, storage, logger: mastra.getLogger(), pubsub: new EventEmitterPubSub() });
  const seen: string[] = [];
  source.scan = async operation => {
    seen.push(operation);
  };
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await worker.start();
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(i ? 90000 : 0);
      await vi.waitFor(async () => {
        expect(seen).toHaveLength(i + 1);
        expect((await left.clock('github'))?.owner).toBe('');
      });
    }
    await worker.stop();
    await vi.advanceTimersByTimeAsync(180000);
    expect(seen).toEqual(['merge_close', 'merge_close']);
    expect(worker.isRunning).toBe(false);
  } finally {
    vi.useRealTimers();
    await worker.stop();
  }
});

it('rejects a non-positive interval', async () => {
  const { source, left, workflow } = await discoveryPair();
  source.intervals = { issues: 0 };
  expect(() => new DiscoveryWorker('factory-discovery-github', left, source, workflow)).toThrow(/positive number/);
});
