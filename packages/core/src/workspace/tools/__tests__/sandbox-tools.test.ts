import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';

import { z } from 'zod/v4';
import { WORKSPACE_TOOLS } from '../../constants';
import type { CommandResult } from '../../sandbox';
import { SandboxError } from '../../sandbox/errors';
import { LocalSandbox } from '../../sandbox/local-sandbox';
import { Workspace } from '../../workspace';
import {
  executeCommandInputSchema,
  executeCommandTool,
  executeCommandWithBackgroundSchema,
  executeCommandWithBackgroundTool,
  executeCommandWithDescriptionAndBackgroundSchema,
  executeCommandWithDescriptionSchema,
} from '../execute-command';
import { getProcessOutputTool } from '../get-process-output';
import { killProcessTool } from '../kill-process';
import {
  applyTail,
  applyTokenLimit,
  applyTokenLimitSandwich,
  truncateOutput,
  stripAnsi,
  sandboxToModelOutput,
  DEFAULT_TAIL_LINES,
} from '../output-helpers';
import type { BackgroundProcessExitMeta, BackgroundProcessMeta } from '../types';

// ---------------------------------------------------------------------------
// Mock Helpers
// ---------------------------------------------------------------------------

/** Create a mock ProcessHandle with controllable state. */
function createMockHandle(opts: {
  pid: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  waitResult?: CommandResult;
}) {
  const handle = {
    pid: opts.pid,
    stdout: opts.stdout ?? '',
    stderr: opts.stderr ?? '',
    exitCode: opts.exitCode,
    wait: vi.fn().mockResolvedValue(
      opts.waitResult ?? {
        exitCode: opts.exitCode ?? 0,
        success: (opts.exitCode ?? 0) === 0,
        stdout: opts.stdout ?? '',
        stderr: opts.stderr ?? '',
        executionTimeMs: 10,
      },
    ),
    kill: vi.fn().mockResolvedValue(opts.exitCode === undefined),
    sendStdin: vi.fn().mockResolvedValue(undefined),
    emitStdout: vi.fn(),
    emitStderr: vi.fn(),
    reader: {} as any,
    writer: {} as any,
  };
  return handle;
}

/** Create a mock sandbox with executeCommand + processes. */
function createMockSandbox(
  overrides: {
    executeCommand?: (...args: any[]) => Promise<any>;
    processes?: {
      spawn?: (...args: any[]) => Promise<any>;
      get?: (pid: string) => Promise<any>;
      kill?: (pid: string) => Promise<boolean>;
      list?: () => Promise<any[]>;
      release?: (pid: string) => void;
    };
  } = {},
) {
  const sandbox: any = {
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
    executeCommand: overrides.executeCommand ?? vi.fn(),
  };

  if (overrides.processes) {
    sandbox.processes = {
      spawn: overrides.processes.spawn ?? vi.fn(),
      get: overrides.processes.get ?? vi.fn().mockResolvedValue(undefined),
      kill: overrides.processes.kill ?? vi.fn().mockResolvedValue(false),
      list: overrides.processes.list ?? vi.fn().mockResolvedValue([]),
      release: overrides.processes.release ?? vi.fn(),
    };
  }

  return sandbox;
}

