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
  /**
   * The run is over: the runner exited, was stopped, or went with its sandbox. Never sent while it
   * may still be running. `exitCode` is the runner's; `null` when it was stopped or lost.
   */
  | {
      type: 'ended';
      reason: 'exited' | 'stopped' | 'sandbox_lost';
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
  /**
   * Stop the runner and everything it started. Resolves once the run has ended; rejects when the
   * stop couldn't be confirmed, and the run goes on (call again to retry).
   */
  abort(): Promise<void>;
  /**
   * Stop following the run without stopping it, for closing the app after a stop that didn't take:
   * no more reads, no `ended`. The runner may go on in the sandbox.
   */
  detach(): void;
  /** Resolves with the last event, once the run has ended. */
  readonly ended: Promise<Extract<CodingEvent, { type: 'ended' }>>;
}

const DEFAULT_RUN_ROOT = '/tmp/mastra-workstation/runs';
const FIRST_READ_BYTES = 256 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;
/** Failed reads in a row before the run says it can't reach the sandbox. It keeps trying. */
const TRANSPORT_RETRIES = 3;
const MAX_RETRY_MS = 30_000;
/** Every exec is a short shell step; a stalled request must not hang the run. */
export const STEP_TIMEOUT_SECONDS = 30;

/**
 * `running PID` succeeds while that process is alive; `running PID g` while any process in its
 * group is. A zombie doesn't count: nothing may reap it, and it runs nothing.
 */
/**
 * Shell that prints when process `pid` (a shell word) started. With `/proc`, that is clock ticks since
 * boot (field 22 of its stat, read after the parenthesized name, which may hold spaces): a sandbox
 * paused and resumed, or a stepped clock, leaves it alone. `ps`'s `lstart` is derived from the wall
 * clock, so it is only the fallback.
 */
const startedAt = (pid: string) =>
  `{ if [ -r /proc/${pid}/stat ]; then sed 's/.*) //' /proc/${pid}/stat | cut -d ' ' -f 20; else ps -o lstart= -p ${pid}; fi; } 2>/dev/null`;

/** Names this boot of the sandbox: the kernel's boot id where there is one, and when PID 1 started. */
const BOOT = `{ cat /proc/sys/kernel/random/boot_id 2>/dev/null; ${startedAt('1')}; }`;

/**
 * `running PID [g] [DIR]`: whether process PID (with `g`, or any process in its group) is alive. With
 * DIR, ids recorded before the sandbox last restarted (`DIR/boot` differs) belong to nothing of the
 * run's, and a live PID whose start time differs from `DIR/start` is another process that reused the
 * id. Within one boot, a group whose leader exited is still the run's: an id isn't reused while its
 * group exists.
 */
export const RUNNING = [
  'running() {',
  `  if [ -n "$3" ] && [ -s "$3/boot" ] && [ "$(${BOOT})" != "$(cat "$3/boot")" ]; then return 1; fi`,
  '  if [ -n "$3" ] && [ -s "$3/start" ]; then',
  `    now=$(${startedAt('"$1"')})`,
  '    [ -z "$now" ] || [ "$now" = "$(cat "$3/start")" ] || return 1',
  '  fi',
  '  if ps -A -o pid= -o pgid= -o stat= > /dev/null 2>&1; then',
  `    ps -A -o pid= -o pgid= -o stat= | awk -v id="$1" -v group="$2" '($1 == id || (group != "" && $2 == id)) && $3 !~ /^Z/ { found = 1 } END { exit !found }'`,
  '  elif [ -n "$2" ]; then kill -0 -"$1" 2> /dev/null',
  '  else kill -0 "$1" 2> /dev/null',
  '  fi',
  '}',
].join('\n');

/**
 * Shell lines that TERM the process group led by `pid` (a literal or a variable), give it two
 * seconds, KILL what is left, and print `gone` or `running`. `dir` (quoted for `sh`) is the run's
 * directory: a group that isn't the run's is never signalled. Needs `RUNNING` defined first.
 */
export function stopGroup(pid: string, dir: string): string {
  // `kill -SIG -PID` names the group; dash's `kill` refuses `--`.
  return [
    `running ${pid} g ${dir} && kill -TERM -${pid} 2>/dev/null`,
    `i=0; while running ${pid} g ${dir} && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done`,
    `running ${pid} g ${dir} && kill -KILL -${pid} 2>/dev/null; sleep 0.1`,
    `if running ${pid} g ${dir}; then echo running; else echo gone; fi`,
  ].join('\n');
}

