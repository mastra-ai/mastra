import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSandboxTestSuite } from '../../../../../workspaces/_test-utils/src/sandbox/factory';

import { RequestContext } from '../../request-context';
import type { WorkspaceFilesystem } from '../filesystem/filesystem';
import { IsolationUnavailableError } from './errors';
import { LocalSandbox, getMarkerDir } from './local-sandbox';

const cpHook = vi.hoisted(() => ({
  afterCopy: undefined as ((src: unknown, dest: unknown) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    cp: async (...args: Parameters<typeof actual.cp>) => {
      await actual.cp(...args);
      await cpHook.afterCopy?.(args[0], args[1]);
    },
  };
});
import type { MastraSandbox } from './mastra-sandbox';
import {
  detectIsolation,
  isIsolationAvailable,
  isSeatbeltAvailable,
  isBwrapAvailable,
  buildBwrapCommand,
  generateSeatbeltProfile,
  GENERATED_PROFILE_MARKER,
} from './native-sandbox';

/** Minimal local `WorkspaceFilesystem` stub that mounts `basePath` as a symlink. */
function makeMockLocalFs(basePath: string, overrides: Partial<WorkspaceFilesystem> = {}): WorkspaceFilesystem {
  return {
    id: 'test-local',
    name: 'MockLocalFilesystem',
    provider: 'local',
    getMountConfig: () => ({ type: 'local' as const, basePath }),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    deleteFile: vi.fn(),
    listFiles: vi.fn(),
    stat: vi.fn(),
    exists: vi.fn(),
    getInstructions: vi.fn(),
    init: vi.fn(),
    ...overrides,
  } as WorkspaceFilesystem;
}

/**
 * The SBPL that `sandbox-exec` runs with.
 * `buildSeatbeltCommand` emits `['-p', <profile>, 'sh', '-c', <command>]`, so the profile is args[1].
 */
function activeSeatbeltProfile(sandbox: LocalSandbox): string {
  return sandbox.wrapCommandForIsolation('echo hi').args[1]!;
}

describe('LocalSandbox explicit sh argv', () => {
  it('preserves operators, positional arguments, cwd, env and streamed output', async context => {
    const configuredShell = process.env.MASTRA_TEST_GIT_SH;
    const shell =
      process.platform === 'win32'
        ? (configuredShell ?? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe'))
        : 'sh';
    if (process.platform === 'win32') {
      try {
        await fs.access(shell);
      } catch (error) {
        if (configuredShell || !(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
          throw error;
        }
        context.skip('Git for Windows is not installed at the default path; set MASTRA_TEST_GIT_SH to its bin/sh.exe');
        return;
      }
    }
    const workingDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra argv test '));
    const sandbox = new LocalSandbox({ workingDirectory, isolation: 'none' });
    const stdout = vi.fn();
    const stderr = vi.fn();
    try {
      if (process.platform === 'win32') {
        const gitDirectory = path.dirname(path.dirname(shell));
        sandbox.setEnv(env => ({
          ...env,
          PATH: [path.join(gitDirectory, 'bin'), path.join(gitDirectory, 'usr', 'bin'), process.env.PATH ?? ''].join(
            path.delimiter,
          ),
        }));
      }
      sandbox.setEnv(env => ({ ...env, ARGV_TEST: 'sandbox' }));
      const reproduction = await sandbox.executeCommand(shell, ['-c', 'printf "first" && printf " second"']);
      expect(reproduction).toMatchObject({ success: true, exitCode: 0, stdout: 'first second', stderr: '' });
      const result = await sandbox.executeCommand(
        shell,
        [
          '-c',
          'printf "first" && printf " second"; printf "%s" "$1" | cat > output.txt; printf "%s" "$ARGV_TEST" >&2',
          'sh',
          'a "quoted" value with % and \\ backslash',
        ],
        { env: { ARGV_TEST: 'call' }, onStdout: stdout, onStderr: stderr },
      );
      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('first second');
      expect(result.stderr).toBe('call');
      expect(stdout).toHaveBeenCalled();
      expect(stderr).toHaveBeenCalled();
      expect(await fs.readFile(path.join(workingDirectory, 'output.txt'), 'utf8')).toBe(
        'a "quoted" value with % and \\ backslash',
      );
      expect(await sandbox.processes.list()).toEqual([]);
      const failure = await sandbox.executeCommand(shell, ['-c', 'exit 7']);
      expect(failure.exitCode).toBe(7);
    } finally {
      await sandbox._destroy();
      await fs.rm(workingDirectory, { recursive: true, force: true });
    }
  });
});

describe('LocalSandbox outputEncoding', () => {
  let tempDir: string;
  const sandboxes: LocalSandbox[] = [];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-local-sandbox-enc-'));
  });

  afterEach(async () => {
    await Promise.all(sandboxes.splice(0).map(s => s._destroy().catch(() => {})));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const create = (outputEncoding?: string) => {
    const s = new LocalSandbox({ workingDirectory: tempDir, env: process.env, outputEncoding });
    sandboxes.push(s);
    return s;
  };

  // GBK bytes for "中文" on stdout and "中" on stderr
  const gbkScript =
    'process.stdout.write(Buffer.from([0xd6,0xd0,0xce,0xc4]));process.stderr.write(Buffer.from([0xd6,0xd0]))';

  it('decodes GBK output from executeCommand', async () => {
    const result = await create('gbk').executeCommand(process.execPath, ['-e', gbkScript]);
    expect(result.stdout).toBe('中文');
    expect(result.stderr).toBe('中');
  });

  it('decodes GBK output from background processes', async () => {
    const sandbox = create('gbk');
    await sandbox._start();
    const handle = await sandbox.processes!.spawn(`"${process.execPath}" -e "${gbkScript}"`);
    const result = await handle.wait();
    expect(result.stdout).toBe('中文');
    expect(result.stderr).toBe('中');
  });

  it('decodes multi-byte characters split across chunks', async () => {
    const script =
      'process.stdout.write(Buffer.from([0xd6]));setTimeout(()=>process.stdout.write(Buffer.from([0xd0])),50)';
    const result = await create('gbk').executeCommand(process.execPath, ['-e', script]);
    expect(result.stdout).toBe('中');
  });

  it('preserves outputEncoding when cloned', async () => {
    const clone = create('gbk').clone();
    sandboxes.push(clone);
    const result = await clone.executeCommand(process.execPath, ['-e', gbkScript]);
    expect(result.stdout).toBe('中文');
  });

  it('defaults to UTF-8', async () => {
    const result = await create().executeCommand(process.execPath, ['-e', gbkScript]);
    expect(result.stdout).not.toBe('中文');
    const utf8 = await create().executeCommand(process.execPath, ['-e', 'process.stdout.write("中文")']);
    expect(utf8.stdout).toBe('中文');
  });

  it('rejects unsupported encodings at construction', () => {
    expect(() => new LocalSandbox({ workingDirectory: tempDir, outputEncoding: 'not-an-encoding' })).toThrow();
  });
});

describe('LocalSandbox', () => {
  let tempDir: string;
  let sandbox: LocalSandbox;

  beforeEach(async () => {
    // Create a unique temp directory for each test
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-local-sandbox-test-'));
    // PATH is included by default, so basic commands work out of the box
    sandbox = new LocalSandbox({ workingDirectory: tempDir });
  });

  afterEach(async () => {
    // Clean up
    try {
      await sandbox._destroy();
    } catch {
      // Ignore
    }
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ===========================================================================
  // Constructor
  // ===========================================================================
  describe('constructor', () => {
    it('should create sandbox with default values', () => {
      const defaultSandbox = new LocalSandbox();

      expect(defaultSandbox.provider).toBe('local');
      expect(defaultSandbox.name).toBe('LocalSandbox');
      expect(defaultSandbox.id).toBeDefined();
      expect(defaultSandbox.status).toBe('pending');
      // Default working directory is .sandbox/ in cwd
      expect(defaultSandbox.workingDirectory).toBe(path.join(process.cwd(), '.sandbox'));
    });

    it('should accept custom id', () => {
      const customSandbox = new LocalSandbox({ id: 'custom-sandbox-id' });
      expect(customSandbox.id).toBe('custom-sandbox-id');
    });

    it('should accept custom working directory', () => {
      const customSandbox = new LocalSandbox({ workingDirectory: '/tmp/custom' });
      expect(customSandbox.workingDirectory).toBe('/tmp/custom');
    });

    it('should expand ~ in working directory', () => {
      const customSandbox = new LocalSandbox({ workingDirectory: '~/my-sandbox' });
      expect(customSandbox.workingDirectory).toBe(path.join(os.homedir(), 'my-sandbox'));
    });

    it('exposes the expanded effective path through the base workingDirectory getter', () => {
      const customSandbox = new LocalSandbox({ workingDirectory: '~/my-sandbox' });
      // Read through the base type: the base field must carry the computed
      // effective value, not the raw option.
      const base: MastraSandbox = customSandbox;
      expect(base.workingDirectory).toBe(path.join(os.homedir(), 'my-sandbox'));
    });
  });

  // ===========================================================================
  // Cloning
  // ===========================================================================
  describe('clone', () => {
    it('constructs an unstarted sibling inheriting configuration', () => {
      const template = new LocalSandbox({ workingDirectory: tempDir, env: { BASE: '1' } });

      const child = template.clone({ id: 'mc-project-1' });

      expect(child).toBeInstanceOf(LocalSandbox);
      expect(child).not.toBe(template);
      expect(child.id).toBe('mc-project-1');
      expect(child.status).toBe('pending');
      expect(child.workingDirectory).toBe(tempDir);
      expect(child.isolation).toBe(template.isolation);
    });

    it('applies a derived working directory override', () => {
      const template = new LocalSandbox({ workingDirectory: tempDir });
      const childWorkdir = path.join(tempDir, 'child');

      const child = template.clone({ workingDirectory: childWorkdir });

      expect(child.workingDirectory).toBe(childWorkdir);
      expect(template.workingDirectory).toBe(tempDir);
    });

    it('applies env overrides and can execute commands after start', async () => {
      const template = new LocalSandbox({ workingDirectory: tempDir, env: { PATH: process.env.PATH } });

      const child = template.clone({ env: { PATH: process.env.PATH ?? '', CLONED_VAR: 'cloned-value' } });
      await child._start();
      try {
        const result = await child.executeCommand!('sh', ['-c', 'echo "$CLONED_VAR"']);
        expect(result.success).toBe(true);
        expect(result.stdout.trim()).toBe('cloned-value');
      } finally {
        await child._destroy();
      }
    });

    it('inherits the template env when no env override is passed', async () => {
      const template = new LocalSandbox({
        workingDirectory: tempDir,
        env: { PATH: process.env.PATH, TEMPLATE_VAR: 'from-template' },
      });

      const child = template.clone();
      await child._start();
      try {
        const result = await child.executeCommand!('sh', ['-c', 'echo "$TEMPLATE_VAR"']);
        expect(result.stdout.trim()).toBe('from-template');
      } finally {
        await child._destroy();
      }
    });

    it('ignores sandboxId and idleTimeoutMinutes (no local equivalent)', () => {
      const template = new LocalSandbox({ workingDirectory: tempDir });
      const child = template.clone({ sandboxId: 'ignored', idleTimeoutMinutes: 15, id: 'local-child' });
      expect(child.id).toBe('local-child');
    });
  });

  // ===========================================================================
  // Lifecycle
  // ===========================================================================
  describe('lifecycle', () => {
    it('should start successfully', async () => {
      expect(sandbox.status).toBe('pending');

      await sandbox._start();

      expect(sandbox.status).toBe('running');
    });

    it('should stop successfully', async () => {
      await sandbox._start();
      await sandbox._stop();

      expect(sandbox.status).toBe('stopped');
    });

    it('should kill background processes on stop()', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands

      await sandbox._start();
      const handle = await sandbox.processes.spawn('sleep 30');
      await expect(sandbox.processes.list()).resolves.toHaveLength(1);

      await sandbox._stop();

      expect(sandbox.status).toBe('stopped');
      await expect(sandbox.processes.list()).resolves.toEqual([]);
      // The OS process itself is gone, not just untracked. `pid` is the OS
      // pid stringified for local sandboxes; signal 0 probes existence.
      await vi.waitFor(() => expect(() => process.kill(Number(handle.pid), 0)).toThrow(), {
        timeout: 2000,
        interval: 25,
      });
    });

    it('should destroy successfully', async () => {
      await sandbox._start();
      await sandbox._destroy();

      expect(sandbox.status).toBe('destroyed');
    });

    it('should report ready status', async () => {
      expect(await sandbox.isReady()).toBe(false);

      await sandbox._start();

      expect(await sandbox.isReady()).toBe(true);
    });

    it("reports outcome 'created' when the working directory did not exist", async () => {
      const fresh = new LocalSandbox({ workingDirectory: path.join(tempDir, 'fresh') });

      await expect(fresh._start()).resolves.toEqual({ outcome: 'created' });
    });

    it("reports outcome 'connected' when reattaching to an existing working directory", async () => {
      // beforeEach pre-creates tempDir via mkdtemp, so this is a reattach.
      await expect(sandbox._start()).resolves.toEqual({ outcome: 'connected' });

      const again = new LocalSandbox({ workingDirectory: tempDir });
      await expect(again._start()).resolves.toEqual({ outcome: 'connected' });
    });

    it('runs a once-per-directory setup through a fatal onStart hook branching on outcome', async () => {
      const dir = path.join(tempDir, 'boot');
      const setup = async ({
        sandbox: sb,
        outcome,
      }: {
        sandbox: WorkspaceSandbox;
        outcome?: 'created' | 'connected';
      }) => {
        if (outcome === 'created') await sb.executeCommand!('touch setup-ran.txt');
      };

      const first = new LocalSandbox({ workingDirectory: dir, onStart: setup });
      await first._start();
      await expect(fs.stat(path.join(dir, 'setup-ran.txt'))).resolves.toBeDefined();

      // A second instance reattaches (outcome: 'connected') → the hook skips setup.
      await fs.rm(path.join(dir, 'setup-ran.txt'));
      const second = new LocalSandbox({ workingDirectory: dir, onStart: setup });
      await second._start();
      await expect(fs.stat(path.join(dir, 'setup-ran.txt'))).rejects.toThrow();
    });
  });

  // ===========================================================================
  // env overlay (setEnv)
  // ===========================================================================
  describe('env overlay (setEnv)', () => {
    it('makes setEnv values visible to real processes and supports rotation', async () => {
      sandbox.setEnv(env => ({ ...env, DEMO_TOKEN: 'tok_first' }));
      const first = await sandbox.executeCommand('printenv', ['DEMO_TOKEN']);
      expect(first.stdout.trim()).toBe('tok_first');

      sandbox.setEnv(env => ({ ...env, DEMO_TOKEN: 'tok_rotated' }));
      const rotated = await sandbox.executeCommand('printenv', ['DEMO_TOKEN']);
      expect(rotated.stdout.trim()).toBe('tok_rotated');
    });
  });

  // ===========================================================================
  // getInfo
  // ===========================================================================
  describe('getInfo', () => {
    it('should return sandbox info', async () => {
      await sandbox._start();

      const info = await sandbox.getInfo();

      expect(info.id).toBe(sandbox.id);
      expect(info.name).toBe('LocalSandbox');
      expect(info.provider).toBe('local');
      expect(info.status).toBe('running');
      expect(info.resources?.memoryMB).toBeGreaterThan(0);
      expect(info.resources?.cpuCores).toBeGreaterThan(0);
      expect(info.metadata?.platform).toBe(os.platform());
      expect(info.metadata?.nodeVersion).toBe(process.version);
    });
  });

  // ===========================================================================
  // getInstructions
  // ===========================================================================
  describe('getInstructions', () => {
    it('should return auto-generated instructions with working directory', () => {
      const instructions = sandbox.getInstructions();
      expect(instructions).toContain('Local command execution');
      expect(instructions).toContain(tempDir);
    });

    it.each([
      ['should return custom instructions when override is provided', 'Custom sandbox instructions.'],
      ['should return empty string when override is empty string', ''],
    ] as const)('%s', (_title, instructions) => {
      const sb = new LocalSandbox({
        workingDirectory: tempDir,
        instructions,
      });
      expect(sb.getInstructions()).toBe(instructions);
    });

    it('should return auto-generated instructions when no override', () => {
      const sb = new LocalSandbox({ workingDirectory: tempDir });
      expect(sb.getInstructions()).toContain('Local command execution');
    });

    it('should support function form that extends auto instructions', () => {
      const sb = new LocalSandbox({
        workingDirectory: tempDir,
        instructions: ({ defaultInstructions }) => `${defaultInstructions}\nExtra sandbox info.`,
      });
      const result = sb.getInstructions();
      expect(result).toContain('Local command execution');
      expect(result).toContain('Extra sandbox info.');
    });

    it('should pass requestContext to function form', () => {
      const ctx = new RequestContext([['tenant', 'acme']]);
      const fn = vi.fn(({ defaultInstructions, requestContext }: any) => {
        return `${defaultInstructions} tenant=${requestContext?.get('tenant')}`;
      });
      const sb = new LocalSandbox({
        workingDirectory: tempDir,
        instructions: fn,
      });
      const result = sb.getInstructions({ requestContext: ctx });
      expect(fn).toHaveBeenCalledOnce();
      expect(result).toContain('tenant=acme');
      expect(result).toContain('Local command execution');
    });
  });

  // ===========================================================================
  // executeCommand
  // ===========================================================================
  describe('executeCommand', () => {
    beforeEach(async () => {
      await sandbox._start();
    });

    it('should execute command successfully', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const result = await sandbox.executeCommand('echo', ['Hello, World!']);

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('Hello, World!');
      expect(result.exitCode).toBe(0);
      expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('should release the completed foreground process handle', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands

      const result = await sandbox.executeCommand!('echo', ['released']);

      expect(result.stdout.trim()).toBe('released');
      await expect(sandbox.processes!.list()).resolves.toEqual([]);
    });

    it('should not hang when the command reads stdin', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands

      // `cat` with no file arguments copies stdin, so it only exits once stdin
      // reaches EOF. Commands run through executeCommand have nothing feeding
      // their stdin, so if it were left as an open pipe this would block until
      // the timeout instead of returning. A command that reads stdin — `rg` or
      // `grep` with no path argument, a bare `read` — must exit, not hang.
      const result = await sandbox.executeCommand('cat', [], { timeout: 10_000 });

      expect(result.timedOut).not.toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.executionTimeMs).toBeLessThan(5_000);
    }, 15_000);

    it('should not hang when a Node process reads stdin', async () => {
      // Cross-platform variant: `node -e` reading stdin until EOF. Runs on
      // Windows too since it doesn't depend on POSIX commands.
      const result = await sandbox.executeCommand(
        'node',
        ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'],
        { timeout: 10_000 },
      );

      expect(result.timedOut).not.toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.executionTimeMs).toBeLessThan(5_000);
    }, 15_000);

    it('should handle command failure', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const result = await sandbox.executeCommand('ls', ['nonexistent-directory-12345']);

      expect(result.success).toBe(false);
      expect(result.exitCode).not.toBe(0);
    });

    it('should decode UTF-8 characters split across stdout chunks', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const script = [
        'const b = Buffer.from([0xf0, 0x9f, 0x99, 0x82]);',
        'process.stdout.write(b.subarray(0, 2));',
        'setTimeout(() => process.stdout.write(b.subarray(2)), 10);',
      ].join('');

      const result = await sandbox.executeCommand('node', ['-e', script]);

      expect(result.success).toBe(true);
      expect(Buffer.from(result.stdout, 'utf8')).toEqual(Buffer.from([0xf0, 0x9f, 0x99, 0x82]));
    });

    it('should use working directory', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      // Create a file in tempDir
      await fs.writeFile(path.join(tempDir, 'test-file.txt'), 'content');

      const result = await sandbox.executeCommand('ls', ['-1']);

      expect(result.success).toBe(true);
      expect(result.stdout).toContain('test-file.txt');
    });

    it('should support custom cwd option', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      // Create a subdirectory with a file
      const subDir = path.join(tempDir, 'subdir');
      await fs.mkdir(subDir);
      await fs.writeFile(path.join(subDir, 'subfile.txt'), 'content');

      const result = await sandbox.executeCommand('ls', ['-1'], { cwd: subDir });

      expect(result.success).toBe(true);
      expect(result.stdout).toContain('subfile.txt');
    });

    it('should resolve relative cwd against workingDirectory', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      // Create a subdirectory with a file
      const subDir = path.join(tempDir, 'subdir');
      await fs.mkdir(subDir);
      await fs.writeFile(path.join(subDir, 'subfile.txt'), 'content');

      // "." should resolve to tempDir (the workingDirectory), not process.cwd()
      const dotResult = await sandbox.executeCommand('pwd', [], { cwd: '.' });
      expect(dotResult.success).toBe(true);
      // macOS /var is a symlink to /private/var, so realpath both sides
      expect(await fs.realpath(dotResult.stdout.trim())).toBe(await fs.realpath(tempDir));

      // "./subdir" should resolve to tempDir/subdir
      const relResult = await sandbox.executeCommand('ls', ['-1'], { cwd: './subdir' });
      expect(relResult.success).toBe(true);
      expect(relResult.stdout).toContain('subfile.txt');
    });

    it('should pass environment variables', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const result = await sandbox.executeCommand('printenv', ['MY_CMD_VAR'], {
        env: { MY_CMD_VAR: 'cmd-value' },
      });

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('cmd-value');
    });

    it('should auto-start when executeCommand is called without start()', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const newSandbox = new LocalSandbox({ workingDirectory: tempDir });

      // Should auto-start and execute successfully
      const result = await newSandbox.executeCommand('echo', ['test']);
      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('test');
      expect(newSandbox.status).toBe('running');

      await newSandbox._destroy();
    });
  });

  // ===========================================================================
  // Spawn Failure Handling
  // ===========================================================================
  describe('spawn failure handling', () => {
    beforeEach(async () => {
      await sandbox._start();
    });

    it('should throw a descriptive error when cwd does not exist', async () => {
      if (os.platform() === 'win32') return;
      await expect(sandbox.executeCommand('pwd', [], { cwd: '/nonexistent/path/that/does/not/exist' })).rejects.toThrow(
        /ENOENT|no such file or directory|cwd/i,
      );
    });

    it('should return exit code 127 for nonexistent command', async () => {
      if (os.platform() === 'win32') return;
      // With shell: true (isolation: none), the shell spawns fine but reports
      // "command not found" via stderr and exits with code 127.
      const result = await sandbox.executeCommand('nonexistent-command-xyz-12345', []);
      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(127);
      expect(result.stderr).toMatch(/not found/i);
    });
  });

  // ===========================================================================
  // Timeout Handling
  // ===========================================================================
  describe('timeout handling', () => {
    beforeEach(async () => {
      await sandbox._start();
    });

    it('should respect custom timeout for command execution', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const result = await sandbox.executeCommand('sleep', ['5'], {
        timeout: 100,
      });

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(124);
      expect(result.timedOut).toBe(true);
    });

    it('should timeout a compound command and kill the process group', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const result = await sandbox.executeCommand('sleep 2 && echo done', [], {
        timeout: 100,
      });

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(124);
      expect(result.timedOut).toBe(true);
      expect(result.stdout).not.toContain('done');
    });
  });

  // ===========================================================================
  // Working Directory
  // ===========================================================================
  describe('working directory', () => {
    it('should create working directory on start', async () => {
      const newDir = path.join(tempDir, 'new-sandbox-dir');
      const newSandbox = new LocalSandbox({ workingDirectory: newDir });

      await newSandbox._start();

      const stats = await fs.stat(newDir);
      expect(stats.isDirectory()).toBe(true);

      await newSandbox._destroy();
    });

    it('should execute command in working directory', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      await sandbox._start();

      // Create a file in the working directory
      await fs.writeFile(path.join(tempDir, 'data.txt'), 'file-content');

      // Read it using cat
      const result = await sandbox.executeCommand('cat', ['data.txt']);

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('file-content');
    });
  });

  // ===========================================================================
  // Environment Variables
  // ===========================================================================
  describe('environment variables', () => {
    it('should use configured env vars', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const envSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        env: { PATH: process.env.PATH!, CONFIGURED_VAR: 'configured-value' },
      });

      await envSandbox._start();

      const result = await envSandbox.executeCommand('printenv', ['CONFIGURED_VAR']);

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('configured-value');

      await envSandbox._destroy();
    });

    it('should override configured env with execution env', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      const envSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        env: { PATH: process.env.PATH!, OVERRIDE_VAR: 'original' },
      });

      await envSandbox._start();

      const result = await envSandbox.executeCommand('printenv', ['OVERRIDE_VAR'], {
        env: { OVERRIDE_VAR: 'overridden' },
      });

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('overridden');

      await envSandbox._destroy();
    });

    it('should not inherit process.env by default', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      // Set a test env var in the current process
      const testVarName = `MASTRA_TEST_VAR_${Date.now()}`;
      process.env[testVarName] = 'should-not-be-inherited';

      try {
        const isolatedSandbox = new LocalSandbox({
          workingDirectory: tempDir,
          // Provide PATH so commands can be found, but not the test var
          env: { PATH: process.env.PATH! },
        });

        await isolatedSandbox._start();

        // Try to print the env var - should not be found
        const result = await isolatedSandbox.executeCommand('printenv', [testVarName]);

        // printenv returns exit code 1 when var is not found
        expect(result.success).toBe(false);

        await isolatedSandbox._destroy();
      } finally {
        delete process.env[testVarName];
      }
    });

    it('should include process.env when explicitly spread', async () => {
      if (os.platform() === 'win32') return; // Uses POSIX commands
      // Set a test env var in the current process
      const testVarName = `MASTRA_TEST_VAR_${Date.now()}`;
      process.env[testVarName] = 'should-be-included';

      try {
        const fullEnvSandbox = new LocalSandbox({
          workingDirectory: tempDir,
          env: { ...process.env },
        });

        await fullEnvSandbox._start();

        const result = await fullEnvSandbox.executeCommand('printenv', [testVarName]);

        expect(result.success).toBe(true);
        expect(result.stdout.trim()).toBe('should-be-included');

        await fullEnvSandbox._destroy();
      } finally {
        delete process.env[testVarName];
      }
    });
  });

  // ===========================================================================
  // Native Sandboxing - Detection
  // ===========================================================================
  describe('native sandboxing detection', () => {
    it('should have static detectIsolation method', () => {
      const result = LocalSandbox.detectIsolation();

      expect(result).toHaveProperty('backend');
      expect(result).toHaveProperty('available');
      expect(result).toHaveProperty('message');
    });

    it('should detect seatbelt on macOS', () => {
      if (os.platform() !== 'darwin') {
        return; // Skip on non-macOS
      }

      const result = detectIsolation();
      expect(result.backend).toBe('seatbelt');
      // sandbox-exec is built-in on macOS
      expect(result.available).toBe(true);
    });

    it('should detect bwrap availability on Linux', () => {
      if (os.platform() !== 'linux') {
        return; // Skip on non-Linux
      }

      const result = detectIsolation();
      expect(result.backend).toBe('bwrap');
      // bwrap may or may not be installed
      expect(typeof result.available).toBe('boolean');
    });

    it('should return none on Windows', () => {
      if (os.platform() !== 'win32') {
        return; // Skip on non-Windows
      }

      const result = detectIsolation();
      expect(result.backend).toBe('none');
      expect(result.available).toBe(false);
    });

    it('should correctly report isIsolationAvailable', () => {
      expect(isIsolationAvailable('none')).toBe(true);

      if (os.platform() === 'darwin') {
        expect(isIsolationAvailable('seatbelt')).toBe(true);
        expect(isIsolationAvailable('bwrap')).toBe(false);
      } else if (os.platform() === 'linux') {
        expect(isIsolationAvailable('seatbelt')).toBe(false);
        // bwrap may or may not be installed
      }
    });
  });

  // ===========================================================================
  // Native Sandboxing - Configuration
  // ===========================================================================
  describe('native sandboxing configuration', () => {
    it('should default to isolation: none', () => {
      const defaultSandbox = new LocalSandbox();
      expect(defaultSandbox.isolation).toBe('none');
    });

    it('should accept isolation option', async () => {
      const detection = detectIsolation();
      if (!detection.available) {
        return; // Skip if no native sandboxing available
      }

      const sandboxedSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: detection.backend,
      });

      expect(sandboxedSandbox.isolation).toBe(detection.backend);
      await sandboxedSandbox._destroy();
    });

    it('should throw error when unavailable backend requested', () => {
      // Request an unavailable backend
      const unavailableBackend = os.platform() === 'darwin' ? 'bwrap' : 'seatbelt';

      expect(
        () =>
          new LocalSandbox({
            workingDirectory: tempDir,
            isolation: unavailableBackend as 'seatbelt' | 'bwrap',
          }),
      ).toThrow(IsolationUnavailableError);
    });

    it('should throw a clear error when seatbelt is requested on Windows', () => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

      try {
        expect(
          () =>
            new LocalSandbox({
              workingDirectory: tempDir,
              isolation: 'seatbelt',
            }),
        ).toThrowError(
          expect.objectContaining({
            name: 'IsolationUnavailableError',
            code: 'ISOLATION_UNAVAILABLE',
            backend: 'seatbelt',
            reason: 'Seatbelt isolation is only supported on macOS, not Windows.',
          }),
        );
      } finally {
        platformSpy.mockRestore();
      }
    });

    it('should include isolation in getInfo', async () => {
      await sandbox._start();
      const info = await sandbox.getInfo();

      expect(info.metadata?.isolation).toBe('none');
    });

    describe('readOnly option', () => {
      it('should generate a bwrap command with --ro-bind when readOnly is true', () => {
        const workspacePath = '/path/to/workspace';
        const { args } = buildBwrapCommand('echo 1', workspacePath, { readOnly: true });

        // Should use --ro-bind for the workspace path
        let foundRoBind = false;
        for (let i = 0; i <= args.length - 3; i++) {
          if (args[i] === '--ro-bind' && args[i + 1] === workspacePath && args[i + 2] === workspacePath) {
            foundRoBind = true;
            break;
          }
        }
        expect(foundRoBind).toBe(true);

        // Should not use --bind for the workspace path
        const bindIndices = [];
        let index = args.indexOf('--bind');
        while (index !== -1) {
          bindIndices.push(index);
          index = args.indexOf('--bind', index + 1);
        }
        for (const idx of bindIndices) {
          expect(args[idx + 1]).not.toBe(workspacePath);
        }
      });

      it('adds --unshare-user --disable-userns only when disableUserNamespaces is set (#31617)', () => {
        const workspacePath = '/path/to/workspace';
        const { args: off } = buildBwrapCommand('echo 1', workspacePath, {});
        expect(off).not.toContain('--disable-userns');

        const { args: on } = buildBwrapCommand('echo 1', workspacePath, { disableUserNamespaces: true });
        const i = on.indexOf('--unshare-user');
        expect(i).toBeGreaterThanOrEqual(0);
        expect(on[i + 1]).toBe('--disable-userns');
        expect(i).toBeLessThan(on.indexOf('--'));

        const { args: custom } = buildBwrapCommand('echo 1', workspacePath, {
          bwrapArgs: ['--ro-bind', '/', '/'],
          disableUserNamespaces: true,
        });
        expect(custom).not.toContain('--disable-userns');
      });

      it('should generate a bwrap command with --bind when readOnly is false or undefined', () => {
        const workspacePath = '/path/to/workspace';

        // 1. Test undefined case
        const { args: argsUndefined } = buildBwrapCommand('echo 1', workspacePath, {});
        let foundBindUndefined = false;
        for (let i = 0; i <= argsUndefined.length - 3; i++) {
          if (
            argsUndefined[i] === '--bind' &&
            argsUndefined[i + 1] === workspacePath &&
            argsUndefined[i + 2] === workspacePath
          ) {
            foundBindUndefined = true;
            break;
          }
        }
        expect(foundBindUndefined).toBe(true);

        // 2. Test false case
        const { args: argsFalse } = buildBwrapCommand('echo 1', workspacePath, { readOnly: false });
        let foundBindFalse = false;
        for (let i = 0; i <= argsFalse.length - 3; i++) {
          if (argsFalse[i] === '--bind' && argsFalse[i + 1] === workspacePath && argsFalse[i + 2] === workspacePath) {
            foundBindFalse = true;
            break;
          }
        }
        expect(foundBindFalse).toBe(true);
      });

      it('should emit denyWritePaths as --ro-bind after the workspace and readWritePaths binds', () => {
        const workspacePath = '/path/to/workspace';
        const denied = '/path/to/workspace/ro-mount';
        const rw = '/other/rw';
        const { args } = buildBwrapCommand('echo 1', workspacePath, { readWritePaths: [rw], denyWritePaths: [denied] });

        const indexOfBind = (flag: string, target: string) =>
          args.findIndex((a, i) => a === flag && args[i + 1] === target && args[i + 2] === target);
        const denyIdx = indexOfBind('--ro-bind', denied);
        expect(denyIdx).toBeGreaterThan(indexOfBind('--bind', workspacePath));
        expect(denyIdx).toBeGreaterThan(indexOfBind('--bind', rw));
        // Must still precede --dev so it does not shadow the device mount
        expect(denyIdx).toBeLessThan(args.indexOf('--dev'));
      });

      it('should emit a seatbelt deny for denyWritePaths after every write allow', () => {
        const workspacePath = '/path/to/workspace';
        const denied = '/path/to/workspace/ro-mount';
        const profile = generateSeatbeltProfile(workspacePath, {
          readWritePaths: ['/other/rw'],
          denyWritePaths: [denied],
        });

        const denyLine = `(deny file-write* (subpath "${denied}"))`;
        expect(profile).toContain(denyLine);
        const lines = profile.split('\n');
        const denyIdx = lines.indexOf(denyLine);
        const lastAllowWriteIdx = lines.reduce((acc, l, i) => (l.startsWith('(allow file-write*') ? i : acc), -1);
        expect(denyIdx).toBeGreaterThan(lastAllowWriteIdx);
      });

      it('should exclude a read-only workspace from broad temp directory write permissions', () => {
        const workspacePath = '/private/var/folders/path/to/workspace';
        const profile = generateSeatbeltProfile(workspacePath, { readOnly: true });

        expect(profile).not.toContain(`(allow file-write* (subpath "${workspacePath}"))`);
        expect(profile).toContain(
          `(allow file-write* (require-all (subpath "/private/var/folders") (require-not (subpath "${workspacePath}"))))`,
        );
      });

      it('should generate a seatbelt profile with file-write* for workspace when readOnly is false or undefined', () => {
        const workspacePath = '/path/to/workspace';

        // 1. Test undefined case
        const profileUndefined = generateSeatbeltProfile(workspacePath, {});
        expect(profileUndefined).toContain(`(allow file-write* (subpath "${workspacePath}"))`);

        // 2. Test false case
        const profileFalse = generateSeatbeltProfile(workspacePath, { readOnly: false });
        expect(profileFalse).toContain(`(allow file-write* (subpath "${workspacePath}"))`);
      });
    });

    describe('device nodes', () => {
      const STANDARD_DEVICES = ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/tty'];

      it('mounts a fresh /dev so device nodes exist inside the bwrap namespace', () => {
        const { args } = buildBwrapCommand('echo 1', '/path/to/workspace', {});

        const devIndex = args.indexOf('--dev');
        expect(devIndex).toBeGreaterThanOrEqual(0);
        expect(args[devIndex + 1]).toBe('/dev');
      });

      it('emits --dev /dev after caller-supplied binds so /dev paths cannot shadow it', () => {
        // readOnlyPaths: ['/dev'] is the workaround users applied for the missing
        // /dev bug. Binds of /dev are mounted nodev, so if the bind came after
        // --dev it would shadow the device mount and opening /dev/null O_RDWR
        // would fail with EACCES. --dev must be the last /dev mount emitted.
        for (const config of [
          { readOnlyPaths: ['/dev'] },
          { readOnlyPaths: ['/dev/null'] },
          { readWritePaths: ['/dev'] },
        ]) {
          const { args } = buildBwrapCommand('echo 1', '/path/to/workspace', config);
          const devIndex = args.indexOf('--dev');
          const bindPath = (config.readOnlyPaths ?? config.readWritePaths)![0]!;
          const bindIndex = args.indexOf(bindPath);
          expect(devIndex).toBeGreaterThanOrEqual(0);
          expect(bindIndex).toBeGreaterThanOrEqual(0);
          expect(devIndex).toBeGreaterThan(bindIndex);
        }
      });

      it('allows writes to standard device nodes in the seatbelt profile', () => {
        // `file-ioctl` alone is not enough for opening devices O_RDWR; without
        // `file-write-data` the default-deny profile rejects the open.
        for (const config of [{}, { readOnly: true }]) {
          const profile = generateSeatbeltProfile('/path/to/workspace', config);
          for (const device of STANDARD_DEVICES) {
            expect(profile).toContain(`(allow file-ioctl (literal "${device}"))`);
            expect(profile).toContain(`(allow file-write-data (literal "${device}"))`);
          }
        }
      });
    });
  });

  // ===========================================================================
  // Native Sandboxing - Seatbelt (macOS only)
  // ===========================================================================
  describe('seatbelt isolation (macOS)', () => {
    beforeEach(async () => {
      if (os.platform() !== 'darwin' || !isSeatbeltAvailable()) {
        // oxlint-disable-next-line no-useless-return -- Keep the platform availability probe in the shared setup.
        return;
      }
    });

    it('should create seatbelt profile on start', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();

      // Check that profile file was created in .sandbox-profiles folder (outside working directory)
      // Filename is based on hash of workspace path and config
      const configHash = crypto
        .createHash('sha256')
        .update(tempDir)
        .update(JSON.stringify({ readWritePaths: [], readOnlyPaths: [], denyWritePaths: [] }))
        .digest('hex')
        .slice(0, 8);
      const profilePath = path.join(process.cwd(), '.sandbox-profiles', `seatbelt-${configHash}.sb`);
      const profileExists = await fs
        .access(profilePath)
        .then(() => true)
        .catch(() => false);
      expect(profileExists).toBe(true);

      // Check profile content
      const profileContent = await fs.readFile(profilePath, 'utf-8');
      expect(profileContent).toContain('(version 1)');
      expect(profileContent).toContain('(deny default');
      expect(profileContent).toContain('(allow file-read*)');
      expect(profileContent).toContain('(allow file-write* (subpath');

      await seatbeltSandbox._destroy();
    });

    it('should execute commands in seatbelt sandbox', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();

      const result = await seatbeltSandbox.executeCommand('echo', ['Hello from sandbox']);
      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('Hello from sandbox');

      await seatbeltSandbox._destroy();
    });

    it('should allow shell redirection to /dev/null', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();

      const result = await seatbeltSandbox.executeCommand('sh', ['-c', 'printf x > /dev/null']);
      expect(result.stderr).toBe('');
      expect(result.success).toBe(true);

      await seatbeltSandbox._destroy();
    });

    it('should allow file operations within workspace', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();

      // Write a file inside the workspace
      const result = await seatbeltSandbox.executeCommand('sh', [
        '-c',
        `echo "test content" > "${tempDir}/sandbox-test.txt"`,
      ]);
      expect(result.success).toBe(true);

      // Read it back
      const readResult = await seatbeltSandbox.executeCommand('cat', [`${tempDir}/sandbox-test.txt`]);
      expect(readResult.success).toBe(true);
      expect(readResult.stdout.trim()).toBe('test content');

      await seatbeltSandbox._destroy();
    });

    it('should block file writes outside workspace', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();

      // Try to write to user's home directory (not in allowed paths)
      // Note: /tmp and /var/folders are allowed for temp files, so we test elsewhere
      const homeDir = os.homedir();
      const blockedPath = path.join(homeDir, `.seatbelt-block-test-${Date.now()}.txt`);
      const result = await seatbeltSandbox.executeCommand('sh', ['-c', `echo "blocked" > "${blockedPath}"`]);

      // Should fail due to sandbox restrictions
      expect(result.success).toBe(false);
      expect(result.stderr).toContain('Operation not permitted');

      // Clean up just in case (shouldn't exist)
      await fs.unlink(blockedPath).catch(() => {});

      await seatbeltSandbox._destroy();
    });

    it('should block network access by default', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: {
          allowNetwork: false, // Default, but explicit for test clarity
        },
      });

      await seatbeltSandbox._start();

      // Try to make a network request - should fail
      const result = await seatbeltSandbox.executeCommand('curl', ['-s', '--max-time', '2', 'http://httpbin.org/get']);

      // Should fail due to network isolation
      expect(result.success).toBe(false);

      await seatbeltSandbox._destroy();
    });

    it('should allow network access when configured', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: {
          allowNetwork: true,
        },
      });

      await seatbeltSandbox._start();

      // DNS lookup should work with network enabled
      const result = await seatbeltSandbox.executeCommand('sh', [
        '-c',
        'python3 -c "import socket; socket.gethostbyname(\'localhost\')" && echo "ok"',
      ]);

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('ok');

      await seatbeltSandbox._destroy();
    });

    it('should clean up seatbelt profile on destroy', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });

      await seatbeltSandbox._start();
      // Profile uses hash-based filename in .sandbox-profiles folder (outside working directory)
      const configHash = crypto
        .createHash('sha256')
        .update(tempDir)
        .update(JSON.stringify({ readWritePaths: [], readOnlyPaths: [], denyWritePaths: [] }))
        .digest('hex')
        .slice(0, 8);
      const profilePath = path.join(process.cwd(), '.sandbox-profiles', `seatbelt-${configHash}.sb`);

      // Profile should exist
      expect(
        await fs
          .access(profilePath)
          .then(() => true)
          .catch(() => false),
      ).toBe(true);

      await seatbeltSandbox._destroy();

      // Profile should be cleaned up
      expect(
        await fs
          .access(profilePath)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    });

    it('should keep a user-authored seatbelt profile across mount and unmount', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const customProfile = '(version 1)\n(deny default)\n(allow file-read* (literal "/custom-marker"))\n';
      const customProfilePath = path.join(tempDir, 'custom.sb');
      await fs.writeFile(customProfilePath, customProfile, 'utf-8');

      const mountTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-custom-profile-mount-'));
      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: customProfilePath },
      });

      try {
        await seatbeltSandbox._start();
        expect(activeSeatbeltProfile(seatbeltSandbox)).toBe(customProfile);

        const mountResult = await seatbeltSandbox.mount(makeMockLocalFs(mountTarget), '/data');
        expect(mountResult.success).toBe(true);
        expect(activeSeatbeltProfile(seatbeltSandbox)).toBe(customProfile);

        await seatbeltSandbox.unmount('/data');
        expect(activeSeatbeltProfile(seatbeltSandbox)).toBe(customProfile);
      } finally {
        await seatbeltSandbox._destroy();
        await fs.rm(mountTarget, { recursive: true, force: true });
      }
    });

    it('should add mounted paths to a generated seatbelt profile', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const mountTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-generated-profile-mount-'));
      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
      });
      const realMountTarget = await fs.realpath(mountTarget);

      try {
        await seatbeltSandbox._start();
        expect(activeSeatbeltProfile(seatbeltSandbox)).not.toContain(realMountTarget);

        await seatbeltSandbox.mount(makeMockLocalFs(mountTarget), '/data');
        expect(activeSeatbeltProfile(seatbeltSandbox)).toContain(realMountTarget);

        await seatbeltSandbox.unmount('/data');
        expect(activeSeatbeltProfile(seatbeltSandbox)).not.toContain(realMountTarget);
      } finally {
        await seatbeltSandbox._destroy();
        await fs.rm(mountTarget, { recursive: true, force: true });
      }
    });

    it('should add mounted paths when seatbeltProfilePath points at a missing file', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      // No file exists here yet, so start() generates the default profile and writes it there.
      // That profile is ours, so it must keep tracking the mount allowlist.
      const missingProfilePath = path.join(tempDir, 'nested', 'not-yet-written.sb');
      const mountTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-missing-profile-mount-'));
      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: missingProfilePath },
      });
      const realMountTarget = await fs.realpath(mountTarget);

      try {
        await seatbeltSandbox._start();
        expect(activeSeatbeltProfile(seatbeltSandbox)).not.toContain(realMountTarget);

        await seatbeltSandbox.mount(makeMockLocalFs(mountTarget), '/data');
        expect(activeSeatbeltProfile(seatbeltSandbox)).toContain(realMountTarget);

        await seatbeltSandbox.unmount('/data');
        expect(activeSeatbeltProfile(seatbeltSandbox)).not.toContain(realMountTarget);
      } finally {
        await seatbeltSandbox._destroy();
        // The configured path belongs to the user, so destroy() must leave the file alone.
        await expect(fs.access(missingProfilePath)).resolves.toBeUndefined();
        await fs.rm(mountTarget, { recursive: true, force: true });
      }
    });

    it('should keep generating mount-aware profiles when restarted on a generated profile file', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      // The first run writes a generated profile to the configured path. The second run finds
      // that file, so it must recognise the profile as ours and keep it mount-aware.
      const profilePath = path.join(tempDir, 'generated-then-reused.sb');
      const mountTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-restart-profile-mount-'));
      const realMountTarget = await fs.realpath(mountTarget);

      const firstRun = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });
      await firstRun._start();
      await firstRun._destroy();
      await expect(fs.readFile(profilePath, 'utf-8')).resolves.toContain('(version 1)');

      const secondRun = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });

      try {
        await secondRun._start();
        expect(activeSeatbeltProfile(secondRun)).not.toContain(realMountTarget);

        await secondRun.mount(makeMockLocalFs(mountTarget), '/data');
        expect(activeSeatbeltProfile(secondRun)).toContain(realMountTarget);

        await secondRun.unmount('/data');
        expect(activeSeatbeltProfile(secondRun)).not.toContain(realMountTarget);
      } finally {
        await secondRun._destroy();
        await fs.rm(mountTarget, { recursive: true, force: true });
      }
    });

    it('should take ownership of a generated profile once its marker comment is removed', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      // The marker is the ownership signal. While it is present the profile is Mastra's, so an
      // edit alongside it is regenerated away. Removing it hands the file to the user, and the
      // edit then survives, which is how a generated profile is customised.
      const profilePath = path.join(tempDir, 'generated-then-edited.sb');
      const editedRule = '(allow file-read* (literal "/edited-marker"))';

      const firstRun = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });
      await firstRun._start();
      await firstRun._destroy();

      const generated = await fs.readFile(profilePath, 'utf-8');
      await fs.writeFile(profilePath, `${generated}\n${editedRule}\n`, 'utf-8');

      const markedRun = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });
      try {
        await markedRun._start();
        expect(activeSeatbeltProfile(markedRun)).not.toContain(editedRule);
      } finally {
        await markedRun._destroy();
      }

      const ownedProfile = `${generated
        .split('\n')
        .filter(line => line !== GENERATED_PROFILE_MARKER)
        .join('\n')}\n${editedRule}\n`;
      await fs.writeFile(profilePath, ownedProfile, 'utf-8');

      const ownedRun = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });
      try {
        await ownedRun._start();
        expect(activeSeatbeltProfile(ownedRun)).toBe(ownedProfile);
      } finally {
        await ownedRun._destroy();
      }
    });

    it('should stop caching a user profile once the same instance restarts without one', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      // `stop()` keeps the instance alive, so a profile cached on the first `start()` outlives it.
      // If the user's file is gone by the next `start()`, the profile is ours again and has to go
      // back to tracking mounts instead of replaying the stale copy held in memory.
      const profilePath = path.join(tempDir, 'user-then-removed.sb');
      const userProfile = '(version 1)\n(allow default)\n(allow file-read* (literal "/user-authored"))\n';
      await fs.writeFile(profilePath, userProfile, 'utf-8');

      const mountTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-restart-cache-mount-'));
      const realMountTarget = await fs.realpath(mountTarget);

      const sandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: { seatbeltProfilePath: profilePath },
      });

      try {
        await sandbox._start();
        expect(activeSeatbeltProfile(sandbox)).toBe(userProfile);

        await sandbox._stop();
        await fs.rm(profilePath, { force: true });
        await sandbox._start();

        // The user's SBPL must not survive as the active profile.
        expect(activeSeatbeltProfile(sandbox)).not.toContain('/user-authored');
        expect(activeSeatbeltProfile(sandbox)).toContain(GENERATED_PROFILE_MARKER);

        // And the regenerated profile has to track mounts again.
        expect(activeSeatbeltProfile(sandbox)).not.toContain(realMountTarget);
        await sandbox.mount(makeMockLocalFs(mountTarget), '/data');
        expect(activeSeatbeltProfile(sandbox)).toContain(realMountTarget);
      } finally {
        await sandbox._destroy();
        await fs.rm(mountTarget, { recursive: true, force: true });
      }
    });

    it('should respect readOnly working directory restriction', async () => {
      if (os.platform() !== 'darwin') {
        return;
      }

      const rwDir = path.join(tempDir, 'writable');
      const unrelatedTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-unrelated-temp-'));
      await fs.mkdir(rwDir);
      const testFile = path.join(tempDir, 'workspace-file.txt');
      await fs.writeFile(testFile, 'initial content');

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'seatbelt',
        nativeSandbox: {
          readOnly: true,
          readWritePaths: [rwDir],
        },
      });

      try {
        await seatbeltSandbox._start();

        // 1. Reading an existing workspace file succeeds
        const readResult = await seatbeltSandbox.executeCommand('cat', [testFile]);
        expect(readResult.success).toBe(true);
        expect(readResult.stdout.trim()).toBe('initial content');

        // 2. Creating or overwriting a workspace file fails
        const blockedFile = path.join(tempDir, 'blocked-file.txt');
        const writeResult = await seatbeltSandbox.executeCommand('sh', ['-c', `echo "new content" > "${blockedFile}"`]);
        expect(writeResult.success).toBe(false);
        expect(writeResult.stderr).toContain('Operation not permitted');
        await expect(fs.access(blockedFile)).rejects.toThrow();

        // 3. Writing inside a nested readWritePaths exception succeeds
        const rwFile = path.join(rwDir, 'allowed-file.txt');
        const rwResult = await seatbeltSandbox.executeCommand('sh', ['-c', `echo "allowed content" > "${rwFile}"`]);
        expect(rwResult.success).toBe(true);
        await expect(fs.readFile(rwFile, 'utf8')).resolves.toContain('allowed content');

        // 4. Writing elsewhere in the temp root remains allowed
        const unrelatedTempFile = path.join(unrelatedTempDir, 'allowed-file.txt');
        const tempResult = await seatbeltSandbox.executeCommand('sh', [
          '-c',
          `echo "temp content" > "${unrelatedTempFile}"`,
        ]);
        expect(tempResult.success).toBe(true);
        await expect(fs.readFile(unrelatedTempFile, 'utf8')).resolves.toContain('temp content');
      } finally {
        await seatbeltSandbox._destroy();
        await fs.rm(unrelatedTempDir, { recursive: true, force: true });
      }
    });
  });

  // ===========================================================================
  // Native Sandboxing - Bubblewrap (Linux only)
  // ===========================================================================
  describe('bwrap isolation (Linux)', () => {
    it('should execute commands in bwrap sandbox', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
      });

      await bwrapSandbox._start();

      const result = await bwrapSandbox.executeCommand('echo', ['Hello from bwrap']);
      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('Hello from bwrap');

      await bwrapSandbox._destroy();
    });

    it('should allow shell redirection to /dev/null', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
      });

      await bwrapSandbox._start();

      const result = await bwrapSandbox.executeCommand('sh', ['-c', 'printf x > /dev/null']);
      expect(result.stderr).toBe('');
      expect(result.success).toBe(true);

      await bwrapSandbox._destroy();
    });

    it('should allow shell redirection to /dev/null when readOnlyPaths includes /dev/null', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      // Users worked around the missing /dev by binding it themselves; that
      // bind is nodev and must not shadow the fresh --dev mount.
      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
        nativeSandbox: {
          readOnlyPaths: ['/dev/null'],
        },
      });

      await bwrapSandbox._start();

      const result = await bwrapSandbox.executeCommand('sh', ['-c', 'printf x > /dev/null']);
      expect(result.stderr).toBe('');
      expect(result.success).toBe(true);

      await bwrapSandbox._destroy();
    });

    it('should allow file operations within workspace', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
      });

      await bwrapSandbox._start();

      // Write a file inside the workspace using Node.js
      const writeResult = await bwrapSandbox.executeCommand('node', [
        '-e',
        `require('fs').writeFileSync('${tempDir}/bwrap-test.txt', 'bwrap content')`,
      ]);
      expect(writeResult.success).toBe(true);

      // Read it back
      const readResult = await bwrapSandbox.executeCommand('cat', [`${tempDir}/bwrap-test.txt`]);
      expect(readResult.success).toBe(true);
      expect(readResult.stdout.trim()).toBe('bwrap content');

      await bwrapSandbox._destroy();
    });

    it('should isolate network by default', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
        nativeSandbox: {
          allowNetwork: false, // Default, but explicit for test clarity
        },
      });

      await bwrapSandbox._start();

      // This should fail due to network isolation
      const result = await bwrapSandbox.executeCommand('node', [
        '-e',
        `require('http').get('http://httpbin.org/get', (res) => process.exit(0)).on('error', () => process.exit(1))`,
      ]);

      // Should fail (network unreachable)
      expect(result.success).toBe(false);

      await bwrapSandbox._destroy();
    });

    it('should allow network when configured', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
        nativeSandbox: {
          allowNetwork: true,
        },
      });

      await bwrapSandbox._start();

      // This should work with network enabled
      // Use a simple DNS lookup as it's faster than HTTP
      const result = await bwrapSandbox.executeCommand('node', [
        '-e',
        `require('dns').lookup('localhost', (err) => process.exit(err ? 1 : 0))`,
      ]);

      expect(result.success).toBe(true);

      await bwrapSandbox._destroy();
    });

    it('should respect readOnly working directory restriction', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const rwDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-rw-path-'));
      const testFile = path.join(tempDir, 'workspace-file.txt');
      await fs.writeFile(testFile, 'initial content');

      const bwrapSandbox = new LocalSandbox({
        workingDirectory: tempDir,
        isolation: 'bwrap',
        nativeSandbox: {
          readOnly: true,
          readWritePaths: [rwDir],
        },
      });

      await bwrapSandbox._start();

      // 1. Reading an existing workspace file succeeds
      const readResult = await bwrapSandbox.executeCommand('cat', [testFile]);
      expect(readResult.success).toBe(true);
      expect(readResult.stdout.trim()).toBe('initial content');

      // 2. Creating or overwriting a workspace file fails
      const writeResult = await bwrapSandbox.executeCommand('node', [
        '-e',
        `require('fs').writeFileSync('${tempDir}/blocked-file.txt', 'new content')`,
      ]);
      expect(writeResult.success).toBe(false);

      // Verify host filesystem is unchanged
      const blockedFileExists = await fs
        .access(path.join(tempDir, 'blocked-file.txt'))
        .then(() => true)
        .catch(() => false);
      expect(blockedFileExists).toBe(false);

      // 3. Writing inside an explicit readWritePaths exception succeeds
      const rwFile = path.join(rwDir, 'allowed-file.txt');
      const rwResult = await bwrapSandbox.executeCommand('node', [
        '-e',
        `require('fs').writeFileSync('${rwFile}', 'allowed content')`,
      ]);
      expect(rwResult.success).toBe(true);

      // Clean up
      await bwrapSandbox._destroy();
      await fs.rm(rwDir, { recursive: true, force: true });
    });
  });

  // ===========================================================================
  // Mount Operations (symlink-only)
  // ===========================================================================
  describe.skipIf(os.platform() === 'win32')('mount operations', () => {
    let mountSandbox: LocalSandbox;
    let mountDir: string;

    beforeEach(async () => {
      mountDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-mount-test-'));
      mountSandbox = new LocalSandbox({ workingDirectory: mountDir });
      await mountSandbox._start();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      try {
        await mountSandbox._destroy();
      } catch {
        // Ignore
      }
      try {
        await fs.rm(mountDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it('should have a MountManager (because mount() is defined)', () => {
      expect(mountSandbox.mounts).toBeDefined();
    });

    it('should create symlink for local filesystem mount', async () => {
      // Create a source directory with a file
      const sourceDir = path.join(mountDir, 'local-source');
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.writeFile(path.join(sourceDir, 'test.txt'), 'hello from local');

      const mountPath = '/local-data';
      const result = await mountSandbox.mount(makeMockLocalFs(sourceDir), mountPath);

      expect(result.success).toBe(true);
      expect(result.mountPath).toBe(mountPath);

      // Verify symlink was created
      const hostPath = path.join(mountDir, 'local-data');
      const stats = await fs.lstat(hostPath);
      expect(stats.isSymbolicLink()).toBe(true);

      // Verify symlink target
      const target = await fs.readlink(hostPath);
      expect(target).toBe(sourceDir);

      // Verify files are accessible through symlink
      const content = await fs.readFile(path.join(hostPath, 'test.txt'), 'utf-8');
      expect(content).toBe('hello from local');
    });

    it('should reject invalid mount paths', async () => {
      const sourceDir = path.join(mountDir, 'src');
      await fs.mkdir(sourceDir, { recursive: true });
      const mockFs = makeMockLocalFs(sourceDir);

      await expect(mountSandbox.mount(mockFs, 'relative/path')).rejects.toThrow('Invalid mount path');
      await expect(mountSandbox.mount(mockFs, '/tmp/bad path')).rejects.toThrow('Invalid mount path');
      await expect(mountSandbox.mount(mockFs, '/')).rejects.toThrow('Invalid mount path');
    });

    it('should reject mount paths with path traversal segments', async () => {
      const sourceDir = path.join(mountDir, 'src');
      await fs.mkdir(sourceDir, { recursive: true });
      const mockFs = makeMockLocalFs(sourceDir);

      await expect(mountSandbox.mount(mockFs, '/data/../etc')).rejects.toThrow('Path segments cannot be "." or ".."');
      await expect(mountSandbox.mount(mockFs, '/./data')).rejects.toThrow('Path segments cannot be "." or ".."');
      await expect(mountSandbox.mount(mockFs, '/..')).rejects.toThrow('Path segments cannot be "." or ".."');
    });

    it('should return error for unsupported mount type', async () => {
      const mountPath = '/ftp-data';
      const result = await mountSandbox.mount(
        {
          ...makeMockLocalFs('/tmp'),
          id: 'test-unknown',
          provider: 'unknown',
          getMountConfig: () => ({ type: 'ftp' }),
        } as any,
        mountPath,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unsupported mount type');
    });

    it('should return error when filesystem has no mount config', async () => {
      const mountPath = '/local';
      const result = await mountSandbox.mount(
        {
          ...makeMockLocalFs('/tmp'),
          id: 'test-no-config',
          provider: 'local',
          getMountConfig: undefined,
        } as any,
        mountPath,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('does not provide a mount config');
    });

    it('should reject non-empty directories', async () => {
      // Pre-create a non-empty directory under working directory
      const hostDir = path.join(mountDir, 'nonempty');
      await fs.mkdir(hostDir, { recursive: true });
      await fs.writeFile(path.join(hostDir, 'existing.txt'), 'content');

      const sourceDir = path.join(mountDir, 'src-nonempty');
      await fs.mkdir(sourceDir, { recursive: true });

      const result = await mountSandbox.mount(makeMockLocalFs(sourceDir), '/nonempty');
      expect(result.success).toBe(false);
      expect(result.error).toContain('not empty');
    });

    it('should detect existing symlink mounts (local) with matching config', async () => {
      const mountPath = '/local-data';
      const hostPath = path.join(mountDir, 'local-data');
      const basePath = path.join(mountDir, 'source-dir');
      const config = { type: 'local' as const, basePath };

      // Create source directory and symlink (simulating a previous mount)
      await fs.mkdir(basePath, { recursive: true });
      await fs.writeFile(path.join(basePath, 'test.txt'), 'hello');
      await fs.symlink(basePath, hostPath);

      // Write a matching marker file
      const markerFilename = mountSandbox.mounts.markerFilename(hostPath);
      const configHash = mountSandbox.mounts.computeConfigHash(config);
      await fs.mkdir(getMarkerDir(), { recursive: true });
      await fs.writeFile(path.join(getMarkerDir(), markerFilename), `${hostPath}|${configHash}`);

      try {
        const result = await mountSandbox.mount(makeMockLocalFs(basePath), mountPath);
        expect(result.success).toBe(true);
        // Symlink should still point to the source
        const target = await fs.readlink(hostPath);
        expect(target).toBe(basePath);
      } finally {
        await fs.unlink(path.join(getMarkerDir(), markerFilename)).catch(() => {});
        await fs.unlink(hostPath).catch(() => {});
      }
    });

    it('should refuse to replace a foreign symlink (no marker file)', async () => {
      const mountPath = '/foreign-link';
      const hostPath = path.join(mountDir, 'foreign-link');
      const foreignTarget = path.join(mountDir, 'foreign-target');
      const ourBasePath = path.join(mountDir, 'our-target');

      // Create a symlink that someone else made (no marker file)
      await fs.mkdir(foreignTarget, { recursive: true });
      await fs.symlink(foreignTarget, hostPath);

      try {
        const result = await mountSandbox.mount(makeMockLocalFs(ourBasePath), mountPath);

        expect(result.success).toBe(false);
        expect(result.error).toContain('not created by Mastra');
      } finally {
        await fs.unlink(hostPath).catch(() => {});
      }
    });

    it('should not remove symlink target directory on unmount', async () => {
      const sourceDir = path.join(mountDir, 'source-persist');
      await fs.mkdir(sourceDir, { recursive: true });
      await fs.writeFile(path.join(sourceDir, 'important.txt'), 'do not delete');

      const mountPath = '/persist-test';
      const hostPath = path.join(mountDir, 'persist-test');

      const result = await mountSandbox.mount(makeMockLocalFs(sourceDir), mountPath);
      expect(result.success).toBe(true);

      // Unmount — should remove the symlink, NOT the source directory
      await mountSandbox.unmount(mountPath);

      // Symlink should be gone
      await expect(fs.lstat(hostPath)).rejects.toThrow();
      // Source directory and its contents should be intact
      const content = await fs.readFile(path.join(sourceDir, 'important.txt'), 'utf-8');
      expect(content).toBe('do not delete');
    });

    it('should write marker file with correct format after successful mount', async () => {
      const sourceDir = path.join(mountDir, 'marker-source');
      await fs.mkdir(sourceDir, { recursive: true });

      const mountPath = '/marker-test';
      const hostPath = path.join(mountDir, 'marker-test');
      const config = { type: 'local' as const, basePath: sourceDir };

      const result = await mountSandbox.mount(makeMockLocalFs(sourceDir), mountPath);
      expect(result.success).toBe(true);

      // Read and verify marker file
      const markerFilename = mountSandbox.mounts.markerFilename(hostPath);
      const markerPath = path.join(getMarkerDir(), markerFilename);

      try {
        const content = await fs.readFile(markerPath, 'utf-8');
        const parsed = mountSandbox.mounts.parseMarkerContent(content.trim());
        expect(parsed).not.toBeNull();
        expect(parsed!.path).toBe(hostPath);
        // Config hash should match what we'd compute for the same config
        const expectedHash = mountSandbox.mounts.computeConfigHash(config);
        expect(parsed!.configHash).toBe(expectedHash);
      } finally {
        await fs.unlink(markerPath).catch(() => {});
      }
    });

    it('should remount when our marker exists but config hash differs (symlink)', async () => {
      const mountPath = '/local-data';
      const hostPath = path.join(mountDir, 'local-data');
      const oldBasePath = path.join(mountDir, 'old-source');
      const newBasePath = path.join(mountDir, 'new-source');
      const oldConfig = { type: 'local' as const, basePath: oldBasePath };

      // Create both source directories
      await fs.mkdir(oldBasePath, { recursive: true });
      await fs.mkdir(newBasePath, { recursive: true });
      await fs.writeFile(path.join(newBasePath, 'new.txt'), 'new content');

      // Simulate previous mount: symlink + marker with old config
      await fs.symlink(oldBasePath, hostPath);
      const markerFilename = mountSandbox.mounts.markerFilename(hostPath);
      const oldHash = mountSandbox.mounts.computeConfigHash(oldConfig);
      await fs.mkdir(getMarkerDir(), { recursive: true });
      await fs.writeFile(path.join(getMarkerDir(), markerFilename), `${hostPath}|${oldHash}`);

      try {
        const result = await mountSandbox.mount(makeMockLocalFs(newBasePath), mountPath);
        expect(result.success).toBe(true);

        // Symlink should now point to the new source
        const target = await fs.readlink(hostPath);
        expect(target).toBe(newBasePath);

        // New content should be accessible
        const content = await fs.readFile(path.join(hostPath, 'new.txt'), 'utf-8');
        expect(content).toBe('new content');
      } finally {
        await fs.unlink(path.join(getMarkerDir(), markerFilename)).catch(() => {});
        await fs.unlink(hostPath).catch(() => {});
      }
    });

    it('should resolve mount paths under workingDirectory only', () => {
      const hostPath = mountSandbox['resolveHostPath']('/local');
      expect(hostPath).toBe(path.join(mountDir, 'local'));

      const nestedPath = mountSandbox['resolveHostPath']('/deep/nested/mount');
      expect(nestedPath).toBe(path.join(mountDir, 'deep/nested/mount'));

      // Leading slashes are stripped — paths always resolve under workingDirectory
      const multiSlash = mountSandbox['resolveHostPath']('///triple');
      expect(multiSlash).toBe(path.join(mountDir, 'triple'));
    });

    it('should handle unmount of non-existent mount path gracefully', async () => {
      // Unmounting a path that was never mounted should not throw
      await expect(mountSandbox.unmount('/never-mounted')).resolves.not.toThrow();
    });

    it('should unmount all active symlink mounts on stop()', async () => {
      const sourceA = path.join(mountDir, 'src-a');
      const sourceB = path.join(mountDir, 'src-b');
      await fs.mkdir(sourceA, { recursive: true });
      await fs.mkdir(sourceB, { recursive: true });

      await mountSandbox.mount(makeMockLocalFs(sourceA, { id: 'a' }), '/mount-a');
      await mountSandbox.mount(makeMockLocalFs(sourceB, { id: 'b' }), '/mount-b');

      expect(mountSandbox['_activeMountPaths'].size).toBe(2);

      await mountSandbox._stop();
      expect(mountSandbox['_activeMountPaths'].size).toBe(0);

      // Symlinks should be cleaned up
      await expect(fs.lstat(path.join(mountDir, 'mount-a'))).rejects.toThrow();
      await expect(fs.lstat(path.join(mountDir, 'mount-b'))).rejects.toThrow();
    });

    it('should unmount all active symlink mounts on destroy()', async () => {
      const source = path.join(mountDir, 'src-destroy');
      await fs.mkdir(source, { recursive: true });

      await mountSandbox.mount(makeMockLocalFs(source), '/destroy-mount');

      expect(mountSandbox['_activeMountPaths'].size).toBe(1);

      await mountSandbox._destroy();
      expect(mountSandbox['_activeMountPaths'].size).toBe(0);
    });

    it('should add mount path to seatbelt isolation readWritePaths', async () => {
      if (os.platform() !== 'darwin') return;

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: mountDir,
        isolation: 'seatbelt',
      });
      await seatbeltSandbox._start();

      const source = path.join(mountDir, 'seatbelt-source');
      await fs.mkdir(source, { recursive: true });
      const resolvedSource = await fs.realpath(source);

      const mountPath = '/seatbelt-test';
      await seatbeltSandbox.mount(makeMockLocalFs(source), mountPath);

      const info = await seatbeltSandbox.getInfo();
      const isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[] } | undefined;
      // Symlink mount points are stored as canonical paths (realpath) for native sandbox bind rules
      expect(isoConfig?.readWritePaths).toEqual(expect.arrayContaining([resolvedSource]));

      await seatbeltSandbox._destroy();
    });

    it('should remove mount-owned isolation path from readWritePaths on unmount', async () => {
      if (os.platform() !== 'darwin') return;

      const seatbeltSandbox = new LocalSandbox({
        workingDirectory: mountDir,
        isolation: 'seatbelt',
      });
      await seatbeltSandbox._start();

      const source = path.join(mountDir, 'seatbelt-unmount-src');
      await fs.mkdir(source, { recursive: true });
      const resolvedSource = await fs.realpath(source);

      await seatbeltSandbox.mount(makeMockLocalFs(source), '/seatbelt-unmount-test');

      let info = await seatbeltSandbox.getInfo();
      let isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[] } | undefined;
      expect(isoConfig?.readWritePaths).toEqual(expect.arrayContaining([resolvedSource]));

      await seatbeltSandbox.unmount('/seatbelt-unmount-test');

      info = await seatbeltSandbox.getInfo();
      isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[] } | undefined;
      expect(isoConfig?.readWritePaths).not.toContain(resolvedSource);

      await seatbeltSandbox._destroy();
    });

    it('should reject a readOnly mount whose source cannot be resolved instead of denying writes to the symlink only', async () => {
      if (os.platform() !== 'darwin') return;

      const seatbeltSandbox = new LocalSandbox({ workingDirectory: mountDir, isolation: 'seatbelt' });
      await seatbeltSandbox._start();

      const missingSource = path.join(mountDir, 'seatbelt-missing-ro-source');
      const result = await seatbeltSandbox.mount(makeMockLocalFs(missingSource, { readOnly: true }), '/missing-ro');

      expect(result.success).toBe(false);
      expect(result.error).toContain('could not be resolved');
      expect(seatbeltSandbox.mounts.get('/missing-ro')?.state).toBe('error');
      // The dangling symlink is removed, so nothing can later write through it.
      await expect(fs.lstat(path.join(mountDir, 'missing-ro'))).rejects.toMatchObject({ code: 'ENOENT' });
      const isoConfig = (await seatbeltSandbox.getInfo()).metadata?.isolationConfig as { denyWritePaths?: string[] };
      expect(isoConfig.denyWritePaths ?? []).not.toContain(path.join(mountDir, 'missing-ro'));

      // A read-write mount of a missing source keeps its best-effort behavior.
      const rwResult = await seatbeltSandbox.mount(makeMockLocalFs(missingSource), '/missing-rw');
      expect(rwResult.success).toBe(true);

      await seatbeltSandbox._destroy();
    });

    it('should route a readOnly filesystem mount to denyWritePaths instead of readWritePaths', async () => {
      if (os.platform() !== 'darwin') return;

      const seatbeltSandbox = new LocalSandbox({ workingDirectory: mountDir, isolation: 'seatbelt' });
      await seatbeltSandbox._start();

      const source = path.join(mountDir, 'seatbelt-ro-source');
      await fs.mkdir(source, { recursive: true });
      const resolvedSource = await fs.realpath(source);

      await seatbeltSandbox.mount(makeMockLocalFs(source, { readOnly: true }), '/ro');

      let info = await seatbeltSandbox.getInfo();
      let isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[]; denyWritePaths?: string[] };
      expect(isoConfig.denyWritePaths).toEqual(expect.arrayContaining([resolvedSource]));
      expect(isoConfig.readWritePaths).not.toContain(resolvedSource);

      await seatbeltSandbox.unmount('/ro');
      info = await seatbeltSandbox.getInfo();
      isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[]; denyWritePaths?: string[] };
      expect(isoConfig.denyWritePaths).not.toContain(resolvedSource);

      await seatbeltSandbox._destroy();
    });

    it('should move the isolation entry when the same path is re-mounted with a different readOnly flag', async () => {
      if (os.platform() !== 'darwin') return;

      const seatbeltSandbox = new LocalSandbox({ workingDirectory: mountDir, isolation: 'seatbelt' });
      await seatbeltSandbox._start();

      const source = path.join(mountDir, 'seatbelt-remount-source');
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'file.txt'), 'original');
      const resolvedSource = await fs.realpath(source);
      const readConfig = async () =>
        (await seatbeltSandbox.getInfo()).metadata?.isolationConfig as {
          readWritePaths?: string[];
          denyWritePaths?: string[];
        };

      // Mount config (basePath) is identical, so mount() takes the "already mounted" path.
      await seatbeltSandbox.mount(makeMockLocalFs(source), '/data');
      expect((await readConfig()).readWritePaths).toContain(resolvedSource);

      await seatbeltSandbox.mount(makeMockLocalFs(source, { readOnly: true }), '/data');
      let isoConfig = await readConfig();
      expect(isoConfig.readWritePaths).not.toContain(resolvedSource);
      expect(isoConfig.denyWritePaths).toContain(resolvedSource);

      const target = path.join(mountDir, 'data', 'file.txt');
      const write = await seatbeltSandbox.executeCommand('sh', ['-c', `echo changed > '${target}'`]);
      expect(write.success).toBe(false);
      expect(await fs.readFile(path.join(source, 'file.txt'), 'utf-8')).toBe('original');

      await seatbeltSandbox.mount(makeMockLocalFs(source), '/data');
      isoConfig = await readConfig();
      expect(isoConfig.denyWritePaths).not.toContain(resolvedSource);
      expect(isoConfig.readWritePaths).toContain(resolvedSource);

      await seatbeltSandbox._destroy();
    });

    it('should deny shell writes to a readOnly mount under seatbelt even though it is inside the workspace', async () => {
      if (os.platform() !== 'darwin') return;

      // Mount target lives under the (writable) working directory, so only an
      // explicit deny — not the absence of an allow — can make it read-only.
      const source = path.join(mountDir, 'seatbelt-ro-target');
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'existing.txt'), 'readable');

      const seatbeltSandbox = new LocalSandbox({ workingDirectory: mountDir, isolation: 'seatbelt' });
      await seatbeltSandbox._start();
      try {
        await seatbeltSandbox.mount(makeMockLocalFs(source, { readOnly: true }), '/ro');
        const viaMount = path.join(mountDir, 'ro');

        const readResult = await seatbeltSandbox.executeCommand('cat', [path.join(viaMount, 'existing.txt')]);
        expect(readResult.success).toBe(true);
        expect(readResult.stdout.trim()).toBe('readable');

        const writeResult = await seatbeltSandbox.executeCommand('sh', [
          '-c',
          `echo nope > "${path.join(viaMount, 'new.txt')}"`,
        ]);
        expect(writeResult.success).toBe(false);
        expect(writeResult.stderr).toContain('Operation not permitted');
        await expect(fs.access(path.join(source, 'new.txt'))).rejects.toThrow();

        const overwriteResult = await seatbeltSandbox.executeCommand('sh', [
          '-c',
          `echo nope > "${path.join(viaMount, 'existing.txt')}"`,
        ]);
        expect(overwriteResult.success).toBe(false);
        await expect(fs.readFile(path.join(source, 'existing.txt'), 'utf8')).resolves.toBe('readable');

        // The rest of the workspace is still writable
        const wsResult = await seatbeltSandbox.executeCommand('sh', [
          '-c',
          `echo ok > "${path.join(mountDir, 'still-writable.txt')}"`,
        ]);
        expect(wsResult.success).toBe(true);
      } finally {
        await seatbeltSandbox._destroy();
      }
    });

    it('should deny shell writes to a readOnly mount under bwrap', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) return;

      const bwrapRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-bwrap-ro-mount-'));
      const source = path.join(bwrapRoot, 'ro-target');
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'existing.txt'), 'readable');

      const bwrapSandbox = new LocalSandbox({ workingDirectory: bwrapRoot, isolation: 'bwrap' });
      await bwrapSandbox._start();
      try {
        await bwrapSandbox.mount(makeMockLocalFs(source, { readOnly: true }), '/ro');
        const viaMount = path.join(bwrapRoot, 'ro');

        const readResult = await bwrapSandbox.executeCommand('cat', [path.join(viaMount, 'existing.txt')]);
        expect(readResult.success).toBe(true);
        expect(readResult.stdout.trim()).toBe('readable');

        const writeResult = await bwrapSandbox.executeCommand('sh', [
          '-c',
          `echo nope > "${path.join(viaMount, 'new.txt')}"`,
        ]);
        expect(writeResult.success).toBe(false);
        await expect(fs.access(path.join(source, 'new.txt'))).rejects.toThrow();

        const wsResult = await bwrapSandbox.executeCommand('sh', [
          '-c',
          `echo ok > "${path.join(bwrapRoot, 'still-writable.txt')}"`,
        ]);
        expect(wsResult.success).toBe(true);
      } finally {
        await bwrapSandbox._destroy();
        await fs.rm(bwrapRoot, { recursive: true, force: true });
      }
    });

    it('should add resolved symlink target to bwrap readWritePaths (not the symlink path)', async () => {
      if (os.platform() !== 'linux' || !isBwrapAvailable()) {
        return;
      }

      const bwrapMountRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-bwrap-mount-'));
      const bwrapSandbox = new LocalSandbox({
        workingDirectory: bwrapMountRoot,
        isolation: 'bwrap',
      });

      try {
        await bwrapSandbox._start();

        const source = path.join(bwrapMountRoot, 'preset-skills-root');
        await fs.mkdir(source, { recursive: true });
        const resolvedSource = await fs.realpath(source);

        await bwrapSandbox.mount(makeMockLocalFs(source), '/default-skills');

        const info = await bwrapSandbox.getInfo();
        const isoConfig = info.metadata?.isolationConfig as { readWritePaths?: string[] } | undefined;
        expect(isoConfig?.readWritePaths).toEqual(expect.arrayContaining([resolvedSource]));
        expect(isoConfig?.readWritePaths).not.toContain(path.join(bwrapMountRoot, 'default-skills'));
      } finally {
        await bwrapSandbox._destroy();
        await fs.rm(bwrapMountRoot, { recursive: true, force: true });
      }
    });

    it('should block mounting over a regular file', async () => {
      const mountPath = '/file-conflict';
      const hostPath = path.join(mountDir, 'file-conflict');
      await fs.writeFile(hostPath, 'i am a file');

      const source = path.join(mountDir, 'src-conflict');
      await fs.mkdir(source, { recursive: true });

      const result = await mountSandbox.mount(makeMockLocalFs(source), mountPath);

      expect(result.success).toBe(false);

      // The file should still be intact
      const content = await fs.readFile(hostPath, 'utf-8');
      expect(content).toBe('i am a file');
    });

    it('should not mount over a non-empty directory with hidden files', async () => {
      const mountPath = '/hidden-files';
      const hostPath = path.join(mountDir, 'hidden-files');
      await fs.mkdir(hostPath, { recursive: true });
      await fs.writeFile(path.join(hostPath, '.hidden'), 'secret');

      const source = path.join(mountDir, 'src-hidden');
      await fs.mkdir(source, { recursive: true });

      const result = await mountSandbox.mount(makeMockLocalFs(source), mountPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('not empty');

      // Hidden file should still be there
      const content = await fs.readFile(path.join(hostPath, '.hidden'), 'utf-8');
      expect(content).toBe('secret');
    });
  });

  describe('checkpoints', () => {
    let checkpointsDir: string;
    let workDir: string;

    beforeEach(async () => {
      checkpointsDir = path.join(tempDir, '.checkpoints');
      workDir = path.join(tempDir, 'work');
    });

    function makeSandbox(
      options: { checkpointName?: string; seedCheckpointName?: string; workingDirectory?: string } = {},
    ) {
      return new LocalSandbox({
        workingDirectory: options.workingDirectory ?? workDir,
        checkpointsDirectory: checkpointsDir,
        ...(options.checkpointName !== undefined && { checkpointName: options.checkpointName }),
        ...(options.seedCheckpointName !== undefined && { seedCheckpointName: options.seedCheckpointName }),
      });
    }

    it('reports supportsCheckpoints = true', () => {
      expect(makeSandbox().supportsCheckpoints).toBe(true);
    });

    it('snapshot is a no-op without a checkpoint name', async () => {
      const sb = makeSandbox();
      await sb.start();
      await sb.snapshot();
      await expect(fs.stat(checkpointsDir)).rejects.toThrow();
    });

    it('snapshot persists the workdir and start seeds a new sandbox from it', async () => {
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'file.txt'), 'hello');
      await fs.mkdir(path.join(workDir, 'nested'), { recursive: true });
      await fs.writeFile(path.join(workDir, 'nested', 'deep.txt'), 'deep');
      await sb.snapshot();

      const restored = makeSandbox({
        checkpointName: 'repo-abc',
        workingDirectory: path.join(tempDir, 'work2'),
      });
      await restored.start();
      expect(await fs.readFile(path.join(tempDir, 'work2', 'file.txt'), 'utf-8')).toBe('hello');
      expect(await fs.readFile(path.join(tempDir, 'work2', 'nested', 'deep.txt'), 'utf-8')).toBe('deep');
    });

    it('missing checkpoint falls back to a normal empty workdir', async () => {
      const sb = makeSandbox({ checkpointName: 'does-not-exist' });
      await sb.start();
      expect(await fs.readdir(workDir)).toEqual([]);
    });

    it('does not seed over a populated workdir', async () => {
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'from-checkpoint.txt'), 'ckpt');
      await sb.snapshot();

      const otherDir = path.join(tempDir, 'work3');
      await fs.mkdir(otherDir, { recursive: true });
      await fs.writeFile(path.join(otherDir, 'existing.txt'), 'keep');
      const populated = makeSandbox({ checkpointName: 'repo-abc', workingDirectory: otherDir });
      await populated.start();
      expect(await fs.readdir(otherDir)).toEqual(['existing.txt']);
    });

    it('seeds a start that overlaps checkpoint replacement (mid-swap window)', async () => {
      // Build the checkpoint, then simulate the instant inside
      // _captureCheckpoint where the old checkpoint has been renamed away but
      // the replacement has not yet been renamed into place.
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'data.txt'), 'v2');
      await sb.snapshot();

      const ckptDir = path.join(checkpointsDir, 'repo-abc');
      const asideDir = path.join(checkpointsDir, '.bak-repo-abc-test');
      await fs.rename(ckptDir, asideDir);
      // Restore the checkpoint shortly after the reader first observes it
      // missing — within the reader's bounded retry window.
      const restore = new Promise<void>(resolve =>
        setTimeout(() => {
          void fs.rename(asideDir, ckptDir).then(resolve);
        }, 30),
      );

      const otherDir = path.join(tempDir, 'work-swap');
      await fs.mkdir(otherDir, { recursive: true });
      const reader = makeSandbox({ checkpointName: 'repo-abc', workingDirectory: otherDir });
      await reader.start();
      await restore;

      expect(await fs.readFile(path.join(otherDir, 'data.txt'), 'utf-8')).toBe('v2');
    });

    it('re-seeds when the checkpoint is replaced while it is being copied', async () => {
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'a.txt'), 'v1-a');
      await fs.writeFile(path.join(workDir, 'b.txt'), 'v1-b');
      await sb.snapshot();

      // Swap in v2 right after the reader's first copy completes, as a
      // concurrent snapshot() finishing mid-seed would. Content mixing depends
      // on fs.cp's internal timing, so the swap-after-copy is what's asserted.
      await fs.writeFile(path.join(workDir, 'b.txt'), 'v2-b');
      await fs.writeFile(path.join(workDir, 'c.txt'), 'v2-c');
      let swapped = false;
      cpHook.afterCopy = async (src, dest) => {
        if (swapped || !String(src).endsWith(path.join('.checkpoints', 'repo-abc'))) return;
        swapped = true;
        await fs.writeFile(path.join(String(dest), 'b.txt'), 'v2-b'); // mixed state
        await sb.snapshot();
      };

      const otherDir = path.join(tempDir, 'work-mid-copy');
      const reader = makeSandbox({ checkpointName: 'repo-abc', workingDirectory: otherDir });
      try {
        await reader.start();
      } finally {
        cpHook.afterCopy = undefined;
      }

      expect((await fs.readdir(otherDir)).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
      expect(await fs.readFile(path.join(otherDir, 'b.txt'), 'utf-8')).toBe('v2-b');
    });

    it('re-snapshot atomically replaces the previous checkpoint', async () => {
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'v1.txt'), 'one');
      await sb.snapshot();
      await fs.rm(path.join(workDir, 'v1.txt'));
      await fs.writeFile(path.join(workDir, 'v2.txt'), 'two');
      await sb.snapshot();

      const entries = await fs.readdir(path.join(checkpointsDir, 'repo-abc'));
      expect(entries).toEqual(['v2.txt']);
      // No leftover temp or backup dirs
      const ckptEntries = await fs.readdir(checkpointsDir);
      expect(ckptEntries.filter(e => e.startsWith('.tmp-') || e.startsWith('.bak-'))).toEqual([]);
    });

    it('rejects unsafe checkpoint names', async () => {
      const sb = makeSandbox({ checkpointName: '../escape' });
      await expect(sb.start()).rejects.toThrow(/Invalid checkpoint name/);
      const sb2 = makeSandbox({ checkpointName: 'ok-name' });
      await sb2.start();
      // Bypass seeding validation to hit snapshot validation directly
      (sb2 as any)._checkpointName = '../escape';
      await expect(sb2.snapshot()).rejects.toThrow(/Invalid checkpoint name/);
    });

    it('seeds from seedCheckpointName when the primary checkpoint has no state', async () => {
      // Build a "base" checkpoint under a repo-level name.
      const base = makeSandbox({ checkpointName: 'repo-base' });
      await base.start();
      await fs.writeFile(path.join(workDir, 'base.txt'), 'warm');
      await base.snapshot();

      // Fresh "session" sandbox: its own checkpoint doesn't exist yet, so it
      // seeds from the base checkpoint.
      const session = makeSandbox({
        checkpointName: 'session-1',
        seedCheckpointName: 'repo-base',
        workingDirectory: path.join(tempDir, 'seed-work'),
      });
      await session.start();
      expect(await fs.readFile(path.join(tempDir, 'seed-work', 'base.txt'), 'utf-8')).toBe('warm');

      // Snapshots write to the session checkpoint, never the base.
      await fs.writeFile(path.join(tempDir, 'seed-work', 'session.txt'), 's');
      await session.snapshot();
      expect(await fs.readdir(path.join(checkpointsDir, 'repo-base'))).toEqual(['base.txt']);
      expect((await fs.readdir(path.join(checkpointsDir, 'session-1'))).sort()).toEqual(['base.txt', 'session.txt']);
    });

    it('prefers the primary checkpoint over the seed when both exist', async () => {
      const base = makeSandbox({ checkpointName: 'repo-base' });
      await base.start();
      await fs.writeFile(path.join(workDir, 'marker.txt'), 'base');
      await base.snapshot();

      const sessionWork = path.join(tempDir, 'prefer-work');
      const session = makeSandbox({
        checkpointName: 'session-2',
        seedCheckpointName: 'repo-base',
        workingDirectory: sessionWork,
      });
      await session.start();
      await fs.writeFile(path.join(sessionWork, 'marker.txt'), 'session');
      await session.snapshot();

      const resumed = makeSandbox({
        checkpointName: 'session-2',
        seedCheckpointName: 'repo-base',
        workingDirectory: path.join(tempDir, 'prefer-work-2'),
      });
      await resumed.start();
      expect(await fs.readFile(path.join(tempDir, 'prefer-work-2', 'marker.txt'), 'utf-8')).toBe('session');
    });

    it('missing seed checkpoint falls back to a normal empty workdir', async () => {
      const sb = makeSandbox({ checkpointName: 'session-3', seedCheckpointName: 'nope' });
      await sb.start();
      expect(await fs.readdir(workDir)).toEqual([]);
    });

    it('clone propagates seedCheckpointName', async () => {
      const base = makeSandbox({ checkpointName: 'repo-base' });
      await base.start();
      await fs.writeFile(path.join(workDir, 'b.txt'), 'b');
      await base.snapshot();

      const template = makeSandbox({ checkpointName: 'session-4', seedCheckpointName: 'repo-base' });
      const cloned = template.clone({ workingDirectory: path.join(tempDir, 'clone-seed-work') });
      await cloned.start();
      expect(await fs.readFile(path.join(tempDir, 'clone-seed-work', 'b.txt'), 'utf-8')).toBe('b');
    });

    it('clone propagates checkpoint configuration and allows override', async () => {
      const sb = makeSandbox({ checkpointName: 'repo-abc' });
      await sb.start();
      await fs.writeFile(path.join(workDir, 'a.txt'), 'a');
      await sb.snapshot();

      const cloned = sb.clone({ workingDirectory: path.join(tempDir, 'work4') });
      await cloned.start();
      expect(await fs.readFile(path.join(tempDir, 'work4', 'a.txt'), 'utf-8')).toBe('a');

      const overridden = sb.clone({
        workingDirectory: path.join(tempDir, 'work5'),
        checkpointName: 'other',
      });
      await overridden.start();
      expect(await fs.readdir(path.join(tempDir, 'work5'))).toEqual([]);
    });
  });
});

/**
 * Shared Sandbox Conformance Tests
 *
 * Verifies LocalSandbox conforms to the WorkspaceSandbox interface.
 * Same suite that runs against E2BSandbox.
 */
createSandboxTestSuite({
  suiteName: 'LocalSandbox Conformance',
  createSandbox: async options => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-local-sandbox-conformance-'));
    const realDir = await fs.realpath(dir);
    return new LocalSandbox({ workingDirectory: realDir, env: { PATH: process.env.PATH!, ...options?.env } });
  },
  capabilities: {
    supportsMounting: false,
    supportsReconnection: false,
    supportsConcurrency: true,
    supportsEnvVars: true,
    supportsWorkingDirectory: true,
    supportsTimeout: true,
    defaultCommandTimeout: 10000,
    supportsStreaming: true,
    supportsCloseStdin: true,
  },
  testDomains: {
    commandExecution: true,
    lifecycle: true,
    mountOperations: false,
    reconnection: false,
    processManagement: true,
  },
  testTimeout: 10000,
  fastOnly: false,
});