/** Create a tool execution context with the given sandbox. */
function createContext(sandbox: any) {
  const workspace = new Workspace({ sandbox });
  return { workspace };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('execute_command tool', () => {
  describe('foreground mode', () => {
    it('returns stdout on success', async () => {
      const sandbox = createMockSandbox({
        executeCommand: vi.fn().mockResolvedValue({
          success: true,
          exitCode: 0,
          stdout: 'hello world\n',
          stderr: '',
          executionTimeMs: 5,
        }),
      });
      const ctx = createContext(sandbox);
      const result = await executeCommandTool.execute({ command: 'echo hello world', tail: null }, ctx);
      expect(result).toBe('hello world\n');
    });

    it('returns "(no output)" for empty stdout on success', async () => {
      const sandbox = createMockSandbox({
        executeCommand: vi.fn().mockResolvedValue({
          success: true,
          exitCode: 0,
          stdout: '',
          stderr: '',
          executionTimeMs: 5,
        }),
      });
      const ctx = createContext(sandbox);
      const result = await executeCommandTool.execute({ command: 'true', tail: null }, ctx);
      expect(result).toBe('(no output)');
    });

    it('returns stdout + stderr + exit code on failure', async () => {
      const sandbox = createMockSandbox({
        executeCommand: vi.fn().mockResolvedValue({
          success: false,
          exitCode: 1,
          stdout: 'partial output\n',
          stderr: 'some error\n',
          executionTimeMs: 5,
        }),
      });
      const ctx = createContext(sandbox);
      const result = await executeCommandTool.execute({ command: 'false', tail: null }, ctx);
      expect(result).toContain('partial output');
      expect(result).toContain('some error');
      expect(result).toContain('Exit code: 1');
    });

    it('returns error message when executeCommand throws', async () => {
      const sandbox = createMockSandbox({
        executeCommand: vi.fn().mockRejectedValue(new Error('Command timed out')),
      });
      const ctx = createContext(sandbox);
      const result = await executeCommandTool.execute({ command: 'sleep 999', tail: null }, ctx);
      expect(result).toContain('Error: Command timed out');
    });

    describe('tail param', () => {
      const longOutput = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n');

      it('defaults to 200 lines when tail is not specified', async () => {
        const sandbox = createMockSandbox({
          executeCommand: vi.fn().mockResolvedValue({
            success: true,
            exitCode: 0,
            stdout: longOutput,
            stderr: '',
            executionTimeMs: 5,
          }),
        });
        const ctx = createContext(sandbox);
        const result = await executeCommandTool.execute({ command: 'seq 500' }, ctx);
        expect(result).toContain('[showing last 200 of 500 lines]');
        expect(result).toContain('line 301');
        expect(result).toContain('line 500');
      });

      it('tail: 10 returns last 10 lines', async () => {
        const sandbox = createMockSandbox({
          executeCommand: vi.fn().mockResolvedValue({
            success: true,
            exitCode: 0,
            stdout: longOutput,
            stderr: '',
            executionTimeMs: 5,
          }),
        });
        const ctx = createContext(sandbox);
        const result = await executeCommandTool.execute({ command: 'seq 500', tail: 10 }, ctx);
        expect(result).toContain('[showing last 10 of 500 lines]');
        expect(result).toContain('line 491');
        expect(result).toContain('line 500');
      });

      it('tail: 0 returns all lines (no limit)', async () => {
        const sandbox = createMockSandbox({
          executeCommand: vi.fn().mockResolvedValue({
            success: true,
            exitCode: 0,
            stdout: longOutput,
            stderr: '',
            executionTimeMs: 5,
          }),
        });
        const ctx = createContext(sandbox);
        const result = await executeCommandTool.execute({ command: 'seq 500', tail: 0 }, ctx);
        expect(result).not.toContain('[showing last');
        expect(result).toContain('line 1\n');
        expect(result).toContain('line 500');
      });

      it('accepts tail as a numeric string, like timeout', async () => {
        const sandbox = createMockSandbox({
          executeCommand: vi.fn().mockResolvedValue({
            success: true,
            exitCode: 0,
            stdout: longOutput,
            stderr: '',
            executionTimeMs: 5,
          }),
        });
        const ctx = createContext(sandbox);
        const result = await executeCommandTool.execute({ command: 'seq 500', tail: '10' as any }, ctx);
        expect(result).toContain('[showing last 10 of 500 lines]');
        expect(result).toContain('line 491');
        expect(result).toContain('line 500');
      });

      it('tail applies to both stdout and stderr on failure', async () => {
        const longStderr = Array.from({ length: 50 }, (_, i) => `err ${i + 1}`).join('\n');
        const sandbox = createMockSandbox({
          executeCommand: vi.fn().mockResolvedValue({
            success: false,
            exitCode: 1,
            stdout: longOutput,
            stderr: longStderr,
            executionTimeMs: 5,
          }),
        });
        const ctx = createContext(sandbox);
        const result = await executeCommandTool.execute({ command: 'fail', tail: 5 }, ctx);
        expect(result).toContain('line 496');
        expect(result).toContain('line 500');
        expect(result).toContain('err 46');
        expect(result).toContain('err 50');
        expect(result).toContain('Exit code: 1');
      });
    });
  });

  describe('background mode', () => {
    it('returns PID when background: true', async () => {
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({
        processes: {
          spawn: vi.fn().mockResolvedValue(handle),
        },
      });
      const ctx = createContext(sandbox);
      const result = await executeCommandWithBackgroundTool.execute(
        { command: 'node server.js', background: true },
        ctx,
      );
      expect(result).toBe('Started background process (PID: 42)');
    });

    it('runs foreground through the process manager once foregroundDetachMs is set', async () => {
      const handle = createMockHandle({ pid: '7', stdout: 'foreground result\n' });
      const sandbox = createMockSandbox({
        executeCommand: vi.fn(),
        processes: { spawn: vi.fn().mockResolvedValue(handle) },
      });
      const workspace = new Workspace({
        sandbox,
        tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { foregroundDetachMs: 30_000 } },
      });
      const result = await executeCommandWithBackgroundTool.execute({ command: 'echo hi' }, { workspace } as any);
      expect(result).toBe('foreground result\n');
      expect(sandbox.executeCommand).not.toHaveBeenCalled();
    });

    it('wakes a sandbox that sleeps under a foreground command before it detaches', async () => {
      const handle = createMockHandle({ pid: '7', stdout: 'done\n' });
      const result = { exitCode: 0, success: true, stdout: 'done\n', stderr: '', executionTimeMs: 10 };
      handle.wait = vi
        .fn()
        .mockRejectedValueOnce(new SandboxError('The sandbox went to sleep', 'SANDBOX_ASLEEP', { pid: '7' }))
        .mockResolvedValueOnce(result);
      const sandbox = createMockSandbox({ processes: { spawn: vi.fn().mockResolvedValue(handle) } });
      const workspace = new Workspace({
        sandbox,
        tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { foregroundDetachMs: 30_000 } },
      });
      const started = Date.now();
      const output = await executeCommandWithBackgroundTool.execute({ command: 'pnpm build' }, { workspace } as any);
      expect(output).toBe('done\n');
      expect(sandbox.processes.spawn).toHaveBeenCalledTimes(1);
      expect(handle.wait).toHaveBeenCalledTimes(2);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it("keeps the sandbox's default command timeout for a foreground command that gives none", async () => {
      const sandbox = new LocalSandbox({ workingDirectory: os.tmpdir(), isolation: 'none', timeout: 300 });
      const workspace = new Workspace({
        sandbox,
        tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { foregroundDetachMs: 10_000 } },
      });
      await workspace.init();
      try {
        const started = Date.now();
        const result = await executeCommandWithBackgroundTool.execute({ command: 'sleep 5' }, { workspace } as any);
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(String(result)).toMatch(/timed out|Exit code: 124/i);
      } finally {
        await workspace.destroy();
      }
    });

    it('stops tracking a command that finishes before it detaches', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: os.tmpdir(), isolation: 'none' });
      const workspace = new Workspace({
        sandbox,
        tools: { [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { foregroundDetachMs: 10_000 } },
      });
      await workspace.init();
      try {
        expect(await executeCommandWithBackgroundTool.execute({ command: 'echo hi' }, { workspace } as any)).toBe(
          'hi\n',
        );
        expect(await sandbox.processes!.list()).toEqual([]);
      } finally {
        await workspace.destroy();
      }
    });

    it('runs foreground with executeCommand, as before, when foregroundDetachMs is unset', async () => {
      const sandbox = createMockSandbox({
        executeCommand: vi.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: 'ok\n', stderr: '' }),
        processes: { spawn: vi.fn() },
      });
      await executeCommandWithBackgroundTool.execute({ command: 'echo hi' }, createContext(sandbox));
      expect(sandbox.executeCommand).toHaveBeenCalledTimes(1);
      expect(sandbox.processes.spawn).not.toHaveBeenCalled();
    });

    it('passes truncation metadata to background onExit callbacks', async () => {
      const onExit = vi.fn();
      const handle = createMockHandle({
        pid: '42',
        waitResult: {
          exitCode: 0,
          success: true,
          stdout: 'tail',
          stderr: '',
          stdoutTruncated: true,
          stderrTruncated: false,
          stdoutDroppedBytes: 1024,
          stderrDroppedBytes: 0,
        },
      });
      const sandbox = createMockSandbox({
        processes: {
          spawn: vi.fn().mockResolvedValue(handle),
        },
      });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onExit },
          },
        },
      });

      await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, { workspace });
      await vi.waitFor(() => expect(onExit).toHaveBeenCalled());

      expect(onExit).toHaveBeenCalledWith(
        expect.objectContaining({
          pid: '42',
          stdout: 'tail',
          stdoutTruncated: true,
          stdoutDroppedBytes: 1024,
        }),
      );
    });

    it('logs and swallows a synchronous throw from the onExit callback', async () => {
      const onExit = vi.fn(() => {
        throw new Error('callback boom');
      });
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({
        processes: {
          spawn: vi.fn().mockResolvedValue(handle),
        },
      });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onExit },
          },
        },
      });
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trackException: vi.fn() } as any;
      workspace.__setLogger(logger);

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, { workspace });
        await vi.waitFor(() =>
          expect(logger.error).toHaveBeenCalledWith(
            'Background process onExit callback threw',
            expect.objectContaining({ pid: '42' }),
          ),
        );
        await new Promise(resolve => setImmediate(resolve));
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('logs and swallows a rejected wait() without invoking onExit', async () => {
      const onExit = vi.fn();
      const handle = createMockHandle({ pid: '42' });
      handle.wait.mockRejectedValue(new Error('observe boom'));
      const sandbox = createMockSandbox({
        processes: {
          spawn: vi.fn().mockResolvedValue(handle),
        },
      });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onExit },
          },
        },
      });
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trackException: vi.fn() } as any;
      workspace.__setLogger(logger);

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, { workspace });
        await vi.waitFor(() =>
          expect(logger.error).toHaveBeenCalledWith(
            'Failed to observe background process exit',
            expect.objectContaining({ pid: '42' }),
          ),
        );
        await new Promise(resolve => setImmediate(resolve));
        expect(onExit).not.toHaveBeenCalled();
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('logs and swallows a rejected async onExit callback', async () => {
      const onExit = vi.fn(async () => {
        throw new Error('async callback boom');
      });
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({
        processes: {
          spawn: vi.fn().mockResolvedValue(handle),
        },
      });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onExit },
          },
        },
      });
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trackException: vi.fn() } as any;
      workspace.__setLogger(logger);

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, { workspace });
        await vi.waitFor(() =>
          expect(logger.error).toHaveBeenCalledWith(
            'Background process onExit callback threw',
            expect.objectContaining({ pid: '42' }),
          ),
        );
        await new Promise(resolve => setImmediate(resolve));
        expect(onExit).toHaveBeenCalledTimes(1);
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('tells the host about a background process before it returns the PID', async () => {
      const onStart = vi.fn();
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({ processes: { spawn: vi.fn().mockResolvedValue(handle) } });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onStart },
          },
        },
      });

      const result = await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, {
        workspace,
      } as any);

      expect(result).toBe('Started background process (PID: 42)');
      expect(onStart).toHaveBeenCalledTimes(1);
      // Process identity only: no command text, no output.
      expect(onStart).toHaveBeenCalledWith({ pid: '42' });
    });

    it('passes the run that started the process to the onStart callback', async () => {
      const onStart = vi.fn();
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({ processes: { spawn: vi.fn().mockResolvedValue(handle) } });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onStart },
          },
        },
      });

      await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, {
        workspace,
        runId: 'run-1',
        agent: { agentId: 'agent-1', toolCallId: 'call-9', threadId: 'thread-1', resourceId: 'user-1' },
      } as any);

      expect(onStart).toHaveBeenCalledWith({
        pid: '42',
        toolCallId: 'call-9',
        agentId: 'agent-1',
        threadId: 'thread-1',
        resourceId: 'user-1',
        runId: 'run-1',
      });
    });

    it('reports a failed onStart as started but untracked, and never runs the command again', async () => {
      const onStart = vi.fn(async () => {
        throw new Error('tracking store down');
      });
      const handle = createMockHandle({ pid: '42' });
      const sandbox = createMockSandbox({ processes: { spawn: vi.fn().mockResolvedValue(handle) } });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            backgroundProcesses: { onStart, notifyOnExit: true },
          },
        },
      });
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trackException: vi.fn() } as any;
      workspace.__setLogger(logger);

      const result = await executeCommandWithBackgroundTool.execute({ command: 'node server.js', background: true }, {
        workspace,
      } as any);

      // The command is running, so the model must not be invited to start it again.
      expect(result).toBe(
        'Started background process (PID: 42), but its completion tracking could not be saved. The command is running; do not run it again.',
      );
      expect(sandbox.processes.spawn).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'Background process onStart callback threw',
        expect.objectContaining({ pid: '42' }),
      );
    });

    it('tells the host about a foreground command it moved to the background', async () => {
      const onStart = vi.fn();
      const handle = createMockHandle({ pid: '7' });
      // Still running when the detach timer fires.
      handle.wait = vi.fn(() => new Promise(() => {})) as any;
      const sandbox = createMockSandbox({ processes: { spawn: vi.fn().mockResolvedValue(handle) } });
      const workspace = new Workspace({
        sandbox,
        tools: {
          [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
            foregroundDetachMs: 20,
            backgroundProcesses: { onStart },
          },
        },
      });

      const result = await executeCommandWithBackgroundTool.execute({ command: 'pnpm build' }, { workspace } as any);

      expect(String(result)).toContain('moved to the background (PID: 7)');
      expect(onStart).toHaveBeenCalledTimes(1);
      expect(onStart).toHaveBeenCalledWith({ pid: '7' });
    });
  });
});

