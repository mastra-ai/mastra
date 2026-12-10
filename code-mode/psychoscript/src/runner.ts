// psychoscript is pinned to an exact version: a checkpoint only resumes on the build that wrote it.
import { Host, Runtime, toBytes } from 'psychoscript';
import type { Json, Run } from 'psychoscript';
import { searchCatalog, suggestNames, toolPath } from './catalog';
import type { CatalogItem, ToolDescription } from './catalog';
import { safeStringify } from './limits';

// Nothing here may import @mastra/core: this module also runs inside the worker (see `worker.ts`).

export interface CallFailure {
  name: string;
  message: string;
}

/** How a nested call ended, as the program takes it. Plain data, so it can cross to a worker. */
export type CallResult =
  | { ok: true; value: unknown }
  | ({ ok: false } & CallFailure)
  /** Parked on a suspension: the program waits until the run is suspended. */
  | { ok: 'suspended' };

/** What a nested call keeps in the snapshot, so a resumed run can start it again. */
export interface CallData {
  tool: string;
  input?: unknown;
}

/**
 * Everything a running program reaches outside the interpreter: the session on the main thread. In
 * worker mode each of these is a message between the threads, so arguments and results are data.
 */
export interface RunnerHost {
  /** Called once, when the run starts or is restored, with the metadata saved with it. */
  attach(metadata: Json): void;
  /** Counts and starts a nested call, or says why it can't start. */
  startCall(key: string, tool: string, input: unknown): CallFailure | undefined;
  /** The call's outcome. A call the host doesn't know (a restored run) is started again from `data`. */
  waitCall(key: string, data: CallData): Promise<CallResult>;
  /** The program took the call's outcome. */
  callTaken(key: string): void;
  /** The run ended without the call's outcome: stop the work. */
  cancelCall(key: string): void;
  log(line: string): void;
  /** True once the logs are capped, so later lines are not even formatted. */
  readonly logsFull: boolean;
  describe(name: string): ToolDescription;
}

export type RunOutcome = Runtime.Result | { ok: 'suspended' };

/** A run that `suspend` stopped carries its snapshot, or the error that kept it from being saved. */
export type SuspendOutcome = Runtime.Result | { ok: 'suspended'; bytes?: Uint8Array; error?: unknown };

/** One program's run, in this thread (`createRunner`) or in a worker (`createWorkerRunner`). */
export interface ProgramRunner {
  run(): Promise<RunOutcome>;
  /**
   * Stops the run and snapshots it with the host's `metadata`, read once the run has stopped so it
   * matches the snapshot (`undefined` keeps the run's own). Rejects, leaving the run running, when
   * it can't be snapshotted now.
   */
  suspend(options: {
    maxBytes: number;
    metadata: () => Json | undefined | Promise<Json | undefined>;
  }): Promise<SuspendOutcome>;
  /** Continues the run the last `suspend` stopped. */
  resume(): Promise<RunOutcome>;
  dispose(): void;
}

export interface RunnerOptions {
  /** A new program, or a checkpoint to continue. */
  start: { code: string; runId: string } | { bytes: Uint8Array };
  timeoutMs?: number;
  catalog: CatalogItem[];
  /** Stops the run. */
  signal: AbortSignal;
}

/** The tools a restored run may call: the ones it started with, kept in its metadata. */
export function narrowCatalog<T extends CatalogItem>(entries: T[], metadata: unknown): T[] {
  const saved = metadata as { v?: unknown; tools?: unknown } | null | undefined;
  if (saved?.v !== 1 || !Array.isArray(saved.tools)) return entries;
  const allowed = new Set(saved.tools);
  return entries.filter(entry => allowed.has(entry.name));
}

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

