/**
 * MastraSandbox Base Class Tests
 *
 * Tests the abstract base class functionality including:
 * - MountManager creation based on mount() implementation
 * - Logger propagation to MountManager
 *
 * Based on the Workspace Filesystem & Sandbox Test Plan.
 */

import { describe, it, expect, vi } from 'vitest';

import type { IMastraLogger } from '../../logger';
import type { WorkspaceFilesystem } from '../filesystem/filesystem';
import type { MountResult } from '../filesystem/mount';
import type { ProviderStatus, SandboxStartResult } from '../lifecycle';

import { SandboxNotReadyError } from './errors';
import { MastraSandbox } from './mastra-sandbox';
import type { MastraSandboxOptions, SandboxStartOptions } from './mastra-sandbox';
import type { MountManager } from './mount-manager';
import { ProcessHandle, SandboxProcessManager } from './process-manager';
import type { SpawnProcessOptions } from './process-manager';
import { DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES } from './process-manager/process-handle';
import type { WorkspaceSandbox } from './sandbox';
import { isInSandboxTeardown } from './teardown-context';
import type { CommandResult } from './types';

/**
 * Concrete implementation of MastraSandbox WITH mount() method.
 */
class MountableSandbox extends MastraSandbox {
  // Declare mounts as non-optional for this class
  declare readonly mounts: MountManager;

  readonly id = 'test-mountable-sandbox';
  readonly name = 'MountableSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  /** Track lifecycle calls for ordering verification */
  readonly calls: string[] = [];

  constructor(options?: MastraSandboxOptions) {
    super({ ...options, name: 'MountableSandbox' });
  }

  async start(): Promise<void> {
    this.calls.push('start');
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
  }

  async destroy(): Promise<void> {
    this.calls.push('destroy');
  }

  async mount(_filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult> {
    return { success: true, mountPath };
  }

  async unmount(_mountPath: string): Promise<void> {
    // no-op
  }

  async executeCommand(
    command: string,
    args?: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return { exitCode: 0, stdout: `${command} ${args?.join(' ') || ''}`, stderr: '' };
  }
}

/**
 * Concrete implementation of MastraSandbox WITHOUT mount() method.
 */
class NonMountableSandbox extends MastraSandbox {
  readonly id = 'test-non-mountable-sandbox';
  readonly name = 'NonMountableSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  constructor() {
    super({ name: 'NonMountableSandbox' });
  }

  async executeCommand(
    command: string,
    args?: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return { exitCode: 0, stdout: `${command} ${args?.join(' ') || ''}`, stderr: '' };
  }
}

class ExecuteCommandProcessHandle extends ProcessHandle {
  readonly pid = 'execute-command-process';
  exitCode: number | undefined;

  constructor(
    options: SpawnProcessOptions | undefined,
    private readonly output: string,
  ) {
    super(options);
  }

  async wait(): Promise<CommandResult> {
    this.emitStdout(this.output);
    this.exitCode = 0;
    return {
      success: true,
      exitCode: 0,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: 0,
    };
  }

  async kill(): Promise<boolean> {
    this.exitCode = 137;
    return true;
  }

  async sendStdin(): Promise<void> {}

  async closeStdin(): Promise<void> {}
}

class ExecuteCommandProcessManager extends SandboxProcessManager {
  lastOptions: SpawnProcessOptions | undefined;

  constructor(private readonly output: string) {
    super();
  }

  async spawn(_command: string, options?: SpawnProcessOptions): Promise<ProcessHandle> {
    this.lastOptions = options;
    return new ExecuteCommandProcessHandle(options, this.output);
  }

  async list(): Promise<[]> {
    return [];
  }
}

class ProcessBackedSandbox extends MastraSandbox {
  readonly id = 'test-process-backed-sandbox';
  readonly name = 'ProcessBackedSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  constructor(processes: SandboxProcessManager, env?: Record<string, string | undefined>) {
    super({ name: 'ProcessBackedSandbox', processes, env });
  }

  // Nothing to provision: these tests exercise the process manager and the env
  // overlay, so the sandbox declares an explicit no-op start.
  async start(): Promise<void> {}
}

/**
 * Create a mock logger for testing.
 */
function createMockLogger(): IMastraLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as IMastraLogger;
}

