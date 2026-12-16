import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  guardedRepoSteps,
  repoHelperInstallCommand,
  repoSetupMarkerPath,
  setupMarkerContent,
} from '@internal/workspace';
import type { WorkspaceSandbox } from '@mastra/core/workspace';
import { LocalSandbox } from '@mastra/core/workspace';
import { PlatformFactorySandbox, PlatformSandbox } from '@mastra/platform-workspace';
import type { PlatformFactorySandboxOptions } from '@mastra/platform-workspace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import {
  __clearSessionSandboxesForTests,
  attachSessionSandbox,
  createEnvironmentSetupHook,
  createSessionSetupHook,
  evictSessionSandbox,
  getSessionSandbox,
  hasFailedSetupCommand,
  peekSessionSandbox,
  recordFailedSetupCommand,
  resolveSessionWorkdir,
  SessionSandboxGoneError,
  sessionLayout,
} from './session-sandbox.js';
import type { SessionEnvironmentGate, SessionSandboxAttachDeps, SessionSetupGate } from './session-sandbox.js';
import { repositoryDirectoryName } from './workdir.js';

afterEach(() => {
  __clearSessionSandboxesForTests();
});
type CommandsFactory = NonNullable<PlatformFactorySandboxOptions['e2bCommandsFactory']>;

