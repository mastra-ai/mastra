import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { localExec, shellQuote, startCodingRun } from './run-bridge.js';
import type { CodingEvent, CodingExec, CodingRun, CodingRunOptions } from './run-bridge.js';

const runnerScript = fileURLToPath(new URL('./test-runner.mjs', import.meta.url));
const runner = `${shellQuote(process.execPath)} ${shellQuote(runnerScript)}`;

// `/bin/sh` is bash on macOS and dash on Debian and Ubuntu, which handle background jobs
// differently; the bridge has to stop runs under both.
const shells = ['sh', ...(existsSync('/bin/dash') ? ['/bin/dash'] : [])];

let root: string;
let workdir: string;
let runs: CodingRun[];
let shell = 'sh';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ws-bridge-'));
  workdir = join(root, 'repo');
  runs = [];
  mkdirSync(workdir);
});

afterEach(async () => {
  await Promise.all(runs.map(run => run.abort()));
  rmSync(root, { recursive: true, force: true });
});

async function start(scenario: string, options: Partial<CodingRunOptions> = {}) {
  const run = await startCodingRun({
    exec: localExec(process.env, shell),
    prompt: 'fix the failing test',
    cwd: workdir,
    runner,
    runRoot: join(root, 'runs'),
    pollMs: 20,
    ...options,
    env: { FIXTURE_SCENARIO: scenario, ...options.env },
  });
  runs.push(run);
  return run;
}

async function collect(run: CodingRun, onEvent?: (event: CodingEvent) => Promise<void> | void) {
  const events: CodingEvent[] = [];
  for await (const event of run) {
    events.push(event);
    await onEvent?.(event);
  }
  return events;
}

function text(events: CodingEvent[]): string {
  return events.map(event => (event.type === 'text' ? event.delta : '')).join('');
}