describe('MastraSandbox Base Class', () => {
  it('preserves original argv through the process manager env wrapper', async () => {
    const pm = new ExecuteCommandProcessManager('first second');
    const sandbox = new ProcessBackedSandbox(pm, { BASE: 'base' });
    const args = ['-c', 'printf "first" && printf " second"', '', 'a\\b'];
    const release = vi.spyOn(pm, 'release');
    const result = await sandbox.executeCommand!('sh', args, { env: { CALL: 'call' } });

    expect(pm.lastOptions?.originalInvocation).toEqual({ command: 'sh', args });
    expect(pm.lastOptions?.originalInvocation?.args).not.toBe(args);
    expect(pm.lastOptions?.env).toMatchObject({ BASE: 'base', CALL: 'call' });
    expect(result.stdout).toBe('first second');
    expect(result.command).toContain('sh -c');
    expect(release).toHaveBeenCalledWith('execute-command-process');
  });

  it.each([undefined, []])('does not add invocation metadata for absent argv: %s', async args => {
    const pm = new ExecuteCommandProcessManager('');
    const sandbox = new ProcessBackedSandbox(pm);
    await sandbox.executeCommand!('echo hello', args);
    expect(pm.lastOptions).not.toHaveProperty('originalInvocation');
  });
  describe('MountManager Creation', () => {
    it('constructor creates MountManager if mount() implemented', () => {
      const sandbox = new MountableSandbox();

      expect(sandbox.mounts).toBeDefined();
      expect(sandbox.mounts.entries).toBeInstanceOf(Map);
    });

    it('constructor does not create MountManager if mount() not implemented', () => {
      const sandbox = new NonMountableSandbox();

      expect(sandbox.mounts).toBeUndefined();
    });

    it('MountManager receives mount function bound to sandbox', async () => {
      const sandbox = new MountableSandbox();

      // Create a mock filesystem with getMountConfig
      const mockFilesystem = {
        id: 'test-fs',
        name: 'TestFS',
        provider: 'test',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'test' }),
      } as unknown as WorkspaceFilesystem;

      // Add filesystem to mounts
      sandbox.mounts.add({ '/test': mockFilesystem });

      // Start sandbox to trigger processPending
      await sandbox._start();

      // The mount should have been processed
      expect(sandbox.mounts.get('/test')?.state).toBe('mounted');
    });
  });

  describe('Logger Propagation', () => {
    it('__setLogger propagates to MountManager', () => {
      const sandbox = new MountableSandbox();
      const mockLogger = createMockLogger();

      // Spy on MountManager's __setLogger
      const setLoggerSpy = vi.spyOn(sandbox.mounts, '__setLogger');

      sandbox.__setLogger(mockLogger);

      expect(setLoggerSpy).toHaveBeenCalledWith(mockLogger);
    });

    it('__setLogger does not error when mounts is undefined', () => {
      const sandbox = new NonMountableSandbox();
      const mockLogger = createMockLogger();

      // Should not throw
      expect(() => sandbox.__setLogger(mockLogger)).not.toThrow();
    });

    it('logger is available in subclass after __setLogger', () => {
      const sandbox = new MountableSandbox();
      const mockLogger = createMockLogger();

      sandbox.__setLogger(mockLogger);

      // Access the logger via a method that uses it
      // The sandbox's internal logger should now be the mock
      expect(sandbox['logger']).toBeDefined();
    });
  });

  describe('Snapshot', () => {
    it('resolves as a no-op by default', async () => {
      const sandbox = new MountableSandbox();

      await expect(sandbox.snapshot()).resolves.toBeUndefined();
    });
  });

  describe('Lifecycle Methods', () => {
    it('_start() sets status to running', async () => {
      const sandbox = new MountableSandbox();

      expect(sandbox.status).toBe('pending');

      await sandbox._start();

      expect(sandbox.status).toBe('running');
    });

    it('_start() processes pending mounts after startup', async () => {
      const sandbox = new MountableSandbox();
      const mockFilesystem = {
        id: 'test-fs',
        name: 'TestFS',
        provider: 'test',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'test' }),
      } as unknown as WorkspaceFilesystem;

      // Add pending mount before start
      sandbox.mounts.add({ '/data': mockFilesystem });

      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      await sandbox._start();

      // After start, mount should be processed
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    });

    it('_stop() sets status to stopped', async () => {
      const sandbox = new MountableSandbox();
      await sandbox._start();

      expect(sandbox.status).toBe('running');

      await sandbox._stop();

      expect(sandbox.status).toBe('stopped');
    });

    it('_destroy() sets status to destroyed', async () => {
      const sandbox = new MountableSandbox();
      await sandbox._start();

      await sandbox._destroy();

      expect(sandbox.status).toBe('destroyed');
    });

    it('_start() on destroyed sandbox throws', async () => {
      const sandbox = new MountableSandbox();
      await sandbox._start();
      await sandbox._destroy();

      await expect(sandbox._start()).rejects.toThrow(/destroyed/);
    });
  });

  describe('Lifecycle Hooks', () => {
    it('onStart fires after sandbox is running', async () => {
      let statusDuringHook: ProviderStatus | undefined;

      const sandbox = new MountableSandbox({
        onStart: ({ sandbox: s }) => {
          statusDuringHook = s.status;
        },
      });

      await sandbox._start();

      expect(statusDuringHook).toBe('running');
    });

    it('onStart fires after start() but before mount processing', async () => {
      const sandbox = new MountableSandbox({
        onStart: () => {
          sandbox.calls.push('onStart');
        },
      });

      const processPendingSpy = vi.spyOn(sandbox.mounts, 'processPending').mockImplementation(async () => {
        sandbox.calls.push('processPending');
      });

      await sandbox._start();

      expect(sandbox.calls).toEqual(['start', 'onStart', 'processPending']);

      processPendingSpy.mockRestore();
    });

    it('onStop fires before stop()', async () => {
      const sandbox = new MountableSandbox({
        onStop: () => {
          sandbox.calls.push('onStop');
        },
      });

      await sandbox._start();
      sandbox.calls.length = 0; // reset after start

      await sandbox._stop();

      expect(sandbox.calls).toEqual(['onStop', 'stop']);
    });

    it('onDestroy fires before destroy()', async () => {
      const sandbox = new MountableSandbox({
        onDestroy: () => {
          sandbox.calls.push('onDestroy');
        },
      });

      await sandbox._start();
      sandbox.calls.length = 0;

      await sandbox._destroy();

      expect(sandbox.calls).toEqual(['onDestroy', 'destroy']);
    });

    it('hooks receive { sandbox } arg referencing the sandbox instance', async () => {
      let receivedArg: unknown;

      const sandbox = new MountableSandbox({
        onStart: arg => {
          receivedArg = arg;
        },
      });

      await sandbox._start();

      expect(receivedArg).toEqual({ sandbox });
    });

    it('async hooks are awaited before continuing', async () => {
      let sideEffect = false;

      const sandbox = new MountableSandbox({
        onStart: async () => {
          await new Promise(resolve => setTimeout(resolve, 50));
          sideEffect = true;
        },
      });

      await sandbox._start();

      expect(sideEffect).toBe(true);
    });

    it('onStart error is fatal: _start() rejects and the sandbox is marked errored', async () => {
      const sandbox = new MountableSandbox({
        onStart: () => {
          throw new Error('onStart boom');
        },
      });

      // onStart is the setup seam — a caller must never observe a running
      // sandbox whose setup hook failed.
      await expect(sandbox._start()).rejects.toThrow(/onStart hook failed: onStart boom/);
      expect(sandbox.status).toBe('error');
    });

    it('onStop error sets status to error and propagates', async () => {
      const sandbox = new MountableSandbox({
        onStop: () => {
          throw new Error('onStop boom');
        },
      });

      await sandbox._start();
      await expect(sandbox._stop()).rejects.toThrow('onStop boom');
      expect(sandbox.status).toBe('error');
    });

    it('onDestroy error sets status to error and propagates', async () => {
      const sandbox = new MountableSandbox({
        onDestroy: () => {
          throw new Error('onDestroy boom');
        },
      });

      await sandbox._start();
      await expect(sandbox._destroy()).rejects.toThrow('onDestroy boom');
      expect(sandbox.status).toBe('error');
    });

    it('lifecycle methods work without hooks', async () => {
      const sandbox = new MountableSandbox(); // no hooks

      await sandbox._start();
      expect(sandbox.status).toBe('running');

      await sandbox._stop();
      expect(sandbox.status).toBe('stopped');
    });

    it('onStart hook can call sandbox methods', async () => {
      let commandResult: { exitCode: number; stdout: string } | undefined;

      const sandbox = new MountableSandbox({
        onStart: async ({ sandbox: s }) => {
          commandResult = await s.executeCommand!('echo', ['hello']);
        },
      });

      await sandbox._start();

      expect(commandResult).toBeDefined();
      expect(commandResult!.exitCode).toBe(0);
      expect(commandResult!.stdout).toContain('hello');
    });

    it('concurrent _start() calls only fire onStart once', async () => {
      let callCount = 0;

      const sandbox = new MountableSandbox({
        onStart: async () => {
          callCount++;
          // Simulate async work so both callers overlap
          await new Promise(resolve => setTimeout(resolve, 20));
        },
      });

      // Fire two concurrent _start() calls
      await Promise.all([sandbox._start(), sandbox._start()]);

      expect(callCount).toBe(1);
      expect(sandbox.status).toBe('running');
    });
  });

  describe('setOnStart', () => {
    it('attaches a hook after construction, so hosts need not thread one through the constructor', async () => {
      const calls: string[] = [];
      const sandbox = new MountableSandbox();

      sandbox.setOnStart(() => () => {
        calls.push('attached');
      });
      await sandbox._start();

      expect(calls).toEqual(['attached']);
    });

    it('hands the updater the constructor hook so an attach composes instead of clobbering', async () => {
      const calls: string[] = [];
      const sandbox = new MountableSandbox({
        onStart: () => {
          calls.push('constructor');
        },
      });

      // Caller controls the order: ours first, so the hook that was already
      // there observes whatever setup we performed.
      sandbox.setOnStart(previous => async args => {
        calls.push('attached');
        await previous?.(args);
      });
      await sandbox._start();

      expect(calls).toEqual(['attached', 'constructor']);
    });

    it('chains across repeated calls without a hook registry', async () => {
      const calls: string[] = [];
      const sandbox = new MountableSandbox({
        onStart: () => {
          calls.push('constructor');
        },
      });

      sandbox.setOnStart(previous => async args => {
        await previous?.(args);
        calls.push('first');
      });
      sandbox.setOnStart(previous => async args => {
        await previous?.(args);
        calls.push('second');
      });
      await sandbox._start();

      expect(calls).toEqual(['constructor', 'first', 'second']);
    });

    it('replaces the existing hook when the updater ignores it', async () => {
      const calls: string[] = [];
      const sandbox = new MountableSandbox({
        onStart: () => {
          calls.push('constructor');
        },
      });

      sandbox.setOnStart(() => () => {
        calls.push('replacement');
      });
      await sandbox._start();

      expect(calls).toEqual(['replacement']);
    });

    it('passes the hook args through the composed chain', async () => {
      let receivedArg: unknown;
      const sandbox = new MountableSandbox({
        onStart: arg => {
          receivedArg = arg;
        },
      });

      sandbox.setOnStart(previous => async args => {
        await previous?.(args);
      });
      await sandbox._start();

      expect(receivedArg).toEqual({ sandbox });
    });

    it('keeps hook failures fatal when the hook arrived through setOnStart', async () => {
      const sandbox = new MountableSandbox();

      sandbox.setOnStart(() => () => {
        throw new Error('attached boom');
      });

      await expect(sandbox._start()).rejects.toThrow(/onStart hook failed: attached boom/);
      expect(sandbox.status).toBe('error');
    });

    it('applies to the next start, not the one already running', async () => {
      const calls: string[] = [];
      const sandbox = new MountableSandbox();

      await sandbox._start();
      sandbox.setOnStart(() => () => {
        calls.push('attached');
      });
      expect(calls).toEqual([]);

      await sandbox._stop();
      await sandbox._start();

      expect(calls).toEqual(['attached']);
    });
  });

  describe('Built-in executeCommand', () => {
    it('applies a subclass foreground default without limiting background spawns', async () => {
      class TimedSandbox extends ProcessBackedSandbox {
        protected defaultCommandTimeout = 300;
      }
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new TimedSandbox(manager);

      await sandbox.executeCommand!('echo ok');
      expect(manager.lastOptions?.timeout).toBe(300);
      await sandbox.executeCommand!('echo ok', [], { timeout: 0 });
      expect(manager.lastOptions?.timeout).toBe(0);
      await sandbox.processes!.spawn('echo ok');
      expect(manager.lastOptions?.timeout).toBeUndefined();
      await new ProcessBackedSandbox(manager).executeCommand!('echo ok');
      expect(manager.lastOptions?.timeout).toBeUndefined();
    });

    it('bounds retained command output by default', async () => {
      const output = 'a'.repeat(5) + 'x'.repeat(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES);
      const manager = new ExecuteCommandProcessManager(output);
      const sandbox = new ProcessBackedSandbox(manager);

      const result = await sandbox.executeCommand!('node', ['script.js']);

      expect(manager.lastOptions?.maxRetainedBytes).toBe(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES);
      expect(result.stdout).toBe('x'.repeat(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES));
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stdoutDroppedBytes).toBe(5);
    });

    it('retains full command output when the caller passes Infinity', async () => {
      const output = 'x'.repeat(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES + 5);
      const manager = new ExecuteCommandProcessManager(output);
      const sandbox = new ProcessBackedSandbox(manager);

      const result = await sandbox.executeCommand!('node', ['script.js'], { maxRetainedBytes: Infinity });

      expect(result.stdout).toBe(output);
      expect(result.stdoutTruncated).toBe(false);
      expect(result.stdoutDroppedBytes).toBe(0);
      expect(manager.lastOptions?.maxRetainedBytes).toBe(Infinity);
    });

    it('passes explicit executeCommand retention limits through to spawn', async () => {
      const manager = new ExecuteCommandProcessManager('abcdef');
      const sandbox = new ProcessBackedSandbox(manager);

      const result = await sandbox.executeCommand!('node', ['script.js'], { maxRetainedBytes: 3 });

      expect(result.stdout).toBe('def');
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stdoutDroppedBytes).toBe(3);
      expect(manager.lastOptions?.maxRetainedBytes).toBe(3);
    });
  });

  describe('Env overlay', () => {
    it('passes constructor env to spawn options', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager, { CTOR_VAR: 'from-ctor' });

      await sandbox.processes!.spawn('echo hi');

      expect(manager.lastOptions?.env).toEqual({ CTOR_VAR: 'from-ctor' });
    });

    it('makes setEnv values after construction visible to the next spawn', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager);

      sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'ghs_installed' }));
      await sandbox.processes!.spawn('gh auth status');

      expect(manager.lastOptions?.env).toEqual({ GH_TOKEN: 'ghs_installed' });
    });

    it('rotates values: a second setEnv for the same key wins on the next spawn', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager);

      sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'ghs_first' }));
      sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'ghs_rotated' }));
      await sandbox.processes!.spawn('gh auth status');

      expect(manager.lastOptions?.env).toEqual({ GH_TOKEN: 'ghs_rotated' });
    });

    it('lets per-call env win over the overlay while keeping other overlay keys', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager, { SHARED: 'overlay', KEPT: 'kept' });

      await sandbox.processes!.spawn('echo hi', { env: { SHARED: 'per-call' } });

      expect(manager.lastOptions?.env).toEqual({ SHARED: 'per-call', KEPT: 'kept' });
    });

    it('removes keys unset by the setEnv updater from the next spawn', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager, { DROP_ME: 'secret', KEEP_ME: 'kept' });

      sandbox.setEnv(env => {
        const { DROP_ME: _drop, ...rest } = env;
        return rest;
      });
      await sandbox.processes!.spawn('echo hi');

      expect(manager.lastOptions?.env).toEqual({ KEEP_ME: 'kept' });
      expect(manager.lastOptions?.env).not.toHaveProperty('DROP_ME');
    });

    it('leaves spawn options untouched when the overlay is empty', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager);

      await sandbox.processes!.spawn('echo hi');
      expect(manager.lastOptions).toBeUndefined();

      await sandbox.processes!.spawn('echo hi', { cwd: '/tmp' });
      expect(manager.lastOptions).toEqual({ cwd: '/tmp' });
      expect(manager.lastOptions?.env).toBeUndefined();
    });

    it('applies the overlay to the built-in executeCommand route', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager);

      sandbox.setEnv(env => ({ ...env, DEMO_TOKEN: 'tok_exec' }));
      await sandbox.executeCommand!('printenv', ['DEMO_TOKEN']);

      expect(manager.lastOptions?.env).toEqual({ DEMO_TOKEN: 'tok_exec' });
    });

    it('is immune to callers mutating retained updater results or overlay snapshots', async () => {
      const manager = new ExecuteCommandProcessManager('ok');
      const sandbox = new ProcessBackedSandbox(manager);

      // (a) mutating the object returned from the updater after the fact
      let retained: Record<string, string | undefined> = {};
      sandbox.setEnv(env => {
        retained = { ...env, STABLE: 'yes' };
        return retained;
      });
      retained.INJECTED = 'nope';

      // (b) mutating the snapshot returned by getEnv()
      const snapshot = sandbox.getEnv();
      snapshot.ALSO_INJECTED = 'nope';

      await sandbox.processes!.spawn('echo hi');

      expect(manager.lastOptions?.env).toEqual({ STABLE: 'yes' });
    });
  });

  describe('Working directory', () => {
    class WdSandbox extends MastraSandbox {
      readonly id = 'wd-sandbox';
      readonly name = 'WdSandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      constructor(workingDirectory?: string) {
        super({ name: 'WdSandbox', workingDirectory });
      }

      async start(): Promise<void> {}

      /** Test seam for the protected setter (probe-based providers use it). */
      probeResolved(dir: string): void {
        this.setWorkingDirectory(dir);
      }
    }

    it('stores the constructor option and exposes it via the getter', () => {
      const sandbox = new WdSandbox('/srv/app');
      expect(sandbox.workingDirectory).toBe('/srv/app');
    });

    it('is undefined when the option is omitted', () => {
      const sandbox = new WdSandbox();
      expect(sandbox.workingDirectory).toBeUndefined();
    });

    it('setWorkingDirectory updates the getter', () => {
      const sandbox = new WdSandbox();
      sandbox.probeResolved('/home/probe/repo');
      expect(sandbox.workingDirectory).toBe('/home/probe/repo');

      const configured = new WdSandbox('/srv/app');
      configured.probeResolved('/srv/other');
      expect(configured.workingDirectory).toBe('/srv/other');
    });
  });
});

