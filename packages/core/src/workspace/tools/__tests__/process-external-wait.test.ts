/**
 * Opt-in durable process waits (#33207).
 *
 * `get_process_output` normally returns the output so far when its `waitSeconds` wait runs out.
 * With `processWait: { mode: 'suspend' }` it instead parks the run on the process's exit, and is
 * resumed with that process's identity. These tests cover the tool's half of that contract: what it
 * suspends with, what it accepts back, what it refuses, and that nothing about the default
 * (blocking) behaviour changes.
 */
import { describe, expect, it, vi } from 'vitest';
import { WORKSPACE_TOOLS } from '../../constants';
import { Workspace } from '../../workspace';
import { getProcessOutputTool } from '../get-process-output';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A handle whose `wait()` never settles, so the wait always runs out with it still running. */
function createRunningHandle(pid: string, overrides: { stdout?: string; exitCode?: number } = {}) {
  return {
    pid,
    stdout: overrides.stdout ?? '',
    stderr: '',
    exitCode: overrides.exitCode,
    wait: vi.fn(() => new Promise(() => {})),
    kill: vi.fn().mockResolvedValue(true),
    sendStdin: vi.fn().mockResolvedValue(undefined),
    emitStdout: vi.fn(),
    emitStderr: vi.fn(),
    reader: {} as any,
    writer: {} as any,
  } as any;
}

function createSandbox(get: (pid: string, options?: { release?: boolean }) => Promise<any>) {
  return {
    id: 'test-sandbox',
    name: 'Test Sandbox',
    provider: 'test',
    status: 'running',
    getInfo: vi.fn().mockResolvedValue({
      id: 'test-sandbox',
      name: 'Test Sandbox',
      provider: 'test',
      status: 'running',
      createdAt: new Date(),
    }),
    processes: {
      spawn: vi.fn(),
      get: vi.fn(get),
      kill: vi.fn().mockResolvedValue(true),
      list: vi.fn().mockResolvedValue([]),
      release: vi.fn(),
    },
  } as any;
}

/**
 * A tool context for a durable agent run when `suspend` is given, and a plain (non-agent) context
 * when it is not.
 */
function createContext(
  sandbox: any,
  opts: { suspendMode?: boolean; suspend?: (payload: any) => Promise<void>; resumeData?: unknown } = {},
) {
  const workspace = new Workspace({
    sandbox,
    tools: opts.suspendMode
      ? { [WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]: { processWait: { mode: 'suspend' as const } } }
      : undefined,
  });
  const context: any = { workspace };
  if (opts.suspend) {
    context.agent = { toolCallId: 'call-1', suspend: opts.suspend, resumeData: opts.resumeData };
  }
  return context;
}

