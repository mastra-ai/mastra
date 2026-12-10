import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import type { Json, Runtime } from 'psychoscript';
import type { CatalogItem, ToolDescription } from '../catalog';
import { safeStringify } from '../limits';
import type {
  CallData,
  CallFailure,
  CallResult,
  ProgramRunner,
  RunnerHost,
  RunnerOptions,
  RunOutcome,
  SuspendOutcome,
} from '.';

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

type Deferred<T> = ReturnType<typeof deferred<T>>;

/** How the worker ended: a result the program fails with, or an error `execute` throws. */
type Ended = { result: Runtime.Result } | { error: Error };

/** The worker entry next to this module: `worker-entry.js` or `.cjs` when built, `.ts` from source. */
function workerFile(): URL {
  return new URL(`./worker-entry${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
}

/** Ends a program the way a failed run does, so the model reads why. */
function failed(kind: string, message: string): Runtime.Result {
  return { ok: false, error: { kind, message }, metadata: null };
}

/**
 * Runs the program in a new worker thread (see `worker-entry.ts`), with `host` on this thread. The
 * worker runs `InProcessRunner`; each `RunnerHost` call becomes a message over one `MessagePort`.
 * The worker is stopped when the program uses too much memory or stops responding, and by `dispose`.
 */
export class WorkerRunner implements ProgramRunner {
  readonly #host: RunnerHost;
  readonly #signal: AbortSignal;
  readonly #memoryLimitMb: number;
  readonly #memoryLimitBytes: number;
  readonly #port: MessagePort;
  readonly #heartbeat = new Int32Array(new SharedArrayBuffer(4));
  readonly #worker: Worker;
  readonly #watchdog: ReturnType<typeof setInterval>;
  readonly #runs = new Map<number, Deferred<RunOutcome>>();
  readonly #suspends = new Map<number, Deferred<SuspendOutcome>>();
  readonly #metadataReaders = new Map<number, () => Json | undefined | Promise<Json | undefined>>();
  readonly #failedStarts = new Map<string, CallFailure>();
  // Run 0 is the one the worker starts on load.
  #nextId = 1;
  #logsFullSent = false;
  #ended: Ended | undefined;

  readonly #stop = () => this.#post({ type: 'stop' });

  constructor(
    { start, timeoutMs, catalog, signal }: RunnerOptions,
    host: RunnerHost,
    { memoryLimitMb }: { memoryLimitMb: number },
  ) {
    this.#host = host;
    this.#signal = signal;
    this.#memoryLimitMb = memoryLimitMb;
    this.#memoryLimitBytes = memoryLimitMb * 1024 * 1024;
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    const items = catalog.map(({ name, description }) => ({ name, description }));
    const data: WorkerData = {
      port: port2,
      heartbeat: this.#heartbeat,
      start,
      timeoutMs,
      catalog: items,
      described: Object.fromEntries(items.map(item => [item.name, host.describe(item.name)])),
      memoryLimitBytes: this.#memoryLimitBytes,
    };
    this.#worker = new Worker(workerFile(), {
      workerData: data,
      transferList: [port2],
      // The heap cap; binary buffers live outside it and the worker checks those itself.
      resourceLimits: { maxOldGenerationSizeMb: memoryLimitMb },
    });

    if (signal.aborted) this.#stop();
    else signal.addEventListener('abort', this.#stop, { once: true });

    this.#watchdog = this.#startWatchdog(timeoutMs ?? DEFAULT_UNRESPONSIVE_MS);

    this.#worker.on('error', error => {
      if ((error as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY') this.#memoryExceeded();
      else this.#end({ error });
    });
    this.#worker.on('exit', code => {
      if (code === MEMORY_EXIT_CODE) this.#memoryExceeded();
      else this.#end({ error: new Error(`The Code Mode worker exited unexpectedly with code ${code}.`) });
    });
    this.#port.on('message', (message: FromWorker) => this.#onMessage(message));
  }

  // The worker starts the program as soon as it loads.
  run(): Promise<RunOutcome> {
    return this.#awaitRun(0);
  }

  suspend({ maxBytes, metadata }: Parameters<ProgramRunner['suspend']>[0]): Promise<SuspendOutcome> {
    if (this.#ended) return this.#afterEnd(this.#ended);
    const id = this.#nextId++;
    const pending = deferred<SuspendOutcome>();
    this.#suspends.set(id, pending);
    this.#metadataReaders.set(id, metadata);
    this.#post({ type: 'suspend', id, maxBytes });
    return pending.promise;
  }

  resume(): Promise<RunOutcome> {
    const run = this.#nextId++;
    const promise = this.#awaitRun(run);
    if (!this.#ended) this.#post({ type: 'resume', run });
    return promise;
  }

  dispose(): void {
    if (this.#ended) return;
    this.#ended = { result: failed('Interrupted', 'The program was stopped.') };
    this.#shutDown();
  }

  #post(message: ToWorker) {
    this.#port.postMessage(message);
  }

  #shutDown() {
    clearInterval(this.#watchdog);
    this.#signal.removeEventListener('abort', this.#stop);
    this.#port.close();
    void this.#worker.terminate();
  }

  /** The worker is gone: every pending run and snapshot ends with `outcome`. */
  #end(outcome: Ended) {
    if (this.#ended) return;
    this.#ended = outcome;
    this.#shutDown();
    for (const pending of [...this.#runs.values(), ...this.#suspends.values()]) {
      if ('result' in outcome) pending.resolve(outcome.result);
      else pending.reject(outcome.error);
    }
    this.#runs.clear();
    this.#suspends.clear();
    this.#metadataReaders.clear();
  }

  #memoryExceeded() {
    this.#end({
      result: failed(
        'MemoryLimitExceeded',
        `The program used more than ${this.#memoryLimitMb} MB of memory and was stopped.`,
      ),
    });
  }

  // A worker blocked in one operation (a regular-expression match) can't time itself out. Its
  // heartbeat stops, and once it has been silent longer than the program's whole time budget, the
  // program is over budget anyway. Counting from the first beat leaves the worker's startup out.
  #startWatchdog(unresponsiveMs: number) {
    let beats = 0;
    let quietSince = Date.now();
    let measuring = false;
    const watchdog = setInterval(() => {
      // Binary buffers live outside the heap limit. Node.js reads the worker's memory with an
      // interrupt, so this works while the program keeps the worker busy (Node.js 22.16 and later).
      if (!measuring && typeof this.#worker.getHeapStatistics === 'function') {
        measuring = true;
        this.#worker.getHeapStatistics().then(
          stats => {
            measuring = false;
            const external = (stats as { external_memory?: number }).external_memory ?? 0;
            if (external > this.#memoryLimitBytes) this.#memoryExceeded();
          },
          () => {},
        );
      }
      const count = Atomics.load(this.#heartbeat, 0);
      if (count !== beats) {
        beats = count;
        quietSince = Date.now();
      } else if (beats > 0 && Date.now() - quietSince > unresponsiveMs) {
        this.#end({
          result: failed(
            'TimeoutExceeded',
            `The program stopped responding for more than ${unresponsiveMs} ms and was stopped. ` +
              'A single operation, such as a regular-expression match on a long string, ran too long.',
          ),
        });
      }
    }, HEARTBEAT_MS);
    watchdog.unref();
    return watchdog;
  }

  #onMessage(message: FromWorker) {
    const host = this.#host;
    switch (message.type) {
      case 'attach':
        host.attach(message.metadata);
        break;
      case 'start': {
        // The worker can't wait for this answer; a call that can't start fails when it is awaited.
        const failure = host.startCall(message.key, message.tool, message.input);
        if (failure) this.#failedStarts.set(message.key, failure);
        break;
      }
      case 'wait': {
        const failure = this.#failedStarts.get(message.key);
        void (
          failure ? Promise.resolve<CallResult>({ ok: false, ...failure }) : host.waitCall(message.key, message.data)
        ).then(result => {
          if (this.#ended) return;
          try {
            this.#post({ type: 'waited', id: message.id, result });
          } catch {
            // A value structured clone can't copy (a function inside it): send it as JSON instead.
            const value = result.ok === true ? JSON.parse(safeStringify(result.value) ?? 'null') : undefined;
            this.#post({ type: 'waited', id: message.id, result: result.ok === true ? { ok: true, value } : result });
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
        if (host.logsFull && !this.#logsFullSent) {
          this.#logsFullSent = true;
          this.#post({ type: 'logs-full' });
        }
        break;
      case 'ran': {
        const pending = this.#runs.get(message.run);
        this.#runs.delete(message.run);
        if (message.error) pending?.reject(toError(message.error));
        else pending?.resolve(message.outcome!);
        break;
      }
      case 'paused': {
        const read = this.#metadataReaders.get(message.id);
        void Promise.resolve(read?.()).then(metadata => {
          if (!this.#ended) this.#post({ type: 'metadata', id: message.id, metadata });
        });
        break;
      }
      case 'suspended': {
        const pending = this.#suspends.get(message.id);
        this.#suspends.delete(message.id);
        this.#metadataReaders.delete(message.id);
        if (message.error) pending?.reject(toError(message.error));
        else pending?.resolve(message.outcome!);
        break;
      }
    }
  }

  #afterEnd(outcome: Ended) {
    return 'result' in outcome ? Promise.resolve(outcome.result) : Promise.reject(outcome.error);
  }

  #awaitRun(run: number): Promise<RunOutcome> {
    if (this.#ended) return this.#afterEnd(this.#ended);
    const pending = deferred<RunOutcome>();
    this.#runs.set(run, pending);
    return pending.promise;
  }
}