// =============================================================================
// Start lifecycle wrap: coalescing, SandboxStartResult, fatal onStart
// =============================================================================

/**
 * Sandbox with a controllable start() impl. Records every executeCommand
 * invocation.
 */
class LifecycleSandbox extends MastraSandbox {
  readonly id = 'lifecycle-sandbox';
  readonly name = 'LifecycleSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  implCalls = 0;
  /** Sequence of executeCommand command strings. */
  commands: Array<{ command: string; env?: Record<string, string> }> = [];

  startResult: { outcome: 'created' | 'connected' } | undefined;
  startError: Error | undefined;
  startGate: Promise<void> | undefined;
  statusDuringImpl: ProviderStatus | undefined;
  startOptions: SandboxStartOptions | undefined;

  constructor(options?: MastraSandboxOptions) {
    super({ ...options, name: 'LifecycleSandbox' });
  }

  async start(options?: SandboxStartOptions): Promise<{ outcome: 'created' | 'connected' } | void> {
    this.implCalls += 1;
    this.statusDuringImpl = this.status;
    this.startOptions = options;
    if (this.startGate) await this.startGate;
    if (this.startError) throw this.startError;
    return this.startResult;
  }

  async executeCommand(
    command: string,
    _args?: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.commands.push({ command, env: options?.env as Record<string, string> | undefined });
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

describe('MastraSandbox start lifecycle wrap', () => {
  it('routes direct start() through the wrapper (status transitions applied, result returned)', async () => {
    const sandbox = new LifecycleSandbox();
    sandbox.startResult = { outcome: 'created' };

    const result = await sandbox.start();

    expect(result).toEqual({ outcome: 'created' });
    expect(sandbox.implCalls).toBe(1);
    expect(sandbox.statusDuringImpl).toBe('starting');
    expect(sandbox.status).toBe('running');
  });

  it('forwards start options to the provider implementation', async () => {
    const sandbox = new LifecycleSandbox();
    const controller = new AbortController();

    await sandbox.start({ abortSignal: controller.signal });

    expect(sandbox.startOptions).toEqual({ abortSignal: controller.signal });
  });

  it('coalesces concurrent direct start() and _start() calls onto one attempt', async () => {
    const sandbox = new LifecycleSandbox();
    sandbox.startResult = { outcome: 'created' };
    let release!: () => void;
    sandbox.startGate = new Promise<void>(resolve => (release = resolve));

    const p1 = sandbox.start();
    const p2 = sandbox.start();
    const p3 = sandbox._start();
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(sandbox.implCalls).toBe(1);
    // Joined callers share the attempt's result.
    expect(r1).toEqual({ outcome: 'created' });
    expect(r2).toEqual({ outcome: 'created' });
    expect(r3).toEqual({ outcome: 'created' });
  });

  it("reports outcome 'connected' from the already-running early return without re-invoking the impl", async () => {
    const sandbox = new LifecycleSandbox();
    sandbox.startResult = { outcome: 'created' };

    await sandbox.start();
    const second = await sandbox.start();

    expect(second).toEqual({ outcome: 'connected' });
    expect(sandbox.implCalls).toBe(1);
  });

  it('does not latch failures: a failed start can be retried', async () => {
    const sandbox = new LifecycleSandbox();
    sandbox.startError = new Error('provider down');

    await expect(sandbox.start()).rejects.toThrow('provider down');
    expect(sandbox.status).toBe('error');

    sandbox.startError = undefined;
    sandbox.startResult = { outcome: 'connected' };
    await sandbox.start();

    expect(sandbox.implCalls).toBe(2);
    expect(sandbox.status).toBe('running');
  });

  describe('fatal onStart', () => {
    it('a thrown onStart rejects start(), marks the sandbox errored, and the next start retries the hook', async () => {
      const onStart = vi
        .fn()
        .mockRejectedValueOnce(new Error('git clone failed: Killed (exit 137)'))
        .mockResolvedValue(undefined);
      const sandbox = new LifecycleSandbox({ onStart });
      sandbox.startResult = { outcome: 'created' };

      await expect(sandbox.start()).rejects.toThrow(/onStart hook failed: git clone failed: Killed \(exit 137\)/);
      expect(sandbox.status).toBe('error');

      // Nothing latched: the next start re-runs the full attempt incl. the hook.
      await expect(sandbox.start()).resolves.toEqual({ outcome: 'created' });
      expect(sandbox.status).toBe('running');
      expect(onStart).toHaveBeenCalledTimes(2);
    });

    it('a caller awaiting start() never observes running before the hook finished', async () => {
      let resolveHook!: () => void;
      const hookGate = new Promise<void>(resolve => (resolveHook = resolve));
      const onStart = vi.fn(() => hookGate);
      const sandbox = new LifecycleSandbox({ onStart });
      sandbox.startResult = { outcome: 'created' };

      let settled = false;
      const startPromise = sandbox.start().then(r => {
        settled = true;
        return r;
      });
      await new Promise(r => setTimeout(r, 10));
      expect(settled).toBe(false);
      resolveHook();
      await expect(startPromise).resolves.toEqual({ outcome: 'created' });
    });

    it('an onStart hook can execute commands through the sandbox (status is running before the hook fires)', async () => {
      // Setup hooks run their work through the sandbox's own command path; the
      // pm.spawn wrapper calls ensureRunning(), which must not deadlock
      // joining the in-flight start.
      class PmHookSandbox extends MastraSandbox {
        readonly id = 'pm-hook-sandbox';
        readonly name = 'PmHookSandbox';
        readonly provider = 'test';
        status: ProviderStatus = 'pending';
        constructor(onStart: MastraSandboxOptions['onStart']) {
          super({ name: 'PmHookSandbox', processes: new ExecuteCommandProcessManager('ok'), onStart });
        }
        protected override async create(): Promise<void> {}
      }

      const ran: string[] = [];
      const sandbox: PmHookSandbox = new PmHookSandbox(async ({ sandbox: sb }) => {
        const result = await sb.executeCommand!('echo setup');
        ran.push(`exit:${result.exitCode}`);
      });

      await expect(
        Promise.race([
          sandbox.start(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock: start() never resolved')), 2000)),
        ]),
      ).resolves.toEqual({ outcome: 'created' });
      expect(ran).toEqual(['exit:0']);
      expect(sandbox.status).toBe('running');
    });
  });

  it('forwards the start outcome to the onStart hook', async () => {
    const onStart = vi.fn();
    const sandbox = new LifecycleSandbox({ onStart });
    sandbox.startResult = { outcome: 'connected' };

    await sandbox.start();

    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'connected' }));
  });

  it('onStart receives outcome: undefined when the provider does not report', async () => {
    const onStart = vi.fn();
    const sandbox = new LifecycleSandbox({ onStart });

    await sandbox.start();

    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ outcome: undefined }));
  });
});

