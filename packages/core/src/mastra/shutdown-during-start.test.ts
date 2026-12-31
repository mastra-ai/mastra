import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../storage';
import { MastraWorker } from '../worker';
import type { WorkerDeps } from '../worker';
import { Mastra } from './index';

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

/** A user's own worker whose init() takes long, for example while it connects to a queue. */
class SlowInitWorker extends MastraWorker {
  isRunning = false;
  initStarted = gate();
  finishInit = gate();

  constructor(readonly name: string) {
    super();
  }

  async init(deps: WorkerDeps) {
    await super.init(deps);
    this.initStarted.open();
    await this.finishInit.opened;
  }

  async start() {
    this.isRunning = true;
  }

  async stop() {
    this.isRunning = false;
  }
}

describe('shutdown() while a worker is still in init()', () => {
  it.each([
    { startedBy: 'startWorkers()', name: 'queue', begin: (mastra: Mastra) => mastra.startWorkers() },
    // Dispatching a background task starts these workers when the app never called startWorkers().
    {
      startedBy: 'a background task',
      name: 'orchestration',
      begin: (mastra: Mastra) => mastra.__ensureExecutionWorkersStarted(),
    },
  ])('does not start a worker that $startedBy was starting', async ({ name, begin }) => {
    const worker = new SlowInitWorker(name);
    const start = vi.spyOn(worker, 'start');
    const mastra = new Mastra({ logger: false, storage: new InMemoryStore(), workers: [worker] });

    const starting = begin(mastra);
    await worker.initStarted.opened;
    const stopping = mastra.shutdown({ drainTimeout: 1_000 });
    worker.finishInit.open();
    await Promise.all([starting, stopping]);

    expect(start).not.toHaveBeenCalled();
  });
});
