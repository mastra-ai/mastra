import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import type { Json, Runtime } from 'psychoscript';
import type { CatalogItem, ToolDescription } from './catalog';
import { safeStringify } from './limits';
import type {
  CallData,
  CallFailure,
  CallResult,
  ProgramRunner,
  RunnerHost,
  RunnerOptions,
  RunOutcome,
  SuspendOutcome,
} from './runner';

/** How often the worker checks its memory and signals it is responsive, in milliseconds. */
export const HEARTBEAT_MS = 20;
/** The exit code of a worker that stopped itself for using too much binary-buffer memory. */
export const MEMORY_EXIT_CODE = 70;
/** How long a worker may go without responding when `timeoutMs` is not set. */
const DEFAULT_UNRESPONSIVE_MS = 30_000;

export interface WorkerData {
  port: MessagePort;
  /** Counter the worker bumps every `HEARTBEAT_MS`. Shared memory, so the main thread reads it even while its own event loop is busy. */
  heartbeat: Int32Array;
  start: RunnerOptions['start'];
  timeoutMs: number | undefined;
  catalog: CatalogItem[];
  /** Every tool's description: `describe()` is synchronous, so the worker can't ask for one. */
  described: Record<string, ToolDescription>;
  memoryLimitBytes: number;
}

/** Messages from the main thread to the worker. */
export type ToWorker =
  | { type: 'waited'; id: number; result: CallResult }
  | { type: 'logs-full' }
  | { type: 'suspend'; id: number; maxBytes: number }
  | { type: 'metadata'; id: number; metadata: Json | undefined }
  | { type: 'resume'; run: number }
  | { type: 'stop' };

/** Messages from the worker to the main thread, one for each `RunnerHost` call and each runner reply. */
export type FromWorker =
  | { type: 'attach'; metadata: Json }
  | { type: 'start'; key: string; tool: string; input: unknown }
  | { type: 'wait'; id: number; key: string; data: CallData }
  | { type: 'taken'; key: string }
  | { type: 'cancel'; key: string }
  | { type: 'log'; line: string }
  | { type: 'ran'; run: number; outcome?: RunOutcome; error?: CallFailure }
  /** The run stopped for snapshot `id`; everything it did before is in the messages before this one. */
  | { type: 'paused'; id: number }
  | { type: 'suspended'; id: number; outcome?: SuspendOutcome; error?: CallFailure };

/** An error as data, to cross between the threads. */
export function errorData(error: unknown): CallFailure {
  const { name, message } = (error ?? {}) as Partial<Error>;
  return {
    name: typeof name === 'string' ? name : 'Error',
    message: typeof message === 'string' ? message : String(error),
  };
}