describe('get_process_output tool', () => {
  it('returns stdout directly for a running process', async () => {
    const handle = createMockHandle({
      pid: '10',
      stdout: 'server started on port 3000\n',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '10' }, ctx);
    // Should be just the output — no PID or status labels
    expect(result).toContain('server started on port 3000');
    expect(result).not.toContain('PID:');
    expect(result).not.toContain('Status:');
  });

  it('returns "no output yet" for a running process with no output', async () => {
    const handle = createMockHandle({
      pid: '11',
      stdout: '',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '11' }, ctx);
    expect(result).toBe('(no output yet)');
  });

  it.skipIf(process.platform === 'win32')(
    'returns once a background command exits, even while a child it left behind holds its output open',
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-exit-'));
      const workspace = new Workspace({ sandbox: new LocalSandbox({ workingDirectory: dir }) });
      await workspace.init();
      try {
        const started = await executeCommandWithBackgroundTool.execute!(
          { command: 'sleep 30 & echo started', background: true },
          { workspace } as any,
        );
        const pid = String(started).match(/PID: (.+)\)/)![1]!;

        const result = await getProcessOutputTool.execute!({ pid, waitSeconds: 30 }, { workspace } as any);

        expect(result).toBe(
          'started\n\n\nThe command exited, but a process it started is still running and holding its output open. Call kill_process to stop it.\nExit code: 0',
        );
      } finally {
        await workspace.destroy();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it('returns not found for unknown PID', async () => {
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(undefined),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '99999' }, ctx);
    expect(result).toContain('No background process found with PID 99999');
  });

  it('works with string PIDs', async () => {
    const handle = createMockHandle({
      pid: 'session-abc',
      stdout: 'string pid output\n',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: 'session-abc' }, ctx);
    expect(result).toContain('string pid output');
  });

  it('accepts tail as a numeric string', async () => {
    const handle = createMockHandle({
      pid: '13',
      stdout: Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'),
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '13', tail: '5' as any }, ctx);
    expect(result).toContain('[showing last 5 of 50 lines]');
    expect(result).toContain('line 46');
    expect(result).toContain('line 50');
  });

  it('returns output and exit code for already-exited process (no wait)', async () => {
    const handle = createMockHandle({
      pid: '12',
      stdout: 'lots of output here\n',
      stderr: '',
      exitCode: 0,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '12' }, ctx);
    expect(result).toContain('lots of output here');
    expect(result).toContain('Exit code: 0');
  });

  it('tells the model when the handle dropped the start of its output', async () => {
    const handle = Object.assign(createMockHandle({ pid: '13', stdout: 'newest output\n', stderr: '', exitCode: 0 }), {
      stdoutDroppedBytes: 4096,
      stderrDroppedBytes: 0,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '13' }, ctx);
    expect(result).toContain('[stdout: the first 4096 bytes were dropped;');
    expect(result).toContain('newest output');
    expect(result).not.toContain('[stderr:');
  });

  it('labels stdout and stderr when both present', async () => {
    const handle = createMockHandle({
      pid: '17',
      stdout: 'out data\n',
      stderr: 'err data\n',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '17' }, ctx);
    expect(result).toContain('stdout:');
    expect(result).toContain('out data');
    expect(result).toContain('stderr:');
    expect(result).toContain('err data');
  });

  it('does not label stdout when only stdout is present', async () => {
    const handle = createMockHandle({
      pid: '18',
      stdout: 'just output\n',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '18' }, ctx);
    expect(result).not.toContain('stdout:');
    expect(result).toContain('just output');
  });

  describe('tail param', () => {
    it('returns last N lines of stdout', async () => {
      const longStdout = Array.from({ length: 500 }, (_, i) => `log ${i + 1}`).join('\n');
      const handle = createMockHandle({
        pid: '13',
        stdout: longStdout,
        stderr: '',
        exitCode: undefined,
      });
      const sandbox = createMockSandbox({
        processes: {
          get: vi.fn().mockResolvedValue(handle),
        },
      });
      const ctx = createContext(sandbox);
      const result = await getProcessOutputTool.execute({ pid: '13', tail: 5 }, ctx);
      expect(result).toContain('log 496');
      expect(result).toContain('log 500');
      expect(result).not.toContain('log 1\n');
    });

    it('tail: 0 returns all output', async () => {
      const longStdout = Array.from({ length: 500 }, (_, i) => `log ${i + 1}`).join('\n');
      const handle = createMockHandle({
        pid: '14',
        stdout: longStdout,
        stderr: '',
        exitCode: undefined,
      });
      const sandbox = createMockSandbox({
        processes: {
          get: vi.fn().mockResolvedValue(handle),
        },
      });
      const ctx = createContext(sandbox);
      const result = await getProcessOutputTool.execute({ pid: '14', tail: 0 }, ctx);
      expect(result).toContain('log 1\n');
      expect(result).toContain('log 500');
    });
  });

  describe('tail schema validation', () => {
    it('execute_command rejects a fractional tail', () => {
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: 2.5 }).success).toBe(false);
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: '2.5' }).success).toBe(false);
    });

    it('execute_command accepts an integer tail (number or numeric string)', () => {
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: 2 }).success).toBe(true);
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: '2' }).success).toBe(true);
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: 0 }).success).toBe(true);
      expect(executeCommandInputSchema.safeParse({ command: 'ls', tail: -5 }).success).toBe(true);
    });

    it('execute_command has no description arg by default', () => {
      expect(Object.keys(z.toJSONSchema(executeCommandInputSchema).properties ?? {})).not.toContain('description');
      expect(Object.keys(z.toJSONSchema(executeCommandWithBackgroundSchema).properties ?? {})).not.toContain(
        'description',
      );
    });

    it('execute_command description variants require a leading description', () => {
      for (const schema of [executeCommandWithDescriptionSchema, executeCommandWithDescriptionAndBackgroundSchema]) {
        const json = z.toJSONSchema(schema);
        expect(Object.keys(json.properties ?? {})[0]).toBe('description');
        expect(json.required).toContain('description');
        expect(schema.safeParse({ command: 'ls' }).success).toBe(false);
        expect(schema.safeParse({ command: 'ls', description: '' }).success).toBe(false);
        expect(schema.safeParse({ command: 'ls', description: null }).success).toBe(false);
        expect(schema.parse({ command: 'ls', description: 'Listing the project root' }).description).toBe(
          'Listing the project root',
        );
      }
      expect(
        executeCommandWithDescriptionAndBackgroundSchema.parse({
          command: 'npm run dev',
          description: 'Starting the dev server',
          background: true,
        }).background,
      ).toBe(true);
    });

    it('get_process_output rejects a fractional tail', () => {
      expect(getProcessOutputTool.inputSchema.safeParse({ pid: '1', tail: 2.5 }).success).toBe(false);
      expect(getProcessOutputTool.inputSchema.safeParse({ pid: '1', tail: '2.5' }).success).toBe(false);
    });

    it('get_process_output accepts an integer tail (number or numeric string)', () => {
      expect(getProcessOutputTool.inputSchema.safeParse({ pid: '1', tail: 2 }).success).toBe(true);
      expect(getProcessOutputTool.inputSchema.safeParse({ pid: '1', tail: '2' }).success).toBe(true);
      expect(getProcessOutputTool.inputSchema.safeParse({ pid: '1', tail: 0 }).success).toBe(true);
    });
  });

  describe('waitSeconds param', () => {
    it('waits for the process to exit when waitSeconds is set', async () => {
      const handle = createMockHandle({
        pid: '15',
        stdout: 'final output\n',
        stderr: '',
        exitCode: undefined,
      });
      handle.wait.mockImplementation(async () => {
        (handle as any).exitCode = 0;
        return { exitCode: 0, success: true, stdout: 'final output\n', stderr: '', executionTimeMs: 100 };
      });
      const sandbox = createMockSandbox({
        processes: {
          get: vi.fn().mockResolvedValue(handle),
        },
      });
      const ctx = createContext(sandbox);
      const result = await getProcessOutputTool.execute({ pid: '15', waitSeconds: 30 }, ctx);
      expect(handle.wait).toHaveBeenCalled();
      expect(result).toContain('final output');
      expect(result).toContain('Exit code: 0');
    });

    it('returns output for exited process when waitSeconds is set', async () => {
      const handle = createMockHandle({
        pid: '16',
        stdout: 'build complete\nDone in 2.3s\n',
        stderr: '',
        exitCode: 0,
      });
      const sandbox = createMockSandbox({
        processes: {
          get: vi.fn().mockResolvedValue(handle),
        },
      });
      const ctx = createContext(sandbox);
      const result = await getProcessOutputTool.execute({ pid: '16', waitSeconds: 30 }, ctx);
      expect(result).toContain('build complete');
      expect(result).toContain('Done in 2.3s');
    });
  });
});

