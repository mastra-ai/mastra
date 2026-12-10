// psychoscript is pinned to an exact version: a checkpoint only resumes on the build that wrote it.
import { Host, Runtime, toBytes } from 'psychoscript';
import type { Json, Run } from 'psychoscript';
import { narrowCatalog, searchCatalog, suggestNames, toolPath } from '../catalog';
import type { CatalogItem } from '../catalog';
import { safeStringify } from '../limits';
import type { CallData, ProgramRunner, RunnerHost, RunnerOptions, RunOutcome, SuspendOutcome } from '.';

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  return safeStringify(value) ?? String(value);
}

/** Rejects when `signal` aborts; psychoscript aborts a call's signal when it suspends or ends the run. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/**
 * Runs one program in this thread, with the program's globals backed by `host`. Also what runs
 * inside the worker in worker mode, with a host that relays to the main thread.
 */
export class InProcessRunner implements ProgramRunner {
  readonly #host: RunnerHost;
  readonly #signal: AbortSignal;
  #entries: CatalogItem[];
  #byName: Map<string, CatalogItem>;
  #names: string[];
  #run: Run | undefined;
  readonly #callFns = new Map<string, ReturnType<typeof Host.durableFn>>();
  readonly #runtime: Runtime.Runtime;
  #program: Runtime.Program;
  #running: Promise<Runtime.Outcome> | undefined;
  #suspended: Runtime.Suspended['state'] | undefined;

  constructor({ start, timeoutMs, catalog, signal }: RunnerOptions, host: RunnerHost) {
    this.#host = host;
    this.#signal = signal;
    this.#entries = catalog;
    this.#byName = new Map(catalog.map(entry => [entry.name, entry]));
    this.#names = catalog.map(entry => entry.name);
    const globals = this.#globals();
    // One runtime per execution: its globals belong to this execution's session, and a checkpoint
    // resumes in any runtime with the same globals.
    this.#runtime = Runtime.make({
      // Called when the run starts and again on every resume, the in-place one after a checkpoint too.
      globals: current => {
        if (!this.#run) {
          this.#entries = narrowCatalog(this.#entries, current.metadata);
          this.#byName = new Map(this.#entries.map(entry => [entry.name, entry]));
          this.#names = this.#entries.map(entry => entry.name);
          host.attach(current.metadata);
        }
        this.#run = current;
        return globals;
      },
      ...(timeoutMs !== undefined ? { limits: { timeoutMs } } : {}),
      // Tool inputs cross like JSON: functions are left out, promises are awaited.
      translate: { functions: 'drop', promises: 'await' },
    });
    this.#program =
      'bytes' in start ? this.#runtime.resume(start.bytes) : this.#runtime.program(start.code, { runId: start.runId });
  }

  run(): Promise<RunOutcome> {
    return (this.#running = this.#program.run({ signal: this.#signal }));
  }

  async suspend({ maxBytes, metadata }: Parameters<ProgramRunner['suspend']>[0]): Promise<SuspendOutcome> {
    const outcome = await this.#program.suspend({ maxBytes });
    await this.#running?.catch(() => {});
    if (outcome.ok !== 'suspended') return outcome;
    // In a worker the host's state is only consistent with the run once the run has stopped: until
    // then the program keeps taking results and starting calls while the main thread reads it.
    const saved = await metadata();
    this.#suspended =
      saved === undefined ? outcome.state : { ...outcome.state, header: { ...outcome.state.header, metadata: saved } };
    try {
      const bytes = toBytes(this.#suspended);
      if (bytes.length > maxBytes) {
        throw new RangeError(`The snapshot is ${bytes.length} bytes, over the limit of ${maxBytes}.`);
      }
      return { ok: 'suspended', bytes };
    } catch (error) {
      return { ok: 'suspended', error };
    }
  }

  resume(): Promise<RunOutcome> {
    this.#program = this.#runtime.resume(this.#suspended!);
    return this.run();
  }

  dispose(): void {}

  #callTool(name: string) {
    const host = this.#host;
    return Host.durableFn({
      // Runs once per call, never on resume: the call is counted and started here, and its tool and
      // input are kept in the snapshot so a resumed run can start it again if it was still running.
      start: ([input], call) => {
        const failure = host.startCall(call.key, name, input);
        if (failure) throw Host.fail(failure.name, failure.message);
        const data: Record<string, Json> = { tool: name };
        if (input !== undefined) data.input = input as Json;
        return data;
      },
      wait: async (saved, call) => {
        const result = await Promise.race([
          host.waitCall(call.key, saved as unknown as CallData),
          untilAborted(call.signal),
        ]);
        if (result.ok === 'suspended') return untilAborted(call.signal);
        host.callTaken(call.key);
        if (result.ok) return result.value;
        throw Host.fail(result.name, result.message);
      },
      // The run ended without this call's result: stop the work.
      cancel: (_data, call) => host.cancelCall(call.key),
    });
  }

  #consoleFn(level: 'log' | 'info' | 'debug' | 'warn' | 'error') {
    return Host.fn(args => {
      if (this.#host.logsFull) return undefined;
      const text = args.map(formatLogArg).join(' ');
      this.#host.log(level === 'warn' || level === 'error' ? `[${level}] ${text}` : text);
      return undefined;
    });
  }

  #globals(): Record<string, unknown> {
    return {
      tools: Host.namespace({
        keys: path => (path.length === 0 ? this.#names : []),
        resolve: path => {
          const name = path[0];
          const entry = path.length === 1 && name !== undefined ? this.#byName.get(name) : undefined;
          if (!entry) {
            const shown = path.length === 1 && name !== undefined ? toolPath(name) : `tools.${path.join('.')}`;
            const suggestions = suggestNames(this.#entries, path.join('.')).map(toolPath);
            const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(', ')}?` : '';
            return Host.missing(`${shown} is not a tool.${hint} Use search(query) to find tools.`, suggestions);
          }
          let fn = this.#callFns.get(entry.name);
          if (!fn) {
            fn = this.#callTool(entry.name);
            this.#callFns.set(entry.name, fn);
          }
          return fn;
        },
      }),
      describe: Host.fn(([name]) => {
        if (typeof name !== 'string') throw Host.fail('TypeError', 'describe(name) takes a tool name string.');
        if (!this.#byName.has(name)) {
          const suggestions = suggestNames(this.#entries, name);
          const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.map(s => `"${s}"`).join(', ')}?` : '';
          throw Host.fail('NotFound', `No tool named "${name}".${hint} Use search(query) to find tools.`, suggestions);
        }
        return this.#host.describe(name);
      }),
      search: Host.fn(([query, limit]) => {
        const max = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
        return searchCatalog(this.#entries, typeof query === 'string' ? query : '', max);
      }),
      console: {
        log: this.#consoleFn('log'),
        info: this.#consoleFn('info'),
        debug: this.#consoleFn('debug'),
        warn: this.#consoleFn('warn'),
        error: this.#consoleFn('error'),
      },
    };
  }
}