// =============================================================================
// Acquisition primitives ladder (find / connect / create)
// =============================================================================

/**
 * Rung-1 sandbox: no start() override, acquisition via primitives. The fake
 * "remote" is `vmExists`.
 */
class PrimitiveSandbox extends MastraSandbox<string> {
  readonly id = 'primitive-sandbox';
  readonly name = 'PrimitiveSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  vmExists = false;
  findCalls = 0;
  connectCalls = 0;
  createCalls = 0;
  lastConnectedHandle: string | undefined;
  findOptions: SandboxStartOptions | undefined;
  connectOptions: SandboxStartOptions | undefined;
  createOptions: SandboxStartOptions | undefined;
  connectError: Error | undefined;
  createError: Error | undefined;

  commands: Array<{ command: string; env?: Record<string, string> }> = [];

  constructor(options?: MastraSandboxOptions) {
    super({ ...options, name: 'PrimitiveSandbox' });
  }

  protected override async find(options?: SandboxStartOptions): Promise<string | undefined> {
    this.findCalls += 1;
    this.findOptions = options;
    return this.vmExists ? 'vm-handle' : undefined;
  }

  protected override async connect(handle: string, options?: SandboxStartOptions): Promise<void> {
    this.connectCalls += 1;
    this.lastConnectedHandle = handle;
    this.connectOptions = options;
    if (this.connectError) throw this.connectError;
  }

