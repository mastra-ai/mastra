/**
 * Setup file for the `worker` test project: every tool and processor the suites create runs its
 * programs with `isolation: 'worker'`, so the whole suite covers both modes. After each test, every
 * worker a test started must have exited.
 */
import { afterEach, expect, vi } from 'vitest';

/** The worker threads the tests started, and the ones still running. */
export const workers = { started: 0, live: new Set<object>() };

vi.mock('../settings', async importOriginal => {
  const actual = await importOriginal<typeof import('../settings')>();
  return {
    ...actual,
    resolveSettings: (options: Parameters<typeof actual.resolveSettings>[0]) =>
      actual.resolveSettings({ isolation: 'worker', ...options }),
  };
});

// Vitest runs the TypeScript source, so the worker starts `src/worker.ts`, which Node.js loads through tsx.
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  class Worker extends actual.Worker {
    constructor(file: string | URL, options: import('node:worker_threads').WorkerOptions = {}) {
      super(file, {
        ...options,
        execArgv: [...(options.execArgv ?? process.execArgv), '--import', import.meta.resolve('tsx')],
      });
      workers.started += 1;
      workers.live.add(this);
      this.once('exit', () => workers.live.delete(this));
    }
  }
  return { ...actual, Worker };
});

afterEach(async () => {
  await vi.waitFor(() => expect(workers.live.size).toBe(0));
});