describe('background processes killed by an aborted run', () => {
  const abortNote =
    'Process aborted: the run that started or was waiting on this process was cancelled (by the user or system), so it was killed before it finished.';

  async function setup(
    opts: {
      onExit?: (meta: BackgroundProcessExitMeta) => void;
      onStdout?: (data: string, meta: BackgroundProcessMeta) => void;
    } = {},
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-abort-'));
    const sandbox = new LocalSandbox({ workingDirectory: dir });
    const workspace = new Workspace({
      sandbox,
      tools:
        opts.onExit || opts.onStdout
          ? {
              [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: {
                backgroundProcesses: { onExit: opts.onExit, onStdout: opts.onStdout },
              },
            }
          : undefined,
    });
    await workspace.init();
    // Capture handles from spawn(): `get()` would prune a process that already exited.
    const spawn = vi.spyOn(sandbox.processes!, 'spawn');
    const start = async (command: string, abortSignal?: AbortSignal, context?: Record<string, unknown>) => {
      const started = await executeCommandWithBackgroundTool.execute!({ command, background: true }, {
        workspace,
        abortSignal,
        ...(context ?? {
          runId: 'run-1',
          agent: {
            agentId: 'agent-1',
            toolCallId: 'call-1',
            threadId: 'thread-1',
            resourceId: 'user-1',
            messages: [],
          },
        }),
      } as any);
      const pid = String(started).match(/PID: (.+)\)/)![1]!;
      const handle = await spawn.mock.results.at(-1)!.value;
      return { pid, handle };
    };
    const read = (pid: string, opts: { waitSeconds?: number; abortSignal?: AbortSignal } = {}) =>
      getProcessOutputTool.execute!({ pid, waitSeconds: opts.waitSeconds }, {
        workspace,
        abortSignal: opts.abortSignal,
      } as any);
    const cleanup = async () => {
      await workspace.destroy();
      await fs.rm(dir, { recursive: true, force: true });
    };
    return { start, read, cleanup, sandbox, workspace };
  }

  it('explains the exit when the run that spawned the process was aborted', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const controller = new AbortController();
      const { pid, handle } = await start('echo started; sleep 30', controller.signal);
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));

      controller.abort();
      await handle.wait();

      expect(await read(pid)).toBe(`started\n\n\n${abortNote}\nExit code: ${handle.exitCode}`);
    } finally {
      await cleanup();
    }
  });

  it('explains the exit when the run waiting on the process was aborted', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('echo started; sleep 30');
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));

      const controller = new AbortController();
      const reading = read(pid, { waitSeconds: 30, abortSignal: controller.signal });
      controller.abort();

      expect(await reading).toBe(`started\n\n\n${abortNote}\nExit code: ${handle.exitCode}`);
    } finally {
      await cleanup();
    }
  });

  it('returns the output so far and says it is still running when the wait runs out', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('echo started; sleep 30');
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));

      const startedAt = Date.now();
      const result = await read(pid, { waitSeconds: 1 });

      expect(result).toBe(
        'started\n\n\nStill running after waiting 1s. Call get_process_output again to keep waiting, or kill_process to stop it.',
      );
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(handle.exitCode).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it('says a quiet process is still running when the wait runs out', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid } = await start('sleep 30');

      expect(await read(pid, { waitSeconds: 1 })).toBe(
        '(no output yet)\n\nStill running after waiting 1s. Call get_process_output again to keep waiting, or kill_process to stop it.',
      );
    } finally {
      await cleanup();
    }
  });

  it('returns as soon as the process exits, before the wait runs out', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid } = await start('echo started; sleep 1; echo finished');

      const startedAt = Date.now();
      const result = await read(pid, { waitSeconds: 30 });

      expect(result).toBe('started\nfinished\n\n\nExit code: 0');
      expect(Date.now() - startedAt).toBeLessThan(15_000);
    } finally {
      await cleanup();
    }
  });

  it('leaves the process running when the run is aborted after the wait ran out', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('echo started; sleep 30');
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));

      const controller = new AbortController();
      await read(pid, { waitSeconds: 1, abortSignal: controller.signal });
      controller.abort();
      await new Promise(resolve => setTimeout(resolve, 500));

      expect(handle.exitCode).toBeUndefined();
      expect(await read(pid)).toBe('started\n');
    } finally {
      await cleanup();
    }
  });

  it('keeps a single wait on the process however many reads run out', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('sleep 30');
      const wait = vi.spyOn(handle, 'wait');

      await read(pid, { waitSeconds: 1 });
      await read(pid, { waitSeconds: 1 });
      await read(pid, { waitSeconds: 1 });

      expect(wait).toHaveBeenCalledTimes(1);
    } finally {
      await cleanup();
    }
  });

  it('stops the process when a later read is aborted while it waits', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('echo started; sleep 30');
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));
      await read(pid, { waitSeconds: 1 });

      const controller = new AbortController();
      const reading = read(pid, { waitSeconds: 30, abortSignal: controller.signal });
      controller.abort();

      expect(await reading).toContain('Exit code:');
      expect(handle.killedByAbort).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('explains the exit of an aborted process that printed nothing', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const controller = new AbortController();
      const { pid, handle } = await start('sleep 30', controller.signal);

      controller.abort();
      await handle.wait();

      expect(await read(pid)).toBe(`${abortNote}\nExit code: ${handle.exitCode}`);
    } finally {
      await cleanup();
    }
  });

  it('reports the exit code of a process that exited without printing anything', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const { pid, handle } = await start('exit 4');
      await handle.wait();

      expect(await read(pid)).toBe('Exit code: 4');
    } finally {
      await cleanup();
    }
  });

  it('does not explain an abort for a process that exited before the run was aborted', async () => {
    const { start, read, cleanup } = await setup();
    try {
      const controller = new AbortController();
      const { pid, handle } = await start('echo done; exit 3', controller.signal);
      await handle.wait();

      controller.abort();

      expect(await read(pid)).toBe('done\n\n\nExit code: 3');
    } finally {
      await cleanup();
    }
  });

  // `node -e` instead of shell syntax so these run under both sh and cmd.exe.
  const longRunning = `node -e "console.log('started'); setInterval(() => {}, 1000)"`;

  it('tells onExit which run started the process and that the abort killed it', async () => {
    const exits: BackgroundProcessExitMeta[] = [];
    const { start, cleanup } = await setup({ onExit: meta => void exits.push(meta) });
    try {
      const controller = new AbortController();
      const { pid, handle } = await start(longRunning, controller.signal);
      await vi.waitFor(() => expect(handle.stdout).toContain('started'), { timeout: 5000 });

      controller.abort();
      await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5000 });

      expect(exits[0]).toMatchObject({
        pid,
        toolCallId: 'call-1',
        agentId: 'agent-1',
        threadId: 'thread-1',
        resourceId: 'user-1',
        runId: 'run-1',
        killedByAbort: true,
      });
    } finally {
      await cleanup();
    }
  });

  it.each([
    {
      when: 'an agent without an id',
      context: {
        runId: 'run-1',
        agent: { agentId: '', toolCallId: 'call-1', threadId: 'thread-1', resourceId: 'user-1', messages: [] },
      },
      expected: { agentId: undefined, threadId: 'thread-1', resourceId: 'user-1', runId: 'run-1' },
    },
    {
      when: 'a direct call with top-level ids',
      context: { runId: 'wf-run-1', threadId: 'thread-2', resourceId: 'user-2' },
      expected: { agentId: undefined, threadId: 'thread-2', resourceId: 'user-2', runId: 'wf-run-1' },
    },
  ])('tells onStdout and onExit who started the process from $when', async ({ context, expected }) => {
    const outputs: BackgroundProcessMeta[] = [];
    const exits: BackgroundProcessExitMeta[] = [];
    const { start, cleanup } = await setup({
      onStdout: (_data, meta) => void outputs.push(meta),
      onExit: meta => void exits.push(meta),
    });
    try {
      const { pid } = await start(`node -e "console.log('started')"`, undefined, context);
      await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5000 });

      expect(outputs.length).toBeGreaterThan(0);
      for (const meta of [outputs[0]!, exits[0]!]) {
        expect(meta).toMatchObject({ pid, ...expected });
        expect(meta.agentId).toBeUndefined();
      }
    } finally {
      await cleanup();
    }
  });

  it.each([
    {
      when: 'exits on its own',
      command: `node -e "console.log('started'); setTimeout(() => process.exit(3), 100)"`,
      stop: async () => {},
    },
    {
      when: 'is stopped with kill_process',
      command: longRunning,
      stop: async (pid: string, workspace: Workspace) => {
        await killProcessTool.execute!({ pid }, { workspace } as any);
      },
    },
  ])('does not report an abort to onExit when the process $when', async ({ command, stop }) => {
    const exits: BackgroundProcessExitMeta[] = [];
    const { start, cleanup, workspace } = await setup({ onExit: meta => void exits.push(meta) });
    try {
      const controller = new AbortController();
      const { pid, handle } = await start(command, controller.signal);
      await vi.waitFor(() => expect(handle.stdout).toContain('started'), { timeout: 5000 });

      await stop(pid, workspace);
      await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5000 });
      controller.abort();

      expect(exits[0]).toMatchObject({ pid, runId: 'run-1', killedByAbort: false });
    } finally {
      await cleanup();
    }
  });

  it('does not explain an abort for a process stopped with kill_process', async () => {
    const { start, cleanup, workspace } = await setup();
    try {
      const controller = new AbortController();
      const { pid, handle } = await start('echo started; sleep 30', controller.signal);
      await vi.waitFor(() => expect(handle.stdout).toContain('started'));

      const killed = await killProcessTool.execute!({ pid }, { workspace } as any);
      controller.abort();

      expect(killed).not.toContain('Process aborted');
      expect(handle.killedByAbort).toBe(false);
    } finally {
      await cleanup();
    }
  });
});