  protected override async create(options?: SandboxStartOptions): Promise<void> {
    this.createCalls += 1;
    this.createOptions = options;
    if (this.createError) throw this.createError;
    this.vmExists = true;
  }

  async executeCommand(
    command: string,
    _args?: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.commands.push({ command, env: options?.env as Record<string, string> | undefined });
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

describe('MastraSandbox acquisition primitives', () => {
  it("find hit → connect with the found handle, outcome 'connected', create never called", async () => {
    const sandbox = new PrimitiveSandbox();
    sandbox.vmExists = true;

    const result = await sandbox.start();

    expect(result).toEqual({ outcome: 'connected' });
    expect(sandbox.connectCalls).toBe(1);
    expect(sandbox.lastConnectedHandle).toBe('vm-handle');
    expect(sandbox.createCalls).toBe(0);
    expect(sandbox.status).toBe('running');
  });

  it("find miss → create, outcome 'created'", async () => {
    const sandbox = new PrimitiveSandbox();

    const result = await sandbox.start();

    expect(result).toEqual({ outcome: 'created' });
    expect(sandbox.findCalls).toBe(1);
    expect(sandbox.createCalls).toBe(1);
    expect(sandbox.connectCalls).toBe(0);
  });

  it('forwards start options through acquisition primitives', async () => {
    const controller = new AbortController();
    const options = { abortSignal: controller.signal };
    const created = new PrimitiveSandbox();

    await created.start(options);
    expect(created.findOptions).toBe(options);
    expect(created.createOptions).toBe(options);

    const connected = new PrimitiveSandbox();
    connected.vmExists = true;
    await connected.start(options);
    expect(connected.findOptions).toBe(options);
    expect(connected.connectOptions).toBe(options);
  });

  it('a create-only provider (no find) always creates', async () => {
    class CreateOnlySandbox extends MastraSandbox {
      readonly id = 'create-only';
      readonly name = 'CreateOnlySandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';
      createCalls = 0;
      constructor() {
        super({ name: 'CreateOnlySandbox' });
      }
      protected override async create(): Promise<void> {
        this.createCalls += 1;
      }
    }

    const sandbox = new CreateOnlySandbox();
    await expect(sandbox.start()).resolves.toEqual({ outcome: 'created' });
    expect(sandbox.createCalls).toBe(1);
  });

  it('connect failure fails start() and is retryable', async () => {
    const sandbox = new PrimitiveSandbox();
    sandbox.vmExists = true;
    sandbox.connectError = new Error('wake failed');

    await expect(sandbox.start()).rejects.toThrow('wake failed');
    expect(sandbox.status).toBe('error');

    sandbox.connectError = undefined;
    await expect(sandbox.start()).resolves.toEqual({ outcome: 'connected' });
    expect(sandbox.status).toBe('running');
  });

  it('a start() override wins over implemented primitives', async () => {
    class BothSandbox extends PrimitiveSandbox {
      implCalls = 0;
      override async start(): Promise<SandboxStartResult> {
        this.implCalls += 1;
        return { outcome: 'connected' };
      }
    }

    const sandbox = new BothSandbox();
    await expect(sandbox.start()).resolves.toEqual({ outcome: 'connected' });
    expect(sandbox.implCalls).toBe(1);
    expect(sandbox.findCalls).toBe(0);
    expect(sandbox.createCalls).toBe(0);
  });

  it('forwards the structural outcome to onStart, so a setup hook can branch on create vs connect', async () => {
    const observed: Array<'created' | 'connected' | undefined> = [];
    // The recommended once-per-VM setup shape: run on create, probe on connect.
    const onStart = vi.fn(
      async ({ sandbox: sb, outcome }: { sandbox: WorkspaceSandbox; outcome?: 'created' | 'connected' }) => {
        observed.push(outcome);
        if (outcome === 'created') await sb.executeCommand!('run full setup');
        else await sb.executeCommand!('probe setup');
      },
    );

    const first = new PrimitiveSandbox({ onStart });
    await first.start();
    expect(first.commands.map(c => c.command)).toEqual(['run full setup']);

    // Second instance, same "remote": connect branch → hook sees outcome: 'connected'.
    const second = new PrimitiveSandbox({ onStart });
    second.vmExists = true;
    await second.start();
    expect(second.commands.map(c => c.command)).toEqual(['probe setup']);
    expect(observed).toEqual(['created', 'connected']);
  });

  it('a fatal onStart on the create branch leaves the found-again VM to a retrying hook (crash/fail window)', async () => {
    // First attempt: create succeeds, setup hook fails → start rejects.
    const onStart = vi.fn().mockRejectedValueOnce(new Error('setup failed')).mockResolvedValue(undefined);
    const sandbox = new PrimitiveSandbox({ onStart });

    await expect(sandbox.start()).rejects.toThrow(/onStart hook failed: setup failed/);
    expect(sandbox.status).toBe('error');

    // Retry: the VM exists now, so acquisition connects — and the hook runs
    // again (it owns deciding whether setup completed, e.g. via a probe).
    await expect(sandbox.start()).resolves.toEqual({ outcome: 'connected' });
    expect(onStart).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'connected' }));
    expect(sandbox.status).toBe('running');
  });

