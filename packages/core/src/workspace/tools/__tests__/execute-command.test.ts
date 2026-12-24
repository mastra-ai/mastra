import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { MastraBrowser } from '../../../browser/browser';
import { browserCliHandler } from '../../../browser/cli-handler';
import { RequestContext } from '../../../request-context';
import type { ToolExecutionContext } from '../../../tools/types';
import type { WorkspaceFilesystem } from '../../filesystem';
import { SandboxError, SandboxNotReadyError } from '../../sandbox/errors';
import { LocalSandbox } from '../../sandbox/local-sandbox';
import type { LocalSandboxOptions } from '../../sandbox/local-sandbox';
import type { CommandResult, ExecuteCommandOptions } from '../../sandbox/types';
import { Workspace } from '../../workspace';
import { executeCommandTool } from '../execute-command';

/**
 * Creates a mock workspace with a fake sandbox whose `executeCommand` can be controlled per-test.
 */
function createMockContext(options: {
  executeCommand: (command: string, args: string[], opts?: ExecuteCommandOptions) => Promise<CommandResult>;
  toolCallId?: string;
}) {
  const writerCustom = vi.fn();

  const sandbox = {
    id: 'test-sandbox',
    name: 'test-sandbox',
    provider: 'test',
    status: 'running' as const,
    executeCommand: options.executeCommand,
  };

  const workspace = new Workspace({ sandbox });

  const context: ToolExecutionContext = {
    workspace,
    writer: { custom: writerCustom } as any,
    agent: options.toolCallId ? ({ toolCallId: options.toolCallId } as any) : undefined,
  };

  return { context, writerCustom, sandbox };
}

/**
 * Filter writer.custom calls by type prefix.
 */
function getChunks(writerCustom: ReturnType<typeof vi.fn>, type: string) {
  return writerCustom.mock.calls.filter(call => call[0]?.type === type).map(call => call[0]);
}

// executeCommandTool.execute is always defined, but createTool types it as optional
const execute = executeCommandTool.execute!;