describe('kill_process tool', () => {
  it('kills a running process and returns last output', async () => {
    const stdout = Array.from({ length: 100 }, (_, i) => `server log ${i + 1}`).join('\n');
    const handle = createMockHandle({
      pid: '20',
      stdout,
      stderr: 'warn: something\n',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
        kill: vi.fn().mockResolvedValue(true),
      },
    });
    const ctx = createContext(sandbox);
    const result = await killProcessTool.execute({ pid: '20' }, ctx);
    expect(result).toContain('Process 20 has been killed');
    expect(result).toContain('server log 51');
    expect(result).toContain('server log 100');
    expect(result).not.toContain('server log 1\n');
    expect(result).toContain('warn: something');
  });

  it('kills a process with a string PID', async () => {
    const handle = createMockHandle({
      pid: 'mastra-proc-abc-1',
      stdout: 'bg output\n',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
        kill: vi.fn().mockResolvedValue(true),
      },
    });
    const ctx = createContext(sandbox);
    const result = await killProcessTool.execute({ pid: 'mastra-proc-abc-1' }, ctx);
    expect(result).toContain('Process mastra-proc-abc-1 has been killed');
    expect(result).toContain('bg output');
  });

  it('returns not found for unknown PID', async () => {
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(undefined),
        kill: vi.fn().mockResolvedValue(false),
      },
    });
    const custom = vi.fn();
    const ctx = { ...createContext(sandbox), writer: { custom } };
    const result = await killProcessTool.execute({ pid: '99999' }, ctx);
    expect(result).toContain('was not found or had already exited');
    // An unknown process has no exit, so chats must not show one (they read -1 as `exit -1`).
    expect(custom.mock.calls.map(([chunk]) => chunk.type)).not.toContain('data-sandbox-exit');
  });

  it('returns not found when process already exited', async () => {
    const handle = createMockHandle({
      pid: '21',
      stdout: 'done\n',
      stderr: '',
      exitCode: 0,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
        kill: vi.fn().mockResolvedValue(false),
      },
    });
    const ctx = createContext(sandbox);
    const result = await killProcessTool.execute({ pid: '21' }, ctx);
    expect(result).toContain('was not found or had already exited');
  });

  it('returns kill message with no output when process had none', async () => {
    const handle = createMockHandle({
      pid: '22',
      stdout: '',
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
        kill: vi.fn().mockResolvedValue(true),
      },
    });
    const ctx = createContext(sandbox);
    const result = await killProcessTool.execute({ pid: '22' }, ctx);
    expect(result).toBe('Process 22 has been killed.');
    expect(result).not.toContain('stdout');
    expect(result).not.toContain('stderr');
  });
});

