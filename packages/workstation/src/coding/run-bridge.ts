/**
 * Runs Mastra Code headless in a sandbox and follows it.
 *
 * Everything goes through one primitive, a buffered shell `exec` — the Platform's sandbox exec in
 * production, a local `sh` in tests — so the commands below are exactly what a sandbox runs. A
 * run is launched in the background with its JSONL event stream written to a file; the bridge
 * reads new bytes from that file on an interval, answers tool approvals by appending to the run's
 * answers file (`mastracode --approvals-file`), and stops the run by killing its process group.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { statusOf } from '../conversation.js';

export interface CodingExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
}

export interface CodingExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a shell command to completion. `PlatformSandboxes.exec` bound to one sandbox fits this shape. */
export type CodingExec = (command: string, options?: CodingExecOptions) => Promise<CodingExecResult>;

/** Runs commands with the local `sh`, for tests and for running the bridge against this machine. */
export function localExec(baseEnv: Record<string, string | undefined> = process.env, shell = 'sh'): CodingExec {
  return (command, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(shell, ['-c', command], {
        cwd: options.cwd,
        env: { ...baseEnv, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: options.timeoutSeconds ? options.timeoutSeconds * 1000 : undefined,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', chunk => stdout.push(chunk));
      child.stderr.on('data', chunk => stderr.push(chunk));
      child.on('error', reject);
      child.on('close', code =>
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }),
      );
    });
}