  it('rejects a provider that finds handles it never adopts', () => {
    // Without connect(), a found handle would report outcome 'connected' while
    // the sandbox runs against nothing. Fail at construction instead.
    class UnadoptedHandleSandbox extends MastraSandbox<string> {
      readonly id = 'unadopted';
      readonly name = 'UnadoptedHandleSandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      constructor() {
        super({ name: 'UnadoptedHandleSandbox' });
      }

      protected override async find(): Promise<string | undefined> {
        return 'vm-handle';
      }

      protected override async create(): Promise<void> {}
    }

    expect(() => new UnadoptedHandleSandbox()).toThrow(/find\(\) requires connect\(\)/);
  });

  it('refuses to start a provider that implements neither start() nor create()', async () => {
    class EmptySandbox extends MastraSandbox {
      readonly id = 'empty';
      readonly name = 'EmptySandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      constructor() {
        super({ name: 'EmptySandbox' });
      }
    }

    const sandbox = new EmptySandbox();

    await expect(sandbox._start()).rejects.toThrow(/implements neither start\(\) nor the create\(\)/);
    // Never claims to be running with nothing behind it.
    expect(sandbox.status).toBe('error');
  });

  it('refuses to start a provider whose start and create are class fields', async () => {
    // Field initializers run after the base constructor, so the wrapper and
    // rung selection never see them and the base start() runs instead.
    let fieldCalls = 0;

    class FieldStartSandbox extends MastraSandbox {
      readonly id = 'field-start';
      readonly name = 'FieldStartSandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      start = async () => {
        fieldCalls++;
      };

      constructor() {
        super({ name: 'FieldStartSandbox' });
      }
    }

    class FieldCreateSandbox extends MastraSandbox {
      readonly id = 'field-create';
      readonly name = 'FieldCreateSandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      create = async () => {
        fieldCalls++;
      };

      constructor() {
        super({ name: 'FieldCreateSandbox' });
      }
    }

    await expect(new FieldStartSandbox()._start()).rejects.toThrow(/implements neither start\(\)/);
    await expect(new FieldCreateSandbox()._start()).rejects.toThrow(/implements neither start\(\)/);
    expect(fieldCalls).toBe(0);
  });

  it('rejects a find() that returns a handle with no connect() to adopt it', async () => {
    // The constructor pairing check misses a class-field connect, so acquisition
    // enforces it at the point of use rather than reporting a false 'connected'.
    class LateConnectSandbox extends MastraSandbox<string> {
      readonly id = 'late-connect';
      readonly name = 'LateConnectSandbox';
      readonly provider = 'test';
      status: ProviderStatus = 'pending';

      constructor() {
        super({ name: 'LateConnectSandbox' });
      }

      protected override async find(): Promise<string | undefined> {
        return 'vm-handle';
      }

      protected override async connect(_handle: string): Promise<void> {}

      protected override async create(): Promise<void> {}
    }

    const sandbox = new LateConnectSandbox();
    // Hide connect after construction, the way a class-field initializer does
    // by not existing when the constructor's pairing check runs.
    Object.defineProperty(sandbox, 'connect', { value: undefined, configurable: true });

    await expect(sandbox._start()).rejects.toThrow(/find\(\) requires connect\(\)/);
  });
});

/**
 * Stop/destroy vs. ensureRunning race contract (#30683).
 *
 * `ensureRunning()` currently returns early while `status` is 'stopping' or
 * 'destroying' so provider teardown can still use the sandbox. That early
 * return is a hole: any caller OUTSIDE the provider's teardown scope also
 * sails through, so a command issued while a stop() is mid-flight can run
 * against a sandbox that is being torn down and silently skip the restart the
 * caller needs. Issuing the command only after teardown settles means an
 * aborted stop (status 'error') never spawns it.
 *
 * These tests drive the real path: a SandboxProcessManager subclass whose
 * spawn/list go through the base class's `ensureRunning()` wrappers, plus the
 * default `executeCommand` (auto-created by the base constructor), against a
 * provider whose teardown can be held at a deferred gate.
 */

/** Provider process manager that records when its spawn implementation is entered. */
class TeardownProbeProcessManager extends SandboxProcessManager {
  /** Commands whose spawn implementation actually ran, in order. */
  readonly spawned: string[] = [];

  async spawn(command: string, options?: SpawnProcessOptions): Promise<ProcessHandle> {
    this.spawned.push(command);
    return new ExecuteCommandProcessHandle(options, `ran:${command}`);
  }

  async list(): Promise<[]> {
    return [];
  }
}

/** Provider whose start/stop/destroy can be gated, counted and made to fail. */
class TeardownProbeSandbox extends MastraSandbox {
  readonly id = 'teardown-probe-sandbox';
  readonly name = 'TeardownProbeSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  /** Provider lifecycle calls in order. */
  readonly calls: string[] = [];
  /** How many times the provider start implementation ran. */
  startCalls = 0;
  /** When set, provider stop()/destroy() enumerate processes first (the real teardown path). */
  teardownListsProcesses = false;
  /** When set, held at a deferred gate before stop() resolves. */
  stopGate: Promise<void> | undefined;
  /** When set, held at a deferred gate before destroy() resolves. */
  destroyGate: Promise<void> | undefined;
  /** When set, stop() rejects with this after the gate opens. */
  stopError: Error | undefined;

  constructor(
    readonly processesProbe: TeardownProbeProcessManager,
    options?: Omit<MastraSandboxOptions, 'processes'>,
  ) {
    super({ ...options, name: 'TeardownProbeSandbox', processes: processesProbe });
  }

  async start(): Promise<void> {
    this.startCalls += 1;
    this.calls.push('start');
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
    if (this.teardownListsProcesses) await this.processes!.list();
    if (this.stopGate) await this.stopGate;
    if (this.stopError) throw this.stopError;
  }

  async destroy(): Promise<void> {
    this.calls.push('destroy');
    if (this.teardownListsProcesses) await this.processes!.list();
    if (this.destroyGate) await this.destroyGate;
  }
}