/** A commands API that completes each command with `run`'s result, as E2B would. */
function commandsFromRuns(
  run: (
    lease: Parameters<CommandsFactory>[0],
    options: { command: string; env?: Record<string, string> },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
): CommandsFactory {
  let nextPid = 100;
  return lease => ({
    async run(command, opts) {
      const env = opts.envs && Object.keys(opts.envs).length > 0 ? opts.envs : undefined;
      const result = run(lease, { command, ...(env && { env }) });
      let exitCode: number | undefined;
      return {
        pid: nextPid++,
        get exitCode() {
          return exitCode;
        },
        async wait() {
          const r = await result;
          if (r.stdout) opts.onStdout?.(r.stdout);
          if (r.stderr) opts.onStderr?.(r.stderr);
          exitCode = r.exitCode;
          if (r.exitCode !== 0) throw Object.assign(new Error(`exit status ${r.exitCode}`), { exitCode: r.exitCode });
          return { exitCode: 0 };
        },
      };
    },
    list: async () => [],
    connect: async pid => {
      throw new Error(`process ${pid} not found`);
    },
    kill: async () => false,
    sendStdin: async () => {},
  });
}

describe('session sandbox memo', () => {
  const construct = (id: string) => ({ id, provider: 'test' }) as unknown as WorkspaceSandbox;

  it('constructs once per session id and returns the memoized entry', () => {
    const factory = vi.fn(() => construct('sb-1'));
    const first = getSessionSandbox('sess-1', 'acme/api', factory);
    const second = getSessionSandbox('sess-1', 'acme/api', factory);
    expect(second).toBe(first);
    // Remote workdirs are a runtime fact of the VM — unresolved until start.
    expect(first.workdir).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('keeps sessions independent', () => {
    const a = getSessionSandbox('sess-a', 'acme/api', () => construct('sb-a'));
    const b = getSessionSandbox('sess-b', 'acme/api', () => construct('sb-b'));
    expect(a.sandbox).not.toBe(b.sandbox);
  });

  it('peek never constructs', () => {
    expect(peekSessionSandbox('sess-1')).toBeUndefined();
    const made = getSessionSandbox('sess-1', 'acme/api', () => construct('sb-1'));
    expect(peekSessionSandbox('sess-1')?.sandbox).toBe(made.sandbox);
    expect(peekSessionSandbox('sess-1')?.workdir).toBeUndefined();
  });

  it('resolves a remote workdir from the live VM home and memoizes it on the entry', async () => {
    const executeCommand = vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' }));
    const sandbox = { id: 'sb-1', provider: 'e2b', executeCommand } as unknown as WorkspaceSandbox;
    const entry = getSessionSandbox('sess-1', 'acme/api', () => sandbox);
    expect(entry.workdir).toBeUndefined();

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
    expect(peekSessionSandbox('sess-1')?.workdir).toBe('/home/user/api');

    // Memoized: the second resolution never probes again.
    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand).toHaveBeenCalledWith('pwd');
  });

  it('answers another environment repository beside the memoized checkout, keeping the memo', async () => {
    const executeCommand = vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' }));
    const sandbox = { id: 'sb-1', provider: 'e2b', executeCommand } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);
    await resolveSessionWorkdir('sess-1', sandbox, 'acme/api');

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/docs')).resolves.toBe('/home/user/docs');
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(peekSessionSandbox('sess-1')?.workdir).toBe('/home/user/api');
    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
  });

  it('never memoizes a sibling resolved first on a cold memo', async () => {
    const executeCommand = vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' }));
    const sandbox = { id: 'sb-1', provider: 'e2b', executeCommand } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/docs')).resolves.toBe('/home/user/docs');
    expect(peekSessionSandbox('sess-1')?.workdir).toBe('/home/user/api');
    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
    expect(executeCommand).toHaveBeenCalledTimes(1);
  });

  it('never memoizes a sibling resolved first under a declared remote workingDirectory', async () => {
    const sandbox = {
      id: 'sb-1',
      provider: 'e2b',
      workingDirectory: '/workspace',
      executeCommand: vi.fn(),
    } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/docs')).resolves.toBe('/workspace/docs');
    expect(peekSessionSandbox('sess-1')?.workdir).toBe('/workspace/api');
  });

  it('uses a remote sandbox declared workingDirectory without probing', async () => {
    const executeCommand = vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' }));
    const sandbox = {
      id: 'sb-1',
      provider: 'e2b',
      workingDirectory: '/workspace',
      executeCommand,
    } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/workspace/api');
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('falls back to the probe when a remote workingDirectory is not absolute', async () => {
    const executeCommand = vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' }));
    const sandbox = {
      id: 'sb-1',
      provider: 'e2b',
      workingDirectory: '~/repos',
      executeCommand,
    } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
    expect(executeCommand).toHaveBeenCalledWith('pwd');
  });

  it('rejects a failed home probe without memoizing', async () => {
    const executeCommand = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'no shell' })
      .mockResolvedValue({ exitCode: 0, stdout: '/home/user\n', stderr: '' });
    const sandbox = { id: 'sb-1', provider: 'e2b', executeCommand } as unknown as WorkspaceSandbox;
    getSessionSandbox('sess-1', 'acme/api', () => sandbox);

    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).rejects.toThrow(/default cwd probe failed/);
    expect(peekSessionSandbox('sess-1')?.workdir).toBeUndefined();
    await expect(resolveSessionWorkdir('sess-1', sandbox, 'acme/api')).resolves.toBe('/home/user/api');
  });

  it('resolves a local workdir synchronously at construction', async () => {
    const local = { id: 'sb-l', provider: 'local', workingDirectory: '/srv/sess-1' } as unknown as WorkspaceSandbox;
    const entry = getSessionSandbox('sess-l', 'acme/api', () => local);
    expect(entry.workdir).toBe(path.resolve('/srv/sess-1', 'api'));
    // Resolution answers from the memo without any probe.
    await expect(resolveSessionWorkdir('sess-l', local, 'acme/api')).resolves.toBe(entry.workdir);
  });

  it('evict drops the instance so the next access reconstructs', () => {
    const first = getSessionSandbox('sess-1', 'acme/api', () => construct('sb-1'));
    evictSessionSandbox('sess-1');
    const second = getSessionSandbox('sess-1', 'acme/api', () => construct('sb-2'));
    expect(second.sandbox).not.toBe(first.sandbox);
  });

  it('does not memoize when construction throws', () => {
    expect(() =>
      getSessionSandbox('sess-1', 'acme/api', () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(peekSessionSandbox('sess-1')).toBeUndefined();
  });
});

describe('session layout', () => {
  const local = (id: string) =>
    ({ id, provider: 'local', status: 'pending', workingDirectory: '/home/user' }) as unknown as WorkspaceSandbox;

  it('is undefined until the workdir resolved', () => {
    const entry = getSessionSandbox('sess-1', 'acme/api', () => ({ id: 'sb', provider: 'remote' }) as never);
    expect(sessionLayout(entry)).toBeUndefined();
    expect(sessionLayout(undefined)).toBeUndefined();
  });

  it('roots a one-repository session at its checkout with no prefix', () => {
    const entry = getSessionSandbox('sess-1', 'acme/api', () => local('sb'), ['acme/api']);
    expect(sessionLayout(entry)).toEqual({
      root: '/home/user/api',
      repos: [{ slug: 'acme/api', dir: '/home/user/api', prefix: '' }],
    });
  });

  it('a session with no environment repositories at all is laid out from its own repository', () => {
    const entry = getSessionSandbox('sess-1', 'acme/api', () => local('sb'), []);
    expect(sessionLayout(entry)).toEqual({
      root: '/home/user/api',
      repos: [{ slug: 'acme/api', dir: '/home/user/api', prefix: '' }],
    });
  });

  it('roots a multi-repository session at the workspace root with one prefixed directory per repository', () => {
    const slugs = ['mastra-ai/mastra', 'mastra-ai/platform', 'mastra-ai/mastra-website'];
    // The own-repository slug differs in case from the environment list; it still maps onto the checkout.
    const entry = getSessionSandbox('sess-1', 'Mastra-AI/Mastra', () => local('sb'), slugs);
    const layout = sessionLayout(entry)!;
    expect(layout.root).toBe('/home/user');
    expect(layout.repos).toEqual([
      { slug: 'mastra-ai/mastra', dir: '/home/user/Mastra', prefix: 'Mastra/' },
      { slug: 'mastra-ai/platform', dir: '/home/user/platform', prefix: 'platform/' },
      { slug: 'mastra-ai/mastra-website', dir: '/home/user/mastra-website', prefix: 'mastra-website/' },
    ]);
    expect(layout.repos[0]!.dir).toBe(entry.workdir);
    // Every directory follows the boot's rule: `<root>/<repositoryDirectoryName(slug)>`.
    for (const repo of layout.repos.slice(1)) {
      expect(repo.dir).toBe(`${layout.root}/${repositoryDirectoryName(repo.slug)}`);
    }
  });

  it('getSessionSandbox refreshes the repositories on a memoized entry and clears them when passed none', () => {
    const entry = getSessionSandbox('sess-1', 'acme/api', () => local('sb'), ['acme/api', 'acme/docs']);
    expect(sessionLayout(entry)!.repos).toHaveLength(2);
    const same = getSessionSandbox('sess-1', 'acme/api', () => local('other'), ['acme/api', 'acme/docs', 'acme/site']);
    expect(same).toBe(entry);
    expect(sessionLayout(entry)!.repos.map(repo => repo.prefix)).toEqual(['api/', 'docs/', 'site/']);
    getSessionSandbox('sess-1', 'acme/api', () => local('other'), []);
    expect(sessionLayout(entry)).toEqual({
      root: '/home/user/api',
      repos: [{ slug: 'acme/api', dir: '/home/user/api', prefix: '' }],
    });
    // Omitting the list leaves the memoized one alone.
    getSessionSandbox('sess-1', 'acme/api', () => local('other'), ['acme/api', 'acme/docs']);
    getSessionSandbox('sess-1', 'acme/api', () => local('other'));
    expect(sessionLayout(entry)!.repos).toHaveLength(2);
  });
});

describe('session setup hook', () => {
  let dir: string;
  const SETUP = 'pnpm install';
  const digest = () => setupMarkerContent(SETUP);

  /** A run that materializes a fake checkout and, when the gate says so, "runs setup". */
  const runWith = (setupTouch: string) => async (sb: WorkspaceSandbox, _workdir: string, gate: SessionSetupGate) => {
    await sb.executeCommand!('mkdir -p repo/.git && touch materialized.txt');
    if (gate.setupDone) return;
    await sb.executeCommand!(`touch ${setupTouch}`);
    await gate.markSetupDone();
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-bootstrap-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('runs setup inside start() on a fresh sandbox and writes the digest marker', async () => {
    const boot = path.join(dir, 'fresh');
    const sandbox = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('setup-ran.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await sandbox._start();
    await expect(fs.stat(path.join(boot, 'setup-ran.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup'), 'utf8')).resolves.toBe(digest());
  });

  it('a fresh sandbox that already carries the marker (warm template image) skips setup but still materializes', async () => {
    const boot = path.join(dir, 'warm');
    // What a repo template leaves behind: marker beside a checkout.
    await fs.mkdir(path.join(boot, 'repo/.git'), { recursive: true });
    await fs.mkdir(path.join(boot, '.mastra-factory'), { recursive: true });
    await fs.mkdir(path.join(boot, '.mastra-sandbox'));
    await fs.writeFile(path.join(boot, '.mastra-sandbox/setup'), digest());

    const sandbox = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('setup-ran.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await sandbox._start();
    await expect(fs.stat(path.join(boot, 'materialized.txt'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(boot, 'setup-ran.txt'))).rejects.toThrow();
  });

  it('the hook skips setup on reconnect when the marker matches and the checkout exists', async () => {
    const boot = path.join(dir, 'reconnect');
    const first = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('first.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await first._start();

    const second = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('second.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await second._start();
    await expect(fs.stat(path.join(boot, 'second.txt'))).rejects.toThrow();
  });

  it('an edited setup command (or a legacy touch-only marker) re-runs setup and rewrites the marker', async () => {
    const boot = path.join(dir, 'edited');
    await fs.mkdir(path.join(boot, 'repo/.git'), { recursive: true });
    await fs.mkdir(path.join(boot, '.mastra-factory'), { recursive: true });
    await fs.mkdir(path.join(boot, '.mastra-sandbox'));
    await fs.writeFile(path.join(boot, '.mastra-sandbox/setup'), '');

    const legacy = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('legacy-rerun.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await legacy._start();
    await expect(fs.stat(path.join(boot, 'legacy-rerun.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup'), 'utf8')).resolves.toBe(digest());

    const edited = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('edited-rerun.txt'), 'sess-hook', 'acme/repo', 'pnpm ci'),
    });
    await edited._start();
    await expect(fs.stat(path.join(boot, 'edited-rerun.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup'), 'utf8')).resolves.toBe(
      setupMarkerContent('pnpm ci'),
    );
  });

  it('a marker without its checkout does not skip setup (removed checkout heals)', async () => {
    const boot = path.join(dir, 'wiped');
    const first = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('first.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await first._start();

    // The checkout is removed but the marker (beside it) survives: a stale
    // skip cache must not defeat disk truth.
    await fs.rm(path.join(boot, 'repo'), { recursive: true, force: true });
    const second = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('rebuilt.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await second._start();
    await expect(fs.stat(path.join(boot, 'rebuilt.txt'))).resolves.toBeDefined();
  });

  it('with no setup command the gate reports done and nothing is written', async () => {
    const boot = path.join(dir, 'none');
    const gates: SessionSetupGate[] = [];
    const sandbox = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(
        async (_sb, _workdir, gate) => void gates.push(gate),
        'sess-hook',
        'acme/repo',
        undefined,
      ),
    });
    await sandbox._start();
    expect(gates[0]?.setupDone).toBe(true);
    await gates[0]!.markSetupDone();
    await expect(fs.stat(path.join(boot, '.mastra-sandbox/setup'))).rejects.toThrow();
  });

  it('a restarted server skips a setup command that already failed this session, but runs an edited one', async () => {
    const boot = path.join(dir, 'failed-before-restart');
    const ran: string[] = [];
    // What the boot does: skip a known failure, else run, and record a failure.
    const run = (command: string) => async (sb: WorkspaceSandbox, _workdir: string, gate: SessionSetupGate) => {
      await sb.executeCommand!('mkdir -p repo/.git');
      if (gate.setupDone || hasFailedSetupCommand('sess-hook', command)) return;
      ran.push(command);
      recordFailedSetupCommand('sess-hook', command);
      await gate.markSetupFailed();
    };
    const start = (command: string) =>
      new LocalSandbox({
        workingDirectory: boot,
        onStart: createSessionSetupHook(run(command), 'sess-hook', 'acme/repo', command),
      })._start();

    await start(SETUP);
    __clearSessionSandboxesForTests();
    await start(SETUP);
    expect(ran).toEqual([SETUP]);

    await start('pnpm ci');
    expect(ran).toEqual([SETUP, 'pnpm ci']);
  });

  it('forgets a failed setup command once it succeeds', async () => {
    const boot = path.join(dir, 'failed-then-passed');
    const failed = path.join(boot, '.mastra-sandbox/session-failed', createHash('sha256').update(SETUP).digest('hex'));
    await fs.mkdir(path.dirname(failed), { recursive: true });
    await fs.writeFile(failed, '');
    // Setup runs and passes, as when an earlier probe could not read the marker.
    const passing = async (sb: WorkspaceSandbox, _workdir: string, gate: SessionSetupGate) => {
      await sb.executeCommand!('mkdir -p repo/.git');
      await gate.markSetupDone();
    };

    await new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(passing, 'sess-hook', 'acme/repo', SETUP),
    })._start();

    await expect(fs.stat(failed)).rejects.toThrow();
    expect(hasFailedSetupCommand('sess-hook', SETUP)).toBe(false);
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup'), 'utf8')).resolves.toBe(digest());
  });

  it('a failed setup fails start() loudly, writes no marker, and the next start self-heals', async () => {
    const boot = path.join(dir, 'fail');
    const failing = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(
        async () => {
          throw new Error('Session setup failed (exit 7)');
        },
        'sess-hook',
        'acme/repo',
        SETUP,
      ),
    });

    await expect(failing._start()).rejects.toThrow(/Session setup failed \(exit 7\)/);
    await expect(fs.stat(path.join(boot, '.mastra-sandbox/setup'))).rejects.toThrow();

    const healed = new LocalSandbox({
      workingDirectory: boot,
      onStart: createSessionSetupHook(runWith('healed.txt'), 'sess-hook', 'acme/repo', SETUP),
    });
    await healed._start();
    await expect(fs.stat(path.join(boot, 'healed.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup'), 'utf8')).resolves.toBe(digest());
  });
});

describe('environment setup hook', () => {
  let dir: string;
  const API = 'pnpm install';
  const DOCS = 'npm ci';
  const WORKSPACE = 'touch .workspace-ready';
  const repos = [
    { slug: 'acme/api', setupCommand: API },
    { slug: 'acme/docs', setupCommand: DOCS },
  ];

  /** A run that records, per repository, whether setup ran, and runs setup inside that repo's dir. */
  const runWith = (log: string[]) => async (sb: WorkspaceSandbox, env: SessionEnvironmentGate) => {
    for (const repo of env.repos) {
      await sb.executeCommand!(`mkdir -p "${repo.dir}/.git"`);
      if (repo.gate.setupDone || repo.gate.failedInBuild) continue;
      log.push(repo.slug);
      await sb.executeCommand!(`cd "${repo.dir}" && touch setup-ran.txt`);
      await repo.gate.markSetupDone();
    }
    if (!env.workspace.setupDone) {
      log.push('workspace');
      await sb.executeCommand!(`cd "${env.root}" && touch workspace-ran.txt`);
      await env.workspace.markSetupDone();
    }
  };

  const hook = (log: string[], workspaceSetupCommand: string | undefined = WORKSPACE) =>
    createEnvironmentSetupHook(runWith(log), 'sess-env', 'acme/api', { repos, workspaceSetupCommand });

  /** What a multi-repo template leaves behind for one repository. */
  const plantRepo = async (root: string, repoDir: string, command: string) => {
    await fs.mkdir(path.join(root, repoDir, '.git'), { recursive: true });
    await fs.mkdir(path.join(root, '.mastra-sandbox/repos'), { recursive: true });
    await fs.writeFile(path.join(root, '.mastra-sandbox/repos', repoDir), setupMarkerContent(command));
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-environment-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('runs every setup on a fresh sandbox, inside each repo dir, and writes the per-repo and workspace markers', async () => {
    const boot = path.join(dir, 'fresh');
    const log: string[] = [];
    const sandbox = new LocalSandbox({ workingDirectory: boot, onStart: hook(log) });
    await sandbox._start();
    expect(log).toEqual(['acme/api', 'acme/docs', 'workspace']);
    await expect(fs.stat(path.join(boot, 'api/setup-ran.txt'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(boot, 'docs/setup-ran.txt'))).resolves.toBeDefined();
    await expect(fs.stat(path.join(boot, 'workspace-ran.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/repos/api'), 'utf8')).resolves.toBe(
      setupMarkerContent(API),
    );
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/repos/docs'), 'utf8')).resolves.toBe(
      setupMarkerContent(DOCS),
    );
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/workspace-setup'), 'utf8')).resolves.toBe(
      setupMarkerContent(WORKSPACE),
    );
    // The primary repo dir is what resolveSessionWorkdir answers, and the
    // root the hook derived is its parent: the same directory the markers sit in.
    await expect(resolveSessionWorkdir('sess-env', sandbox, 'acme/api')).resolves.toBe(path.join(boot, 'api'));
  });

  it('skips a repo whose template marker matches and runs the one whose marker mismatches', async () => {
    const boot = path.join(dir, 'warm');
    await plantRepo(boot, 'api', API);
    await plantRepo(boot, 'docs', 'an older docs command');
    await fs.writeFile(path.join(boot, '.mastra-sandbox/workspace-setup'), setupMarkerContent(WORKSPACE));
    const log: string[] = [];
    await new LocalSandbox({ workingDirectory: boot, onStart: hook(log) })._start();
    expect(log).toEqual(['acme/docs']);
    await expect(fs.stat(path.join(boot, 'api/setup-ran.txt'))).rejects.toThrow();
    await expect(fs.stat(path.join(boot, 'docs/setup-ran.txt'))).resolves.toBeDefined();
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/repos/docs'), 'utf8')).resolves.toBe(
      setupMarkerContent(DOCS),
    );
  });

  it('reports a repo the environment build listed in setup-failed as failed there, on every start', async () => {
    const boot = path.join(dir, 'failed');
    await plantRepo(boot, 'api', API);
    await plantRepo(boot, 'docs', DOCS);
    await fs.writeFile(path.join(boot, '.mastra-sandbox/workspace-setup'), setupMarkerContent(WORKSPACE));
    await fs.writeFile(path.join(boot, '.mastra-sandbox/setup-failed'), 'docs\n');
    const gates: Array<Record<string, { setupDone: boolean; failedInBuild?: boolean }>> = [];
    const capture = () =>
      createEnvironmentSetupHook(
        async (_sb, env) => {
          gates.push(
            Object.fromEntries(
              env.repos.map(repo => [
                repo.slug,
                { setupDone: repo.gate.setupDone, failedInBuild: repo.gate.failedInBuild },
              ]),
            ),
          );
        },
        'sess-env',
        'acme/api',
        { repos, workspaceSetupCommand: WORKSPACE },
      );

    await new LocalSandbox({ workingDirectory: boot, onStart: capture() })._start();
    await new LocalSandbox({ workingDirectory: boot, onStart: capture() })._start();

    const expected = {
      'acme/api': { setupDone: true, failedInBuild: undefined },
      'acme/docs': { setupDone: false, failedInBuild: true },
    };
    expect(gates).toEqual([expected, expected]);
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup-failed'), 'utf8')).resolves.toBe('docs\n');
  });

  it("reads each built repository's commit before the session moves it, also when its setup failed in the build", async () => {
    const boot = path.join(dir, 'commits');
    const commitIn = (repoDir: string) => {
      const cwd = path.join(boot, repoDir);
      execFileSync(
        'sh',
        ['-c', 'rm -rf .git && git init -q && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init'],
        { cwd },
      );
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    };
    await plantRepo(boot, 'api', API);
    await plantRepo(boot, 'docs', DOCS);
    await fs.writeFile(path.join(boot, '.mastra-sandbox/setup-failed'), 'docs\n');
    const api = commitIn('api');
    const docs = commitIn('docs');
    let seen: Record<string, string | undefined> = {};
    const onStart = createEnvironmentSetupHook(
      async (_sb, env) => {
        seen = Object.fromEntries(env.repos.map(repo => [repo.slug, repo.gate.startCommit]));
      },
      'sess-env',
      'acme/api',
      { repos },
    );

    await new LocalSandbox({ workingDirectory: boot, onStart })._start();

    expect(seen).toEqual({ 'acme/api': api, 'acme/docs': docs });
  });

  it("reads git's error for a repo the environment build couldn't clone and leaves its setup alone", async () => {
    const boot = path.join(dir, 'clone-failed');
    await plantRepo(boot, 'api', API);
    // The real build steps for a repository whose origin doesn't exist.
    for (const step of [
      repoHelperInstallCommand(),
      ...Object.values(
        guardedRepoSteps({
          repoDir: 'docs',
          cloneUrl: `file://${path.join(dir, 'missing')}`,
          setupCommands: [DOCS],
          marker: { path: repoSetupMarkerPath('docs'), content: setupMarkerContent(DOCS) },
          continueOnFailure: true,
          retryDelaySeconds: 0,
        }),
      ).flat(),
    ]) {
      execFileSync('sh', ['-c', step], { cwd: boot, stdio: 'pipe' });
    }
    const gates: Record<string, { setupDone: boolean; cloneFailedInBuild?: string }> = {};
    const log: string[] = [];
    const sandbox = new LocalSandbox({
      workingDirectory: boot,
      onStart: createEnvironmentSetupHook(
        async (sb, env) => {
          for (const repo of env.repos) gates[repo.slug] = { ...repo.gate };
          await runWith(log)(sb, { ...env, repos: env.repos.filter(repo => !repo.gate.cloneFailedInBuild) });
        },
        'sess-env',
        'acme/api',
        { repos, workspaceSetupCommand: WORKSPACE },
      ),
    });
    await sandbox._start();

    expect(gates['acme/api']).toMatchObject({ setupDone: true });
    expect(gates['acme/api']!.cloneFailedInBuild).toBeUndefined();
    expect(gates['acme/docs']).toMatchObject({ setupDone: false });
    expect(gates['acme/docs']!.cloneFailedInBuild).toContain('Could not read from remote repository');
    expect(log).toEqual(['workspace']);
  });

  it('runs a repo listed in setup-failed when its marker names a different command, and clears it on success', async () => {
    const boot = path.join(dir, 'failed-then-edited');
    await plantRepo(boot, 'api', API);
    await plantRepo(boot, 'docs', 'an older docs command');
    await fs.writeFile(path.join(boot, '.mastra-sandbox/workspace-setup'), setupMarkerContent(WORKSPACE));
    await fs.writeFile(path.join(boot, '.mastra-sandbox/setup-failed'), 'docs\n');
    const log: string[] = [];
    await new LocalSandbox({ workingDirectory: boot, onStart: hook(log) })._start();
    expect(log).toEqual(['acme/docs']);
    await expect(fs.readFile(path.join(boot, '.mastra-sandbox/setup-failed'), 'utf8')).resolves.toBe('');
  });

  it('a restarted server skips every environment setup command that already failed this session', async () => {
    const boot = path.join(dir, 'failed-before-restart');
    const ran: string[] = [];
    // The boot records the session's own repository by its bare command, the others by slug.
    const keyOf = (slug: string, command: string) => (slug === 'acme/api' ? command : `${slug}:${command}`);
    const onStart = createEnvironmentSetupHook(
      async (sb, env) => {
        for (const repo of env.repos) {
          await sb.executeCommand!(`mkdir -p "${repo.dir}/.git"`);
          const key = keyOf(repo.slug, repo.setupCommand!);
          if (repo.gate.setupDone || hasFailedSetupCommand('sess-env', key)) continue;
          ran.push(repo.slug);
          recordFailedSetupCommand('sess-env', key);
          await repo.gate.markSetupFailed();
        }
        const workspaceKey = `workspace:${WORKSPACE}`;
        if (env.workspace.setupDone || hasFailedSetupCommand('sess-env', workspaceKey)) return;
        ran.push('workspace');
        recordFailedSetupCommand('sess-env', workspaceKey);
        await env.workspace.markSetupFailed();
      },
      'sess-env',
      'acme/api',
      { repos, workspaceSetupCommand: WORKSPACE },
    );

    await new LocalSandbox({ workingDirectory: boot, onStart })._start();
    __clearSessionSandboxesForTests();
    await new LocalSandbox({ workingDirectory: boot, onStart })._start();

    expect(ran).toEqual(['acme/api', 'acme/docs', 'workspace']);
  });

  it('forgets the failed setup commands of an environment once they succeed', async () => {
    const boot = path.join(dir, 'failed-then-passed');
    const markers = path.join(boot, '.mastra-sandbox/session-failed');
    const failed = [`acme/docs:${DOCS}`, `workspace:${WORKSPACE}`].map(key =>
      path.join(markers, createHash('sha256').update(key).digest('hex')),
    );
    await fs.mkdir(markers, { recursive: true });
    for (const file of failed) await fs.writeFile(file, '');
    const log: string[] = [];

    // `runWith` sets up whatever the gate leaves, as when an earlier probe could not read the markers.
    await new LocalSandbox({ workingDirectory: boot, onStart: hook(log) })._start();

    expect(log).toEqual(['acme/api', 'acme/docs', 'workspace']);
    for (const file of failed) await expect(fs.stat(file)).rejects.toThrow();
  });

  it('a missing checkout reads as not done even when the marker matches', async () => {
    const boot = path.join(dir, 'wiped');
    await plantRepo(boot, 'api', API);
    await plantRepo(boot, 'docs', DOCS);
    await fs.rm(path.join(boot, 'docs'), { recursive: true });
    await fs.writeFile(path.join(boot, '.mastra-sandbox/workspace-setup'), setupMarkerContent(WORKSPACE));
    const log: string[] = [];
    await new LocalSandbox({ workingDirectory: boot, onStart: hook(log) })._start();
    expect(log).toEqual(['acme/docs']);
  });

  it('a repo without a setup command and an absent workspace command have nothing to gate', async () => {
    const boot = path.join(dir, 'bare');
    const log: string[] = [];
    const onStart = createEnvironmentSetupHook(runWith(log), 'sess-env', 'acme/api', {
      repos: [{ slug: 'acme/api' }, { slug: 'acme/docs', setupCommand: DOCS }],
    });
    await new LocalSandbox({ workingDirectory: boot, onStart })._start();
    expect(log).toEqual(['acme/docs']);
    await expect(fs.stat(path.join(boot, '.mastra-sandbox/repos/api'))).rejects.toThrow();
    await expect(fs.stat(path.join(boot, '.mastra-sandbox/workspace-setup'))).rejects.toThrow();
  });
});

describe('sandbox commands a start costs', () => {
  /** A remote sandbox that answers every probe as `done` or not and counts what it runs. */
  const countingSandbox = (done: boolean) => {
    const commands: string[] = [];
    const sandbox = {
      id: 'sb',
      provider: 'e2b',
      workingDirectory: '/home/user',
      executeCommand: vi.fn(async (command: string) => {
        commands.push(command);
        return { exitCode: done || !command.includes('test -') ? 0 : 1, stdout: '', stderr: '' };
      }),
    } as unknown as WorkspaceSandbox;
    return { sandbox, commands };
  };
  /** Runs setup whenever the gates say so, and every setup command passes. */
  const runSetup = async (_sb: WorkspaceSandbox, _workdir: string, gate: SessionSetupGate) => {
    if (!gate.setupDone) await gate.markSetupDone();
  };
  const runEnvironmentSetup = async (_sb: WorkspaceSandbox, env: SessionEnvironmentGate) => {
    for (const repo of env.repos) if (!repo.gate.setupDone) await repo.gate.markSetupDone();
    if (!env.workspace.setupDone) await env.workspace.markSetupDone();
  };

  it.each([
    [true, 1],
    [false, 2],
  ])('a single-repository start with setup done %s runs %i commands', async (done, expected) => {
    const { sandbox, commands } = countingSandbox(done);
    await createSessionSetupHook(runSetup, 'sess-count', 'acme/repo', 'pnpm install')({ sandbox });
    expect(commands).toHaveLength(expected);
  });

  it.each([
    [true, 4],
    [false, 7],
  ])('an environment start with setup done %s runs %i commands', async (done, expected) => {
    const { sandbox, commands } = countingSandbox(done);
    const hook = createEnvironmentSetupHook(runEnvironmentSetup, 'sess-count', 'acme/api', {
      repos: [
        { slug: 'acme/api', setupCommand: 'pnpm install' },
        { slug: 'acme/docs', setupCommand: 'npm ci' },
      ],
      workspaceSetupCommand: 'touch .workspace-ready',
    });
    await hook({ sandbox, outcome: 'connected' });
    expect(commands).toHaveLength(expected);
  });
});

describe('failure marker probes that fail', () => {
  const SETUP = 'pnpm install';
  // Output that names the command's marker in both probe formats: a failed
  // probe must not be read, however much of a listing it printed.
  const digest = createHash('sha256').update(SETUP).digest('hex');
  const listing = `${digest}\n/${digest}\n`;
  const probes = [
    ['exits non-zero', async () => ({ exitCode: 2, stdout: listing, stderr: 'ls: I/O error' })],
    [
      'throws',
      async () => {
        throw new Error('sandbox connection lost');
      },
    ],
  ] as const;

  /** A remote sandbox with no setup marker whose failure marker probe answers with `probe`. */
  const sandboxWith = (probe: () => Promise<unknown>) =>
    ({
      id: 'sb',
      provider: 'e2b',
      workingDirectory: '/home/user',
      executeCommand: vi.fn(async (command: string) =>
        command.includes('session-failed') ? probe() : { exitCode: 1, stdout: '', stderr: '' },
      ),
    }) as unknown as WorkspaceSandbox;

  it('skips no setup command of a session when the probe exits non-zero', async () => {
    let skipped: boolean | undefined;
    const hook = createSessionSetupHook(
      async () => {
        skipped = hasFailedSetupCommand('sess-probe', SETUP);
      },
      'sess-probe',
      'acme/repo',
      SETUP,
    );

    await hook({ sandbox: sandboxWith(probes[0][1]), outcome: 'connected' });

    expect(skipped).toBe(false);
  });

  it('fails the start of a session when the probe throws, without recording a failure', async () => {
    // The failure markers ride on the setup marker probe, whose errors have always failed the start.
    const run = vi.fn();
    const hook = createSessionSetupHook(run, 'sess-probe', 'acme/repo', SETUP);

    await expect(hook({ sandbox: sandboxWith(probes[1][1]), outcome: 'connected' })).rejects.toThrow(
      'sandbox connection lost',
    );

    expect(run).not.toHaveBeenCalled();
    expect(hasFailedSetupCommand('sess-probe', SETUP)).toBe(false);
  });

  it.each(probes)('skips no setup command of an environment when the probe %s', async (_label, probe) => {
    let skipped: boolean | undefined;
    const hook = createEnvironmentSetupHook(
      async () => {
        skipped = hasFailedSetupCommand('sess-probe', SETUP);
      },
      'sess-probe',
      'acme/repo',
      { repos: [{ slug: 'acme/repo', setupCommand: SETUP }] },
    );

    await hook({ sandbox: sandboxWith(probe), outcome: 'connected' });

    expect(skipped).toBe(false);
  });
});

describe('read-only session sandbox attach', () => {
  const PROXY = 'https://proxy.test/v1/e2b/projects/proj_1/sandbox';
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  /**
   * A real Platform provider over a scripted workspace proxy. `vm` is what the
   * proxy says about every existing sandbox id; every request is recorded so a
   * test can prove no `POST /sandbox` (a provision) was ever sent. `host` adds
   * options the host configured on its Factory sandbox, such as an `onStart`.
   */
  function platform(vm: { gone: boolean }, host: Partial<PlatformFactorySandboxOptions> = {}) {
    const requests: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? 'GET'} ${url.slice(PROXY.length) || '/'}`);
      const [, id, lease] = url.slice(PROXY.length).match(/^\/([^/]+)(\/exec-lease)?$/) ?? [];
      if (id && vm.gone) {
        return json({ error: { message: 'Sandbox has been destroyed', type: 'sandbox_destroyed' } }, 410);
      }
      if (id && !lease) return json({ id, createdAt: '2026-12-01T00:00:00.000Z', destroyedAt: null });
      if (id && lease) {
        return json({
          provider: 'e2b',
          sandboxId: id,
          providerResourceId: 'e2b_sbx_1',
          jwt: 'jwt',
          wsEndpoint: 'https://49983-e2b-sbx-1.e2b.app',
          subprotocol: 'e2b-access-token',
          // No expiry: every command mints a lease, so a VM destroyed later is seen on the next command.
          expiresAt: null,
        });
      }
      return json({ error: { message: 'unexpected', type: 'unexpected' } }, 500);
    });
    const e2bCommandsFactory = commandsFromRuns(async (_lease, options) => ({
      exitCode: 0,
      stdout: options.command === 'pwd' ? '/home/user\n' : '',
      stderr: '',
    }));
    const sandbox = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      environmentId: 'env_1',
      fetch: fetch as never,
      e2bCommandsFactory,
      ...host,
    });
    return { sandbox, requests };
  }

  function session(overrides: Partial<SourceControlSession> = {}): SourceControlSession {
    return {
      id: 'row-1',
      sessionId: 'session-1',
      projectRepositoryId: 'link-api',
      factoryProjectId: 'factory-1',
      orgId: 'org-1',
      userId: 'user-1',
      visibility: 'org',
      branch: 'feature',
      title: null,
      baseBranch: 'develop',
      sandboxId: 'sbx-1',
      sandboxWorkdir: '/stale/workdir',
      materializedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    } as SourceControlSession;
  }

  /** Storage for a factory whose environment holds `acme/api` (the session's) and `acme/docs`. */
  function storage(sandbox: SessionSandboxAttachDeps['sandbox']): SessionSandboxAttachDeps {
    const links = [
      { id: 'link-api', repositoryId: 'repo-api', inEnvironment: true, position: 0, branch: null },
      { id: 'link-docs', repositoryId: 'repo-docs', inEnvironment: true, position: 1, branch: null },
    ].map(link => ({ ...link, createdAt: new Date(0), setupCommand: null, teardownCommand: null }));
    const repositories = [
      { id: 'repo-api', slug: 'acme/api', defaultBranch: 'main' },
      { id: 'repo-docs', slug: 'acme/docs', defaultBranch: 'trunk' },
    ];
    return {
      sandbox,
      sourceControl: async () =>
        ({
          projectRepositories: {
            get: async ({ id }: { id: string }) => links.find(link => link.id === id) ?? null,
            listByProject: async () => links,
          },
          repositories: { get: async ({ id }: { id: string }) => repositories.find(repo => repo.id === id) ?? null },
        }) as never,
      projects: {
        get: async () => ({ id: 'factory-1', orgId: 'org-1', name: 'Factory', sandboxSettings: {} }) as never,
      },
    };
  }

  beforeEach(() => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads a running VM from a cold process with one attach for concurrent readers, and never provisions', async () => {
    const { sandbox, requests } = platform({ gone: false });
    const stop = vi.spyOn(PlatformSandbox.prototype, 'stop');

    const [first, second] = await Promise.all([
      attachSessionSandbox(session(), storage(sandbox)),
      attachSessionSandbox(session(), storage(sandbox)),
    ]);

    expect(first).toEqual(second);
    if (!('attachment' in first)) throw new Error(`expected an attachment, got ${first.reason}`);
    // The checkout is probed in the VM; the stored workdir is not trusted.
    expect(first.attachment.layout).toEqual({
      root: '/home/user',
      repos: [
        { slug: 'acme/api', dir: '/home/user/api', prefix: 'api/' },
        { slug: 'acme/docs', dir: '/home/user/docs', prefix: 'docs/' },
      ],
    });
    // The session's own repository against its base branch, the others against their environment branch.
    expect(Object.fromEntries(first.attachment.baseBranches)).toEqual({ 'acme/api': 'develop', 'acme/docs': 'trunk' });
    expect(requests.filter(request => request === 'GET /sbx-1')).toHaveLength(1);
    expect(requests.some(request => request.startsWith('POST /') && !request.includes('/sbx-1/'))).toBe(false);
    // The session itself never opened here.
    expect(peekSessionSandbox('row-1')).toBeUndefined();

    // Eviction and the real workspace opening each drop it, so the next read attaches again, and the VM is never stopped.
    evictSessionSandbox('row-1');
    await attachSessionSandbox(session(), storage(sandbox));
    getSessionSandbox('row-1', 'acme/api', () => ({ id: 'real', provider: 'platform' }) as never);
    await attachSessionSandbox(session(), storage(sandbox));
    expect(requests.filter(request => request === 'GET /sbx-1')).toHaveLength(3);
    expect(stop).not.toHaveBeenCalled();
  });

  it("answers 'gone' for a destroyed VM without provisioning, also when it vanishes after the attach", async () => {
    const vm = { gone: false };
    const { sandbox, requests } = platform(vm);
    const attached = await attachSessionSandbox(session(), storage(sandbox));
    if (!('attachment' in attached)) throw new Error(`expected an attachment, got ${attached.reason}`);

    vm.gone = true;
    // The 410 on the next read drops the attachment, so the following read re-checks the id.
    await expect(attached.attachment.sandbox.executeCommand!('git', ['status'])).rejects.toBeInstanceOf(
      SessionSandboxGoneError,
    );
    await expect(attachSessionSandbox(session(), storage(sandbox))).resolves.toEqual({ reason: 'gone' });
    await expect(attachSessionSandbox(session(), storage(sandbox))).resolves.toEqual({ reason: 'gone' });

    expect(requests.filter(request => request === 'GET /sbx-1')).toHaveLength(3);
    expect(requests.some(request => request.startsWith('POST /') && !request.includes('/sbx-1/'))).toBe(false);
  });

  it('refuses without a stored VM id or on a provider that would provision', async () => {
    const { sandbox, requests } = platform({ gone: false });
    await expect(attachSessionSandbox(session({ sandboxId: null }), storage(sandbox))).resolves.toEqual({
      reason: 'not-started',
    });

    for (const provider of ['docker', 'local', 'custom']) {
      const create = vi.fn();
      const other = { provider, create } as unknown as SessionSandboxAttachDeps['sandbox'];
      await expect(attachSessionSandbox(session(), storage(other)), provider).resolves.toEqual({
        reason: 'unsupported',
      });
      expect(create, provider).not.toHaveBeenCalled();
    }
    expect(requests).toEqual([]);
  });

  it('drops an attachment left idle for ten minutes, so the next read attaches again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { sandbox, requests } = platform({ gone: false });
      const attaches = () => requests.filter(request => request === 'GET /sbx-1').length;

      await attachSessionSandbox(session(), storage(sandbox));
      // Each read restarts the idle period.
      vi.advanceTimersByTime(9 * 60_000);
      await attachSessionSandbox(session(), storage(sandbox));
      vi.advanceTimersByTime(9 * 60_000);
      await attachSessionSandbox(session(), storage(sandbox));
      expect(attaches()).toBe(1);

      vi.advanceTimersByTime(10 * 60_000);
      await attachSessionSandbox(session(), storage(sandbox));
      expect(attaches()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('attaches again when the session row points at another VM', async () => {
    const { sandbox, requests } = platform({ gone: false });

    const first = await attachSessionSandbox(session({ sandboxId: 'sbx-1' }), storage(sandbox));
    const second = await attachSessionSandbox(session({ sandboxId: 'sbx-2' }), storage(sandbox));

    if (!('attachment' in first) || !('attachment' in second)) throw new Error('expected two attachments');
    expect(second.attachment.sandbox).not.toBe(first.attachment.sandbox);
    expect(requests.filter(request => request === 'GET /sbx-1' || request === 'GET /sbx-2')).toEqual([
      'GET /sbx-1',
      'GET /sbx-2',
    ]);
  });

  // The host's `onStart` is its setup for a workspace open. Both Factory
  // providers copy it into every instance they create, and core runs it on a
  // reconnect, so a read from a process that doesn't own the VM ran it.
  it("never runs the host's onStart hook when it attaches", async () => {
    const onStart = vi.fn(async () => {});
    const { sandbox } = platform({ gone: false }, { onStart });

    const attached = await attachSessionSandbox(session(), storage(sandbox));
    if (!('attachment' in attached)) throw new Error(`expected an attachment, got ${attached.reason}`);
    // Nor does a command read through the attachment.
    await attached.attachment.sandbox.executeCommand!('git', ['status']);

    expect(onStart).not.toHaveBeenCalled();
  });

  it('reads a VM whose host onStart hook would throw', async () => {
    const onStart = vi.fn(async () => {
      throw new Error('host setup failed');
    });
    const { sandbox } = platform({ gone: false }, { onStart });

    await expect(attachSessionSandbox(session(), storage(sandbox))).resolves.toHaveProperty('attachment');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('never serves an instance whose start provisioned a VM, and attaches again on the next read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A provider that ignored 'required': its start reports a new VM.
    const create = vi.fn(() => ({
      id: 'sbx-new',
      setOnStart: vi.fn(),
      _start: vi.fn(async () => ({ outcome: 'created' })),
      executeCommand: vi.fn(async () => ({ exitCode: 0, stdout: '/home/user\n', stderr: '' })),
    }));
    const provisioning = { provider: 'platform', create } as unknown as SessionSandboxAttachDeps['sandbox'];

    await expect(attachSessionSandbox(session(), storage(provisioning))).resolves.toEqual({ reason: 'attach-failed' });
    await expect(attachSessionSandbox(session(), storage(provisioning))).resolves.toEqual({ reason: 'attach-failed' });

    expect(create).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      '[Mastra Factory] Read-only session sandbox attach failed',
      expect.objectContaining({ sessionId: 'session-1', error: expect.stringContaining('created a VM') }),
    );
  });

  it('logs an attach that fails for any reason but a lost VM, and answers attach-failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sandbox } = platform({ gone: false });

    const result = await attachSessionSandbox(session(), {
      ...storage(sandbox),
      sourceControl: async () => {
        throw new Error('storage is down');
      },
    });

    expect(result).toEqual({ reason: 'attach-failed' });
    expect(warn).toHaveBeenCalledWith('[Mastra Factory] Read-only session sandbox attach failed', {
      sessionId: 'session-1',
      error: 'storage is down',
    });

    // A lost VM is an expected outcome, not a failure to log.
    warn.mockClear();
    const gone = platform({ gone: true });
    await expect(attachSessionSandbox(session(), storage(gone.sandbox))).resolves.toEqual({ reason: 'gone' });
    expect(warn).not.toHaveBeenCalled();
  });
});