function toError({ name, message }: CallFailure): Error {
  return Object.assign(new Error(message), { name });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The worker entry next to this module: `worker.js` or `worker.cjs` when built, `worker.ts` from source. */
function workerFile(): URL {
  return new URL(`./worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
}

/** Ends a program the way a failed run does, so the model reads why. */
function failed(kind: string, message: string): Runtime.Result {
  return { ok: false, error: { kind, message }, metadata: null };
}

/**
 * Runs the program in a new worker thread (see `worker.ts`), with `host` on this thread. The worker
 * runs the same runner as in-process mode; each `RunnerHost` call becomes a message over one
 * `MessagePort`. The worker is stopped when the program uses too much memory or stops responding,
 * and by `dispose`.
 */
export function createWorkerRunner(
  { start, timeoutMs, catalog, signal, memoryLimitMb }: RunnerOptions & { memoryLimitMb: number },
  host: RunnerHost,
): ProgramRunner {
  const { port1: port, port2 } = new MessageChannel();
  const heartbeat = new Int32Array(new SharedArrayBuffer(4));
  const items = catalog.map(({ name, description }) => ({ name, description }));
  const data: WorkerData = {
    port: port2,
    heartbeat,
    start,
    timeoutMs,
    catalog: items,
    described: Object.fromEntries(items.map(item => [item.name, host.describe(item.name)])),
    memoryLimitBytes: memoryLimitMb * 1024 * 1024,
  };
  const worker = new Worker(workerFile(), {
    workerData: data,
    transferList: [port2],
    // The heap cap; binary buffers live outside it and the worker checks those itself.
    resourceLimits: { maxOldGenerationSizeMb: memoryLimitMb },
  });

  const post = (message: ToWorker) => port.postMessage(message);
  const runs = new Map<number, ReturnType<typeof deferred<RunOutcome>>>();
  const suspends = new Map<number, ReturnType<typeof deferred<SuspendOutcome>>>();
  const metadataReaders = new Map<number, () => Json | undefined | Promise<Json | undefined>>();
  const failedStarts = new Map<string, CallFailure>();
  // Run 0 is the one the worker starts on load.
  let nextId = 1;
  let logsFullSent = false;
  let ended: { result: Runtime.Result } | { error: Error } | undefined;

  const stop = () => post({ type: 'stop' });
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });

  const shutDown = () => {
    clearInterval(watchdog);
    signal.removeEventListener('abort', stop);
    port.close();
    void worker.terminate();
  };

  /** The worker is gone: every pending run and snapshot ends with `outcome`. */
  const end = (outcome: NonNullable<typeof ended>) => {
    if (ended) return;
    ended = outcome;
    shutDown();
    for (const pending of [...runs.values(), ...suspends.values()]) {
      if ('result' in outcome) pending.resolve(outcome.result);
      else pending.reject(outcome.error);
    }
    runs.clear();
    suspends.clear();
    metadataReaders.clear();
  };

  const memoryExceeded = () =>
    end({
      result: failed(
        'MemoryLimitExceeded',
        `The program used more than ${memoryLimitMb} MB of memory and was stopped.`,
      ),
    });

  // A worker blocked in one operation (a regular-expression match) can't time itself out. Its
  // heartbeat stops, and once it has been silent longer than the program's whole time budget, the
  // program is over budget anyway. Counting from the first beat leaves the worker's startup out.
  const unresponsiveMs = timeoutMs ?? DEFAULT_UNRESPONSIVE_MS;
  let beats = 0;
  let quietSince = Date.now();
  let measuring = false;
  const watchdog = setInterval(() => {
    // Binary buffers live outside the heap limit. Node.js reads the worker's memory with an
    // interrupt, so this works while the program keeps the worker busy (Node.js 22.16 and later).
    if (!measuring && typeof worker.getHeapStatistics === 'function') {
      measuring = true;
      worker.getHeapStatistics().then(
        stats => {
          measuring = false;
          const external = (stats as { external_memory?: number }).external_memory ?? 0;
          if (external > data.memoryLimitBytes) memoryExceeded();
        },
        () => {},
      );
    }
    const count = Atomics.load(heartbeat, 0);
    if (count !== beats) {
      beats = count;
      quietSince = Date.now();
    } else if (beats > 0 && Date.now() - quietSince > unresponsiveMs) {
      end({
        result: failed(
          'TimeoutExceeded',
          `The program stopped responding for more than ${unresponsiveMs} ms and was stopped. ` +
            'A single operation, such as a regular-expression match on a long string, ran too long.',
        ),
      });
    }
  }, HEARTBEAT_MS);
  watchdog.unref();

  worker.on('error', error => {
    if ((error as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY') memoryExceeded();
    else end({ error });
  });
  worker.on('exit', code => {
    if (code === MEMORY_EXIT_CODE) memoryExceeded();
    else end({ error: new Error(`The Code Mode worker exited unexpectedly with code ${code}.`) });
  });

  port.on('message', (message: FromWorker) => {
    switch (message.type) {
      case 'attach':
        host.attach(message.metadata);
        break;
      case 'start': {
        // The worker can't wait for this answer; a call that can't start fails when it is awaited.
        const failure = host.startCall(message.key, message.tool, message.input);
        if (failure) failedStarts.set(message.key, failure);
        break;
      }
      case 'wait': {
        const failure = failedStarts.get(message.key);
        void (
          failure ? Promise.resolve<CallResult>({ ok: false, ...failure }) : host.waitCall(message.key, message.data)
        ).then(result => {
          if (ended) return;
          try {
            post({ type: 'waited', id: message.id, result });
          } catch {
            // A value structured clone can't copy (a function inside it): send it as JSON instead.
            const value = result.ok === true ? JSON.parse(safeStringify(result.value) ?? 'null') : undefined;
            post({ type: 'waited', id: message.id, result: result.ok === true ? { ok: true, value } : result });
          }
        });
        break;
      }
      case 'taken':
        host.callTaken(message.key);
        break;
      case 'cancel':
        host.cancelCall(message.key);
        break;
      case 'log':
        host.log(message.line);
        if (host.logsFull && !logsFullSent) {
          logsFullSent = true;
          post({ type: 'logs-full' });
        }
        break;
      case 'ran': {
        const pending = runs.get(message.run);
        runs.delete(message.run);
        if (message.error) pending?.reject(toError(message.error));
        else pending?.resolve(message.outcome!);
        break;
      }
      case 'paused': {
        const read = metadataReaders.get(message.id);
        void Promise.resolve(read?.()).then(metadata => {
          if (!ended) post({ type: 'metadata', id: message.id, metadata });
        });
        break;
      }
      case 'suspended': {
        const pending = suspends.get(message.id);
        suspends.delete(message.id);
        metadataReaders.delete(message.id);
        if (message.error) pending?.reject(toError(message.error));
        else pending?.resolve(message.outcome!);
        break;
      }
    }
  });

  const afterEnd = (outcome: NonNullable<typeof ended>) =>
    'result' in outcome ? Promise.resolve(outcome.result) : Promise.reject(outcome.error);

  const awaitRun = (run: number) => {
    if (ended) return afterEnd(ended);
    const pending = deferred<RunOutcome>();
    runs.set(run, pending);
    return pending.promise;
  };

  return {
    // The worker starts the program as soon as it loads.
    run: () => awaitRun(0),

    suspend({ maxBytes, metadata }) {
      if (ended) return afterEnd(ended);
      const id = nextId++;
      const pending = deferred<SuspendOutcome>();
      suspends.set(id, pending);
      metadataReaders.set(id, metadata);
      post({ type: 'suspend', id, maxBytes });
      return pending.promise;
    },

    resume() {
      const run = nextId++;
      const promise = awaitRun(run);
      if (!ended) post({ type: 'resume', run });
      return promise;
    },

    dispose() {
      if (ended) return;
      ended = { result: failed('Interrupted', 'The program was stopped.') };
      shutDown();
    },
  };
}
