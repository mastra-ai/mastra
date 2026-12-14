import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage/mock';
import type { UpdateExperimentInput } from '../../../storage/types';
import { runExperiment } from '../index';

const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

const items = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `item-${index}`, input: index }));

/** A progress write sets counts but never a status; the running, final and failed writes all set one. */
const isProgress = (input: UpdateExperimentInput) => input.succeededCount !== undefined && input.status === undefined;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * A real in-memory store whose experiment updates go through `onUpdate` first, so a test can hold a
 * progress write open, slow it down or make it fail.
 */
async function setup(onUpdate: (input: UpdateExperimentInput) => Promise<void> = async () => {}) {
  const storage = new InMemoryStore();
  const experiments = (await storage.getStore('experiments'))!;
  const update = experiments.updateExperiment.bind(experiments);
  const calls: UpdateExperimentInput[] = [];
  vi.spyOn(experiments, 'updateExperiment').mockImplementation(async input => {
    calls.push(input);
    await onUpdate(input);
    return update(input);
  });
  const mastra = { getStorage: () => storage, getLogger: () => logger } as unknown as Mastra;
  return { mastra, experiments, calls };
}

/** Lets every item complete in its own progress window, so each item completion may write progress. */
function everyItemWritesProgress() {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 5_000));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('experiment progress writes', () => {
  it('keeps running items while a progress write is in flight', async () => {
    const gate = deferred();
    const { mastra, calls } = await setup(input => (isProgress(input) ? gate.promise : Promise.resolve()));
    let ran = 0;

    const run = runExperiment(mastra, {
      data: items(5),
      maxConcurrency: 1,
      task: ({ input }) => {
        ran++;
        return input;
      },
    });

    try {
      await vi.waitFor(() => expect(ran).toBe(5), { timeout: 2_000 });
      expect(calls.filter(isProgress)).toHaveLength(1);
    } finally {
      gate.resolve();
    }
    await expect(run).resolves.toMatchObject({ status: 'completed', succeededCount: 5 });
  });

  it('starts the final write only after the in-flight progress write settles', async () => {
    const gate = deferred();
    const order: string[] = [];
    const { mastra, experiments, calls } = await setup(async input => {
      if (!isProgress(input)) return;
      order.push('progress started');
      await gate.promise;
      order.push('progress settled');
    });
    let ran = 0;

    const run = runExperiment(mastra, {
      data: items(3),
      maxConcurrency: 1,
      task: ({ input }) => {
        ran++;
        return input;
      },
    });

    await vi.waitFor(() => expect(ran).toBe(3));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls.some(input => input.status === 'completed')).toBe(false);

    gate.resolve();
    const summary = await run;
    const final = calls.findIndex(input => input.status === 'completed');
    order.push(`final at call ${final}`);
    expect(order).toEqual(['progress started', 'progress settled', `final at call ${calls.length - 1}`]);
    await expect(experiments.getExperimentById({ id: summary.experimentId })).resolves.toMatchObject({
      status: 'completed',
      succeededCount: 3,
      failedCount: 0,
    });
  });

  it('starts the failed write only after the in-flight progress write settles', async () => {
    const gate = deferred();
    const { mastra, experiments, calls } = await setup(input => (isProgress(input) ? gate.promise : Promise.resolve()));
    const controller = new AbortController();

    const run = runExperiment(mastra, {
      data: items(3),
      maxConcurrency: 1,
      signal: controller.signal,
      task: ({ input }) => {
        // The next item sees the abort and fails the run through its catch path.
        if (input === 1) controller.abort();
        return input;
      },
    });

    await vi.waitFor(() => expect(calls.filter(isProgress)).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls.some(input => input.status === 'failed')).toBe(false);

    gate.resolve();
    const summary = await run;
    expect(summary.status).toBe('failed');
    expect(calls.at(-1)).toMatchObject({ status: 'failed' });
    await expect(experiments.getExperimentById({ id: summary.experimentId })).resolves.toMatchObject({
      status: 'failed',
      succeededCount: summary.succeededCount,
    });
  });

  it('starts the observer-error write only after the in-flight progress write settles', async () => {
    const gate = deferred();
    const { mastra, experiments, calls } = await setup(input => (isProgress(input) ? gate.promise : Promise.resolve()));
    let finishing = false;

    const run = runExperiment(mastra, {
      data: items(3),
      maxConcurrency: 1,
      task: ({ input }) => input,
      onEvent: event => {
        if (event.type === 'experiment.run.finished') {
          finishing = true;
          throw new Error('observer failed');
        }
      },
    });

    await vi.waitFor(() => expect(finishing).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(calls.some(input => input.status === 'failed')).toBe(false);

    gate.resolve();
    await expect(run).rejects.toThrow('observer failed');
    const failed = calls.findLast(input => input.status === 'failed');
    expect(calls.at(-1)).toBe(failed);
    const stored = await experiments.listExperiments({ pagination: { page: 0, perPage: 1 } });
    expect(stored.experiments[0]).toMatchObject({ status: 'failed', succeededCount: 3 });
  });

  it('keeps one progress write in flight and sends newer counts in one follow-up write', async () => {
    everyItemWritesProgress();
    let inFlight = 0;
    let maxInFlight = 0;
    const { mastra, calls } = await setup(async input => {
      if (!isProgress(input)) return;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 40));
      inFlight--;
    });

    const summary = await runExperiment(mastra, {
      data: items(12),
      maxConcurrency: 2,
      task: async ({ input }) => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return input;
      },
    });

    const progress = calls.filter(isProgress).map(input => input.succeededCount!);
    expect(summary.succeededCount).toBe(12);
    expect(maxInFlight).toBe(1);
    expect(progress.length).toBeGreaterThan(1);
    expect(progress.length).toBeLessThan(12);
    // Each follow-up carries the counts as they were when it was sent, so they only grow.
    for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThan(progress[i - 1]!);
  });

  it('does not fail the run when a progress write fails', async () => {
    everyItemWritesProgress();
    const { mastra, experiments, calls } = await setup(async input => {
      if (isProgress(input)) throw new Error('progress write failed');
    });

    const summary = await runExperiment(mastra, {
      data: items(4),
      maxConcurrency: 1,
      task: ({ input }) => input,
    });

    expect(calls.filter(isProgress).length).toBeGreaterThan(0);
    expect(summary).toMatchObject({ status: 'completed', succeededCount: 4 });
    await expect(experiments.getExperimentById({ id: summary.experimentId })).resolves.toMatchObject({
      status: 'completed',
      succeededCount: 4,
    });
  });
});