describe('executeCommandTool data chunks', () => {
  describe('workspace metadata emission', () => {
    it('emits workspace-metadata before any stdout/stderr', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStdout?.('output\n');
          return { success: true, exitCode: 0, stdout: 'output\n', stderr: '', executionTimeMs: 10 };
        },
      });

      await execute({ command: 'echo', args: ['hi'], timeout: null, cwd: null }, context);

      const allCalls = writerCustom.mock.calls.map(call => call[0]?.type);
      const metadataIdx = allCalls.indexOf('data-workspace-metadata');
      const stdoutIdx = allCalls.indexOf('data-sandbox-stdout');

      expect(metadataIdx).toBeGreaterThanOrEqual(0);
      expect(stdoutIdx).toBeGreaterThanOrEqual(0);
      expect(metadataIdx).toBeLessThan(stdoutIdx);
    });
  });

  describe('exit metadata', () => {
    it('preserves provider termination flags', async () => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-terminated',
        executeCommand: async () => ({
          success: false,
          exitCode: 137,
          stdout: '',
          stderr: '',
          executionTimeMs: 50,
          killed: true,
          timedOut: true,
        }),
      });

      await execute({ command: 'sleep', args: ['999'], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data).toEqual({
        exitCode: 137,
        success: false,
        executionTimeMs: 50,
        killed: true,
        timedOut: true,
        reason: 'timed_out',
        toolCallId: 'call-terminated',
      });
    });
  });

  describe('failure reasons', () => {
    it.each([
      ['SANDBOX_UNRESPONSIVE', 'sandbox_unresponsive', 'Run fewer jobs at once'],
      ['SANDBOX_GONE', 'sandbox_gone', 'Restart the sandbox'],
      ['SANDBOX_CONNECTION_LOST', 'connection_lost', 'may still be running'],
    ])('records %s as %s and tells the agent what to do', async (code, reason, advice) => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-failed',
        executeCommand: async () => {
          throw new SandboxError('the sandbox did not answer', code);
        },
      });

      const result = await execute({ command: 'echo', args: ['ok'], timeout: null, cwd: null }, context);

      expect(getChunks(writerCustom, 'data-sandbox-exit')[0].data).toMatchObject({ exitCode: -1, reason });
      expect(result).toContain(advice);
      expect(result).toContain('Error: the sandbox did not answer');
    });

    it("records a sandbox whose setup fails as sandbox_start_failed and keeps setup's error", async () => {
      const directory = await mkdtemp(join(tmpdir(), 'exec-start-failed-'));
      const sandbox = new LocalSandbox({
        workingDirectory: directory,
        isolation: 'none',
        onStart: async () => {
          throw new Error('git pull failed');
        },
      });
      const chunks: { type: string; data: any }[] = [];
      try {
        const result = await execute(
          { command: 'echo ok', timeout: 10, cwd: null },
          {
            workspace: new Workspace({ sandbox }),
            writer: { custom: async (chunk: any) => void chunks.push(chunk) } as ToolExecutionContext['writer'],
          },
        );

        expect(chunks.find(chunk => chunk.type === 'data-sandbox-exit')?.data).toMatchObject({
          exitCode: -1,
          reason: 'sandbox_start_failed',
        });
        expect(result).toContain('The sandbox failed to start, so this command did not run.');
        expect(result).toContain('onStart hook failed: git pull failed');
      } finally {
        await sandbox.destroy().catch(() => {});
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("doesn't call a sandbox that isn't ready a failed start, since it may have been destroyed", async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          throw new SandboxNotReadyError('destroyed');
        },
      });

      const result = await execute({ command: 'echo', args: ['ok'], timeout: null, cwd: null }, context);

      expect(getChunks(writerCustom, 'data-sandbox-exit')[0].data).toMatchObject({ reason: 'unknown' });
      expect(result).not.toContain('failed to start');
    });

    it('records a code that only matches an inherited property name as unknown', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          throw new SandboxError('provider failure', 'toString');
        },
      });

      await execute({ command: 'echo', args: ['ok'], timeout: null, cwd: null }, context);

      expect(getChunks(writerCustom, 'data-sandbox-exit')[0].data).toMatchObject({ reason: 'unknown' });
    });

    it('records an error without a known code as unknown and keeps the raw error', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          throw new Error('something new broke');
        },
      });

      const result = await execute({ command: 'echo', args: ['ok'], timeout: null, cwd: null }, context);

      expect(getChunks(writerCustom, 'data-sandbox-exit')[0].data).toMatchObject({
        exitCode: -1,
        error: 'something new broke',
        reason: 'unknown',
      });
      expect(result).toBe('Error: something new broke\nExit code: -1');
    });
  });

  describe('toolCallId in chunks', () => {
    it('includes toolCallId in stdout chunks', async () => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-abc',
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStdout?.('line 1\n');
          opts?.onStdout?.('line 2\n');
          return { success: true, exitCode: 0, stdout: 'line 1\nline 2\n', stderr: '', executionTimeMs: 10 };
        },
      });

      await execute({ command: 'echo', args: [], timeout: null, cwd: null }, context);

      const stdoutChunks = getChunks(writerCustom, 'data-sandbox-stdout');
      expect(stdoutChunks).toHaveLength(2);
      for (const chunk of stdoutChunks) {
        expect(chunk.data.toolCallId).toBe('call-abc');
      }
    });

    it('includes toolCallId in stderr chunks', async () => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-def',
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStderr?.('warn: something\n');
          return { success: true, exitCode: 0, stdout: '', stderr: 'warn: something\n', executionTimeMs: 5 };
        },
      });

      await execute({ command: 'test', args: [], timeout: null, cwd: null }, context);

      const stderrChunks = getChunks(writerCustom, 'data-sandbox-stderr');
      expect(stderrChunks).toHaveLength(1);
      expect(stderrChunks[0].data.toolCallId).toBe('call-def');
    });

    it('includes toolCallId in exit chunk on success', async () => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-ghi',
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 50 };
        },
      });

      await execute({ command: 'true', args: [], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data.toolCallId).toBe('call-ghi');
    });

    it('includes toolCallId in exit chunk on thrown error', async () => {
      const { context, writerCustom } = createMockContext({
        toolCallId: 'call-jkl',
        executeCommand: async () => {
          throw new Error('timeout');
        },
      });

      await execute({ command: 'sleep', args: ['999'], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data.toolCallId).toBe('call-jkl');
    });

    it('sets toolCallId to undefined when no agent context', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 1 };
        },
      });

      await execute({ command: 'echo', args: [], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data.toolCallId).toBeUndefined();
    });
  });

  describe('transient chunks', () => {
    it('marks stdout and stderr chunks as transient', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStdout?.('output\n');
          opts?.onStderr?.('warning\n');
          return { success: true, exitCode: 0, stdout: 'output\n', stderr: 'warning\n', executionTimeMs: 10 };
        },
      });

      await execute({ command: 'echo', args: [], timeout: null, cwd: null }, context);

      const stdoutChunks = getChunks(writerCustom, 'data-sandbox-stdout');
      const stderrChunks = getChunks(writerCustom, 'data-sandbox-stderr');
      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');

      expect(stdoutChunks).toHaveLength(1);
      expect(stderrChunks).toHaveLength(1);
      expect(exitChunks).toHaveLength(1);

      for (const chunk of stdoutChunks) {
        expect(chunk.transient).toBe(true);
      }
      for (const chunk of stderrChunks) {
        expect(chunk.transient).toBe(true);
      }
      for (const chunk of exitChunks) {
        expect(chunk.transient).toBeUndefined();
      }
    });
  });

  describe('exit chunk data', () => {
    it('emits exit chunk with success on successful command', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: 'done', stderr: '', executionTimeMs: 123 };
        },
      });

      await execute({ command: 'echo', args: [], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data).toMatchObject({
        exitCode: 0,
        success: true,
        executionTimeMs: 123,
      });
    });

    it('emits exit chunk with failure on non-zero exit code', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          return { success: false, exitCode: 1, stdout: '', stderr: 'not found', executionTimeMs: 42 };
        },
      });

      await execute({ command: 'ls', args: ['/nope'], timeout: null, cwd: null }, context);

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data).toMatchObject({
        exitCode: 1,
        success: false,
        executionTimeMs: 42,
      });
    });

    it('emits exit chunk with exitCode -1 on thrown error', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          throw new Error('sandbox disconnected');
        },
      });

      const before = Date.now();
      await execute({ command: 'test', args: [], timeout: null, cwd: null }, context);
      const after = Date.now();

      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data.exitCode).toBe(-1);
      expect(exitChunks[0].data.success).toBe(false);
      // -1 is no real exit code, so the exit says why the command never finished.
      expect(exitChunks[0].data.error).toBe('sandbox disconnected');
      expect(exitChunks[0].data.executionTimeMs).toBeGreaterThanOrEqual(0);
      expect(exitChunks[0].data.executionTimeMs).toBeLessThanOrEqual(after - before + 10);
    });
  });

  describe('return value with errors', () => {
    it('returns stdout + stderr + exit code on command failure', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return {
            success: false,
            exitCode: 2,
            stdout: 'partial output',
            stderr: 'some error',
            executionTimeMs: 10,
          };
        },
      });

      const result = await execute({ command: 'test', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('stdout:\npartial output\n\nstderr:\nsome error\n\nExit code: 2');
    });

    it('labels accumulated stdout and stderr when sandbox throws', async () => {
      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStdout?.('Log #1\n');
          opts?.onStdout?.('Log #2');
          opts?.onStderr?.('warning: cleanup incomplete');
          throw new Error('Process timed out after 4000ms');
        },
      });

      const result = await execute({ command: 'node', args: ['slow.js'], timeout: null, cwd: null }, context);

      expect(result).toBe(
        'stdout:\nLog #1\nLog #2\n\nstderr:\nwarning: cleanup incomplete\n\nError: Process timed out after 4000ms\nExit code: -1',
      );
    });

    it('returns only error when no stdout was captured before throw', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          throw new Error('Command not found');
        },
      });

      const result = await execute({ command: 'nonexistent', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('Error: Command not found\nExit code: -1');
    });

    it('returns accumulated stderr + error when only stderr before throw', async () => {
      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStderr?.('warning: something bad');
          throw new Error('killed');
        },
      });

      const result = await execute({ command: 'test', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('stderr:\nwarning: something bad\n\nError: killed\nExit code: -1');
    });

    it('returns "(no output)" for successful command with empty stdout', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
        },
      });

      const result = await execute({ command: 'true', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('(no output)');
    });

    it('returns stdout string for successful command', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: 'hello world\n', stderr: '', executionTimeMs: 5 };
        },
      });

      const result = await execute({ command: 'echo', args: ['hello world'], timeout: null, cwd: null }, context);

      expect(result).toBe('hello world\n');
    });

    it('returns stderr for successful command with no stdout', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: '', stderr: 'warning', executionTimeMs: 5 };
        },
      });

      const result = await execute({ command: 'warn', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('stderr:\nwarning');
    });

    it('labels stdout and stderr for successful command with both streams', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: 'completed', stderr: 'warning', executionTimeMs: 5 };
        },
      });

      const result = await execute({ command: 'build', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('stdout:\ncompleted\n\nstderr:\nwarning');
    });

    it('tells the model when the sandbox dropped the start of the output', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return {
            success: false,
            exitCode: 1,
            stdout: 'newest line\n',
            stderr: 'err tail\n',
            stdoutTruncated: true,
            stdoutDroppedBytes: 2048,
            stderrTruncated: true,
            stderrDroppedBytes: 7,
            executionTimeMs: 5,
          };
        },
      });

      const result = await execute({ command: 'build', args: [], timeout: null, cwd: null }, context);

      expect(result).toContain(
        '[stdout: the first 2048 bytes were dropped; only the newest output was kept. Redirect output to a file to read all of it.]\nnewest line',
      );
      expect(result).toContain('[stderr: the first 7 bytes were dropped;');
      expect(result).toContain('Exit code: 1');
    });

    it('adds no dropped-output note when nothing was dropped', async () => {
      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', stdoutDroppedBytes: 0, executionTimeMs: 5 };
        },
      });

      const result = await execute({ command: 'ok', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('ok');
    });
  });

  describe('streaming chunks match return value', () => {
    it('streamed stdout chunks contain same data as final result', async () => {
      const stdoutLines = ['line 1\n', 'line 2\n', 'line 3\n'];
      const { context, writerCustom } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          for (const line of stdoutLines) {
            opts?.onStdout?.(line);
          }
          return {
            success: true,
            exitCode: 0,
            stdout: stdoutLines.join(''),
            stderr: '',
            executionTimeMs: 10,
          };
        },
      });

      const result = await execute({ command: 'cat', args: ['file.txt'], timeout: null, cwd: null }, context);

      // Final result is the stdout
      expect(result).toBe('line 1\nline 2\nline 3\n');

      // Streamed chunks should contain the same lines
      const stdoutChunks = getChunks(writerCustom, 'data-sandbox-stdout');
      const streamedOutput = stdoutChunks.map(c => c.data.output).join('');
      expect(streamedOutput).toBe(result);
    });

    it('bounds retained output so huge streams cannot overflow the accumulator', async () => {
      const chunk = 'x'.repeat(1024 * 1024);
      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          for (let i = 0; i < 8; i++) {
            await opts?.onStdout?.(`${chunk}\n`);
            await opts?.onStderr?.(`${chunk}\n`);
          }
          throw new Error('boom');
        },
      });

      const result = await execute({ command: 'flood', args: [], timeout: null, cwd: null, tail: 0 }, context);

      expect(result.endsWith('Error: boom\nExit code: -1')).toBe(true);
      // 1 MiB cap per stream, so the 16 MiB streamed stays far out of the result.
      expect(result.length).toBeLessThan(4 * 1024 * 1024);
      expect(result).toContain('[stdout: the first ');
      expect(result).toContain('[stderr: the first ');
    });

    it('streamed chunks + error match return value when command throws after streaming', async () => {
      const { context, writerCustom } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          opts?.onStdout?.('before error\n');
          throw new Error('boom');
        },
      });

      const result = await execute({ command: 'fail', args: [], timeout: null, cwd: null }, context);

      expect(result).toBe('before error\n\nError: boom\nExit code: -1');

      // Streamed stdout is the partial output
      const stdoutChunks = getChunks(writerCustom, 'data-sandbox-stdout');
      expect(stdoutChunks).toHaveLength(1);
      expect(stdoutChunks[0].data.output).toBe('before error\n');

      // Exit chunk indicates failure
      const exitChunks = getChunks(writerCustom, 'data-sandbox-exit');
      expect(exitChunks).toHaveLength(1);
      expect(exitChunks[0].data.success).toBe(false);
      expect(exitChunks[0].data.exitCode).toBe(-1);
    });
  });

  describe('invocation passthrough', () => {
    const result = { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };

    it('tells the sandbox which tool call runs a foreground command', async () => {
      const executeCommand = vi.fn(async (_cmd: string, _args: string[], _opts?: ExecuteCommandOptions) => result);
      const { context } = createMockContext({ executeCommand });
      const agent = { toolCallId: 'call-1', agentId: 'agent-1', threadId: 'thread-1', resourceId: 'user-1' } as any;

      await execute({ command: 'echo hi', timeout: null, cwd: null }, { ...context, runId: 'run-1', agent } as any);

      expect(executeCommand.mock.calls[0]![2]!.invocation).toEqual({
        toolCallId: 'call-1',
        agentId: 'agent-1',
        threadId: 'thread-1',
        resourceId: 'user-1',
        runId: 'run-1',
      });
    });

    it('tells the process manager which tool call starts a background process', async () => {
      const sandbox = new LocalSandbox();
      const spawn = vi.spyOn(sandbox.processes!, 'spawn').mockResolvedValue({ pid: '1' } as any);
      const context = { workspace: new Workspace({ sandbox }), runId: 'run-1', agent: { toolCallId: 'call-1' } } as any;

      await execute({ command: 'echo hi', timeout: null, cwd: null, background: true }, context);

      expect(spawn.mock.calls[0]![1]!.invocation).toEqual({ toolCallId: 'call-1', runId: 'run-1' });
    });

    it('passes nothing when there is no tool call', async () => {
      const executeCommand = vi.fn(async (_cmd: string, _args: string[], _opts?: ExecuteCommandOptions) => result);
      const { context } = createMockContext({ executeCommand });

      await execute({ command: 'echo hi', timeout: null, cwd: null }, context);

      expect(executeCommand.mock.calls[0]![2]!.invocation).toBeUndefined();
    });
  });

  describe('abort signal passthrough', () => {
    it('accepts timeout as a numeric string and passes milliseconds to sandbox.executeCommand', async () => {
      let receivedOpts: any;

      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          receivedOpts = opts;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 1 };
        },
      });

      const result = await execute({ command: 'echo hi', timeout: '15' as any, cwd: null, tail: null }, context);

      expect(result).toBe('ok');
      expect(receivedOpts.timeout).toBe(15000);
    });

    it('passes context.abortSignal to sandbox.executeCommand', async () => {
      const controller = new AbortController();
      let receivedOpts: any;

      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          receivedOpts = opts;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 1 };
        },
      });

      context.abortSignal = controller.signal;

      await execute({ command: 'echo hi', timeout: null, cwd: null, tail: null }, context);

      expect(receivedOpts.abortSignal).toBe(controller.signal);
    });

    it('passes undefined abortSignal when context has none', async () => {
      let receivedOpts: any;

      const { context } = createMockContext({
        executeCommand: async (_cmd, _args, opts) => {
          receivedOpts = opts;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 1 };
        },
      });

      await execute({ command: 'echo hi', timeout: null, cwd: null, tail: null }, context);

      expect(receivedOpts.abortSignal).toBeUndefined();
    });
  });

  describe('aborted commands', () => {
    const abortNote =
      'Command aborted: the run was cancelled (by the user or system) while this command was running, so it was killed before it finished.';
    const cancelledNote = 'The run was cancelled (by the user or system) while this command was running.';

    function createAbortedContext(executeCommand: Parameters<typeof createMockContext>[0]['executeCommand']) {
      const controller = new AbortController();
      const { context } = createMockContext({
        executeCommand: async (cmd, args, opts) => {
          controller.abort();
          return executeCommand(cmd, args, opts);
        },
      });
      context.abortSignal = controller.signal;
      return context;
    }

    it('explains that a command killed by the abort signal was aborted', async () => {
      const context = createAbortedContext(async () => ({
        success: false,
        exitCode: 128,
        stdout: 'started\n',
        stderr: '',
        executionTimeMs: 300,
        killed: true,
      }));

      const result = await execute({ command: 'echo started; sleep 10', timeout: null, cwd: null }, context);

      expect(result).toBe(`started\n\n${abortNote}\nExit code: 128`);
    });

    it('does not claim a kill when the provider does not report killed', async () => {
      const context = createAbortedContext(async () => ({
        success: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        executionTimeMs: 300,
      }));

      const result = await execute({ command: 'sleep 10', timeout: null, cwd: null }, context);

      expect(result).toBe(`${cancelledNote}\nExit code: -1`);
    });

    it('does not label a command the provider reports was not killed', async () => {
      const context = createAbortedContext(async () => ({
        success: false,
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: not a git repository',
        executionTimeMs: 5,
        killed: false,
      }));

      const result = await execute({ command: 'git status', timeout: null, cwd: null }, context);

      expect(result).toBe('stderr:\nfatal: not a git repository\n\nExit code: 128');
    });

    it('does not label a timed-out command as aborted', async () => {
      const context = createAbortedContext(async () => ({
        success: false,
        exitCode: 124,
        stdout: '',
        stderr: 'Process timed out after 1000ms',
        executionTimeMs: 1000,
        killed: true,
        timedOut: true,
      }));

      const result = await execute({ command: 'sleep 10', timeout: 1, cwd: null }, context);

      expect(result).toBe('stderr:\nProcess timed out after 1000ms\n\nExit code: 124');
    });

    it('does not label a killed command when the run was not aborted', async () => {
      const { context } = createMockContext({
        executeCommand: async () => ({
          success: false,
          exitCode: 128,
          stdout: '',
          stderr: '',
          executionTimeMs: 5,
          killed: true,
        }),
      });
      context.abortSignal = new AbortController().signal;

      const result = await execute({ command: 'sleep 10', timeout: null, cwd: null }, context);

      expect(result).toBe('Exit code: 128');
    });

    it('does not claim a kill when the sandbox throws after the abort', async () => {
      const context = createAbortedContext(async (_cmd, _args, opts) => {
        opts?.onStdout?.('started\n');
        throw new Error('process terminated');
      });

      const result = await execute({ command: 'echo started; sleep 10', timeout: null, cwd: null }, context);

      expect(result).toBe(`started\n\n${cancelledNote}\nError: process terminated\nExit code: -1`);
    });

    it('preserves provider uncertainty when observation is aborted but remote work may continue', async () => {
      const context = createAbortedContext(async (_cmd, _args, opts) => {
        opts?.onStdout?.('partial\n');
        throw new Error('Observation aborted. Remote work may still be running.');
      });

      const result = await execute({ command: 'deploy', timeout: null, cwd: null }, context);

      expect(result).not.toMatch(/so it was killed/);
      expect(result).toBe(
        `partial\n\n${cancelledNote}\nError: Observation aborted. Remote work may still be running.\nExit code: -1`,
      );
    });

    function abortOnExitChunk(writerCustom: ReturnType<typeof vi.fn>, controller: AbortController) {
      writerCustom.mockImplementation(async (chunk: { type: string }) => {
        if (chunk.type === 'data-sandbox-exit') controller.abort();
      });
    }

    it('does not label a failed command when the abort arrives after it finished', async () => {
      const controller = new AbortController();
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => ({
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: 'error: tests failed',
          executionTimeMs: 5,
        }),
      });
      context.abortSignal = controller.signal;
      abortOnExitChunk(writerCustom, controller);

      const result = await execute({ command: 'pnpm test', timeout: null, cwd: null }, context);

      expect(controller.signal.aborted).toBe(true);
      expect(result).toBe('stderr:\nerror: tests failed\n\nExit code: 1');
    });

    it('does not label a sandbox error when the abort arrives after it was thrown', async () => {
      const controller = new AbortController();
      const { context, writerCustom } = createMockContext({
        executeCommand: async () => {
          throw new Error('connection reset');
        },
      });
      context.abortSignal = controller.signal;
      abortOnExitChunk(writerCustom, controller);

      const result = await execute({ command: 'pnpm test', timeout: null, cwd: null }, context);

      expect(controller.signal.aborted).toBe(true);
      expect(result).toBe('Error: connection reset\nExit code: -1');
    });
  });

  // Real child processes: bound each command and test so a stuck process fails fast
  // instead of waiting out the suite's 120s test timeout.
  describe.skipIf(process.platform === 'win32')('shell pipelines', { timeout: 20_000 }, () => {
    const resources: { sandbox: LocalSandbox; directory: string }[] = [];

    afterEach(async () => {
      for (const { sandbox, directory } of resources.splice(0)) {
        await sandbox.destroy();
        await rm(directory, { recursive: true, force: true });
      }
    });

    async function runCommand(command: string, tail = 0, options: LocalSandboxOptions = {}) {
      const directory = options.workingDirectory ?? (await mkdtemp(join(tmpdir(), 'mastra-command-')));
      const sandbox = new LocalSandbox({ ...options, workingDirectory: directory, isolation: 'none' });
      resources.push({ sandbox, directory });
      const chunks: { type: string; data: any }[] = [];
      const result = await execute(
        { command, tail, timeout: 10 },
        {
          workspace: new Workspace({ sandbox }),
          writer: {
            custom: async (chunk: any) => {
              chunks.push(chunk);
            },
          } as ToolExecutionContext['writer'],
        },
      );
      return {
        result,
        chunks,
        status: chunks.find(chunk => chunk.type === 'data-sandbox-exit')?.data.exitCode,
        stderr: chunks
          .filter(chunk => chunk.type === 'data-sandbox-stderr')
          .map(chunk => chunk.data.output)
          .join(''),
        stdout: chunks
          .filter(chunk => chunk.type === 'data-sandbox-stdout')
          .map(chunk => chunk.data.output)
          .join(''),
      };
    }

    it.each(['tail -10', 'tail -n 10'])('streams only the output of the actual %s pipeline', async tailCommand => {
      const { result, stdout } = await runCommand(`seq 1 50 | ${tailCommand}`);
      const expected = Array.from({ length: 10 }, (_, i) => `${i + 41}\n`).join('');
      expect(stdout).toBe(expected);
      expect(result).toBe(expected);
    });

    it('reports an upstream failure in a pipeline ending in tail', async () => {
      const { result, stdout, chunks } = await runCommand(`sh -c 'printf "kept\\n"; exit 7' | tail -20`);
      expect(stdout).toBe('kept\n');
      expect(result).toContain('kept');
      expect(result).toContain('Exit code: 7');
      expect(chunks.find(chunk => chunk.type === 'data-sandbox-exit')?.data).toMatchObject({
        exitCode: 7,
        success: false,
      });
    });

    // These run through the POSIX rewrite of the final pipeline, so they pass the same way on a dash
    // /bin/sh without pipefail (Debian, Ubuntu 22.04/24.04) and on shells that have it.
    it('reports the failing stage of a multi-stage pipeline ending in tail', async () => {
      const { result } = await runCommand(`sh -c 'echo match-line; exit 3' | grep match | tail -5`);
      expect(result).toBe('match-line\n\nExit code: 3');
    });

    it('reports an upstream failure after && in a pipeline ending in tail', async () => {
      const { result } = await runCommand(`cd . && sh -c 'echo hi; exit 4' 2>&1 | tail -1`);
      expect(result).toBe('hi\n\nExit code: 4');
    });

    it('keeps single quotes intact in a pipeline ending in tail', async () => {
      const { result } = await runCommand(`printf '%s\\n' "it's | here" 'x' | tail -n 2`);
      expect(result).toBe("it's | here\nx\n");
    });

    it('expands words the way the configured shell does in a pipeline ending in tail', async () => {
      // dash leaves `{a,b}` as written; bash expands it. The tool must match `/bin/sh` itself.
      const command = `printf '%s\\n' report{a,b}.txt | tail -1`;
      const expected = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
      const { result } = await runCommand(command);
      expect(result).toBe(expected);
    });

    it('reports an upstream failure in a command over 40,000 bytes', async () => {
      const command = `: ${'x'.repeat(40_000)}; false | tail -1`;
      const { result, chunks } = await runCommand(command);
      expect(result).toBe('Exit code: 1');
      expect(chunks.find(chunk => chunk.type === 'data-sandbox-exit')?.data).toMatchObject({ exitCode: 1 });
    });

    it('keeps set -e for an ordinary pipeline ending in tail', async () => {
      const { result } = await runCommand(`set -e; false | tail -1`);
      expect(result).toBe('Exit code: 1');
    });

    it('keeps $? from the previous command in a pipeline ending in tail', async () => {
      const { result } = await runCommand(`false; echo "previous=$?" | tail -1`);
      expect(result).toBe('previous=1\n');
    });

    const bashHasPipefail = spawnSync('bash', ['-c', 'set -o pipefail']).status === 0;
    const dashLacksPipefail = spawnSync('dash', ['-c', 'set -o pipefail']).status === 2;

    async function runInShell(shell: string, command: string, cwd?: string) {
      const run = (script: string) => spawnSync(shell, ['-c', script], { encoding: 'utf8', cwd });
      const runs: ReturnType<typeof run>[] = [];
      const { context } = createMockContext({
        executeCommand: async cmd => {
          const result = run(cmd);
          runs.push(result);
          return {
            success: result.status === 0,
            exitCode: result.status ?? 1,
            stdout: result.stdout ?? '',
            stderr: result.stderr ?? '',
            executionTimeMs: 1,
          };
        },
      });
      await execute({ command, timeout: null, cwd: null, tail: null }, context);
      return runs.at(-1)!;
    }

    it.skipIf(!bashHasPipefail)('keeps native pipefail active for earlier pipelines in bash', async () => {
      const { status, stdout, stderr } = await runInShell('bash', 'false | true && printf ok | tail -1');
      expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: '', stderr: '' });
    });

    it.skipIf(!bashHasPipefail).each(['$BASH_SUBSHELL', '${BASH_SUBSHELL}'])(
      'runs the native bash pipeline when expanding %s',
      async parameter => {
        const { status, stdout, stderr } = await runInShell(
          'bash',
          `false; printf '%s:%s\\n' "${parameter}" "$?" | tail -1`,
        );
        expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: '0:1\n', stderr: '' });
      },
    );

    it.skipIf(!dashLacksPipefail)('emulates pipefail in legacy dash', async () => {
      const command = 'exit 7 | tail -1';
      expect(spawnSync('dash', ['-c', command]).status).toBe(0);
      const { status, stdout, stderr } = await runInShell('dash', command);
      expect({ status, stdout, stderr }).toEqual({ status: 7, stdout: '', stderr: '' });
    });

    it.skipIf(!dashLacksPipefail)(
      'keeps the previous command status when expanding tail arguments in dash',
      async () => {
        const command = 'false; printf x | tail -n "$?"';
        const expected = spawnSync('dash', ['-c', command], { encoding: 'utf8' });
        const { status, stdout, stderr } = await runInShell('dash', command);
        expect(expected.stdout).toBe('x');
        expect({ status, stdout, stderr }).toEqual({ status: expected.status, stdout: expected.stdout, stderr: '' });
      },
    );

    it.skipIf(!dashLacksPipefail)('preserves the preceding status with errexit enabled in dash', async () => {
      const command = 'set -e; false || printf x | tail -n "$?"';
      const native = spawnSync('dash', ['-c', command], { encoding: 'utf8' });
      expect({ status: native.status, stdout: native.stdout, stderr: native.stderr }).toEqual({
        status: 0,
        stdout: 'x',
        stderr: '',
      });
      const { status, stdout, stderr } = await runInShell('dash', command);
      expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: 'x', stderr: '' });
    });

    for (const { shell, available, unsupportedStatus } of [
      { shell: 'dash', available: dashLacksPipefail, unsupportedStatus: 0 },
      { shell: 'bash', available: bashHasPipefail, unsupportedStatus: 7 },
    ]) {
      it.skipIf(!available)(`reports the rightmost failure in an ordinary pipeline in ${shell}`, async () => {
        const { status, stdout, stderr } = await runInShell(
          shell,
          `sh -c 'exit 7' | sh -c 'printf x >&2; exit 4' 2>&1 | tail -1`,
        );
        expect({ status, stdout, stderr }).toEqual({ status: 4, stdout: 'x', stderr: '' });
      });

      it.skipIf(!available)(`preserves a redirected tail when the prefix closes stdout in ${shell}`, async () => {
        const directory = await mkdtemp(join(tmpdir(), 'mastra-command-'));
        try {
          const { status, stdout, stderr } = await runInShell(
            shell,
            `exec 1>&-; sh -c 'printf x; exit 7' | tail -1 >result.txt`,
            directory,
          );
          expect({ status, stdout, stderr }).toEqual({ status: 7, stdout: '', stderr: '' });
          expect(await readFile(join(directory, 'result.txt'), 'utf8')).toBe('x');
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });

      it.skipIf(!available).each([
        ['a dynamically expanded descriptor', `fd=8; eval "exec $fd>&1"; printf x >&"$fd" | tail -1`, 'x'],
        ['a quoted descriptor', `fd=8; eval "exec $fd>&1"; printf x >&'8' | tail -1`, 'x'],
        ['an expanded command name', `cmd=false; "$cmd" | tail -1`, ''],
        ['a command substitution', `printf '%s' "$(printf x)" | false | tail -1`, ''],
        ['backticks', 'printf %s `printf x` | false | tail -1', ''],
        ['caller-defined echo', `echo() { printf 'E:%s\\n' "$@"; }; echo x | false | tail -1`, ''],
      ])(`leaves %s to the configured ${shell} shell`, async (_label, command, output) => {
        const expected = spawnSync(shell, ['-c', `(set -o pipefail) 2>/dev/null && set -o pipefail; ${command}`], {
          encoding: 'utf8',
        });
        const { status, stdout, stderr } = await runInShell(shell, command);
        expect({ status, stdout, stderr }).toEqual({ status: expected.status, stdout: output, stderr: '' });
      });

      it.skipIf(!available).each([`"$_"`, `"\${_}"`])(
        `keeps the previous command's last argument for %s in ${shell}`,
        async parameter => {
          const command = `: marker; printf '%s\\n' ${parameter} | tail -1`;
          const expected = spawnSync(shell, ['-c', `(set -o pipefail) 2>/dev/null && set -o pipefail; ${command}`], {
            encoding: 'utf8',
          });
          if (shell === 'bash') expect(expected.stdout).toBe('marker\n');
          const { status, stdout, stderr } = await runInShell(shell, command);
          expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: expected.stdout, stderr: '' });
        },
      );

      it.skipIf(!available)(
        `uses the configured shell status for an unsupported case pipeline in ${shell}`,
        async () => {
          const { status, stdout, stderr } = await runInShell(shell, 'case yes in yes) exit 7;; esac | tail -1');
          expect({ status, stdout, stderr }).toEqual({ status: unsupportedStatus, stdout: '', stderr: '' });
        },
      );
    }

    it.skipIf(!dashLacksPipefail).each(['', '1:bad ', '1:0', '1:256 ', '1:0 1:0 '])(
      'reports an internal failure in dash when stage status data is %j',
      async record => {
        const wrapped = await receivedCommandFor('true | tail -1');
        // Simulate a lost or damaged status record without changing either pipeline stage.
        const emission = `command printf '1:%s ' "$?" >&9`;
        expect(wrapped).toContain(emission);
        const damaged = wrapped.replace(emission, `command printf '%s' '${record}' >&9`);
        const { status, stdout, stderr } = spawnSync('dash', ['-c', damaged], { encoding: 'utf8' });
        expect({ status, stdout, stderr }).toEqual({ status: 125, stdout: '', stderr: '' });
      },
    );

    it('keeps shell error line numbers in a pipeline ending in tail', async () => {
      const command = `echo one\nmastra-missing-command-xyz | tail -1`;
      const expected = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' }).stderr;
      const { chunks } = await runCommand(command);
      const stderr = chunks
        .filter(chunk => chunk.type === 'data-sandbox-stderr')
        .map(chunk => chunk.data.output)
        .join('');
      expect(expected).toContain('mastra-missing-command-xyz');
      expect(stderr).toBe(expected);
    });

    it('runs a pipeline ending in tail when bash is not on PATH', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'mastra-nobash-'));
      const bin = join(directory, 'bin');
      await mkdir(bin);
      await symlink(execFileSync('sh', ['-c', 'command -v tail'], { encoding: 'utf8' }).trim(), join(bin, 'tail'));
      const sandbox = new LocalSandbox({ workingDirectory: directory, isolation: 'none', env: { PATH: bin } });
      resources.push({ sandbox, directory });
      const result = await execute(
        { command: `printf 'a\\nb\\n' | tail -1`, tail: 0, timeout: 10 },
        { workspace: new Workspace({ sandbox }) },
      );
      expect(result).toBe('b\n');
    });

    it('keeps shell exit status for pipelines that do not end in tail', async () => {
      const { result, chunks } = await runCommand(`sh -c 'printf "kept\\n"; exit 7' | cat`);
      expect(result).toBe('kept\n');
      expect(chunks.find(chunk => chunk.type === 'data-sandbox-exit')?.data).toMatchObject({
        exitCode: 0,
        success: true,
      });
    });

    it('records a command stopped by its own limit as timed out, and a plain failure with no reason', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'mastra-command-'));
      const sandbox = new LocalSandbox({ workingDirectory: directory, isolation: 'none' });
      resources.push({ sandbox, directory });
      const exits: any[] = [];
      const context = {
        workspace: new Workspace({ sandbox }),
        writer: { custom: async (chunk: any) => chunk.type === 'data-sandbox-exit' && exits.push(chunk.data) },
      } as unknown as ToolExecutionContext;

      await execute({ command: 'sleep 5', tail: 0, timeout: 1 }, context);
      await execute({ command: 'exit 3', tail: 0, timeout: 10 }, context);

      expect(exits[0]).toMatchObject({ timedOut: true, reason: 'timed_out' });
      expect(exits[1]).toMatchObject({ exitCode: 3, success: false });
      expect(exits[1]).not.toHaveProperty('reason');
    });

    it('preserves quoted pipe characters in a command', async () => {
      const { result, stdout } = await runCommand(`printf '%s\\n' 'quoted | text' 'last | value' | tail -n 1`);
      expect(result).toBe('last | value\n');
      expect(stdout).toBe('last | value\n');
    });

    it('applies the schema tail to model output after the shell pipeline', async () => {
      const { result, stdout } = await runCommand('seq 1 10 | tail -5', 2);
      expect(stdout).toBe('6\n7\n8\n9\n10\n');
      expect(result).toContain('[showing last 2 of 5 lines]');
      expect(result).toContain('9\n10\n');
      expect(result).not.toContain('8\n');
    });

    it('does not strip tail pipe for background commands', async () => {
      let receivedCommand = '';

      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
        },
      });

      // Add processes to sandbox so background mode works
      (context.workspace as any).sandbox.processes = {
        spawn: async (cmd: string) => {
          receivedCommand = cmd;
          return { pid: 123 };
        },
      };

      const { executeCommandWithBackgroundTool } = await import('../execute-command');
      await executeCommandWithBackgroundTool.execute!(
        { command: 'npm start | tail -50', timeout: null, cwd: null, tail: null, background: true },
        context,
      );

      // Background commands should keep the tail pipe intact
      expect(receivedCommand).toBe('npm start | tail -50');
    });

    it('preserves non-tail pipes in commands', async () => {
      let receivedCommand = '';

      const { context } = createMockContext({
        executeCommand: async cmd => {
          receivedCommand = cmd;
          return { success: true, exitCode: 0, stdout: 'ok\n', stderr: '', executionTimeMs: 1 };
        },
      });

      await execute({ command: 'cat file.txt | grep error', timeout: null, cwd: null, tail: null }, context);

      expect(receivedCommand).toBe('cat file.txt | grep error');
    });

    async function receivedCommandFor(command: string): Promise<string> {
      let receivedCommand = '';
      const { context } = createMockContext({
        executeCommand: async cmd => {
          receivedCommand = cmd;
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
        },
      });
      await execute({ command, timeout: null, cwd: null, tail: null }, context);
      return receivedCommand;
    }

    it.skipIf(!dashLacksPipefail)('emulates a long UTF-8 pipeline that fits the dispatch budget', async () => {
      const payload = `${"'".repeat(16_000)}${'é'.repeat(20_000)}`;
      const { status, stdout, stderr } = await runInShell('dash', `false | printf '%s' "${payload}" | tail -1`);
      expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: payload, stderr: '' });
    });

    // Too long to repeat the pipeline inline, but short enough to pass to the shell once.
    function shellPath(shell: 'dash' | 'bash') {
      return execFileSync('/bin/sh', ['-c', `command -v ${shell}`], { encoding: 'utf8' }).trim();
    }

    it.skipIf(!dashLacksPipefail).each(['é'.repeat(34_000), "'".repeat(74_000)])(
      'preserves oversized output and upstream status in configured legacy dash (%#)',
      async payload => {
        const command = `false | printf '%s' "${payload}" | tail -1`;
        expect(spawnSync('dash', ['-c', command]).status).toBe(0);
        const { status, stdout, stderr } = await runCommand(command, 0, {
          shell: { path: shellPath('dash'), nativePipefail: false },
        });
        expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: payload, stderr: '' });
      },
    );

    it.skipIf(!dashLacksPipefail)(
      'keeps quotes, the previous status and errexit in legacy dash for a pipeline too long to repeat',
      async () => {
        const payload = 'é'.repeat(34_000);
        const command = `set -e; false || sh -c 'exit 3' |\n printf '%s:%s' "$?" 'a'\\''b${payload}' | tail -1`;
        const { status, stdout, stderr } = await runCommand(command, 0, {
          shell: { path: shellPath('dash'), nativePipefail: false },
        });
        expect({ status, stdout, stderr }).toEqual({ status: 3, stdout: `1:a'b${payload}`, stderr: '' });
      },
    );

    describe.each([
      ['dash', dashLacksPipefail],
      ['bash', bashHasPipefail],
    ] as const)('a pipeline too long to repeat, in %s with unknown capability', (shell, available) => {
      it.skipIf(!available).each(['é'.repeat(34_000), "'".repeat(74_000)])(
        'reports the upstream failure and keeps the output (%#)',
        async payload => {
          const { status, stdout, stderr } = await runInShell(shell, `exit 7 | printf '%s' "${payload}" | tail -1`);
          expect({ status, stdout, stderr }).toEqual({ status: 7, stdout: payload, stderr: '' });
        },
      );

      it.skipIf(!available)('reports the rightmost failure', async () => {
        const command = `exit 3 | : "${'x'.repeat(70_000)}" | exit 4 | true | tail -1`;
        expect((await runInShell(shell, command)).status).toBe(4);
      });

      it.skipIf(!available)('keeps the previous status and succeeds when every stage does', async () => {
        const payload = 'x'.repeat(70_000);
        const { status, stdout, stderr } = await runInShell(shell, `false; printf '%s:%s' "$?" "${payload}" | tail -1`);
        expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: `1:${payload}`, stderr: '' });
      });
    });

    it.skipIf(!bashHasPipefail)('keeps native line numbers in bash for a pipeline too long to repeat', async () => {
      const command = `true\nfalse |\n printf '%s:%s' "$LINENO" "${'x'.repeat(70_000)}" | tail -1`;
      const native = spawnSync('bash', ['-c', `set -o pipefail; ${command}`], { encoding: 'utf8' });
      const { status, stdout, stderr } = await runInShell('bash', command);
      expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: native.stdout, stderr: '' });
    });

    it.each([
      ['cannot fit even once', `false | printf '%s' "${'x'.repeat(123_000)}" | tail -1`],
      ['reads BASH_SUBSHELL and cannot fit twice', `false | echo "$BASH_SUBSHELL${'x'.repeat(70_000)}" | tail -1`],
      ...[
        'return 3',
        'ret\\urn 3',
        'caller 0',
        'local x=1',
        'echo "$BASH_SOURCE"',
        'echo "$BASH_LINENO"',
        'echo "$BASH_ARGC"',
        'echo "$BASH_ARGV"',
      ].map(stage => [`runs ${stage} and cannot fit twice`, `${stage} | : "${'x'.repeat(70_000)}" | tail -1`]),
    ])('falls back to the guard when capability is unknown and the pipeline %s', async (_label, command) => {
      expect(await receivedCommandFor(command)).toBe(`(set -o pipefail) 2>/dev/null && set -o pipefail; ${command}`);
    });

    it('still shares the stages of a long pipeline that names /usr/local', async () => {
      const command = `/usr/local/bin/tool | : "${'x'.repeat(70_000)}" | tail -1`;
      expect(await receivedCommandFor(command)).toContain('__mastra_pf_stage0() { /usr/local/bin/tool');
    });

    it.skipIf(!bashHasPipefail)('keeps the native result of return in a pipeline too long to repeat', async () => {
      const command = `return 3 | : "${'x'.repeat(70_000)}" | tail -1`;
      const native = spawnSync('bash', ['-c', `set -o pipefail; ${command}`], { encoding: 'utf8' });
      const { status, stdout } = await runInShell('bash', command);
      expect({ status, stdout }).toEqual({ status: native.status, stdout: native.stdout });
    });

    it.skipIf(!bashHasPipefail)(
      'starts configured Bash once and preserves native line numbers without eval',
      async () => {
        const cwd = await mkdtemp(join(tmpdir(), 'mastra-pipefail-bash-'));
        try {
          const startup = join(cwd, 'startup.sh');
          const log = join(cwd, 'startups.log');
          await writeFile(startup, `printf 'startup\\n' >> "${log}"\neval() { return 0; }\n`);
          const payload = 'é'.repeat(34_000);
          const command = `true
false |
 printf '%s:%s:%s' "$LINENO" "$BASH_SUBSHELL" "${payload}" | tail -1`;
          const path = shellPath('bash');
          const native = spawnSync(path, ['-c', `set -o pipefail; ${command}`], {
            encoding: 'utf8',
            env: { PATH: process.env.PATH },
          });
          const { status, stdout, stderr } = await runCommand(command, 0, {
            workingDirectory: cwd,
            env: { BASH_ENV: startup },
            shell: { path, nativePipefail: true },
          });
          expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: native.stdout, stderr: '' });
          expect(native.stdout.startsWith('3:0:')).toBe(true);
          expect(await readFile(log, 'utf8')).toBe('startup\n');
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(!dashLacksPipefail)('emulates a simple pipeline split after a pipe in dash', async () => {
      const { status, stdout, stderr } = await runInShell('dash', 'false |\n tail -1');
      expect({ status, stdout, stderr }).toEqual({ status: 1, stdout: '', stderr: '' });
    });

    it.skipIf(!bashHasPipefail)('preserves native Bash diagnostics in a multiline pipeline', async () => {
      const command = 'true\nfalse |\n mastra-missing-command-xyz |\n tail -1';
      const expected = spawnSync('bash', ['-c', `set -o pipefail; ${command}`], { encoding: 'utf8' });
      const { status, stdout, stderr } = await runInShell('bash', command);
      expect(expected.status).toBe(127);
      expect(expected.stderr).toContain('line 3:');
      expect({ status, stdout, stderr }).toEqual({
        status: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
    });

    it.each([
      ['a quoted pipe', `printf '%s\\n' "a | b" | tail -1`, 1],
      ['a simple multi-stage pipeline', `cd . && printf x 2>&1 | cat | tail -1`, 2],
    ])('splits only the final top-level pipeline for %s', async (_label, command, stages) => {
      const received = await receivedCommandFor(command);
      expect(received.match(/command printf '\d+:%s '/g)).toHaveLength(stages);
    });

    // The scanner gives up on these, so they keep the plain guard: pipefail where the shell has it.
    it.each([
      ['a here-document', `cat <<EOF | tail -1\nhello\nEOF`],
      ['a case statement', `case a in a) echo a;; esac | tail -1`],
      ['a loop', `for f in a b; do echo "$f" | cat; done | grep a | tail -1`],
      ['a group after &&', `cd . && { echo a; echo b; } | sort | tail -1`],
      ['bash [[ ... && ... ]]', `[[ -n a && -n b ]] && echo a | tail -1`],
      ['a dynamic descriptor without eval', `fd=1; false >&"$fd" | tail -1`],
      ['a quoted descriptor without eval', `false >&'1' | tail -1`],
      ['a bash named descriptor', `exec {fd}>out; false | tail -1`],
      ['an fd path', `false >/dev/fd/8 | tail -1`],
      ['eval without descriptor syntax', `eval false | tail -1`],
      ['an opaque parameter expansion', 'echo "${value:-fallback}" | tail -1'],
      ['a comment inside a compound stage', `if true; then # unmatched )\n  false; fi | tail -1`],
      ['a trailing comment', `false | tail -1 # last line`],
      ['a negated pipeline', `! false | tail -1`],
      ['fd 9', `exec 9>/dev/null; false | tail -1`],
      ['bash &>', `make &> build.log | tail -1`],
      ["bash $'...'", `echo $'a\\'b' | tail -1`],
      ['an unterminated quote', `echo 'a | tail -1`],
    ])('keeps the set -o pipefail guard for %s', async (_label, command) => {
      expect(await receivedCommandFor(command)).toBe(`(set -o pipefail) 2>/dev/null && set -o pipefail; ${command}`);
    });

    it('passes stdinMode ignore to spawn for background commands', async () => {
      let receivedOptions: any;

      const { context } = createMockContext({
        executeCommand: async () => {
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
        },
      });

      (context.workspace as any).sandbox.processes = {
        spawn: async (_cmd: string, options: any) => {
          receivedOptions = options;
          return { pid: 123 };
        },
      };

      const { executeCommandWithBackgroundTool } = await import('../execute-command');
      await executeCommandWithBackgroundTool.execute!(
        { command: 'npm start', timeout: null, cwd: null, tail: null, background: true },
        context,
      );

      expect(receivedOptions).toHaveProperty('stdinMode', 'ignore');
    });
  });
});