export type CodingEvent =
  | { type: 'started'; runId: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_output'; toolCallId: string; output: string }
  | { type: 'tool_end'; toolCallId: string; result: unknown; isError: boolean; denied: boolean }
  | { type: 'approval'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'error'; message: string }
  /** The runner's own verdict, from its final `result` line. */
  | { type: 'result'; status: string; text: string; error?: string }
  /** The run is over. `exitCode` is the runner's; `null` when it was stopped or lost. */
  | {
      type: 'ended';
      reason: 'exited' | 'stopped' | 'sandbox_lost' | 'transport_failed';
      exitCode: number | null;
      message?: string;
    };

export interface CodingRunOptions {
  exec: CodingExec;
  prompt: string;
  /** Directory the agent works in. */
  cwd: string;
  /** The Mastra Code command. Defaults to `mastracode`. */
  runner?: string;
  /** Extra runner arguments, e.g. `--settings`. */
  runnerArgs?: string[];
  /** Environment for the runner process only. */
  env?: Record<string, string>;
  /**
   * Secret environment for the runner process only (Gateway key, git token). Never written to the
   * sandbox's filesystem, and every value is scrubbed from the events this bridge yields.
   */
  credentials?: Record<string, string>;
  /**
   * Approve every tool without asking (`--permission-mode auto`). Otherwise each tool approval is
   * an `approval` event, answered with `respondApproval`.
   */
  autonomous?: boolean;
  /** Where run directories live. Defaults to `/tmp/mastra-workstation/runs`. */
  runRoot?: string;
  /** Read interval. Defaults to 1000ms. */
  pollMs?: number;
}

export interface CodingRun extends AsyncIterable<CodingEvent> {
  readonly runId: string;
  /** Answer a pending `approval`. Rejects for an unknown tool call or an autonomous run. */
  respondApproval(toolCallId: string, approved: boolean): Promise<void>;
  /** Stop the runner and everything it started. Resolves once the run has ended. */
  abort(): Promise<void>;
  /** Resolves with the last event, once the run has ended. */
  readonly ended: Promise<Extract<CodingEvent, { type: 'ended' }>>;
}

const DEFAULT_RUN_ROOT = '/tmp/mastra-workstation/runs';
const FIRST_READ_BYTES = 256 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const TRANSPORT_RETRIES = 3;
/** Every exec but the launch is a short shell step; a stalled request must not hang the run. */
const STEP_TIMEOUT_SECONDS = 30;

/** Single-quotes a value for `sh`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function startCodingRun(options: CodingRunOptions): Promise<CodingRun> {
  const runId = randomUUID();
  const dir = `${options.runRoot ?? DEFAULT_RUN_ROOT}/${runId}`;
  const q = shellQuote;
  const args = [
    '--prompt "$WORKSTATION_PROMPT"',
    '--output jsonl',
    options.autonomous ? '--permission-mode auto' : `--approvals-file ${q(`${dir}/approvals.jsonl`)}`,
    ...(options.runnerArgs ?? []).map(q),
  ].join(' ');
  // The run gets its own process group, so stopping it reaches every process the agent started.
  // Job control (`set -m`) can't do that: dash, `/bin/sh` on Debian and Ubuntu, turns it off
  // without a terminal. `setsid` (Linux) or `perl` (macOS) leads a new group instead. The shell it
  // starts records the runner's exit code once it exits.
  const run = `${options.runner ?? 'mastracode'} ${args} > ${q(`${dir}/events.jsonl`)} 2> ${q(`${dir}/stderr.log`)} < /dev/null; echo $? > ${q(`${dir}/exit`)}`;
  const launch = [
    `mkdir -p ${q(dir)} && : > ${q(`${dir}/approvals.jsonl`)} && cd -- ${q(options.cwd)} || exit 1`,
    `if command -v setsid > /dev/null 2>&1; then setsid sh -c ${q(run)} > /dev/null 2>&1 < /dev/null &`,
    `elif command -v perl > /dev/null 2>&1; then perl -e 'setpgrp(0, 0); exec @ARGV or die' sh -c ${q(run)} > /dev/null 2>&1 < /dev/null &`,
    `else echo "Neither setsid nor perl is available to run Mastra Code in its own process group." >&2; exit 1; fi`,
    'echo $!',
  ].join('\n');
  const launched = await options.exec(launch, {
    env: { ...options.env, ...options.credentials, WORKSTATION_PROMPT: options.prompt },
  });
  const pid = Number(launched.stdout.trim());
  if (launched.exitCode !== 0 || !Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Couldn't start Mastra Code in ${options.cwd}: ${launched.stderr.trim() || 'no process id'}`);
  }
  return new RunFollower(runId, dir, pid, options);
}

class RunFollower implements CodingRun {
  readonly ended: Promise<Extract<CodingEvent, { type: 'ended' }>>;
  #resolveEnded!: (event: Extract<CodingEvent, { type: 'ended' }>) => void;
  #queue: CodingEvent[] = [];
  #wake: (() => void) | undefined;
  #closed = false;
  #offset = 0;
  #readBytes = FIRST_READ_BYTES;
  #pending = new Set<string>();
  #secrets: string[];
  /** Streamed text not yet yielded, held back by one secret's length so a split secret is whole. */
  #held: { key: string; text: string; event: (text: string) => CodingEvent } | undefined;
  #holdBack: number;
  #stopping = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #reading: Promise<void> = Promise.resolve();
  #aborting: Promise<void> | undefined;

  constructor(
    readonly runId: string,
    private readonly dir: string,
    private readonly pid: number,
    private readonly options: CodingRunOptions,
  ) {
    // Longest first, so a secret that contains another is scrubbed whole.
    // Both as written and as escaped inside a JSON string.
    this.#secrets = Object.values(options.credentials ?? {})
      .filter(value => value.length >= 8)
      .flatMap(value => [value, JSON.stringify(value).slice(1, -1)])
      .sort((a, b) => b.length - a.length);
    this.#holdBack = Math.max(0, (this.#secrets[0]?.length ?? 0) - 1);
    this.ended = new Promise(resolve => (this.#resolveEnded = resolve));
    this.#push({ type: 'started', runId });
    this.#schedule(0);
  }

  async respondApproval(toolCallId: string, approved: boolean): Promise<void> {
    if (this.options.autonomous) throw new Error('This run approves its own tools; there is nothing to answer.');
    if (!this.#pending.has(toolCallId)) throw new Error(`No approval is waiting for tool call ${toolCallId}.`);
    const answer = JSON.stringify({ toolCallId, decision: approved ? 'approve' : 'deny' });
    const result = await this.options.exec(`printf '%s\\n' "$ANSWER" >> ${shellQuote(`${this.dir}/approvals.jsonl`)}`, {
      env: { ANSWER: answer },
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
    if (result.exitCode !== 0) throw new Error(`Couldn't send the answer: ${result.stderr.trim()}`);
    this.#pending.delete(toolCallId);
  }

  abort(): Promise<void> {
    this.#aborting ??= this.#abort();
    return this.#aborting;
  }

  async #abort(): Promise<void> {
    if (this.#closed) return;
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#reading;
    if (this.#closed) return;
    try {
      // A runner that already exited has nothing to stop: report how it ended.
      const exit = await this.#read();
      if (typeof exit === 'number') return await this.#finish(exit);
      const stopped = await this.#kill();
      await this.#drain();
      this.#end(
        stopped
          ? { type: 'ended', reason: 'stopped', exitCode: null }
          : {
              type: 'ended',
              reason: 'transport_failed',
              exitCode: null,
              message: `Couldn't stop Mastra Code (process ${this.pid}); it may still be running in the sandbox.`,
            },
      );
    } catch (error) {
      this.#end(this.#transportEnd(error));
    }
  }

  /** TERMs the run's process group, gives it two seconds, KILLs what is left. True once it is gone. */
  async #kill(): Promise<boolean> {
    // `kill -SIG -PID` names the group; dash's `kill` refuses `--`.
    const group = `-${this.pid}`;
    const result = await this.options.exec(
      [
        `kill -TERM ${group} 2>/dev/null`,
        `i=0; while kill -0 ${group} 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done`,
        `kill -KILL ${group} 2>/dev/null; sleep 0.1`,
        `if kill -0 ${this.pid} 2>/dev/null || kill -0 ${group} 2>/dev/null; then echo running; else echo gone; fi`,
      ].join('\n'),
      { timeoutSeconds: STEP_TIMEOUT_SECONDS },
    );
    return result.stdout.trim() === 'gone';
  }

  /** A transport that gave up mid-run still tries to stop the runner, so nothing runs unobserved. */
  async #stopUnobserved(): Promise<boolean> {
    try {
      return await this.#kill();
    } catch {
      return false;
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<CodingEvent> {
    while (true) {
      const event = this.#queue.shift();
      if (event) {
        yield event;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>(resolve => (this.#wake = resolve));
    }
  }

  #push(event: CodingEvent): void {
    this.#queue.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }

  #end(event: Extract<CodingEvent, { type: 'ended' }>): void {
    if (this.#closed) return;
    this.#flush();
    this.#push(event);
    this.#closed = true;
    this.#wake?.();
    this.#resolveEnded(event);
  }

  #schedule(delay: number): void {
    if (this.#closed || this.#stopping) return;
    this.#timer = setTimeout(() => {
      this.#reading = this.#poll(0);
    }, delay);
  }

  async #poll(failures: number): Promise<void> {
    try {
      const exit = await this.#read();
      if (exit === undefined) return this.#schedule(this.options.pollMs ?? 1000);
      if (exit === 'lost') {
        // The runner is gone without an exit code; anything it started goes too.
        await this.#drain();
        await this.#stopUnobserved();
        this.#end({
          type: 'ended',
          reason: 'sandbox_lost',
          exitCode: null,
          message: 'Mastra Code stopped without exiting. The sandbox may have restarted.',
        });
        return;
      }
      await this.#finish(exit);
    } catch (error) {
      const status = statusOf(error);
      if (status === 404 || status === 410) {
        this.#end(this.#transportEnd(error));
        return;
      }
      if (failures + 1 >= TRANSPORT_RETRIES) {
        const end = this.#transportEnd(error);
        const stopped = await this.#stopUnobserved();
        this.#end({
          ...end,
          message: `${end.message ?? 'The sandbox stopped answering.'} ${
            stopped ? 'Mastra Code was stopped.' : 'Mastra Code may still be running in the sandbox.'
          }`,
        });
        return;
      }
      if (!this.#stopping) {
        this.#timer = setTimeout(() => {
          this.#reading = this.#poll(failures + 1);
        }, this.options.pollMs ?? 1000);
      }
    }
  }

  /** The runner has exited, so the stream is complete: read what is left, then end. */
  async #finish(exitCode: number): Promise<void> {
    await this.#drain();
    this.#end({
      type: 'ended',
      reason: 'exited',
      exitCode,
      ...(exitCode === 0 ? {} : { message: await this.#stderrTail() }),
    });
  }

  #transportEnd(error: unknown): Extract<CodingEvent, { type: 'ended' }> {
    const status = statusOf(error);
    const message = error instanceof Error ? error.message : String(error);
    return status === 404 || status === 410
      ? { type: 'ended', reason: 'sandbox_lost', exitCode: null, message: 'The sandbox is gone.' }
      : { type: 'ended', reason: 'transport_failed', exitCode: null, message: this.#scrub(message) };
  }

  /** The end of the runner's stderr, to explain a failed exit. */
  async #stderrTail(): Promise<string> {
    const result = await this.options.exec(`tail -c 2000 ${shellQuote(`${this.dir}/stderr.log`)} 2>/dev/null`, {
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
    return this.#scrub(result.stdout.trim()) || 'Mastra Code exited without saying why.';
  }

  async #drain(): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const before = [this.#offset, this.#readBytes];
      await this.#read();
      // Done once a read neither advanced nor had to grow to fit a long line.
      if (this.#offset === before[0] && this.#readBytes === before[1]) return;
    }
  }

  /**
   * Reads the next chunk of the event stream. Resolves with the runner's exit code once it has
   * exited, `'lost'` when its process is gone without one, and `undefined` while it runs.
   */
  async #read(): Promise<number | 'lost' | undefined> {
    const q = shellQuote;
    const exitFile = q(`${this.dir}/exit`);
    // Read the exit code before the stream: once it exists, every event is already on disk.
    const command = [
      `code=$(cat ${exitFile} 2>/dev/null)`,
      `if [ -z "$code" ] && ! kill -0 ${this.pid} 2>/dev/null; then code=$(cat ${exitFile} 2>/dev/null); [ -n "$code" ] || code=lost; fi`,
      `tail -c +${this.#offset + 1} ${q(`${this.dir}/events.jsonl`)} 2>/dev/null | head -c ${this.#readBytes}`,
      `printf '\\nworkstation-exit:%s\\n' "$code" >&2`,
    ].join('\n');
    const result = await this.options.exec(command, { timeoutSeconds: STEP_TIMEOUT_SECONDS });
    // A login shell can print to stderr too, so only the marked line counts.
    const marked = /^workstation-exit:(\d*|lost)$/m.exec(result.stderr);
    if (!marked)
      throw new Error(`Unexpected answer from the sandbox: ${this.#scrub(result.stderr.trim()).slice(0, 200)}`);
    this.#consume(result.stdout);
    const code = marked[1]!;
    if (!code) return undefined;
    return code === 'lost' ? 'lost' : Number(code);
  }

  #consume(chunk: string): void {
    const end = chunk.lastIndexOf('\n');
    if (end < 0) {
      // A line longer than one read: read more next time.
      if (Buffer.byteLength(chunk) >= this.#readBytes) {
        if (this.#readBytes >= MAX_READ_BYTES) {
          this.#push({ type: 'error', message: 'Skipped an event larger than 16 MB.' });
          this.#offset += Buffer.byteLength(chunk);
        } else this.#readBytes *= 4;
      }
      return;
    }
    // Only whole lines count; a multi-byte character cut by the read stays unread.
    const complete = chunk.slice(0, end + 1);
    this.#offset += Buffer.byteLength(complete);
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue;
      const event = this.#parse(line);
      if (event?.type === 'text') this.#stream('text', event.delta, delta => ({ type: 'text', delta }));
      else if (event?.type === 'tool_output') {
        const { toolCallId } = event;
        this.#stream(`tool:${toolCallId}`, event.output, output => ({ type: 'tool_output', toolCallId, output }));
      } else {
        // Anything else ends the streamed text before it.
        this.#flush();
        if (event) this.#push(event);
      }
    }
  }

  /** Yields streamed text, holding back its end until the next piece shows whether it starts a secret. */
  #stream(key: string, piece: string, event: (text: string) => CodingEvent): void {
    if (this.#held && this.#held.key !== key) this.#flush();
    const text = this.#scrub((this.#held?.text ?? '') + piece);
    const cut = Math.max(0, text.length - this.#holdBack);
    this.#held = { key, text: text.slice(cut), event };
    if (cut > 0) this.#push(event(text.slice(0, cut)));
  }

  #flush(): void {
    const held = this.#held;
    this.#held = undefined;
    if (held?.text) this.#push(held.event(this.#scrub(held.text)));
  }

  #scrub(text: string): string {
    let scrubbed = text;
    for (const secret of this.#secrets) scrubbed = scrubbed.replaceAll(secret, '[redacted]');
    return scrubbed;
  }

  #parse(line: string): CodingEvent | undefined {
    let raw: unknown;
    try {
      // Scrub the raw line so no field can carry a credential through.
      raw = JSON.parse(this.#scrub(line));
    } catch {
      // A malformed line is skipped; the run goes on.
      return undefined;
    }
    if (!isRecord(raw) || typeof raw.type !== 'string') return undefined;
    switch (raw.type) {
      case 'message_update': {
        const event = raw.event;
        if (isRecord(event) && event.type === 'text-delta' && typeof event.delta === 'string') {
          return { type: 'text', delta: event.delta };
        }
        return undefined;
      }
      case 'tool_start':
        if (typeof raw.toolCallId !== 'string') return undefined;
        return { type: 'tool_start', toolCallId: raw.toolCallId, toolName: String(raw.toolName), args: raw.args };
      case 'shell_output':
        if (typeof raw.toolCallId !== 'string' || typeof raw.output !== 'string') return undefined;
        return { type: 'tool_output', toolCallId: raw.toolCallId, output: raw.output };
      case 'tool_end':
        if (typeof raw.toolCallId !== 'string') return undefined;
        this.#pending.delete(raw.toolCallId);
        return {
          type: 'tool_end',
          toolCallId: raw.toolCallId,
          result: raw.result,
          isError: raw.isError === true,
          denied: raw.denied === true,
        };
      case 'tool_approval_required':
        if (typeof raw.toolCallId !== 'string') return undefined;
        if (this.options.autonomous) return undefined;
        this.#pending.add(raw.toolCallId);
        return { type: 'approval', toolCallId: raw.toolCallId, toolName: String(raw.toolName), args: raw.args };
      case 'error': {
        const error = raw.error;
        const message = isRecord(error) && typeof error.message === 'string' ? error.message : 'Mastra Code failed.';
        return { type: 'error', message };
      }
      case 'result': {
        const error = raw.error;
        return {
          type: 'result',
          status: String(raw.status),
          text: typeof raw.text === 'string' ? raw.text : '',
          ...(isRecord(error) && typeof error.message === 'string' ? { error: error.message } : {}),
        };
      }
      default:
        return undefined;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