const RESUME = { kind: 'sandbox-process-exit', pid: '15' } as const;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('get_process_output durable waits', () => {
  it('does not suspend without the opt-in, and does not touch the process when it reads', async () => {
    const handle = createRunningHandle('15');
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn().mockResolvedValue(undefined);
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 1 },
      createContext(sandbox, { suspend }),
    );

    expect(suspend).not.toHaveBeenCalled();
    expect(result).toContain('Still running after waiting 1s');
    // The default read is a plain `get(pid)`: an exited process is released, as it always was.
    expect(get).toHaveBeenCalledWith('15');
    expect(get.mock.calls[0]).toHaveLength(1);
  });

  it('parks the run on the process when the wait runs out, and leaves the handle readable', async () => {
    const handle = createRunningHandle('15', { stdout: 'starting\n' });
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn().mockResolvedValue(undefined);
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 1 },
      createContext(sandbox, { suspendMode: true, suspend }),
    );

    expect(suspend).toHaveBeenCalledTimes(1);
    expect(suspend.mock.calls[0]![0]).toEqual({ kind: 'sandbox-process-exit', pid: '15' });
    // A suspended tool call returns no output: the resumed call reports the exit.
    expect(result).toBeUndefined();
    // The exit has to survive being read twice, so the handle is read without releasing it.
    expect(get).toHaveBeenCalledWith('15', { release: false });
  });

  it('keeps blocking for a call whose context cannot suspend', async () => {
    const handle = createRunningHandle('15');
    const get = vi.fn().mockResolvedValue(handle);
    const sandbox = createSandbox(get);

    // Suspend mode is configured, but this is a direct tool call: no agent context, nothing to suspend.
    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 1 },
      createContext(sandbox, { suspendMode: true }),
    );

    expect(result).toContain('Still running after waiting 1s');
  });

  it('reports the exit the process manager sees, not the exit the host claims', async () => {
    const handle = { ...createRunningHandle('15', { stdout: 'done\n' }), exitCode: 0, wait: vi.fn() };
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn();
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15' },
      createContext(sandbox, { suspendMode: true, suspend, resumeData: { ...RESUME, exitCode: 99 } }),
    );

    expect(result).toContain('done');
    expect(result).toContain('Exit code: 0');
    expect(result).not.toContain('99');
    // A resume is a wake-up, not a reason to suspend again.
    expect(suspend).not.toHaveBeenCalled();
  });

  it('refuses a resume that names another process, without reading this one', async () => {
    const get = vi.fn();
    const suspend = vi.fn();
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 1 },
      createContext(sandbox, {
        suspendMode: true,
        suspend,
        resumeData: { kind: 'sandbox-process-exit', pid: '99' },
      }),
    );

    expect(result).toContain('Refused to resume the wait for PID 15');
    expect(result).toContain('PID 99');
    expect(get).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('refuses resume data that is not a process wait, without reading the process', async () => {
    const handle = { ...createRunningHandle('15', { stdout: 'done\n' }), exitCode: 0, wait: vi.fn() };
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn();
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15' },
      createContext(sandbox, { suspendMode: true, suspend, resumeData: { approved: true } }),
    );

    // The declared resume schema rejects it before the call runs, and no exit is fabricated.
    expect(result as any).toMatchObject({ error: true });
    expect(get).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();
  });

  it('fails closed when the suspended process is gone, and never starts a process', async () => {
    const get = vi.fn().mockResolvedValue(undefined);
    const suspend = vi.fn();
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15' },
      createContext(sandbox, { suspendMode: true, suspend, resumeData: RESUME }),
    );

    expect(result).toContain('No background process found with PID 15');
    expect(suspend).not.toHaveBeenCalled();
    expect(sandbox.processes.spawn).not.toHaveBeenCalled();
    expect(sandbox.processes.release).not.toHaveBeenCalled();
  });

  it('answers the same resumed exit twice, and never takes the handle from the process manager', async () => {
    const handle = { ...createRunningHandle('15', { stdout: 'done\n' }), exitCode: 0, wait: vi.fn() };
    const get = vi.fn().mockResolvedValue(handle);
    const sandbox = createSandbox(get);
    const context = createContext(sandbox, { suspendMode: true, suspend: vi.fn(), resumeData: RESUME });

    const first = await getProcessOutputTool.execute!({ pid: '15' }, context);
    const second = await getProcessOutputTool.execute!({ pid: '15' }, context);

    expect(first).toContain('Exit code: 0');
    expect(second).toBe(first);
    expect(get).toHaveBeenNthCalledWith(1, '15', { release: false });
    expect(get).toHaveBeenNthCalledWith(2, '15', { release: false });
    expect(sandbox.processes.release).not.toHaveBeenCalled();
    expect(sandbox.processes.spawn).not.toHaveBeenCalled();
  });

  it('does not park the run again when a resumed call finds the process still running', async () => {
    const handle = createRunningHandle('15');
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn().mockResolvedValue(undefined);
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 1 },
      createContext(sandbox, { suspendMode: true, suspend, resumeData: RESUME }),
    );

    expect(suspend).not.toHaveBeenCalled();
    expect(result).toContain('Still running after waiting 1s');
  });

  it('does not wait when the process has already exited', async () => {
    const handle = { ...createRunningHandle('15', { stdout: 'done\n' }), exitCode: 0, wait: vi.fn() };
    const get = vi.fn().mockResolvedValue(handle);
    const suspend = vi.fn();
    const sandbox = createSandbox(get);

    const result = await getProcessOutputTool.execute!(
      { pid: '15', waitSeconds: 300 },
      createContext(sandbox, { suspendMode: true, suspend, resumeData: RESUME }),
    );

    expect(result).toContain('Exit code: 0');
    expect(handle.wait).not.toHaveBeenCalled();
    expect(suspend).not.toHaveBeenCalled();
  });
});
