/** Worker entry for `isolation: 'worker'`: runs the program with `InProcessRunner`, and relays its host over the port. */
import { workerData } from 'node:worker_threads';
import type { Json } from 'psychoscript';
import { InProcessRunner } from './in-process';
import { errorData, HEARTBEAT_MS, MEMORY_EXIT_CODE } from './worker';
import type { FromWorker, ToWorker, WorkerData } from './worker';
import type { CallResult, RunnerHost, RunOutcome } from '.';

const { port, heartbeat, start, timeoutMs, catalog, described, memoryLimitBytes } = workerData as WorkerData;
const post = (message: FromWorker, transfer?: ArrayBuffer[]) => port.postMessage(message, transfer);

// psychoscript yields to the event loop between slices, so this runs while a program does. The
// buffer check backs up the main thread's (see `WorkerRunner`) on Node.js versions without
// `worker.getHeapStatistics()`; it only runs between slices, which native-heavy code makes long.
const beat = () => {
  if (process.memoryUsage().arrayBuffers > memoryLimitBytes) process.exit(MEMORY_EXIT_CODE);
  Atomics.add(heartbeat, 0, 1);
};
// The first beat starts the main thread's watchdog, before the program can block the thread.
beat();
// The port keeps the worker alive while the program runs; the heartbeat must not.
setInterval(beat, HEARTBEAT_MS).unref();

const waits = new Map<number, (result: CallResult) => void>();
const metadataWaits = new Map<number, (metadata: Json | undefined) => void>();
let nextWait = 0;
let logsFull = false;

const host: RunnerHost = {
  attach: metadata => post({ type: 'attach', metadata }),
  startCall(key, tool, input) {
    post({ type: 'start', key, tool, input });
    return undefined;
  },
  waitCall: (key, data) =>
    new Promise(resolve => {
      const id = nextWait++;
      waits.set(id, resolve);
      post({ type: 'wait', id, key, data });
    }),
  callTaken: key => post({ type: 'taken', key }),
  cancelCall: key => post({ type: 'cancel', key }),
  log: line => post({ type: 'log', line }),
  get logsFull() {
    return logsFull;
  },
  describe: name => described[name]!,
};

const stop = new AbortController();
const runner = new InProcessRunner({ start, timeoutMs, catalog, signal: stop.signal }, host);

const report = (run: number, running: Promise<RunOutcome>) =>
  running.then(
    // The suspended state stays here, for `resume`.
    outcome => post({ type: 'ran', run, outcome: outcome.ok === 'suspended' ? { ok: 'suspended' } : outcome }),
    error => post({ type: 'ran', run, error: errorData(error) }),
  );

port.on('message', (message: ToWorker) => {
  switch (message.type) {
    case 'waited':
      waits.get(message.id)?.(message.result);
      waits.delete(message.id);
      break;
    case 'logs-full':
      logsFull = true;
      break;
    case 'metadata':
      metadataWaits.get(message.id)?.(message.metadata);
      metadataWaits.delete(message.id);
      break;
    case 'suspend':
      runner
        .suspend({
          maxBytes: message.maxBytes,
          metadata: () =>
            new Promise(resolve => {
              metadataWaits.set(message.id, resolve);
              post({ type: 'paused', id: message.id });
            }),
        })
        .then(
          outcome => {
            if (outcome.ok !== 'suspended') return post({ type: 'suspended', id: message.id, outcome });
            const { bytes, error } = outcome;
            post(
              {
                type: 'suspended',
                id: message.id,
                outcome: { ok: 'suspended', ...(bytes ? { bytes } : { error: errorData(error) }) },
              },
              bytes ? [bytes.buffer as ArrayBuffer] : undefined,
            );
          },
          error => post({ type: 'suspended', id: message.id, error: errorData(error) }),
        );
      break;
    case 'resume':
      void report(message.run, runner.resume());
      break;
    case 'stop':
      stop.abort();
      break;
  }
});

void report(0, runner.run());