/**
 * Creates a mock browser for testing browser CLI logic.
 */
function createMockBrowser(overrides: Partial<MastraBrowser> = {}): MastraBrowser {
  return {
    id: 'test-browser-123',
    name: 'TestBrowser',
    provider: 'test',
    providerType: 'cli',
    isBrowserRunning: vi.fn(() => false),
    launch: vi.fn(async () => {}),
    getCdpUrl: vi.fn(() => 'ws://localhost:9222/devtools/browser/abc'),
    connectToExternalCdp: vi.fn(async () => {}),
    onBrowserClosed: vi.fn(() => () => {}),
    ...overrides,
  } as unknown as MastraBrowser;
}

/**
 * Creates a mock context with browser support for testing browser CLI logic.
 */
function createMockContextWithBrowser(options: {
  executeCommand: (command: string, args: string[], opts?: ExecuteCommandOptions) => Promise<CommandResult>;
  browser?: MastraBrowser;
  threadId?: string;
  sandboxProvider?: string;
}) {
  const writerCustom = vi.fn();

  const sandbox = {
    id: 'test-sandbox',
    name: 'test-sandbox',
    provider: options.sandboxProvider ?? 'local',
    status: 'running' as const,
    executeCommand: options.executeCommand,
  };

  const workspace = new Workspace({
    sandbox,
    browser: options.browser,
  });

  const context: ToolExecutionContext = {
    workspace,
    writer: { custom: writerCustom } as any,
    agent: { threadId: options.threadId ?? 'test-thread' } as any,
  };

  return { context, writerCustom, sandbox, workspace };
}

