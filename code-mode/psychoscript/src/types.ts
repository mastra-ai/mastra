import type { ResourceLimits } from 'node:worker_threads';
import type { MastraServerCache } from '@mastra/core/cache';

/** Naming, limits, durability and isolation, shared by the standalone tool and the processor. */
export interface PsychoscriptCodeModeOptions {
  /** The tool's id and the name the model calls it by. @default 'execute' */
  id?: string;
  /** Overrides the tool description the model sees. */
  description?: string;
  limits?: PsychoscriptLimits;
  checkpoints?: PsychoscriptCheckpointOptions;
  /**
   * Where programs run. `'in-process'` runs them on the main thread. `'worker'` runs each program
   * in its own worker thread, started for each `execute` call and stopped when the program ends or
   * pauses; tools still run on the main thread, with the outer call's context. A worker program
   * that uses more than `workerOptions.memoryLimitMb`, or that stops responding for longer than
   * `limits.timeoutMs` (30 seconds when it is not set), for example in a regular-expression match
   * that runs too long, is stopped and fails without affecting the process. Starting the worker
   * adds 50 to 100 ms to each `execute` call.
   * @default 'in-process'
   */
  isolation?: 'in-process' | 'worker';
  /** Only used with `isolation: 'worker'`; setting it otherwise throws. */
  workerOptions?: PsychoscriptWorkerOptions;
}

/** Bounds on one program and on what it reports. */
export interface PsychoscriptLimits {
  /**
   * psychoscript's active-time budget for one program, in milliseconds: the time the program is
   * running, including time it waits on nested tools, added up across resumes. Time parked on an
   * approval or a nested suspend, and time between a crash and recovery, does not count. Not set by
   * default: a nested tool bounds its own work, and the run's abort signal cancels everything.
   */
  timeoutMs?: number;
  /** Most nested tool calls one program may start. The first call over it fails the whole program. @default 1000 */
  maxCalls?: number;
  /** Most nested tool calls running at once; the rest wait in order. @default 16 */
  maxConcurrentCalls?: number;
  /** Largest nested tool result, in JSON bytes. A larger one fails the whole program. No limit by default. */
  maxResultBytes?: number;
  /**
   * psychoscript's output budget, in UTF-8 bytes: the program's return value, and then its
   * console lines in what is left. A larger value becomes a string cut to the budget with a notice
   * at its end; lines past the budget are replaced by a notice line.
   * @default 64000
   */
  maxOutputBytes?: number;
  /** Largest `input` or `output` in a progress event or a `toolCalls` item, in JSON bytes. @default 4096 */
  maxEventValueBytes?: number;
  /** Total JSON bytes of `toolCalls` in the final result, which memory stores. @default 64000 */
  maxToolCallsBytes?: number;
  /**
   * psychoscript's deepest nesting for a value that crosses between the program and its tools:
   * tool inputs and outputs, and the program's return value. From 1 to 256.
   * @default 32
   */
  maxValueDepth?: number;
}

/** Where checkpoints are stored and when they are taken. */
export interface PsychoscriptCheckpointOptions {
  /**
   * Where checkpoints live. Defaults to the Mastra instance's server cache (`mastra.getServerCache()`),
   * or a cache local to this package when the tool runs without Mastra.
   *
   * With the default `InMemoryServerCache`, nested approval and nested suspend work within the same
   * process, and periodic and shutdown checkpoints stay in process memory. Resuming after a restart
   * or on another instance needs a persistent cache (Redis, Valkey, Convex). The in-memory cache
   * also keeps at most 1000 entries by default, so under heavy cache use a suspended checkpoint can
   * be evicted before its approval or resume data arrives.
   */
  cache?: MastraServerCache;
  /**
   * Checkpoint right after a nested call finishes when that tool may change something, so a
   * restart resumes past it instead of running it again. A finished mutation is only repeated after
   * a crash if the crash lands between the tool finishing and the checkpoint being saved: calls
   * stay at-least-once, with a small window.
   *
   * A tool counts as read-only only when its MCP annotations say `readOnlyHint: true` or
   * `idempotentHint: true`; a tool without annotations counts as mutating. Annotate read-only
   * tools (`createTool({ mcp: { annotations: { readOnlyHint: true } } })`) to avoid the extra
   * checkpoints. Calls that finish while a checkpoint is being taken share one follow-up checkpoint,
   * so `Promise.all` over many mutating calls costs about two.
   * @default true
   */
  onMutation?: boolean;
  /**
   * Checkpoint at least this often while nested calls keep finishing, in milliseconds; this is
   * also how long a failed checkpoint waits before the next attempt.
   * @default 5000
   */
  intervalMs?: number;
  /** How long a checkpoint of a running program is kept, in milliseconds. @default 3600000 (1 hour) */
  runningTtlMs?: number;
  /** How long a checkpoint of a program waiting for approval or resume data is kept, in milliseconds. @default 604800000 (7 days) */
  suspendedTtlMs?: number;
  /**
   * Largest psychoscript snapshot, in bytes. A larger periodic checkpoint is skipped; a larger
   * suspension fails the program. The cache stores it base64-encoded, about 4/3 of this size.
   * @default 16000000
   */
  maxBytes?: number;
}