// ---------------------------------------------------------------------------
// Output Helpers (unit tests)
// ---------------------------------------------------------------------------

describe('output-helpers', () => {
  describe('applyTail', () => {
    it('returns all lines when count exceeds total', () => {
      expect(applyTail('a\nb\nc', 10)).toBe('a\nb\nc');
    });

    it('returns last N lines with truncation notice', () => {
      const input = 'a\nb\nc\nd\ne';
      const result = applyTail(input, 2);
      expect(result).toBe('[showing last 2 of 5 lines]\nd\ne');
    });

    it('uses DEFAULT_TAIL_LINES when tail is undefined', () => {
      const lines = Array.from({ length: 300 }, (_, i) => `${i}`).join('\n');
      const result = applyTail(lines, undefined);
      expect(result).toContain(`[showing last ${DEFAULT_TAIL_LINES} of 300 lines]`);
    });

    it('uses DEFAULT_TAIL_LINES when tail is null', () => {
      const lines = Array.from({ length: 300 }, (_, i) => `${i}`).join('\n');
      const result = applyTail(lines, null);
      expect(result).toContain(`[showing last ${DEFAULT_TAIL_LINES} of 300 lines]`);
    });

    it('returns all lines when tail is 0 (no limit)', () => {
      const lines = Array.from({ length: 500 }, (_, i) => `${i}`).join('\n');
      const result = applyTail(lines, 0);
      expect(result.split('\n').length).toBe(500);
      expect(result).not.toContain('[showing last');
    });

    it('handles negative tail by taking absolute value', () => {
      const input = 'a\nb\nc\nd\ne';
      const result = applyTail(input, -2);
      expect(result).toContain('d\ne');
      expect(result).toContain('[showing last 2 of 5 lines]');
    });

    it('does not count trailing newline as an extra line', () => {
      const input = 'a\nb\nc\nd\ne\n';
      const result = applyTail(input, 2);
      expect(result).toBe('[showing last 2 of 5 lines]\nd\ne\n');
    });

    it('preserves trailing newline after truncation', () => {
      const input = 'line1\nline2\nline3\n';
      const result = applyTail(input, 1);
      expect(result).toBe('[showing last 1 of 3 lines]\nline3\n');
    });

    it('works correctly without trailing newline', () => {
      const input = 'line1\nline2\nline3';
      const result = applyTail(input, 1);
      expect(result).toBe('[showing last 1 of 3 lines]\nline3');
    });
  });

  describe('applyTokenLimit', () => {
    it('returns output unchanged when under limit', async () => {
      expect(await applyTokenLimit('short text', 100)).toBe('short text');
    });

    it('truncates from the start by default (keeps the end)', async () => {
      const lines = Array.from({ length: 100 }, (_, i) => `line number ${i + 1}`);
      const output = lines.join('\n');
      const result = await applyTokenLimit(output, 20);
      expect(result).toContain('[output truncated: showing last');
      expect(result).toContain('tokens]');
      expect(result).toContain('line number 100');
      expect(result).not.toContain('line number 1\n');
    });

    it('truncates from the end when from="end" (keeps the start)', async () => {
      const lines = Array.from({ length: 100 }, (_, i) => `line number ${i + 1}`);
      const output = lines.join('\n');
      const result = await applyTokenLimit(output, 20, 'end');
      expect(result).toContain('[output truncated: showing first');
      expect(result).toContain('tokens]');
      expect(result).toContain('line number 1');
      expect(result).not.toContain('line number 100');
      // Notice should be at the end
      expect(result.indexOf('[output truncated')).toBeGreaterThan(result.indexOf('line number 1'));
    });

    it('uses DEFAULT_MAX_OUTPUT_TOKENS as default limit', async () => {
      expect(await applyTokenLimit('hello world')).toBe('hello world');

      const hugeLines = Array.from({ length: 5000 }, (_, i) => `output line number ${i + 1}`);
      const hugeOutput = hugeLines.join('\n');
      const result = await applyTokenLimit(hugeOutput);
      expect(result).toContain('[output truncated');
    });

    it('fills the token budget even with a single long line', async () => {
      // This is the bug Tyler hit: a file with one huge line should still use the full budget
      const longLine = 'word '.repeat(500); // 500 tokens of "word "
      const limit = 50;
      const result = await applyTokenLimit(longLine, limit);
      expect(result).toContain('[output truncated');
      // The kept portion (minus the notice) should be close to the budget
      const notice = result.match(/\[output truncated[^\]]*\]\n?/)?.[0] ?? '';
      const keptText = result.replace(notice, '');
      // "word " is 1 token each, so we should have ~50 words
      const wordCount = keptText.trim().split(/\s+/).length;
      expect(wordCount).toBeGreaterThanOrEqual(limit - 5);
      expect(wordCount).toBeLessThanOrEqual(limit + 5);
    });
  });

  describe('applyTokenLimitSandwich', () => {
    it('returns output unchanged when under limit', async () => {
      expect(await applyTokenLimitSandwich('short text', 100)).toBe('short text');
    });

    it('keeps tokens from both start and end', async () => {
      const lines = Array.from({ length: 200 }, (_, i) => `line number ${i + 1}`);
      const output = lines.join('\n');
      const result = await applyTokenLimitSandwich(output, 50, 0.2);
      expect(result).toContain('line number 1');
      expect(result).toContain('line number 200');
      expect(result).toContain('output truncated');
      expect(result).not.toContain('line number 100\n');
    });

    it('respects head ratio — higher ratio keeps more from the start', async () => {
      const lines = Array.from({ length: 200 }, (_, i) => `line number ${i + 1}`);
      const output = lines.join('\n');
      const small = await applyTokenLimitSandwich(output, 50, 0.1);
      const large = await applyTokenLimitSandwich(output, 50, 0.9);
      // Both should have start and end
      expect(small).toContain('line number 1');
      expect(large).toContain('line number 1');
      // With 90% head ratio, the head portion should contain more lines from the start
      const smallHead = small.split('output truncated')[0]!;
      const largeHead = large.split('output truncated')[0]!;
      expect(largeHead.length).toBeGreaterThan(smallHead.length);
    });

    it('fills the token budget even with a single long line', async () => {
      const longLine = 'word '.repeat(500);
      const limit = 50;
      const result = await applyTokenLimitSandwich(longLine, limit, 0.2);
      expect(result).toContain('output truncated');
      const notice = result.match(/\[\.\.\.output truncated[^\]]*\.\.\.\]\n?/)?.[0] ?? '';
      const keptText = result.replace(notice, '');
      const wordCount = keptText.trim().split(/\s+/).length;
      expect(wordCount).toBeGreaterThanOrEqual(limit - 5);
    });

    it('does not leak full output when tail budget is zero', async () => {
      const longLine = 'word '.repeat(500);
      const result = await applyTokenLimitSandwich(longLine, 10, 1.0);
      expect(result).toContain('output truncated');
      const notice = result.match(/\[\.\.\.output truncated[^\]]*\.\.\.\]\n?/)?.[0] ?? '';
      const keptText = result.replace(notice, '');
      expect(keptText.trim().split(/\s+/).length).toBeLessThanOrEqual(15);
    });

    it('does not leak full output when head budget is zero', async () => {
      const longLine = 'word '.repeat(500);
      const result = await applyTokenLimitSandwich(longLine, 10, 0);
      expect(result).toContain('output truncated');
      const notice = result.match(/\[\.\.\.output truncated[^\]]*\.\.\.\]\n?/)?.[0] ?? '';
      const keptText = result.replace(notice, '');
      expect(keptText.trim().split(/\s+/).length).toBeLessThanOrEqual(15);
    });
  });

  describe('truncateOutput', () => {
    it('applies tail then token limit', async () => {
      const lines = Array.from({ length: 5000 }, (_, i) => `line number ${String(i).padStart(4, '0')}`);
      const output = lines.join('\n');

      const result = await truncateOutput(output, 0);
      expect(result).toContain('[output truncated');
    });

    it('tail reduces output enough to skip token limit', async () => {
      const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`);
      const output = lines.join('\n');

      const result = await truncateOutput(output, 5);
      expect(result).not.toContain('[output truncated');
      expect(result).toContain('[showing last 5 of 500 lines]');
    });

    it('routes to sandwich mode when tokenFrom is sandwich', async () => {
      const lines = Array.from({ length: 5000 }, (_, i) => `line number ${i + 1}`);
      const output = lines.join('\n');

      const result = await truncateOutput(output, 0, undefined, 'sandwich');
      expect(result).toContain('line number 1');
      expect(result).toContain('line number 5000');
      expect(result).toContain('output truncated');
    });
  });
});

describe('stripAnsi', () => {
  it('strips basic color codes', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
    expect(stripAnsi('\x1b[32mgreen\x1b[0m text')).toBe('green text');
  });

  it('strips multiple color codes', () => {
    expect(stripAnsi('\x1b[1m\x1b[31mERROR\x1b[0m: \x1b[33mwarning\x1b[0m')).toBe('ERROR: warning');
  });

  it('strips 256-color and RGB codes', () => {
    expect(stripAnsi('\x1b[38;5;196mred\x1b[0m')).toBe('red');
    expect(stripAnsi('\x1b[38;2;255;0;0mred\x1b[0m')).toBe('red');
  });

  it('strips cursor movement codes', () => {
    expect(stripAnsi('\x1b[2Kline cleared')).toBe('line cleared');
  });

  it('strips OSC hyperlink sequences', () => {
    expect(stripAnsi('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')).toBe('link');
  });

  it('returns plain text unchanged', () => {
    expect(stripAnsi('no ansi here')).toBe('no ansi here');
    expect(stripAnsi('')).toBe('');
  });
});

describe('sandboxToModelOutput', () => {
  it('returns { type: "text", value } with ANSI stripped for strings', () => {
    expect(sandboxToModelOutput('\x1b[32mok\x1b[0m')).toEqual({ type: 'text', value: 'ok' });
  });

  it('passes non-string values through unchanged', () => {
    const obj = { foo: 'bar' };
    expect(sandboxToModelOutput(obj)).toBe(obj);
    expect(sandboxToModelOutput(42)).toBe(42);
    expect(sandboxToModelOutput(null)).toBe(null);
    expect(sandboxToModelOutput(undefined)).toBe(undefined);
  });
});

describe('token limit integration', () => {
  it('execute_command truncates huge foreground output', async () => {
    // Generate output with many words to exceed token limit
    const hugeLines = Array.from({ length: 5000 }, (_, i) => `output line number ${i + 1}`);
    const hugeOutput = hugeLines.join('\n');
    const sandbox = createMockSandbox({
      executeCommand: vi.fn().mockResolvedValue({
        success: true,
        exitCode: 0,
        stdout: hugeOutput,
        stderr: '',
        executionTimeMs: 5,
      }),
    });
    const ctx = createContext(sandbox);
    const result = await executeCommandTool.execute({ command: 'cat big.log', tail: 0 }, ctx);
    // execute_command uses sandwich truncation — head + [...truncated...] + tail
    expect(result).toContain('output truncated');
    // Should contain both start and end of output
    expect(result).toContain('output line number 1');
    expect(result).toContain('output line number 5000');
    expect((result as string).length).toBeLessThan(hugeOutput.length);
  });

  it('respects custom maxOutputTokens from workspace config', async () => {
    const hugeLines = Array.from({ length: 5000 }, (_, i) => `output line number ${i + 1}`);
    const hugeOutput = hugeLines.join('\n');
    const sandbox = createMockSandbox({
      executeCommand: vi.fn().mockResolvedValue({
        success: true,
        exitCode: 0,
        stdout: hugeOutput,
        stderr: '',
        executionTimeMs: 5,
      }),
    });
    // Use a very small token limit so truncation is aggressive
    const workspace = new Workspace({
      sandbox,
      tools: { mastra_workspace_execute_command: { maxOutputTokens: 100 } },
    });
    const result = await executeCommandTool.execute({ command: 'cat big.log', tail: 0 }, { workspace });
    expect(result).toContain('output truncated');
    // With only 100 tokens, result should be much shorter than default 3k limit
    const defaultResult = await executeCommandTool.execute({ command: 'cat big.log', tail: 0 }, createContext(sandbox));
    expect((result as string).length).toBeLessThan((defaultResult as string).length);
  });

  it('process_output truncates huge stdout', async () => {
    const hugeLines = Array.from({ length: 5000 }, (_, i) => `log entry number ${i + 1}`);
    const hugeStdout = hugeLines.join('\n');
    const handle = createMockHandle({
      pid: '30',
      stdout: hugeStdout,
      stderr: '',
      exitCode: undefined,
    });
    const sandbox = createMockSandbox({
      processes: {
        get: vi.fn().mockResolvedValue(handle),
      },
    });
    const ctx = createContext(sandbox);
    const result = await getProcessOutputTool.execute({ pid: '30', tail: 0 }, ctx);
    // get_process_output uses sandwich truncation
    expect(result).toContain('output truncated');
    expect(result).toContain('log entry number 1');
    expect(result).toContain('log entry number 5000');
  });
});