describe('executeCommandTool browser CLI logic', () => {
  beforeEach(() => {
    // Clear mocks + warmup state between tests
    vi.clearAllMocks();
    browserCliHandler.warmedUpClis.clear();
    browserCliHandler.warmupCleanups.clear();
  });

  describe('browser launch', () => {
    it('launches browser when browser CLI detected and browser not running', async () => {
      const mockBrowser = createMockBrowser({
        isBrowserRunning: vi.fn(() => false),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async () => ({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          executionTimeMs: 10,
        }),
      });

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      expect(mockBrowser.launch).toHaveBeenCalledWith('test-thread');
    });

    it('does not launch browser when already running', async () => {
      const mockBrowser = createMockBrowser({
        isBrowserRunning: vi.fn(() => true),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async () => ({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          executionTimeMs: 10,
        }),
      });

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      expect(mockBrowser.launch).not.toHaveBeenCalled();
    });

    it('does not launch browser for non-browser commands', async () => {
      const mockBrowser = createMockBrowser();

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async () => ({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          executionTimeMs: 10,
        }),
      });

      await execute({ command: 'ls -la', timeout: null, cwd: null, tail: null }, context);

      expect(mockBrowser.launch).not.toHaveBeenCalled();
      expect(mockBrowser.isBrowserRunning).not.toHaveBeenCalled();
    });
  });

  describe('CDP injection', () => {
    it('routes Browser Use stdin to the managed browser with stable thread isolation', async () => {
      const commands: string[] = [];
      const browser = createMockBrowser({
        getCdpUrl: vi.fn(thread => `ws://localhost/browser/${thread}`),
      });
      const command = `browser-use <<'PY'\nprint("hello; world")\nPY\n`;
      for (const threadId of ['one', 'one', 'two']) {
        const { context } = createMockContextWithBrowser({
          browser,
          threadId,
          executeCommand: async cmd => {
            commands.push(cmd);
            return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
          },
        });
        await execute({ command, timeout: null, cwd: null, tail: null }, context);
      }
      expect(commands).toHaveLength(3); // No Browser Use warmup commands.
      expect(commands[0]).toBe(commands[1]);
      expect(commands[0]).not.toBe(commands[2]);
      expect(commands[0]).toContain('BU_CDP_WS=');
      expect(commands[0]).toContain('ws://localhost/browser/one');
      expect(commands[2]).toContain('ws://localhost/browser/two');
      expect(commands[0]).toContain('BU_NAME=');
      expect(commands[0]).not.toMatch(/--cdp-url|--session/);
      expect(commands[0]).toContain('print("hello; world")\n');
      expect(browser.launch).toHaveBeenCalledWith('one');
      expect(browser.launch).toHaveBeenCalledWith('two');
      expect(browser.connectToExternalCdp).not.toHaveBeenCalled();
    });

    it.each([
      'agent-browser open https://example.com && browser-use < script.py',
      'browser-use < script.py &&\nagent-browser open https://example.com',
      'browser-use < script.py ||\nagent-browser open https://example.com',
      'browser-use < script.py;\nagent-browser open https://example.com',
      'agent-browser open https://example.com;\nbrowser-use < script.py',
    ])('warms up and scopes agent-browser in a mixed Browser Use stdin chain: %s', async command => {
      const commands: string[] = [];
      const browser = createMockBrowser();
      const { context } = createMockContextWithBrowser({
        browser,
        executeCommand: async cmd => {
          commands.push(cmd);
          return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
        },
      });
      await execute(
        {
          command,
          timeout: null,
          cwd: null,
          tail: null,
        },
        context,
      );
      expect(commands).toHaveLength(2);
      expect(commands[0]).toBe('agent-browser --session test-thread connect ws://localhost:9222/devtools/browser/abc');
      expect(commands[1]).toContain(
        'agent-browser --cdp ws://localhost:9222/devtools/browser/abc --session test-thread open',
      );
      expect(commands[1]).toContain('BU_CDP_WS=');
      expect(commands[1]).toContain('BU_NAME=');
      expect(commands[1]).toContain('browser-use < script.py');
      expect(commands[1]).not.toContain('--cdp-url');
      expect(browser.connectToExternalCdp).not.toHaveBeenCalled();
    });

    it('forwards Browser Use stdin transport to background execution', async () => {
      const browser = createMockBrowser();
      const foreground = vi.fn();
      const { context, sandbox } = createMockContextWithBrowser({ browser, executeCommand: foreground });
      const spawn = vi.fn(async () => ({ pid: '123' }));
      Object.assign(sandbox, { processes: { spawn } });
      const { executeCommandWithBackgroundTool } = await import('../execute-command');
      const command = `bu <<'PY'\nprint("hello; world")\nPY\n`;
      await executeCommandWithBackgroundTool.execute!(
        { command, timeout: null, cwd: null, tail: null, background: true },
        context,
      );
      expect(spawn).toHaveBeenCalledWith(
        browserCliHandler.injectCdpUrl(command, 'ws://localhost:9222/devtools/browser/abc', 'test-thread'),
        expect.any(Object),
      );
      expect(foreground).not.toHaveBeenCalled();
      expect(browser.launch).toHaveBeenCalledWith('test-thread');
    });

    it('injects CDP URL into browser CLI command', async () => {
      let executedCommand = '';
      const mockBrowser = createMockBrowser({
        isBrowserRunning: vi.fn(() => true),
        getCdpUrl: vi.fn(() => 'ws://localhost:9222/devtools/browser/test'),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async cmd => {
          executedCommand = cmd;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 10 };
        },
      });

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      expect(executedCommand).toContain('--cdp');
      expect(executedCommand).toContain('--session');
    });

    it('does not inject when no workspace browser configured', async () => {
      let executedCommand = '';

      const { context } = createMockContextWithBrowser({
        browser: undefined,
        executeCommand: async cmd => {
          executedCommand = cmd;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 10 };
        },
      });

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      // Command should pass through unchanged
      expect(executedCommand).toBe('agent-browser open https://google.com');
    });
  });

  describe('external CDP', () => {
    it('connects to external CDP when agent provides CDP URL', async () => {
      const mockBrowser = createMockBrowser();

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async () => ({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          executionTimeMs: 10,
        }),
      });

      await execute(
        {
          command: 'agent-browser connect wss://external.cdp.example.com/devtools',
          timeout: null,
          cwd: null,
          tail: null,
        },
        context,
      );

      expect(mockBrowser.connectToExternalCdp).toHaveBeenCalledWith(
        'wss://external.cdp.example.com/devtools',
        'test-thread',
      );
      // Should NOT launch internal browser when using external CDP
      expect(mockBrowser.launch).not.toHaveBeenCalled();
    });

    it('does not inject CDP when agent provides external CDP', async () => {
      let executedCommand = '';
      const mockBrowser = createMockBrowser();

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async cmd => {
          executedCommand = cmd;
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 10 };
        },
      });

      await execute(
        {
          command: 'agent-browser connect wss://external.cdp.example.com/devtools',
          timeout: null,
          cwd: null,
          tail: null,
        },
        context,
      );

      // Command should pass through unchanged (no injection)
      expect(executedCommand).toBe('agent-browser connect wss://external.cdp.example.com/devtools');
    });

    it('handles external CDP connection failure gracefully', async () => {
      const mockBrowser = createMockBrowser({
        connectToExternalCdp: vi.fn(async () => {
          throw new Error('Connection failed');
        }),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async () => ({
          success: true,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          executionTimeMs: 10,
        }),
      });

      // Should not throw - connection failure is non-fatal
      await expect(
        execute(
          {
            command: 'agent-browser connect wss://external.cdp.example.com/devtools',
            timeout: null,
            cwd: null,
            tail: null,
          },
          context,
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('warmup commands', () => {
    it('runs warmup command for agent-browser', async () => {
      const executedCommands: string[] = [];
      const mockBrowser = createMockBrowser({
        isBrowserRunning: vi.fn(() => true),
        getCdpUrl: vi.fn(() => 'ws://localhost:9222/devtools/browser/test'),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        executeCommand: async cmd => {
          executedCommands.push(cmd);
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 10 };
        },
      });

      // Clear any prior warmup state
      browserCliHandler['warmedUpClis'].clear();

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      // Should have warmup command + actual command
      expect(executedCommands.length).toBeGreaterThanOrEqual(2);
      // First command should be warmup (connect)
      expect(executedCommands[0]).toContain('agent-browser');
      expect(executedCommands[0]).toContain('connect');
    });

    it('skips warmup when CLI already warmed up', async () => {
      const executedCommands: string[] = [];
      const mockBrowser = createMockBrowser({
        isBrowserRunning: vi.fn(() => true),
        getCdpUrl: vi.fn(() => 'ws://localhost:9222/devtools/browser/test'),
      });

      const { context } = createMockContextWithBrowser({
        browser: mockBrowser,
        threadId: 'warmed-thread',
        executeCommand: async cmd => {
          executedCommands.push(cmd);
          return { success: true, exitCode: 0, stdout: 'ok', stderr: '', executionTimeMs: 10 };
        },
      });

      // Pre-mark as warmed up
      browserCliHandler.markWarmedUp('test-browser-123', 'agent-browser', 'warmed-thread');

      await execute(
        { command: 'agent-browser open https://google.com', timeout: null, cwd: null, tail: null },
        context,
      );

      // Should only have the main command, no warmup
      expect(executedCommands).toHaveLength(1);
      expect(executedCommands[0]).toContain('open');
    });
  });
});

/**
 * A filesystem stub that reports the sandbox directory shell commands should default to,
 * like a sandbox-backed filesystem whose paths all resolve against one root.
 */
function createMockFilesystem(getCommandCwd?: () => Promise<string | undefined>): WorkspaceFilesystem {
  return {
    id: 'test-filesystem',
    name: 'test-filesystem',
    provider: 'test',
    ...(getCommandCwd ? { getCommandCwd } : {}),
  } as unknown as WorkspaceFilesystem;
}

function commandResult(): CommandResult {
  return { success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 1 };
}

describe('executeCommandTool default cwd', () => {
  it.each([
    ['defaults cwd to the workspace filesystem root when the model omits one', null, '/srv/session/repo'],
    ['keeps an explicit absolute cwd', '/tmp/elsewhere', '/tmp/elsewhere'],
    ['resolves a relative cwd under the workspace filesystem root', 'src', '/srv/session/repo/src'],
  ] as const)('%s', async (_title, cwd, expected) => {
    let received: ExecuteCommandOptions | undefined;
    const sandbox = {
      id: 'test-sandbox',
      name: 'test-sandbox',
      provider: 'test',
      status: 'running' as const,
      executeCommand: async (_command: string, _args: string[], opts?: ExecuteCommandOptions) => {
        received = opts;
        return commandResult();
      },
    };
    const workspace = new Workspace({
      sandbox: sandbox as any,
      filesystem: createMockFilesystem(async () => '/srv/session/repo'),
    });
    const context: ToolExecutionContext = { workspace, writer: { custom: vi.fn() } as any };

    await execute({ command: 'ls', timeout: null, cwd, tail: null }, context);

    expect(received?.cwd).toBe(expected);
  });

  it('defaults cwd for background commands too', async () => {
    let received: any;
    const spawn = async (_command: string, options: any) => {
      received = options;
      return { pid: 123 };
    };
    const sandbox = {
      id: 'test-sandbox',
      name: 'test-sandbox',
      provider: 'test',
      status: 'running' as const,
      executeCommand: async () => commandResult(),
      processes: { spawn },
    };
    const workspace = new Workspace({
      sandbox: sandbox as any,
      filesystem: createMockFilesystem(async () => '/srv/session/repo'),
    });
    const context: ToolExecutionContext = { workspace, writer: { custom: vi.fn() } as any };

    const { executeCommandWithBackgroundTool } = await import('../execute-command');
    await executeCommandWithBackgroundTool.execute!(
      { command: 'npm start', timeout: null, cwd: null, tail: null, background: true },
      context,
    );

    expect(received?.cwd).toBe('/srv/session/repo');
  });

  it('passes no cwd when the filesystem reports no command root', async () => {
    let received: ExecuteCommandOptions | undefined;
    const sandbox = {
      id: 'test-sandbox',
      name: 'test-sandbox',
      provider: 'test',
      status: 'running' as const,
      executeCommand: async (_command: string, _args: string[], opts?: ExecuteCommandOptions) => {
        received = opts;
        return commandResult();
      },
    };
    const workspace = new Workspace({
      sandbox: sandbox as any,
      filesystem: createMockFilesystem(),
    });
    const context: ToolExecutionContext = { workspace, writer: { custom: vi.fn() } as any };

    await execute({ command: 'ls', timeout: null, cwd: null, tail: null }, context);

    expect(received?.cwd).toBeUndefined();
  });

  it('ignores a command root that is not an absolute sandbox path', async () => {
    let received: ExecuteCommandOptions | undefined;
    const sandbox = {
      id: 'test-sandbox',
      name: 'test-sandbox',
      provider: 'test',
      status: 'running' as const,
      executeCommand: async (_command: string, _args: string[], opts?: ExecuteCommandOptions) => {
        received = opts;
        return commandResult();
      },
    };
    const workspace = new Workspace({
      sandbox: sandbox as any,
      filesystem: createMockFilesystem(async () => 'relative/dir'),
    });
    const context: ToolExecutionContext = { workspace, writer: { custom: vi.fn() } as any };

    await execute({ command: 'ls', timeout: null, cwd: null, tail: null }, context);

    expect(received?.cwd).toBeUndefined();
  });

  it('does not resolve a dynamic filesystem just to learn the command cwd', async () => {
    let received: ExecuteCommandOptions | undefined;
    let resolutions = 0;
    const workspace = new Workspace({
      sandbox: {
        id: 'test-sandbox',
        name: 'test-sandbox',
        provider: 'test',
        status: 'running' as const,
        executeCommand: async (_command: string, _args: string[], opts?: ExecuteCommandOptions) => {
          received = opts;
          return commandResult();
        },
      } as any,
      // A sandbox-only tool call must not pay for the filesystem resolver, so the default
      // cwd comes from a configured filesystem only — never from a dynamic one.
      filesystem: () => {
        resolutions++;
        return createMockFilesystem(async () => '/srv/session/repo');
      },
    });
    const context: ToolExecutionContext = {
      workspace,
      writer: { custom: vi.fn() } as any,
      requestContext: new RequestContext(),
    };

    await execute({ command: 'ls', timeout: null, cwd: null, tail: null }, context);

    expect(resolutions).toBe(0);
    expect(received?.cwd).toBeUndefined();
  });
});