/** Resolve/count a promise, rejecting with a clear message instead of hanging a regression. */
function withDeadlockGuard<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`deadlock: ${label} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** Resolve on the next macrotask, long enough for an ungated call to have settled. */
function tick(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('MastraSandbox stop/destroy race (#30683)', () => {
  it('an external command issued during stop waits for the stop, then restarts exactly once', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    await sandbox.start();
    expect(sandbox.status).toBe('running');

    let releaseStop!: () => void;
    sandbox.stopGate = new Promise<void>(resolve => {
      releaseStop = resolve;
    });

    const stopPromise = sandbox._stop();
    await tick();
    expect(sandbox.status).toBe('stopping');

    let settled = false;
    const commandPromise = sandbox.executeCommand!('echo hi').finally(() => {
      settled = true;
    });

    // While stop is in flight the command must neither settle nor reach the
    // provider's spawn — it is waiting for teardown to finish.
    await tick();
    expect(processes.spawned).toEqual([]);
    expect(settled).toBe(false);
    expect(sandbox.startCalls).toBe(1);

    releaseStop();
    await stopPromise;
    const result = await commandPromise;

    expect(result.exitCode).toBe(0);
    // Exactly one restart after the completed stop, then the command ran.
    expect(sandbox.startCalls).toBe(2);
    expect(processes.spawned).toEqual(['echo hi']);
    expect(sandbox.calls).toEqual(['start', 'stop', 'start']);
  });

  it('two external commands issued during stop share one restart', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    await sandbox.start();

    let releaseStop!: () => void;
    sandbox.stopGate = new Promise<void>(resolve => {
      releaseStop = resolve;
    });

    const stopPromise = sandbox._stop();
    await tick();
    expect(sandbox.status).toBe('stopping');

    const first = sandbox.executeCommand!('echo one');
    const second = sandbox.executeCommand!('echo two');
    await tick();
    expect(processes.spawned).toEqual([]);

    releaseStop();
    await stopPromise;
    await Promise.all([first, second]);

    expect(sandbox.startCalls).toBe(2);
    expect(processes.spawned).toEqual(['echo one', 'echo two']);
    expect(sandbox.calls).toEqual(['start', 'stop', 'start']);
  });

  it('an external command issued during destroy rejects with SandboxNotReadyError', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    await sandbox.start();

    let releaseDestroy!: () => void;
    sandbox.destroyGate = new Promise<void>(resolve => {
      releaseDestroy = resolve;
    });

    const destroyPromise = sandbox._destroy();
    await tick();
    expect(sandbox.status).toBe('destroying');

    const outcome = await Promise.race([
      sandbox.executeCommand!('echo hi').then(
        () => 'resolved',
        error => error as Error,
      ),
      tick(500).then(() => 'timed out'),
    ]);

    expect(outcome).toBeInstanceOf(SandboxNotReadyError);
    expect((outcome as SandboxNotReadyError).code).toBe('NOT_READY');
    expect(processes.spawned).toEqual([]);
    expect(sandbox.startCalls).toBe(1);

    releaseDestroy();
    await destroyPromise;
    expect(sandbox.status).toBe('destroyed');
  });

  it('a provider stop() may enumerate processes without deadlocking', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    sandbox.teardownListsProcesses = true;
    await sandbox.start();

    await expect(withDeadlockGuard(sandbox._stop(), 'stop() with processes.list()')).resolves.toBeUndefined();
    expect(sandbox.status).toBe('stopped');
    expect(sandbox.startCalls).toBe(1);
  });

  it('a provider destroy() may enumerate processes without deadlocking', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    sandbox.teardownListsProcesses = true;
    await sandbox.start();

    await expect(withDeadlockGuard(sandbox._destroy(), 'destroy() with processes.list()')).resolves.toBeUndefined();
    expect(sandbox.status).toBe('destroyed');
    expect(sandbox.startCalls).toBe(1);
  });

  it('an onStop hook may execute a command while stopping', async () => {
    const processes = new TeardownProbeProcessManager();
    const observed: string[] = [];
    const sandbox = new TeardownProbeSandbox(processes, {
      onStop: async ({ sandbox: inner }) => {
        const result = await inner.executeCommand!('echo onStop');
        observed.push(`status:${inner.status} exit:${result.exitCode}`);
      },
    });
    await sandbox.start();

    await expect(withDeadlockGuard(sandbox._stop(), 'stop() with onStop command')).resolves.toBeUndefined();
    expect(observed).toEqual(['status:stopping exit:0']);
    expect(processes.spawned).toEqual(['echo onStop']);
    expect(sandbox.startCalls).toBe(1);
  });

  it('an onDestroy hook may execute a command while destroying', async () => {
    const processes = new TeardownProbeProcessManager();
    const observed: string[] = [];
    const sandbox = new TeardownProbeSandbox(processes, {
      onDestroy: async ({ sandbox: inner }) => {
        const result = await inner.executeCommand!('echo onDestroy');
        observed.push(`status:${inner.status} exit:${result.exitCode}`);
      },
    });
    await sandbox.start();

    await expect(withDeadlockGuard(sandbox._destroy(), 'destroy() with onDestroy command')).resolves.toBeUndefined();
    expect(observed).toEqual(['status:destroying exit:0']);
    expect(processes.spawned).toEqual(['echo onDestroy']);
    expect(sandbox.startCalls).toBe(1);
  });

  it("one sandbox's teardown does not authorize another sandbox's command", async () => {
    const processesA = new TeardownProbeProcessManager();
    const sandboxA = new TeardownProbeSandbox(processesA);
    const processesB = new TeardownProbeProcessManager();
    const sandboxB = new TeardownProbeSandbox(processesB);

    await sandboxA.start();
    await sandboxB.start();
    await sandboxB._stop();
    expect(sandboxB.status).toBe('stopped');

    let releaseA!: () => void;
    sandboxA.stopGate = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    const stopA = sandboxA._stop();
    await tick();
    expect(sandboxA.status).toBe('stopping');

    // B is idle, not in teardown: its command must restart it rather than
    // inherit A's teardown authorization.
    const result = await sandboxB.executeCommand!('echo b');
    expect(result.exitCode).toBe(0);
    expect(sandboxB.status).toBe('running');
    expect(sandboxB.startCalls).toBe(2);
    expect(processesB.spawned).toEqual(['echo b']);

    releaseA();
    await stopA;
    expect(sandboxA.status).toBe('stopped');
  });

  it('a waiting external command observes a failed stop and does not spawn', async () => {
    const processes = new TeardownProbeProcessManager();
    const sandbox = new TeardownProbeSandbox(processes);
    await sandbox.start();

    let releaseStop!: () => void;
    sandbox.stopGate = new Promise<void>(resolve => {
      releaseStop = resolve;
    });
    sandbox.stopError = new Error('stop boom');

    const stopPromise = sandbox._stop();
    stopPromise.catch(() => {
      // Asserted below; also prevents an unhandled rejection.
    });
    await tick();
    expect(sandbox.status).toBe('stopping');

    const commandOutcome = sandbox.executeCommand!('echo hi').then(
      () => 'resolved',
      error => error as Error,
    );
    await tick();
    expect(processes.spawned).toEqual([]);

    releaseStop();
    await expect(stopPromise).rejects.toThrow('stop boom');

    const outcome = await commandOutcome;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('stop boom');
    expect(processes.spawned).toEqual([]);
    expect(sandbox.status).toBe('error');
    expect(sandbox.startCalls).toBe(1);
  });

  it('treats a command scheduled by onStop after the stop as external', async () => {
    const processes = new TeardownProbeProcessManager();
    let late: Promise<CommandResult> | undefined;

    const sandbox = new TeardownProbeSandbox(processes, {
      onStop: async ({ sandbox: inner }) => {
        // Outlives the teardown: the callback still carries the teardown scope,
        // which must not stay usable once the stop it belongs to has settled.
        setTimeout(() => {
          late = inner.executeCommand!('echo late');
        }, 20);
      },
    });
    await sandbox.start();

    await withDeadlockGuard(sandbox._stop(), 'stop() with a delayed onStop command');
    expect(sandbox.status).toBe('stopped');
    expect(processes.spawned).toEqual([]);

    await tick(60);
    const result = await late!;

    // Nothing left is authorizing it, so the stopped sandbox starts again
    // instead of the command running against a torn-down environment.
    expect(result.exitCode).toBe(0);
    expect(processes.spawned).toEqual(['echo late']);
    expect(sandbox.startCalls).toBe(2);
    expect(sandbox.status).toBe('running');
  });

  it('rejects a command scheduled by onDestroy after the destroy', async () => {
    const processes = new TeardownProbeProcessManager();
    let late: Promise<string | Error> | undefined;

    const sandbox = new TeardownProbeSandbox(processes, {
      onDestroy: async ({ sandbox: inner }) => {
        setTimeout(() => {
          late = inner.executeCommand!('echo late').then(
            () => 'resolved',
            error => error as Error,
          );
        }, 20);
      },
    });
    await sandbox.start();

    await withDeadlockGuard(sandbox._destroy(), 'destroy() with a delayed onDestroy command');
    expect(sandbox.status).toBe('destroyed');

    await tick(60);
    const outcome = await late!;

    expect(outcome).toBeInstanceOf(SandboxNotReadyError);
    expect(processes.spawned).toEqual([]);
    expect(sandbox.startCalls).toBe(1);
  });

  it('expires a failed teardown for work it left behind', async () => {
    const processes = new TeardownProbeProcessManager();
    let late: Promise<CommandResult> | undefined;

    const sandbox = new TeardownProbeSandbox(processes, {
      onStop: async ({ sandbox: inner }) => {
        // The stop fails with the callback still pending: the scope has to
        // close on the failure path too, not only when teardown succeeds.
        setTimeout(() => {
          late = inner.executeCommand!('echo late failure');
        }, 20);
        throw new Error('stop failed');
      },
    });
    await sandbox.start();

    await expect(withDeadlockGuard(sandbox._stop(), 'stop() failing with a pending hook callback')).rejects.toThrow(
      'stop failed',
    );
    expect(sandbox.status).toBe('error');

    await tick(60);
    const result = await late!;

    // Nothing authorizes it any more, so the sandbox starts again instead of
    // the command running against the environment the failed stop left behind.
    expect(result.exitCode).toBe(0);
    expect(processes.spawned).toEqual(['echo late failure']);
    expect(sandbox.startCalls).toBe(2);
    expect(sandbox.status).toBe('running');
  });

  it("lets a sandbox torn down inside another's teardown use both sandboxes", async () => {
    const processesA = new TeardownProbeProcessManager();
    const processesB = new TeardownProbeProcessManager();
    const observed: string[] = [];

    let sandboxB: TeardownProbeSandbox;

    // A's stop tears down B, whose own teardown reaches back into A. Waiting on
    // A's in-flight stop there would deadlock the pair, so A's teardown has to
    // stay attributable from inside B's.
    const sandboxA = new TeardownProbeSandbox(processesA, {
      onStop: async () => {
        await sandboxB._stop();
      },
    });

    sandboxB = new TeardownProbeSandbox(processesB, {
      onStop: async ({ sandbox: inner }) => {
        const onA = await sandboxA.executeCommand!('echo from b');
        observed.push(`a:${sandboxA.status} exit:${onA.exitCode}`);
        const onB = await inner.executeCommand!('echo on b');
        observed.push(`b:${inner.status} exit:${onB.exitCode}`);
      },
    });

    await sandboxA.start();
    await sandboxB.start();

    await expect(withDeadlockGuard(sandboxA._stop(), 'stop() tearing down a second sandbox')).resolves.toBeUndefined();

    expect(observed).toEqual(['a:stopping exit:0', 'b:stopping exit:0']);
    expect(processesA.spawned).toEqual(['echo from b']);
    expect(processesB.spawned).toEqual(['echo on b']);
    expect(sandboxA.startCalls).toBe(1);
    expect(sandboxB.startCalls).toBe(1);
    expect(sandboxA.status).toBe('stopped');
    expect(sandboxB.status).toBe('stopped');
  });

  it('fences work a settled inner stop left behind from the enclosing stop', async () => {
    const processesA = new TeardownProbeProcessManager();
    const processesB = new TeardownProbeProcessManager();
    let releaseA!: () => void;
    let late: Promise<CommandResult> | undefined;

    let sandboxB: TeardownProbeSandbox;
    let scopeProbe: { a: boolean; b: boolean } | undefined;

    const sandboxA = new TeardownProbeSandbox(processesA, {
      onStop: async () => {
        await sandboxB._stop();
        // Hold A's teardown open while B's leftover callback fires.
        await new Promise<void>(resolve => {
          releaseA = resolve;
        });
      },
    });

    sandboxB = new TeardownProbeSandbox(processesB, {
      onStop: async () => {
        // This fires after B's teardown settles, while A's is still running.
        // It descends from B's expired scope, not A's teardown, so it must be
        // fenced like any external caller rather than run against a sandbox
        // that is still stopping.
        setTimeout(() => {
          scopeProbe = { a: isInSandboxTeardown(sandboxA), b: isInSandboxTeardown(sandboxB) };
          late = sandboxA.executeCommand!('echo late nested');
        }, 20);
      },
    });

    await sandboxA.start();
    await sandboxB.start();

    const stopA = withDeadlockGuard(sandboxA._stop(), 'stop() with a settled inner teardown');
    await tick(60);

    // The command waited for A's stop instead of running during it, and the
    // callback that issued it holds no teardown identity for either sandbox.
    expect(scopeProbe).toEqual({ a: false, b: false });
    expect(sandboxA.status).toBe('stopping');
    expect(processesA.spawned).toEqual([]);
    expect(sandboxA.startCalls).toBe(1);

    releaseA();
    await stopA;

    // It ran only after the stop finished, against a restarted sandbox. (A's
    // status is not asserted here: the waiting command restarts it as soon as
    // the stop resolves, which races this line.)
    const result = await late!;
    expect(result.exitCode).toBe(0);
    expect(processesA.spawned).toEqual(['echo late nested']);
    expect(sandboxA.startCalls).toBe(2);
    expect(sandboxA.status).toBe('running');
  });

  it('rejects work a settled inner destroy left behind from the enclosing destroy', async () => {
    const processesA = new TeardownProbeProcessManager();
    const processesB = new TeardownProbeProcessManager();
    let releaseA!: () => void;
    let late: Promise<'resolved' | Error> | undefined;

    let sandboxB: TeardownProbeSandbox;

    const sandboxA = new TeardownProbeSandbox(processesA, {
      onDestroy: async () => {
        await sandboxB._destroy();
        await new Promise<void>(resolve => {
          releaseA = resolve;
        });
      },
    });

    sandboxB = new TeardownProbeSandbox(processesB, {
      onDestroy: async () => {
        setTimeout(() => {
          late = sandboxA.executeCommand!('echo late nested destroy').then(
            () => 'resolved' as const,
            error => error as Error,
          );
        }, 20);
      },
    });

    await sandboxA.start();
    await sandboxB.start();

    const destroyA = withDeadlockGuard(sandboxA._destroy(), 'destroy() with a settled inner teardown');
    await tick(60);

    expect(sandboxA.status).toBe('destroying');
    expect(processesA.spawned).toEqual([]);

    releaseA();
    await destroyA;
    expect(sandboxA.status).toBe('destroyed');

    const outcome = await late!;
    expect(outcome).toBeInstanceOf(SandboxNotReadyError);
    expect(processesA.spawned).toEqual([]);
    expect(sandboxA.startCalls).toBe(1);
  });
});