/** Options for `isolation: 'worker'`. */
export interface PsychoscriptWorkerOptions {
  /**
   * The most memory a program may use, in megabytes: the worker's JavaScript heap, and separately
   * its binary buffers (`Uint8Array` and the like).
   * @default 128
   */
  memoryLimitMb?: number;
  /**
   * Node.js resource limits for the worker, applied over the heap limit `memoryLimitMb` sets
   * (`maxOldGenerationSizeMb`).
   */
  resourceLimits?: ResourceLimits;
}

export interface PsychoscriptToolOptions extends PsychoscriptCodeModeOptions {
  /**
   * The tools the program can call, keyed by the name it calls them by. Accepts Mastra tools
   * (`createTool`), AI SDK tools, and tools already converted by an agent.
   */
  tools: Record<string, unknown>;
}

export interface CodeModeCallError {
  message: string;
  name?: string;
}

export interface CodeModeCallStartEvent {
  type: 'data-code-mode-call';
  data: {
    /** The `execute` call the program runs in. Absent when the tool runs outside an agent. */
    toolCallId?: string;
    key: string;
    tool: string;
    status: 'running';
    input?: unknown;
    startedAt: number;
  };
  transient: true;
}

export interface CodeModeCallEndEvent {
  type: 'data-code-mode-call';
  data: {
    /** The `execute` call the program runs in. Absent when the tool runs outside an agent. */
    toolCallId?: string;
    key: string;
    tool: string;
    status: 'success' | 'error' | 'suspended';
    output?: unknown;
    error?: CodeModeCallError;
    durationMs: number;
  };
  transient: true;
}

/**
 * What a running program writes through `ctx.writer`, one per nested call start and end:
 * transient data parts, received as `tool-output` chunks of the `execute` call, and as `data-*`
 * parts by AI SDK UI streams.
 */
export type CodeModeProgressEvent = CodeModeCallStartEvent | CodeModeCallEndEvent;

/** One nested call in the final result. */
export interface CodeModeToolCall {
  key: string;
  tool: string;
  status: 'success' | 'error' | 'suspended';
  input?: unknown;
  output?: unknown;
  error?: CodeModeCallError;
  durationMs?: number;
}

/** The tool's result: what memory stores and clients receive in `tool-result`. */
export interface PsychoscriptCodeModeResult {
  success: boolean;
  result?: unknown;
  /** What the program wrote with `console`, formatted by psychoscript. Shares `limits.maxOutputBytes` with `result`. */
  logs?: string[];
  error?: { message: string; name?: string; line?: number };
  toolCalls?: CodeModeToolCall[];
  /** Nested calls left out of `toolCalls` by `limits.maxToolCallsBytes`. Absent when none were left out. */
  toolCallsOmitted?: number;
}

/**
 * The payload `execute` suspends with when a nested call suspends or needs approval. For approval,
 * core replaces the payload with its own approval record, so only a nested `suspend()` delivers it.
 */
export interface CodeModeSuspendPayload {
  type: 'code-mode-suspended';
  /** The checkpoint the resumed call continues from. */
  checkpoint: string;
  /** The nested call that suspended. */
  call: { key: string; tool: string };
  /** What the nested tool passed to `suspend()`. */
  suspendPayload?: unknown;
  /**
   * JSON Schema of the resume data the nested tool expects, for a resume form. Absent for approval
   * and for tools without a resume schema.
   */
  resumeSchema?: Record<string, unknown>;
  toolCalls?: CodeModeToolCall[];
  toolCallsOmitted?: number;
}

/** A limit that fails the whole program, even when the program catches the failing call. */
export class PsychoscriptLimitError extends Error {
  readonly option: 'maxCalls' | 'maxResultBytes';
  readonly value: number;

  constructor(option: 'maxCalls' | 'maxResultBytes', value: number, detail: string) {
    super(`Code Mode execution limit exceeded: ${option} (configured ${value}): ${detail}`);
    this.name = 'PsychoscriptLimitError';
    this.option = option;
    this.value = value;
  }
}
