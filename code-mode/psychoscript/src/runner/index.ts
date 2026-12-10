import type { Json, Runtime } from 'psychoscript';
import type { CatalogItem, ToolDescription } from '../catalog';
import type { Settings } from '../settings';
import { InProcessRunner } from './in-process';
import { WorkerRunner } from './worker';

// No @mastra/core imports in this folder: the worker bundle includes it (see `worker-entry.ts`).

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

/**
 * One program's run, in this thread (`InProcessRunner`) or in a worker (`WorkerRunner`). An
 * interface rather than a base class: the implementations then import only types from here, so
 * this module can pick between them without an import cycle.
 */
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

/** The runner `settings.isolation` asks for. */
export function createProgramRunner(settings: Settings, options: RunnerOptions, host: RunnerHost): ProgramRunner {
  return settings.isolation === 'worker'
    ? new WorkerRunner(options, host, settings.workerOptions)
    : new InProcessRunner(options, host);
}