function output(events: CodingEvent[], toolCallId: string): string {
  return events
    .map(event => (event.type === 'tool_output' && event.toolCallId === toolCallId ? event.output : ''))
    .join('');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.each(shells)('startCodingRun under %s', name => {
  beforeEach(() => {
    shell = name;
  });

  it('streams a run from launch to exit', async () => {
    const run = await start('happy');
    const events = await collect(run);

    expect(events[0]).toEqual({ type: 'started', runId: run.runId });
    expect(text(events)).toBe('Working on: fix the failing testFixed — ünïcode ✓.');
    expect(events).toContainEqual({
      type: 'tool_start',
      toolCallId: 'call-1',
      toolName: 'execute_command',
      args: { command: 'pnpm test' },
    });
    expect(events).toContainEqual({ type: 'tool_output', toolCallId: 'call-1', output: '1 passed\n' });
    expect(events).toContainEqual({
      type: 'tool_end',
      toolCallId: 'call-1',
      result: '1 passed',
      isError: false,
      denied: false,
    });
    expect(events.at(-2)).toEqual({ type: 'result', status: 'completed', text: 'Fixed.' });
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
    await expect(run.ended).resolves.toEqual(events.at(-1));
  });

  it('parks a tool until its approval is answered, then runs it', async () => {
    const run = await start('approval');
    let approvedAt = -1;
    const events = await collect(run, async event => {
      if (event.type === 'approval') {
        // Nothing has been written while the answer is outstanding.
        await new Promise(r => setTimeout(r, 100));
        expect(existsSync(join(workdir, 'fix.txt'))).toBe(false);
        approvedAt = Date.now();
        await run.respondApproval(event.toolCallId, true);
      }
    });

    expect(approvedAt).toBeGreaterThan(0);
    expect(events).toContainEqual({
      type: 'approval',
      toolCallId: 'call-1',
      toolName: 'write_file',
      args: { path: 'fix.txt' },
    });
    expect(readFileSync(join(workdir, 'fix.txt'), 'utf8')).toBe('fixed\n');
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
  });

  it('declines a tool when the approval is refused', async () => {
    const run = await start('approval');
    const events = await collect(run, async event => {
      if (event.type === 'approval') await run.respondApproval(event.toolCallId, false);
    });

    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_end', toolCallId: 'call-1', denied: true }));
    expect(existsSync(join(workdir, 'fix.txt'))).toBe(false);
  });

  it('refuses answers for tool calls that are not waiting', async () => {
    const run = await start('approval');
    await expect(run.respondApproval('call-404', true)).rejects.toThrow(
      'No approval is waiting for tool call call-404.',
    );
    const events = await collect(run, async event => {
      if (event.type === 'approval') {
        await run.respondApproval(event.toolCallId, true);
        // Answered once; a second answer has nothing to answer.
        await expect(run.respondApproval(event.toolCallId, false)).rejects.toThrow(/No approval is waiting/);
      }
    });
    expect(events.at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
    expect(readFileSync(join(workdir, 'fix.txt'), 'utf8')).toBe('fixed\n');
  });

  it('runs autonomous runs without asking and without an answers channel', async () => {
    const run = await start('approval', { autonomous: true });
    const events = await collect(run);

    expect(events.some(event => event.type === 'approval')).toBe(false);
    expect(readFileSync(join(workdir, 'fix.txt'), 'utf8')).toBe('fixed\n');
    await expect(run.respondApproval('call-1', true)).rejects.toThrow(/approves its own tools/);
  });

  it('skips malformed lines and keeps reading', async () => {
    const events = await collect(await start('malformed'));
    expect(text(events)).toBe('still here');
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
  });

  it('reads a line longer than one read', async () => {
    const events = await collect(await start('long'));
    expect(text(events)).toHaveLength(600_000);
    expect(events.at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
  });

  it('reports a run that exited before the stop as exited', async () => {
    const run = await start('happy');
    await expect.poll(() => existsSync(join(root, 'runs', run.runId, 'exit'))).toBe(true);
    await run.abort();
    await expect(run.ended).resolves.toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
  });

  it('reads the exit code past whatever else the shell prints', async () => {
    const local = localExec(process.env, shell);
    const exec: CodingExec = async (command, options) => {
      const result = await local(command, options);
      return { ...result, stderr: `motd: welcome\n${result.stderr}` };
    };
    const events = await collect(await start('happy', { exec }));
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
  });

  it('stops the runner and everything it started', async () => {
    const run = await start('hang');
    const seen: CodingEvent[] = [];
    for await (const event of run) {
      seen.push(event);
      if (event.type === 'text') break;
    }
    const childPid = Number(readFileSync(join(workdir, 'child.pid'), 'utf8'));
    expect(isAlive(childPid)).toBe(true);

    await run.abort();

    await expect(run.ended).resolves.toEqual({ type: 'ended', reason: 'stopped', exitCode: null });
    expect(isAlive(childPid)).toBe(false);
  });

  it('surfaces a failed exit with the runner’s own words', async () => {
    const events = await collect(await start('fail'));
    expect(events.at(-1)).toEqual({
      type: 'ended',
      reason: 'exited',
      exitCode: 3,
      message: 'Unknown model "mastra/nope" configured for mode "build"',
    });
  });

  it('reports a runner that vanished without exiting as a lost sandbox', async () => {
    const events = await collect(await start('vanish'));
    expect(text(events)).toBe('about to vanish');
    expect(events.at(-1)).toMatchObject({ type: 'ended', reason: 'sandbox_lost', exitCode: null });
  });

  it('reports a sandbox the Platform no longer has as lost', async () => {
    const local = localExec(process.env, shell);
    let gone = false;
    const exec: CodingExec = async (command, options) => {
      if (gone) throw Object.assign(new Error('Platform proxy request failed with 410'), { status: 410 });
      return local(command, options);
    };
    const run = await start('hang', { exec });
    const events = await collect(run, event => {
      if (event.type === 'text') gone = true;
    });
    expect(events.at(-1)).toEqual({
      type: 'ended',
      reason: 'sandbox_lost',
      exitCode: null,
      message: 'The sandbox is gone.',
    });
  });

  it('retries a flaky transport, then gives up', async () => {
    const local = localExec(process.env, shell);
    let failures = 0;
    let broken = false;
    const exec: CodingExec = async (command, options) => {
      if (broken) {
        failures++;
        throw Object.assign(new Error('socket hang up'), { status: 502 });
      }
      return local(command, options);
    };
    const run = await start('hang', { exec });
    const events = await collect(run, event => {
      if (event.type === 'text') broken = true;
    });
    // Three reads, then one attempt to stop the runner it can no longer watch.
    expect(failures).toBe(4);
    expect(events.at(-1)).toEqual({
      type: 'ended',
      reason: 'transport_failed',
      exitCode: null,
      message: 'socket hang up Mastra Code may still be running in the sandbox.',
    });
  });

  it('stops a runner it can no longer watch once the transport gives up', async () => {
    const local = localExec(process.env, shell);
    let reads = 0;
    let broken = false;
    const exec: CodingExec = async (command, options) => {
      // Reads fail; the stop still reaches the sandbox.
      if (broken && command.includes('workstation-exit')) {
        reads++;
        throw Object.assign(new Error('socket hang up'), { status: 502 });
      }
      return local(command, options);
    };
    const run = await start('hang', { exec });
    const events = await collect(run, event => {
      if (event.type === 'text') broken = true;
    });
    const childPid = Number(readFileSync(join(workdir, 'child.pid'), 'utf8'));
    expect(reads).toBe(3);
    expect(events.at(-1)).toEqual({
      type: 'ended',
      reason: 'transport_failed',
      exitCode: null,
      message: 'socket hang up Mastra Code was stopped.',
    });
    expect(isAlive(childPid)).toBe(false);
  });

  it('never yields the credentials it was given, however the agent prints them', async () => {
    const key = 'msk_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const gitToken = 'ghs_0123456789abcdefghijklmnopqrstuvwxyz';
    const run = await start('leak', { credentials: { MASTRA_GATEWAY_API_KEY: key, GIT_TOKEN: gitToken } });
    const events = await collect(run);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain(gitToken);
    expect(text(events)).toBe('key=[redacted], split: [redacted]!');
    expect(output(events, 'c')).toBe('MASTRA_GATEWAY_API_KEY=[redacted]\nGIT_TOKEN=[redacted]\n');
    // The credential reached the runner: it was scrubbed, not missing.
    expect(events.at(-2)).toEqual({ type: 'result', status: 'completed', text: 'done [redacted]' });
    // Streamed a few characters at a time, the key never arrives whole in one event.
    expect(events).toContainEqual({ type: 'tool_start', toolCallId: 'd', toolName: 'execute_command', args: {} });
    expect(output(events, 'd')).toBe('again: [redacted] and [redacted].\n');
    // And nothing persisted it into the run directory's inputs.
    expect(readFileSync(join(root, 'runs', run.runId, 'approvals.jsonl'), 'utf8')).toBe('');
  });

  it('fails to start when the working directory is missing', async () => {
    await expect(start('happy', { cwd: join(root, 'nope') })).rejects.toThrow(/Couldn't start Mastra Code in/);
  });
});