function isGone(error: unknown): boolean {
  const status = statusOf(error);
  return status === 404 || status === 410;
}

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
    // The pid file lets a later session find a run this one left behind.
    // Its start time tells the run apart from a process that later reuses the id.
    `pid=$!; echo "$pid" > ${q(`${dir}/pid`)}; ${startedAt('"$pid"')} > ${q(`${dir}/start`)}; ${BOOT} > ${q(`${dir}/boot`)}; echo "workstation-pid:$pid"`,
  ].join('\n');
  const launched = await options.exec(launch, {
    env: { ...options.env, ...options.credentials, WORKSTATION_PROMPT: options.prompt },
    timeoutSeconds: STEP_TIMEOUT_SECONDS,
  });
  // A login shell can print too, so only the marked line counts.
  const pid = Number(/^workstation-pid:(\d+)$/m.exec(launched.stdout)?.[1]);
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
    // Claimed before the write, so a second answer to the same request is refused rather than
    // left in the file to settle a later request that reuses the id.
    this.#pending.delete(toolCallId);
    const answer = JSON.stringify({ toolCallId, decision: approved ? 'approve' : 'deny' });
    let result;
    try {
      result = await this.options.exec(`printf '%s\\n' "$ANSWER" >> ${shellQuote(`${this.dir}/approvals.jsonl`)}`, {
        env: { ANSWER: answer },
        timeoutSeconds: STEP_TIMEOUT_SECONDS,
      });
    } catch (error) {
      this.#pending.add(toolCallId);
      throw error;
    }
    if (result.exitCode !== 0) {
      this.#pending.add(toolCallId);
      throw new Error(`Couldn't send the answer: ${result.stderr.trim()}`);
    }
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
    let exit: number | 'lost' | undefined;
    try {
      exit = await this.#read();
    } catch (error) {
      if (isGone(error)) return this.#end(this.#gone());
      // The stream couldn't be read; the stop is still worth trying.
    }
    if (this.#closed) return;
    if (typeof exit === 'number') {
      // A runner that already exited has nothing to stop: report how it ended.
      try {
        return await this.#finish(exit);
      } catch {
        return this.#end({
          type: 'ended',
          reason: 'exited',
          exitCode: exit,
          message: "Mastra Code exited; the end of its output couldn't be read.",
        });
      }
    }
    let stopped = false;
    try {
      stopped = await this.#kill();
    } catch (error) {
      if (isGone(error)) return this.#end(this.#gone());
    }
    if (this.#closed) return;
    if (!stopped) {
      this.#resume();
      throw new Error(`Couldn't stop Mastra Code (process ${this.pid}); it may still be running in the sandbox.`);
    }
    await this.#drain().catch(() => undefined);
    this.#end({ type: 'ended', reason: 'stopped', exitCode: null });
  }

  /** Back to following the run, after a stop that didn't take. */
  #resume(): void {
    this.#stopping = false;
    this.#aborting = undefined;
    this.#schedule(0);
  }

  detach(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#closed = true;
    this.#wake?.();
  }

  /** TERMs the run's process group, gives it two seconds, KILLs what is left. True once it is gone. */
  async #kill(): Promise<boolean> {
    const result = await this.options.exec(`${RUNNING}\n${stopGroup(String(this.pid), shellQuote(this.dir))}`, {
      timeoutSeconds: STEP_TIMEOUT_SECONDS,
    });
    return /^gone$/m.test(result.stdout);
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
        const stopped = await this.#kill().catch(() => false);
        this.#end({
          type: 'ended',
          reason: 'sandbox_lost',
          exitCode: null,
          message: `Mastra Code stopped without exiting. The sandbox may have restarted.${
            stopped ? '' : ' Processes it started may still be running.'
          }`,
        });
        return;
      }
      await this.#finish(exit);
    } catch (error) {
      if (isGone(error)) return this.#end(this.#gone());
      // The runner doesn't depend on being watched, and its events wait in their file: keep
      // trying, more slowly, rather than end a run that may still be working.
      const failed = failures + 1;
      if (failed === TRANSPORT_RETRIES) {
        const message = error instanceof Error ? error.message : String(error);
        this.#push({
          type: 'error',
          message: `Can't reach the coding sandbox (${this.#scrub(message)}). Still trying; Mastra Code keeps running there.`,
        });
      }
      if (!this.#stopping && !this.#closed) {
        const delay = Math.min((this.options.pollMs ?? 1000) * 2 ** (failed - 1), MAX_RETRY_MS);
        this.#timer = setTimeout(() => {
          this.#reading = this.#poll(failed);
        }, delay);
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

  #gone(): Extract<CodingEvent, { type: 'ended' }> {
    return { type: 'ended', reason: 'sandbox_lost', exitCode: null, message: 'The sandbox is gone.' };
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
      RUNNING,
      `code=$(cat ${exitFile} 2>/dev/null)`,
      `if [ -z "$code" ] && ! running ${this.pid} '' ${q(this.dir)}; then code=$(cat ${exitFile} 2>/dev/null); [ -n "$code" ] || code=lost; fi`,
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
      if (event === 'boundary') this.#flush();
      else if (event?.type === 'text') this.#stream('text', event.delta, delta => ({ type: 'text', delta }));
      else if (event?.type === 'tool_output') {
        const { toolCallId } = event;
        this.#stream(`tool:${toolCallId}`, event.output, output => ({ type: 'tool_output', toolCallId, output }));
      } else if (event) {
        // A message boundary or any other event ends the streamed text before it. Lines this
        // bridge skips don't: a secret split around one is still whole.
        this.#flush();
        this.#push(event);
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

  #parse(line: string): CodingEvent | 'boundary' | undefined {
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
      case 'message_start':
      case 'message_end':
      case 'agent_end':
        return 'boundary';
      default:
        return undefined;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