/** Runs one program in this thread, with the program's globals backed by `host`. */
export function createRunner({ start, timeoutMs, catalog, signal }: RunnerOptions, host: RunnerHost): ProgramRunner {
  let entries = catalog;
  let byName = new Map(entries.map(entry => [entry.name, entry]));
  let names = entries.map(entry => entry.name);
  let run: Run | undefined;

  const callTool = (name: string) =>
    Host.durableFn({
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

  const consoleFn = (level: 'log' | 'info' | 'debug' | 'warn' | 'error') =>
    Host.fn(args => {
      if (host.logsFull) return undefined;
      const text = args.map(formatLogArg).join(' ');
      host.log(level === 'warn' || level === 'error' ? `[${level}] ${text}` : text);
      return undefined;
    });

  const callFns = new Map<string, ReturnType<typeof callTool>>();

  const globals: Record<string, unknown> = {
    tools: Host.namespace({
      keys: path => (path.length === 0 ? names : []),
      resolve: path => {
        const name = path[0];
        const entry = path.length === 1 && name !== undefined ? byName.get(name) : undefined;
        if (!entry) {
          const shown = path.length === 1 && name !== undefined ? toolPath(name) : `tools.${path.join('.')}`;
          const suggestions = suggestNames(entries, path.join('.')).map(toolPath);
          const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(', ')}?` : '';
          return Host.missing(`${shown} is not a tool.${hint} Use search(query) to find tools.`, suggestions);
        }
        let fn = callFns.get(entry.name);
        if (!fn) {
          fn = callTool(entry.name);
          callFns.set(entry.name, fn);
        }
        return fn;
      },
    }),
    describe: Host.fn(([name]) => {
      if (typeof name !== 'string') throw Host.fail('TypeError', 'describe(name) takes a tool name string.');
      if (!byName.has(name)) {
        const suggestions = suggestNames(entries, name);
        const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.map(s => `"${s}"`).join(', ')}?` : '';
        throw Host.fail('NotFound', `No tool named "${name}".${hint} Use search(query) to find tools.`, suggestions);
      }
      return host.describe(name);
    }),
    search: Host.fn(([query, limit]) => {
      const max = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
      return searchCatalog(entries, typeof query === 'string' ? query : '', max);
    }),
    console: {
      log: consoleFn('log'),
      info: consoleFn('info'),
      debug: consoleFn('debug'),
      warn: consoleFn('warn'),
      error: consoleFn('error'),
    },
  };

  // One runtime per execution: its globals belong to this execution's session, and a checkpoint
  // resumes in any runtime with the same globals.
  const runtime = Runtime.make({
    // Called when the run starts and again on every resume, the in-place one after a checkpoint too.
    globals: current => {
      if (!run) {
        entries = narrowCatalog(entries, current.metadata);
        byName = new Map(entries.map(entry => [entry.name, entry]));
        names = entries.map(entry => entry.name);
        host.attach(current.metadata);
      }
      run = current;
      return globals;
    },
    ...(timeoutMs !== undefined ? { limits: { timeoutMs } } : {}),
    // Tool inputs cross like JSON: functions are left out, promises are awaited.
    translate: { functions: 'drop', promises: 'await' },
  });

  let program = 'bytes' in start ? runtime.resume(start.bytes) : runtime.program(start.code, { runId: start.runId });
  let running: Promise<Runtime.Outcome> | undefined;
  let suspended: Runtime.Suspended['state'] | undefined;
  const runProgram = () => (running = program.run({ signal }));

  return {
    run: runProgram,

    async suspend({ maxBytes, metadata }) {
      const outcome = await program.suspend({ maxBytes });
      await running?.catch(() => {});
      if (outcome.ok !== 'suspended') return outcome;
      // In a worker the host's state is only consistent with the run once the run has stopped: until
      // then the program keeps taking results and starting calls while the main thread reads it.
      const saved = await metadata();
      suspended =
        saved === undefined
          ? outcome.state
          : { ...outcome.state, header: { ...outcome.state.header, metadata: saved } };
      try {
        const bytes = toBytes(suspended);
        if (bytes.length > maxBytes) {
          throw new RangeError(`The snapshot is ${bytes.length} bytes, over the limit of ${maxBytes}.`);
        }
        return { ok: 'suspended', bytes };
      } catch (error) {
        return { ok: 'suspended', error };
      }
    },

    resume() {
      program = runtime.resume(suspended!);
      return runProgram();
    },

    dispose() {},
  };
}
