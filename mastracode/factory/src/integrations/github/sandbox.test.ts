import type { ExecuteCommandOptions, WorkspaceSandbox } from '@mastra/core/workspace';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbUpdates: Array<Record<string, unknown>> = [];

import { requireExec } from '../../sandbox/materialization.js';
import type { ExecutableSandbox, SandboxCommandResult } from '../../sandbox/materialization.js';
import { __clearSessionSandboxesForTests } from '../../sandbox/session-sandbox.js';
import type {
  ProjectRepositorySandbox,
  SourceControlStorageHandle,
} from '../../storage/domains/source-control/base.js';
import {
  hasLocalBranch,
  checkoutSessionBranch,
  configureGitIdentity,
  createPullRequest,
  isValidGitRef,
  materializeRepo as materializeRepoWithStorage,
  MaterializeError,
  pushBranch,
  pushExistingRepositoryHead,
  pushRepositoryBranch,
  refreshMergeRequestCheckout,
  resolveGitIdentity,
  runSetupCommand,
  runTeardownCommand,
  sh,
  shellQuote,
  SetupCommandError,
  githubCredentialHelper,
  syncEnvironmentRepository,
} from './sandbox.js';
import type { RepoMaterializeInfo } from './sandbox.js';

type Responder = (script: string) => SandboxCommandResult;
const OK: SandboxCommandResult = { exitCode: 0, stdout: '', stderr: '' };
interface RecordedExecution {
  command: string;
  args: string[];
  options?: ExecuteCommandOptions;
}

class FakeSandbox implements ExecutableSandbox {
  readonly id = 'logical-id';
  readonly calls: string[] = [];
  readonly executions: RecordedExecution[] = [];
  startCount = 0;
  providerId = 'railway-vm-123';
  private responder: Responder;

  constructor(responder?: Responder) {
    this.responder = responder ?? (() => OK);
  }

  async start(): Promise<{ outcome: 'created' | 'connected' }> {
    this.startCount += 1;
    return { outcome: this.startCount === 1 ? 'created' : 'connected' };
  }

  env: Record<string, string | undefined> = {};
  setEnv(update: (env: Record<string, string | undefined>) => Record<string, string | undefined>): void {
    this.env = { ...update({ ...this.env }) };
  }

  destroyed = false;
  async destroy(): Promise<void> {
    this.destroyed = true;
  }

  async getInfo() {
    return { metadata: { railwaySandboxId: this.providerId } };
  }

  async executeCommand(
    command: string,
    args: string[] = [],
    options?: ExecuteCommandOptions,
  ): Promise<SandboxCommandResult> {
    this.executions.push({ command, args: [...args], ...(options ? { options } : {}) });
    const script = command === 'sh' && args[0] === '-c' ? args[1]! : [command, ...args].join(' ');
    this.calls.push(script);
    if (script === 'pwd') return { exitCode: 0, stdout: '/home/user\n', stderr: '' };
    return this.responder(script);
  }
}

function makeRow(overrides: Partial<ProjectRepositorySandbox> = {}): ProjectRepositorySandbox {
  return {
    id: 'sbrow-1',
    projectRepositoryId: 'project-repository-1',
    userId: 'user-1',
    sandboxId: null,
    sandboxWorkdir: '/workspace/hello',
    materializedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

function makeRepoInfo(overrides: Partial<RepoMaterializeInfo> = {}): RepoMaterializeInfo {
  return { repoFullName: 'octocat/hello', defaultBranch: 'main', ...overrides };
}

const storage = {
  markMaterialized: vi.fn(async (_input: { id: string }) => {
    dbUpdates.push({ materializedAt: new Date() });
  }),
} as unknown as SourceControlStorageHandle['sessions'];

function materializeRepo(
  row: ProjectRepositorySandbox,
  repoInfo: RepoMaterializeInfo,
  sandbox: ExecutableSandbox,
  token: string,
) {
  return materializeRepoWithStorage({ row, repoInfo, sandbox, token, storage });
}

beforeEach(() => {
  dbUpdates.length = 0;
  __clearSessionSandboxesForTests();
});

const GITHUB_CONFIG_KEYS = [
  'http.https://github.com.extraHeader',
  'http.https://github.com/.extraHeader',
  'http.https://github.com..extraHeader',
  'http.https://github.com./.extraHeader',
  'http.https://api.github.com./.extraHeader',
  'http.https://*.github.com..extraHeader',
  'credential.https://github.com..helper',
  'http.https://user@github.com:443/octocat.extraHeader',
  'http.github.com.extraHeader',
  'http.https://*.github.com.extraHeader',
  'http.https://gist.github.*.extraHeader',
  'http.https://uploads.github.*.extraHeader',
  'http.https://*.*.extraHeader',
  'http.https://api.github.com/.extraheader',
  'http.extraHeader',
  'HTTP.EXTRAHEADER',
  'http.cookieFile',
  'credential.helper',
  'credential.https://github.com.helper',
  'credential.https://github.com/.username',
];
const OTHER_HOST_CONFIG_KEYS = [
  'http.https://gitlab.com.extraHeader',
  'http.https://github.com.evil.example/.extraHeader',
  'http.https://*.gitlab.com.extraHeader',
  'http.https://gist.github.*.example.extraHeader',
  'credential.https://gitlab.com.helper',
  'http.sslVerify',
  'url.https://vault.test/git/.insteadOf',
];

describe('materializeRepo', () => {
  it('clones on first open with structured argv and process-scoped credentials', async () => {
    const sandbox = new FakeSandbox();
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-123');

    expect(sandbox.calls[0]).toBe('git --version');
    const clone = sandbox.executions.find(entry => entry.command === 'git' && entry.args[0] === 'clone')!;
    expect(clone.args).toEqual([
      'clone',
      '--depth=1',
      '--single-branch',
      '--branch',
      'main',
      '--',
      'https://github.com/octocat/hello.git',
      '/workspace/hello',
    ]);
    expect(clone.options?.env).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/octocat/hello.git.extraHeader',
      // A template checkout's `origin` has no `.git`; the header covers it too.
      GIT_CONFIG_KEY_1: 'http.https://github.com/octocat/hello.extraHeader',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(clone.options?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
    expect(clone.options?.env?.GIT_CONFIG_VALUE_1).toBe(clone.options?.env?.GIT_CONFIG_VALUE_0);
    expect(sandbox.calls.join('\n')).not.toContain('tok-123');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
    expect(dbUpdates.at(-1)).toHaveProperty('materializedAt');
  });

  it('clones a self-hosted GitLab subgroup without exposing provider credentials', async () => {
    const sandbox = new FakeSandbox();
    await materializeRepo(
      makeRow({ materializedAt: null }),
      makeRepoInfo({
        repoFullName: 'acme/platform/app',
        cloneUrl: 'https://gitlab.example.com/acme/platform/app.git',
        authUsername: 'oauth2',
      }),
      sandbox,
      'glpat-secret@value',
    );

    const clone = sandbox.executions.find(entry => entry.command === 'git' && entry.args[0] === 'clone')!;
    expect(clone.args).toContain('https://gitlab.example.com/acme/platform/app.git');
    expect(clone.args.join('\n')).not.toContain('glpat-secret');
    expect(clone.options?.env).toMatchObject({
      GIT_CONFIG_KEY_0: 'http.https://gitlab.example.com/acme/platform/app.git.extraHeader',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(sandbox.calls.join('\n')).not.toContain('glpat-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('leaves an existing checkout of this repo untouched on re-open, whatever it is on', async () => {
    // A repo template image sits detached at its pinned sha; a resumed session
    // sits on its branch. Neither gets a fetch or a pull here: the branch
    // checkout that follows fetches what it needs, and syncing is the
    // session's business.
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 0, stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: new Date() }), makeRepoInfo(), sandbox, 'tok-xyz');

    const gitCalls = sandbox.calls.filter(c => c.includes('git ') && !c.includes('git --version'));
    expect(gitCalls).toEqual([expect.stringContaining('remote get-url origin')]);
    expect(sandbox.calls.join('\n')).not.toContain('tok-xyz');
    expect(dbUpdates.at(-1)).toHaveProperty('materializedAt');
  });

  it('preserves an existing GitHub checkout when only repository path casing differs', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('remote get-url origin')
        ? { exitCode: 0, stdout: 'https://github.com/Acme/App.git\n', stderr: '' }
        : OK,
    );
    await materializeRepo(
      makeRow({ materializedAt: new Date() }),
      makeRepoInfo({ repoFullName: 'acme/app' }),
      sandbox,
      'tok',
    );
    expect(sandbox.calls.some(call => call.includes('git clone'))).toBe(false);
  });

  it('matches self-hosted HTTPS remotes with ports without accepting a different repository', async () => {
    const cloneUrl = 'https://gitlab.example.com:8443/acme/platform/app.git';
    const sameRepo = new FakeSandbox(script =>
      script.includes('remote get-url origin') ? { exitCode: 0, stdout: cloneUrl + '\n', stderr: '' } : OK,
    );
    await materializeRepo(
      makeRow({ materializedAt: new Date() }),
      makeRepoInfo({ repoFullName: 'acme/platform/app', cloneUrl, authUsername: 'oauth2' }),
      sameRepo,
      'glpat-token',
    );
    expect(sameRepo.calls.some(call => call.includes('git clone'))).toBe(false);

    const wrongRepo = new FakeSandbox(script =>
      script.includes('remote get-url origin')
        ? { exitCode: 0, stdout: 'https://gitlab.example.com:8443/acme/platform/other.git\n', stderr: '' }
        : OK,
    );
    await materializeRepo(
      makeRow({ materializedAt: new Date() }),
      makeRepoInfo({ repoFullName: 'acme/platform/app', cloneUrl, authUsername: 'oauth2' }),
      wrongRepo,
      'glpat-token',
    );
    expect(wrongRepo.calls.some(call => call.includes('git clone'))).toBe(true);
  });

  it('leaves the checkout alone when the DB says first open but the workdir already holds this repo', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 0, stdout: 'https://github.com/octocat/hello.git\n', stderr: '' };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-abc');

    expect(sandbox.calls.some(c => c.includes('git clone'))).toBe(false);
    expect(dbUpdates.at(-1)).toHaveProperty('materializedAt');
  });

  it('scrubs a tokenized remote an earlier start left behind, without cloning', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 0, stdout: 'https://x-access-token:stale@github.com/octocat/hello.git\n', stderr: '' };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-abc');

    expect(sandbox.calls.some(c => c.includes('git clone'))).toBe(false);
    const scrub = sandbox.calls.filter(c => c.includes('remote set-url origin')).at(-1);
    expect(scrub).toContain('https://github.com/octocat/hello.git');
    expect(scrub).not.toContain('stale');
  });

  it('surfaces a failed scrub of a stale tokenized remote instead of leaving the token in place', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 0, stdout: 'https://x-access-token:stale@github.com/octocat/hello.git\n', stderr: '' };
      }
      if (script.includes('remote set-url origin')) {
        return { exitCode: 1, stdout: '', stderr: 'error: could not write config' };
      }
      return OK;
    });
    const err = await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(String(err.message)).toContain('scrub');
  });

  it.each([
    'https://evilgithub.com/octocat/hello.git',
    'https://github.com.evil.example/octocat/hello.git',
    'https://github.com/other/hello.git',
    'https://github.com/octocat/hello-fork.git',
    'https://github.com:8443/octocat/hello.git',
    'https://github.com/octocat/hello.git?x=1',
    'https://github.com//octocat/hello.git',
    'http://github.com/octocat/hello.git',
  ])('re-clones over a checkout whose origin is %s', async origin => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) return { exitCode: 0, stdout: `${origin}\n`, stderr: '' };
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok');

    expect(sandbox.calls.some(c => c.includes('git clone'))).toBe(true);
  });

  it('re-clones when the DB says materialized but the sandbox disk was wiped', async () => {
    // A platform/remote sandbox can expire and come back with an empty disk
    // while the binding row still says `materializedAt`. Trusting the row made
    // every `git -C <workdir>` fail with "cannot change to ...: No such file
    // or directory" and the workspace never recovered. Disk is the truth: no
    // checkout on disk means clone, regardless of the row.
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return {
          exitCode: 128,
          stdout: '',
          stderr: "fatal: cannot change to '/workspace/hello': No such file or directory",
        };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: new Date() }), makeRepoInfo(), sandbox, 'tok-abc');

    expect(sandbox.calls.some(c => c.includes('git clone'))).toBe(true);
    expect(sandbox.calls.some(c => c.includes('pull --ff-only'))).toBe(false);
    expect(dbUpdates.at(-1)).toHaveProperty('materializedAt');
  });

  it('clears a non-empty workdir before cloning so a partial tree cannot wedge the workspace', async () => {
    // A checkpoint seed or a clone killed partway (crashed/OOM-killed server)
    // leaves a populated workdir with no usable checkout. `git clone` refuses
    // a non-empty destination with a non-retryable fatal, so every later
    // workspace operation failed with "destination path ... already exists and
    // is not an empty directory" until the sandbox was wiped by hand.
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-abc');

    const rm = sandbox.calls.findIndex(c => c.includes('rm -rf') && c.includes('/workspace/hello'));
    const clone = sandbox.calls.findIndex(c => c.includes('git clone'));
    expect(rm).toBeGreaterThanOrEqual(0);
    expect(clone).toBeGreaterThan(rm);
    expect(dbUpdates.at(-1)).toHaveProperty('materializedAt');
  });

  it('still clones when the workdir holds a checkout of a different repo', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('remote get-url origin')) {
        return { exitCode: 0, stdout: 'https://github.com/someone/else.git\n', stderr: '' };
      }
      return OK;
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-abc');

    expect(sandbox.calls.some(c => c.includes('git clone'))).toBe(true);
    expect(sandbox.calls.some(c => c.includes('pull --ff-only'))).toBe(false);
  });

  it('throws git-missing with the exit code and output when git is absent', async () => {
    const sandbox = new FakeSandbox(script =>
      script === 'git --version' ? { exitCode: 127, stdout: '', stderr: 'sh: git: not found' } : OK,
    );
    await expect(materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok')).rejects.toMatchObject({
      code: 'git-missing',
      message: expect.stringContaining('exited 127: sh: git: not found'),
    });
  });

  it('reports a timed-out git preflight as an unresponsive sandbox, not a missing git', async () => {
    // Providers map a command timeout to exit 124. During the Oct 29 incident
    // every "git is not installed" failure followed timeouts on a stalled VM.
    const sandbox = new FakeSandbox(script =>
      script === 'git --version' ? { exitCode: 124, stdout: '', stderr: '' } : OK,
    );
    await expect(materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok')).rejects.toMatchObject({
      code: 'sandbox-unresponsive',
      message: expect.stringContaining('stopped responding'),
    });
  });

  it('surfaces an egress-blocked error when github.com is unreachable', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script === 'git --version') return OK;
      if (script.includes('git clone')) {
        return { exitCode: 128, stdout: '', stderr: 'fatal: unable to access: Could not resolve host: github.com' };
      }
      return OK;
    });
    const err = await materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('egress-blocked');
  });

  it('keeps credentials out of argv and persistent config when clone fails', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('git clone')
        ? { exitCode: 128, stdout: '', stderr: 'warning: Clone succeeded, but checkout failed.' }
        : OK,
    );
    const err = await materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok-secret').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('clone-failed');
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
    const clone = sandbox.executions.find(entry => entry.command === 'git' && entry.args[0] === 'clone')!;
    expect(clone.options?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
  });

  it('refuses to run git when the default branch is not git-ref-safe', async () => {
    const sandbox = new FakeSandbox();
    const err = await materializeRepo(
      makeRow(),
      makeRepoInfo({ defaultBranch: "main'; rm -rf /; '" }),
      sandbox,
      'tok',
    ).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    // No git command should have been executed for an invalid branch.
    expect(sandbox.calls).toHaveLength(0);
  });

  it('refuses a default branch git could read as an option', async () => {
    const sandbox = new FakeSandbox();
    const err = await materializeRepo(makeRow(), makeRepoInfo({ defaultBranch: '-main' }), sandbox, 'tok').catch(
      e => e,
    );
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });

  it('refuses a repository path that rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await materializeRepo(
      makeRow(),
      makeRepoInfo({ repoFullName: 'octocat/../secret' }),
      sandbox,
      'tok',
    ).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });

  it('refuses a clone URL whose path rewrites to a different repository', async () => {
    for (const cloneUrl of [
      'https://github.com/octocat/../secret.git',
      'https://github.com/octocat/%2e%2e/secret.git',
      'https://github.com/octocat\\..\\secret.git',
      'https://github.com\\octocat\\..\\secret.git',
    ]) {
      const sandbox = new FakeSandbox();
      const err = await materializeRepo(makeRow(), makeRepoInfo({ cloneUrl }), sandbox, 'tok').catch(e => e);
      expect(err).toBeInstanceOf(MaterializeError);
      expect(sandbox.calls).toHaveLength(0);
    }
  });

  it('refuses to run git when the repo full name is not owner/name shaped', async () => {
    const sandbox = new FakeSandbox();
    const err = await materializeRepo(makeRow(), makeRepoInfo({ repoFullName: 'evil; whoami' }), sandbox, 'tok').catch(
      e => e,
    );
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });
});

describe('credential-vault sandboxes', () => {
  const vaultSandbox = (vault: boolean | undefined, handler?: ConstructorParameters<typeof FakeSandbox>[0]) =>
    Object.assign(new FakeSandbox(handler), { vault });

  it('clones GitHub with no credentials in the command env', async () => {
    const sandbox = vaultSandbox(true);
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-123');

    const clone = sandbox.executions.find(entry => entry.command === 'git' && entry.args[0] === 'clone')!;
    expect(clone.options?.env).toEqual({ GIT_TERMINAL_PROMPT: '0' });
    expect(JSON.stringify(sandbox.executions)).not.toContain(Buffer.from('x-access-token:tok-123').toString('base64'));
  });

  it('unsets the gh credential helper instead of installing it', async () => {
    const sandbox = vaultSandbox(true, script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', {
      branch: 'factory/pr-1',
      baseBranch: 'main',
      token: 'tok-123',
      repoFullName: 'octocat/hello',
    });

    expect(sandbox.calls.join('\n')).not.toContain('config credential.helper !');
    expect(sandbox.calls.some(call => call.includes('--unset-all credential.helper'))).toBe(true);
  });

  it('pushes GitHub with no credentials in the command env', async () => {
    const sandbox = vaultSandbox(true);
    await pushBranch(sandbox, '/workspace/repo', 'feature-a', 'tok-123', 'octocat/hello');

    const push = sandbox.executions.find(entry => entry.command === 'git' && entry.args.includes('push'))!;
    expect(push.options?.env).toEqual({ GIT_TERMINAL_PROMPT: '0' });
  });

  it('opens a PR without a GH_TOKEN so the placeholder and vault authenticate gh', async () => {
    const sandbox = vaultSandbox(true, script =>
      script.startsWith('gh pr create')
        ? { exitCode: 0, stdout: 'https://github.com/octocat/hello/pull/7\n', stderr: '' }
        : OK,
    );
    await createPullRequest(sandbox, '/workspace/repo', {
      token: 'tok-123',
      base: 'main',
      head: 'feat/x',
      title: 't',
      body: 'b',
    });

    const gh = sandbox.executions.find(entry => entry.command === 'gh' && entry.args[0] === 'pr')!;
    expect(gh.options?.env?.GH_TOKEN).toBeUndefined();
  });

  it('drops GitHub credentials from a retry that lands on a vault VM', async () => {
    let clones = 0;
    const sandbox: FakeSandbox & { vault?: boolean } = vaultSandbox(false, script => {
      if (!script.startsWith('git clone')) return OK;
      clones++;
      if (clones > 1) return OK;
      sandbox.vault = true;
      return { exitCode: 128, stdout: '', stderr: 'fatal: early EOF' };
    });
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-123');

    const attempts = sandbox.executions.filter(entry => entry.command === 'git' && entry.args[0] === 'clone');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.options?.env?.GIT_CONFIG_COUNT).toBe('2');
    expect(attempts[1]!.options?.env).toEqual({ GIT_TERMINAL_PROMPT: '0' });
  });

  it.each([
    ...GITHUB_CONFIG_KEYS.map(key => [key, false] as const),
    ...OTHER_HOST_CONFIG_KEYS.map(key => [key, true] as const),
  ])('sends %s to a vault sandbox: %s', async (key, kept) => {
    const sandbox = vaultSandbox(true);
    await sh(sandbox, 'true', {
      env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'value', A: '1' },
    });

    expect(sandbox.executions[0]!.options?.env).toEqual(
      kept ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'value', A: '1' } : { A: '1' },
    );
  });

  it.each(GITHUB_CONFIG_KEYS)('keeps %s for a non-vault sandbox', async key => {
    const sandbox = vaultSandbox(false);
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'value' };
    await sh(sandbox, 'true', { env });

    expect(sandbox.executions[0]!.options?.env).toEqual(env);
  });

  it('drops GITHUB_TOKEN and only the github.com config pairs for a vault sandbox', async () => {
    const sandbox = vaultSandbox(true);
    await sh(sandbox, 'true', {
      env: {
        GITHUB_TOKEN: 'ghs_real',
        GH_ENTERPRISE_TOKEN: 'ghs_ent',
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.https://github.com/octocat/hello.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic secret',
        GIT_CONFIG_KEY_1: 'http.https://gitlab.com/group/proj.extraHeader',
        GIT_CONFIG_VALUE_1: 'Authorization: Basic gitlab',
        GIT_CONFIG_KEY_2: 'HTTP.https://github.com/octocat/hello.git.extraHeader',
        GIT_CONFIG_VALUE_2: 'Authorization: Basic secret',
      },
    });

    expect(sandbox.executions[0]!.options?.env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://gitlab.com/group/proj.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic gitlab',
    });
  });

  it.each([
    [true, 'with no credentials'],
    [false, 'with the repository credential'],
  ] as const)('pushes an existing pull request head from a vault=%s VM %s', async (vault, _description) => {
    const head = 'a'.repeat(40);
    const sandbox = vaultSandbox(vault, script =>
      script.includes('rev-parse') ? { exitCode: 0, stdout: `${head}\n`, stderr: '' } : OK,
    );
    await pushExistingRepositoryHead(sandbox, '/workspace/repo', {
      branch: 'feat/x',
      expectedHead: head,
      access: {
        cloneUrl: 'https://github.com/octocat/hello.git',
        authorization: { scheme: 'bearer', token: 'tok-123', username: 'x-access-token' },
      },
    });

    const push = sandbox.executions.find(entry => entry.command === 'git' && entry.args.includes('push'))!;
    const sent = JSON.stringify(push.options?.env ?? {});
    expect(sent.includes(Buffer.from('x-access-token:tok-123').toString('base64'))).toBe(!vault);
    expect(JSON.stringify(sandbox.executions)).not.toContain('tok-123');
  });

  it('keeps process-scoped credentials when the platform reports a non-vault sandbox', async () => {
    const sandbox = vaultSandbox(false);
    await materializeRepo(makeRow({ materializedAt: null }), makeRepoInfo(), sandbox, 'tok-123');

    const clone = sandbox.executions.find(entry => entry.command === 'git' && entry.args[0] === 'clone')!;
    expect(clone.options?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
  });
});

describe('checkoutSessionBranch', () => {
  const opts = { branch: 'factory/pr-1', baseBranch: 'main', token: 'tok-secret', repoFullName: 'octocat/hello' };

  it('does not fetch a repository path that rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await checkoutSessionBranch(sandbox, '/workspace/repo', {
      ...opts,
      repoFullName: 'octocat/../secret',
    }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });

  it('removes the legacy environment credential helper for GitLab sessions', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'factory/pr-1\n', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', {
      ...opts,
      token: 'glpat-secret',
      repoFullName: 'acme/platform/app',
      cloneUrl: 'https://gitlab.example.com/acme/platform/app.git',
      authUsername: 'oauth2',
    });

    const helper = sandbox.calls.find(call => call.includes('credential.https://gitlab.example.com'));
    expect(helper).toContain('config --unset-all');
    expect(helper).toContain('credential.https://gitlab.example.com/acme/platform/app.git.helper');
    expect(helper).not.toContain('MASTRA_SOURCE_CONTROL_USERNAME');
    expect(helper).not.toContain('MASTRA_SOURCE_CONTROL_TOKEN');
    expect(sandbox.calls.join('\\n')).not.toContain('glpat-secret');
  });

  it('keeps the current branch when uncommitted work blocks the switch', async () => {
    // The session's agent switched branches itself (e.g. `gh pr checkout`)
    // and left uncommitted edits; git refuses to switch back over them.
    // That work must win — no error, no stash/reset to force the switch.
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) {
        return { exitCode: 0, stdout: 'pr-1\n', stderr: '' };
      }
      if (script.includes('show-ref')) return OK;
      if (script.includes('checkout')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            'error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/app.ts\nPlease commit your changes or stash them before you switch branches.\nAborting\n',
        };
      }
      return OK;
    });

    await expect(checkoutSessionBranch(sandbox, '/workspace/repo', opts)).resolves.toBeUndefined();

    const joined = sandbox.calls.join('\n');
    expect(joined).not.toMatch(/stash|reset --hard|checkout --|clean -/);
  });

  it('keeps the current branch when local work blocks creating the session branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) {
        return { exitCode: 0, stdout: 'pr-1\n', stderr: '' };
      }
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('checkout -b')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            'error: The following untracked working tree files would be overwritten by checkout:\n\tnotes.md\nPlease move or remove them before you switch branches.\nAborting\n',
        };
      }
      return OK;
    });

    await expect(checkoutSessionBranch(sandbox, '/workspace/repo', opts)).resolves.toBeUndefined();

    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('still surfaces real checkout failures', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) {
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      }
      if (script.includes('show-ref')) return OK;
      if (script.includes('checkout')) {
        return { exitCode: 1, stdout: '', stderr: 'fatal: index file corrupt' };
      }
      return OK;
    });

    const err = await checkoutSessionBranch(sandbox, '/workspace/repo', opts).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('clone-failed');
  });

  it('adopts a branch created concurrently between the show-ref probe and checkout -b', async () => {
    // Two materializations of the same session raced: the other one created
    // the branch after this one's probe missed it. Adopt it instead of 500ing.
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('checkout -b')) {
        return { exitCode: 1, stdout: '', stderr: "fatal: a branch named 'factory/pr-1' already exists\n" };
      }
      return OK;
    });

    await expect(checkoutSessionBranch(sandbox, '/workspace/repo', opts)).resolves.toBeUndefined();

    const joined = sandbox.calls.join('\n');
    expect(joined).toContain('checkout factory/pr-1');
    // The healthy branch is adopted as-is — no ref surgery.
    expect(joined).not.toContain('update-ref -d');
  });

  it('replaces a broken loose ref and retries the branch create', async () => {
    // A reused pooled sandbox carries a corrupt loose ref: show-ref cannot
    // resolve it, checkout -b refuses "already exists", and plain checkout
    // fails too. Drop the wedged ref and recreate the branch from FETCH_HEAD.
    let creates = 0;
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('checkout -b') && ++creates === 1) {
        return { exitCode: 1, stdout: '', stderr: "fatal: a branch named 'factory/pr-1' already exists\n" };
      }
      if (script === 'git -C /workspace/repo checkout factory/pr-1') {
        return { exitCode: 1, stdout: '', stderr: "fatal: unable to resolve reference 'refs/heads/factory/pr-1'\n" };
      }
      return OK;
    });

    await expect(checkoutSessionBranch(sandbox, '/workspace/repo', opts)).resolves.toBeUndefined();

    const joined = sandbox.calls.join('\n');
    // `--no-deref` so a broken symref cannot redirect the delete onto another
    // branch, and the loose-ref-file fallback survives an `update-ref` refusal.
    expect(joined).toContain('update-ref --no-deref -d refs/heads/factory/pr-1');
    expect(sandbox.calls).toContain('git -C /workspace/repo checkout -b factory/pr-1 FETCH_HEAD');
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('starts a pull request session on the PR head over a blob-less full history', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('--is-shallow-repository')) return { exitCode: 0, stdout: 'true\n', stderr: '' };
      return OK;
    });

    await expect(
      checkoutSessionBranch(sandbox, '/workspace/repo', { ...opts, branch: 'factory/pr-42', pullRequestNumber: 42 }),
    ).resolves.toBeUndefined();

    expect(sandbox.calls).toContain('git -C /workspace/repo fetch --unshallow --filter=blob:none origin main');
    expect(sandbox.calls).toContain('git -C /workspace/repo fetch --filter=blob:none origin refs/pull/42/head');
    expect(sandbox.calls).toContain('git -C /workspace/repo checkout -b factory/pr-42 FETCH_HEAD');
    expect(sandbox.calls).toContain(
      'git -C /workspace/repo config --replace-all credential.helper !gh auth git-credential',
    );
  });

  it('starts a GitLab merge-request session on the MR head using transient OAuth credentials', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('--is-shallow-repository')) return { exitCode: 0, stdout: 'true\n', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', {
      ...opts,
      branch: 'factory/gitlab-mr-6-2c3b494988ac',
      mergeRequestNumber: 6,
      cloneUrl: 'https://gitlab.example.com/acme/platform/app.git',
      authUsername: 'oauth2',
    });

    expect(sandbox.calls).toContain('git -C /workspace/repo fetch --unshallow origin main');
    expect(sandbox.calls).toContain('git -C /workspace/repo fetch origin refs/merge-requests/6/head');
    expect(sandbox.calls).toContain('git -C /workspace/repo checkout -b factory/gitlab-mr-6-2c3b494988ac FETCH_HEAD');
    const checkout = sandbox.executions.find(execution => execution.args.includes('checkout'));
    expect(checkout?.options?.env).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://gitlab.example.com/acme/platform/app.git.extraHeader',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(sandbox.calls.join('\n')).not.toContain('!gh auth git-credential');
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
  });
  it('keeps the history fetch plain when the clone is not shallow', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('--is-shallow-repository')) return { exitCode: 0, stdout: 'false\n', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', {
      ...opts,
      branch: 'factory/pr-42',
      pullRequestNumber: 42,
    });

    const joined = sandbox.calls.join('\n');
    expect(joined).toContain('fetch --filter=blob:none origin main');
    expect(joined).not.toContain('--unshallow');
  });

  it('installs the credential helper on a session already on its PR branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'factory/pr-42\n', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', {
      ...opts,
      branch: 'factory/pr-42',
      pullRequestNumber: 42,
    });

    expect(sandbox.calls).toContain(
      'git -C /workspace/repo config --replace-all credential.helper !gh auth git-credential',
    );
    expect(sandbox.calls.join('\n')).not.toContain('fetch');
  });

  it('installs the credential helper when the checkout already has several helper values (#30685)', async () => {
    const sandbox = new FakeSandbox(script => {
      // Real git exits 5 when a plain `config <key> <value>` would overwrite multiple values.
      if (script.includes('config credential.helper ')) {
        return { exitCode: 5, stdout: '', stderr: 'error: cannot overwrite multiple values with a single value' };
      }
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      return OK;
    });

    await expect(checkoutSessionBranch(sandbox, '/workspace/repo', opts)).resolves.not.toThrow();
    expect(sandbox.calls).toContain(
      'git -C /workspace/repo config --replace-all credential.helper !gh auth git-credential',
    );
  });

  it('installs the credential helper on a non-PR session', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', opts);

    expect(sandbox.calls).toContain(
      'git -C /workspace/repo config --replace-all credential.helper !gh auth git-credential',
    );
  });

  it('installs the credential helper on a non-PR session already on its branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'factory/pr-1\n', stderr: '' };
      return OK;
    });

    await checkoutSessionBranch(sandbox, '/workspace/repo', opts);

    expect(sandbox.calls).toContain(
      'git -C /workspace/repo config --replace-all credential.helper !gh auth git-credential',
    );
    expect(sandbox.calls.join('\n')).not.toContain('fetch');
  });

  it('surfaces the collision when the wedged ref cannot be dropped', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('show-ref')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('checkout -b')) {
        return { exitCode: 1, stdout: '', stderr: "fatal: a branch named 'factory/pr-1' already exists\n" };
      }
      if (script === 'git -C /workspace/repo checkout factory/pr-1' || script.includes('update-ref --no-deref -d')) {
        return { exitCode: 1, stdout: '', stderr: 'fatal: cannot lock ref\n' };
      }
      return OK;
    });

    const err = await checkoutSessionBranch(sandbox, '/workspace/repo', opts).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('clone-failed');
  });
});

describe('syncEnvironmentRepository', () => {
  const opts = { branch: 'factory/issue-7', defaultBranch: 'main', token: 'tok-secret', repoFullName: 'octocat/docs' };
  const authEnvOf = (sandbox: FakeSandbox, fragment: string) =>
    sandbox.executions.find(execution => execution.args.join(' ').includes(fragment))?.options?.env;

  it('points the checkout credential helper at the sandbox token that covers the repository', async () => {
    const sandbox = new FakeSandbox(() => OK);

    await syncEnvironmentRepository(sandbox, '/workspace/docs', { ...opts, tokenEnvName: 'GH_TOKEN_2' });

    expect(sandbox.calls).toContain(
      'git -C /workspace/docs config --replace-all credential.helper !f() { GH_TOKEN="${GH_TOKEN_2:-$GH_TOKEN}" gh auth git-credential "$@"; }; f',
    );
  });

  it('installs the plain gh credential helper for repositories GH_TOKEN covers, and none for non-GitHub hosts', async () => {
    const github = new FakeSandbox(() => OK);
    await syncEnvironmentRepository(github, '/workspace/docs', opts);
    expect(github.calls).toContain(
      'git -C /workspace/docs config --replace-all credential.helper !gh auth git-credential',
    );

    const gitlab = new FakeSandbox(() => OK);
    await syncEnvironmentRepository(gitlab, '/workspace/docs', {
      ...opts,
      authUsername: 'oauth2',
      tokenEnvName: 'GH_TOKEN_2',
    });
    expect(gitlab.calls.join('\n')).not.toContain('credential.helper');
  });

  it('refuses a token variable name it would have to quote into the helper', () => {
    expect(() => githubCredentialHelper('GH_TOKEN_2; rm -rf /')).toThrow();
  });

  it('resumes the session branch from the remote when the remote has it, authenticated with the repo token', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return OK; // detached template pin
      if (script.includes('rev-parse --verify')) return { exitCode: 1, stdout: '', stderr: '' }; // no local branch yet
      if (script.includes('ls-remote'))
        return { exitCode: 0, stdout: 'abc123\trefs/heads/factory/issue-7\n', stderr: '' };
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'resumed',
      branch: 'factory/issue-7',
    });

    expect(sandbox.calls).toContain('git -C /workspace/docs fetch origin factory/issue-7');
    expect(sandbox.calls).toContain('git -C /workspace/docs checkout -B factory/issue-7 FETCH_HEAD');
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    const env = authEnvOf(sandbox, 'ls-remote');
    expect(env?.GIT_CONFIG_KEY_0).toBe('http.https://github.com/octocat/docs.git.extraHeader');
    expect(env?.GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from('x-access-token:tok-secret').toString('base64')}`,
    );
    expect(authEnvOf(sandbox, 'fetch origin factory/issue-7')).toEqual(env);
  });

  it('switches to an existing local session branch instead of resetting it onto the remote tip', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('ls-remote'))
        return { exitCode: 0, stdout: 'abc123\trefs/heads/factory/issue-7\n', stderr: '' };
      return OK; // rev-parse --verify succeeds: the branch exists locally
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'resumed',
      branch: 'factory/issue-7',
    });

    expect(sandbox.calls).toContain('git -C /workspace/docs checkout factory/issue-7');
    // Local-only commits on the branch survive: no remote probe, no fetch, no forced reset.
    expect(sandbox.calls.join('\n')).not.toMatch(/ls-remote|fetch origin|checkout -B/);
  });

  it('creates the session branch from the default tip when a detached HEAD has no remote or local branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return OK;
      if (script.includes('rev-parse --verify')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('ls-remote')) return OK;
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'created',
      branch: 'factory/issue-7',
    });

    const calls = sandbox.calls;
    expect(calls).toContain('git -C /workspace/docs fetch origin main');
    expect(calls).toContain('git -C /workspace/docs checkout -B main FETCH_HEAD');
    expect(calls.indexOf('git -C /workspace/docs checkout -b factory/issue-7 FETCH_HEAD')).toBeGreaterThan(
      calls.indexOf('git -C /workspace/docs checkout -B main FETCH_HEAD'),
    );
    expect(calls.join('\n')).not.toContain('checkout -B factory/issue-7');
  });

  it('refreshes the default tip before creating a session branch from a clean default checkout', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'main\n', stderr: '' };
      if (script.includes('rev-parse --verify')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('ls-remote')) return OK;
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'created',
      branch: 'factory/issue-7',
    });

    expect(sandbox.calls).toContain('git -C /workspace/docs status --porcelain');
    expect(sandbox.calls).toContain('git -C /workspace/docs merge-base --is-ancestor HEAD FETCH_HEAD');
    expect(sandbox.calls.indexOf('git -C /workspace/docs checkout -b factory/issue-7 FETCH_HEAD')).toBeGreaterThan(
      sandbox.calls.indexOf('git -C /workspace/docs fetch origin main'),
    );
    expect(sandbox.calls.join('\n')).not.toContain('checkout -B');
  });

  it('leaves a checkout that sits on another branch alone when the remote lacks the session branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'local-work\n', stderr: '' };
      if (script.includes('rev-parse --verify')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('ls-remote')) return OK;
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'kept',
      branch: 'local-work',
    });

    expect(sandbox.calls.join('\n')).not.toMatch(/checkout|reset|fetch origin main/);
  });

  it('skips the fetch when HEAD is already on the session branch', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'factory/issue-7\n', stderr: '' };
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'kept',
      branch: 'factory/issue-7',
    });
    expect(sandbox.calls.join('\n')).not.toMatch(/ls-remote|fetch|checkout/);
  });

  it('keeps local work when the resume checkout is blocked by uncommitted changes', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { exitCode: 0, stdout: 'scratch\n', stderr: '' };
      if (script.includes('rev-parse --verify')) return { exitCode: 1, stdout: '', stderr: '' };
      if (script.includes('ls-remote'))
        return { exitCode: 0, stdout: 'abc123\trefs/heads/factory/issue-7\n', stderr: '' };
      if (script.includes('checkout -B')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/app.ts\n',
        };
      }
      return OK;
    });

    await expect(syncEnvironmentRepository(sandbox, '/workspace/docs', opts)).resolves.toEqual({
      outcome: 'kept',
      branch: 'scratch',
    });
  });

  it('rejects an invalid branch name before running git', async () => {
    const sandbox = new FakeSandbox();
    await expect(
      syncEnvironmentRepository(sandbox, '/workspace/docs', { ...opts, branch: 'bad name' }),
    ).rejects.toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });

  it('does not fetch a repository path that rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await syncEnvironmentRepository(sandbox, '/workspace/docs', {
      ...opts,
      repoFullName: 'octocat/../secret',
    }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });
});

describe('refreshMergeRequestCheckout', () => {
  const oldHead = 'a'.repeat(40);
  const newHead = 'b'.repeat(40);
  const input = {
    branch: 'factory/gitlab-mr-7-abc123',
    mergeRequestNumber: 7,
    expectedHeadSha: newHead,
    access: {
      cloneUrl: 'https://gitlab.com/acme/repo.git',
      authorization: { scheme: 'bearer' as const, token: 'secret-token', username: 'oauth2' },
    },
  };

  it('fetches the provider MR ref with an ephemeral credential and moves only a clean bound checkout', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { ...OK, stdout: `${input.branch}\n` };
      if (script.includes('rev-parse HEAD')) return { ...OK, stdout: `${oldHead}\n` };
      if (script.includes('rev-parse FETCH_HEAD')) return { ...OK, stdout: `${newHead}\n` };
      return OK;
    });
    await expect(refreshMergeRequestCheckout(sandbox, '/workspace/repo', input)).resolves.toEqual({
      headSha: newHead,
      changed: true,
    });
    expect(sandbox.calls).toContain('git -C /workspace/repo fetch origin refs/merge-requests/7/head');
    expect(sandbox.calls).toContain(`git -C /workspace/repo checkout -B ${input.branch} FETCH_HEAD`);
    expect(sandbox.calls.join('\n')).not.toContain('secret-token');
    const fetch = sandbox.executions.find(entry => entry.args.includes('fetch'));
    expect(fetch?.options?.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0' });
  });

  it('refuses to overwrite local review work before fetching', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { ...OK, stdout: `${input.branch}\n` };
      if (script.includes('status --porcelain')) return { ...OK, stdout: '?? review-notes.txt\n' };
      return OK;
    });
    await expect(refreshMergeRequestCheckout(sandbox, '/workspace/repo', input)).rejects.toThrow('local changes');
    expect(sandbox.calls.join('\n')).not.toContain('fetch origin');
  });

  it('does not fetch a clone URL whose path rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await refreshMergeRequestCheckout(sandbox, '/workspace/repo', {
      ...input,
      access: { ...input.access, cloneUrl: 'https://gitlab.com/acme/../secret.git' },
    }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(sandbox.calls).toHaveLength(0);
  });

  it('refuses a fetched head that differs from current provider metadata', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script.includes('branch --show-current')) return { ...OK, stdout: `${input.branch}\n` };
      if (script.includes('rev-parse HEAD')) return { ...OK, stdout: `${oldHead}\n` };
      if (script.includes('rev-parse FETCH_HEAD')) return { ...OK, stdout: `${'c'.repeat(40)}\n` };
      return OK;
    });
    await expect(refreshMergeRequestCheckout(sandbox, '/workspace/repo', input)).rejects.toThrow('differs');
    expect(sandbox.calls.join('\n')).not.toContain('checkout -B');
  });
});

describe('isValidGitRef', () => {
  it('accepts normal branch names', () => {
    expect(isValidGitRef('main')).toBe(true);
    expect(isValidGitRef('feat/cloud-agent')).toBe(true);
    expect(isValidGitRef('release-1.2.3')).toBe(true);
  });

  it('rejects empty, oversized, and shell-unsafe values', () => {
    expect(isValidGitRef('')).toBe(false);
    expect(isValidGitRef('a'.repeat(256))).toBe(false);
    expect(isValidGitRef("main'; rm -rf /; '")).toBe(false);
    expect(isValidGitRef('has space')).toBe(false);
    expect(isValidGitRef(123)).toBe(false);
  });

  it('rejects leading-dash refs that git could parse as options', () => {
    expect(isValidGitRef('--mirror')).toBe(false);
    expect(isValidGitRef('-D')).toBe(false);
    expect(isValidGitRef('topic..fix')).toBe(false);
    expect(isValidGitRef('topic/')).toBe(false);
    expect(isValidGitRef('topic//fix')).toBe(false);
    expect(isValidGitRef('topic.lock')).toBe(false);
    expect(isValidGitRef('topic/foo.LOCK')).toBe(false);
    expect(isValidGitRef('topic/.fix')).toBe(false);
  });
});

describe('shellQuote', () => {
  it('wraps simple values in single quotes', () => {
    expect(shellQuote('main')).toBe(`'main'`);
    expect(shellQuote('feat/cloud-agent')).toBe(`'feat/cloud-agent'`);
  });

  it('escapes embedded single quotes with the canonical POSIX sequence', () => {
    // A single quote must close the quoted string, emit an escaped quote, then
    // reopen — the four-character sequence '\'' — so the value cannot terminate
    // the quoted string early.
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
  });

  it('neutralizes command-injection attempts', () => {
    // Even if an unvalidated value (e.g. a commit message or PR body) reaches
    // the shell, the injected command stays inside a quoted literal.
    const malicious = `'; rm -rf / #`;
    const quoted = shellQuote(malicious);
    // The result is a single shell word: opening quote, escaped quotes around
    // the payload, closing quote. No unescaped quote can break out.
    expect(quoted.startsWith(`'`)).toBe(true);
    expect(quoted.endsWith(`'`)).toBe(true);
    expect(quoted).toBe(`''\\''; rm -rf / #'`);
  });
});

describe('resolveGitIdentity', () => {
  it('uses provided name and email verbatim', () => {
    expect(resolveGitIdentity({ name: 'Ada Lovelace', email: 'ada@example.com' })).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });
  });

  it('derives a noreply identity from the login when name/email are absent', () => {
    expect(resolveGitIdentity({ login: 'octocat' })).toEqual({
      name: 'octocat',
      email: 'octocat@users.noreply.github.com',
    });
  });

  it('falls back to a stable default identity with no inputs', () => {
    expect(resolveGitIdentity({})).toEqual({
      name: 'Mastra Code',
      email: 'mastra-code@users.noreply.github.com',
    });
  });
});

describe('configureGitIdentity', () => {
  it('configures user.name and user.email with structured argv', async () => {
    const sandbox = new FakeSandbox();
    await configureGitIdentity(sandbox, '/workspace/hello', { name: 'Ada Lovelace', email: 'ada@example.com' });

    expect(sandbox.executions.slice(-2).map(entry => entry.args)).toEqual([
      ['-C', '/workspace/hello', 'config', 'user.name', 'Ada Lovelace'],
      ['-C', '/workspace/hello', 'config', 'user.email', 'ada@example.com'],
    ]);
    expect(sandbox.executions.some(entry => entry.command === 'sh')).toBe(false);
  });

  it('surfaces a commit-failed error when config fails', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('config user.name') ? { exitCode: 1, stdout: '', stderr: 'boom' } : OK,
    );
    const err = await configureGitIdentity(sandbox, '/workspace/hello', { login: 'octocat' }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('commit-failed');
  });
});

describe('pushBranch', () => {
  it('pushes with structured argv and process-scoped credentials', async () => {
    const sandbox = new FakeSandbox();
    await pushBranch(sandbox, '/workspace/hello', 'feat/cloud-agent', 'tok-secret', 'octocat/hello');

    const push = sandbox.executions.find(entry => entry.command === 'git' && entry.args.includes('push'))!;
    expect(push.args).toEqual(['-C', '/workspace/hello', 'push', '--porcelain', '-u', 'origin', 'feat/cloud-agent']);
    expect(push.options?.env).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/octocat/hello.git.extraHeader',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(push.options?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
    expect(JSON.stringify(push.args)).not.toContain('tok-secret');
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('does not push a repository path that rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await pushBranch(sandbox, '/workspace/hello', 'feat/x', 'tok', 'octocat/../secret').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('push-failed');
    expect(sandbox.calls).toHaveLength(0);
  });

  it('rejects an unsafe branch name before running git', async () => {
    const sandbox = new FakeSandbox();
    const err = await pushBranch(sandbox, '/workspace/hello', "x'; rm -rf /; '", 'tok', 'octocat/hello').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('push-failed');
    expect(sandbox.calls).toHaveLength(0);
  });

  it('keeps push failures classified without mutating the remote', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('push --porcelain -u origin')
        ? { exitCode: 128, stdout: '', stderr: 'fatal: unable to access: Could not resolve host: github.com' }
        : OK,
    );
    const err = await pushBranch(sandbox, '/workspace/hello', 'feat/x', 'tok-secret', 'octocat/hello').catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('egress-blocked');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
  });
});

describe('pushRepositoryBranch', () => {
  const access = {
    cloneUrl: 'https://gitlab.com/acme/hello.git',
    authorization: { scheme: 'bearer' as const, token: 'glpat-secret', username: 'oauth2' },
  };

  it('uses provider repository access without exposing or persisting credentials', async () => {
    const sandbox = new FakeSandbox();
    await pushRepositoryBranch(sandbox, '/workspace/hello', 'feat/gitlab', access, 'acme/hello');

    const push = sandbox.executions.find(entry => entry.command === 'git' && entry.args.includes('push'))!;
    expect(push.args).toEqual(['-C', '/workspace/hello', 'push', '--porcelain', '-u', 'origin', 'feat/gitlab']);
    expect(push.options?.env).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://gitlab.com/acme/hello.git.extraHeader',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(push.options?.env?.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
    expect(sandbox.calls.join('\n')).not.toContain('glpat-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('reports the pushed commit and whether the remote already had it', async () => {
    const result = (upToDate: boolean) => (script: string) =>
      script.includes('rev-parse')
        ? { exitCode: 0, stdout: 'abc123\n', stderr: '' }
        : script.includes('push --porcelain')
          ? {
              exitCode: 0,
              stdout: upToDate
                ? 'To https://gitlab.com/acme/hello.git\n=\trefs/heads/feat/gitlab:refs/heads/feat/gitlab\t[up to date]\nDone\n'
                : 'To https://gitlab.com/acme/hello.git\n \trefs/heads/feat/gitlab:refs/heads/feat/gitlab\t1111111..abc123\nDone\n',
              stderr: '',
            }
          : OK;
    await expect(
      pushRepositoryBranch(new FakeSandbox(result(false)), '/workspace/hello', 'feat/gitlab', access, 'acme/hello'),
    ).resolves.toEqual({ commit: 'abc123', upToDate: false });
    await expect(
      pushRepositoryBranch(new FakeSandbox(result(true)), '/workspace/hello', 'feat/gitlab', access, 'acme/hello'),
    ).resolves.toEqual({ commit: 'abc123', upToDate: true });
  });

  it('reports an up-to-date push whose configured destination has another name', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('rev-parse')
        ? { exitCode: 0, stdout: 'abc123\n', stderr: '' }
        : script.includes('push --porcelain')
          ? {
              exitCode: 0,
              stdout:
                'To https://gitlab.com/acme/hello.git\n=\trefs/heads/feat/gitlab:refs/heads/review\t[up to date]\nDone\n',
              stderr: '',
            }
          : OK,
    );
    await expect(
      pushRepositoryBranch(sandbox, '/workspace/hello', 'feat/gitlab', access, 'acme/hello'),
    ).resolves.toEqual({ commit: 'abc123', upToDate: true });
  });

  it('keeps a failed push credential-free in argv and persistent config', async () => {
    const sandbox = new FakeSandbox(script =>
      script.includes('push --porcelain -u origin') ? { exitCode: 1, stdout: '', stderr: 'rejected' } : OK,
    );
    const error = await pushRepositoryBranch(sandbox, '/workspace/hello', 'feat/gitlab', access, 'acme/hello').catch(
      value => value,
    );

    expect(error).toBeInstanceOf(MaterializeError);
    expect(error.code).toBe('push-failed');
    expect(sandbox.calls.join('\n')).not.toContain('glpat-secret');
    expect(sandbox.calls.some(call => call.includes('remote set-url'))).toBe(false);
  });

  it('does not push a clone URL whose path rewrites to a different repository', async () => {
    const sandbox = new FakeSandbox();
    const err = await pushRepositoryBranch(
      sandbox,
      '/workspace/hello',
      'feat/gitlab',
      { ...access, cloneUrl: 'https://gitlab.com/acme\\..\\secret.git' },
      'acme/hello',
    ).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('push-failed');
    expect(sandbox.calls).toHaveLength(0);
  });

  it('rejects missing credentials before running git', async () => {
    const sandbox = new FakeSandbox();
    const error = await pushRepositoryBranch(
      sandbox,
      '/workspace/hello',
      'feat/gitlab',
      { cloneUrl: 'https://gitlab.com/acme/hello.git' },
      'acme/hello',
    ).catch(value => value);

    expect(error).toBeInstanceOf(MaterializeError);
    expect(error.code).toBe('push-failed');
    expect(sandbox.calls).toHaveLength(0);
  });
});

describe('hasLocalBranch', () => {
  it('answers from show-ref and fails on any other git error', async () => {
    const exists = new FakeSandbox(() => OK);
    await expect(hasLocalBranch(exists, '/workspace/hello', 'feat/x')).resolves.toBe(true);
    expect(exists.executions[0]!.args).toEqual([
      '-C',
      '/workspace/hello',
      'show-ref',
      '--verify',
      '--quiet',
      'refs/heads/feat/x',
    ]);
    const missing = new FakeSandbox(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    await expect(hasLocalBranch(missing, '/workspace/hello', 'feat/x')).resolves.toBe(false);
    const broken = new FakeSandbox(() => ({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }));
    await expect(hasLocalBranch(broken, '/workspace/hello', 'feat/x')).rejects.toThrow();
  });
});

describe('runSetupCommand', () => {
  it('runs the command inside the worktree directory', async () => {
    const sandbox = new FakeSandbox();
    await runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i && pnpm build');

    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0]).toContain("cd '/workspace/worktrees/feat-x'");
    expect(sandbox.calls[0]).toContain('pnpm i && pnpm build');
  });

  it('throws a setup-failed SetupCommandError with the command output on a non-zero exit', async () => {
    const sandbox = new FakeSandbox(() => ({ exitCode: 1, stdout: '', stderr: 'ERR_PNPM_NO_LOCKFILE' }));
    const err = await runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i').catch(e => e);

    expect(err).toBeInstanceOf(SetupCommandError);
    expect(err.code).toBe('setup-failed');
    expect(err.message).toContain('exit 1');
    expect(err.message).toContain('ERR_PNPM_NO_LOCKFILE');
  });

  it('fails as a setup failure with a phase-tagged timeout instead of hanging on a wedged sandbox', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox();
      // A sandbox whose shell never returns must not hang the request forever.
      sandbox.executeCommand = () => new Promise<never>(() => {});
      const pending = runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i');
      const outcome = pending.catch(e => e);
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1_000);
      const err = await outcome;
      // The boot records only a SetupCommandError as failed, so the next start skips the command.
      expect(err).toBeInstanceOf(SetupCommandError);
      expect(err.code).toBe('setup-failed');
      expect(err.message).toBe('Setup command timed out after 900s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards the hang-guard budget to the provider so it can kill the process', async () => {
    // The budget is the deadline minus the clock, so a real clock ticking mid-call sends 899999.
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox();
      const spy = vi.spyOn(sandbox, 'executeCommand');

      await runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i');

      expect(spy).toHaveBeenCalledWith('sh', ['-c', expect.any(String)], { timeout: 15 * 60_000 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runTeardownCommand', () => {
  it('uses the same quoted workdir shell and reports bounded command output', async () => {
    const sandbox = new FakeSandbox(() => ({ exitCode: 9, stdout: '', stderr: `prefix-${'x'.repeat(3000)}` }));
    const err = await runTeardownCommand(
      sandbox,
      "/workspace/worktrees/feature's-branch",
      'pnpm local worktree teardown',
    ).catch(e => e);

    expect(sandbox.calls[0]).toContain("cd '/workspace/worktrees/feature'\\''s-branch'");
    expect(err).toBeInstanceOf(SetupCommandError);
    expect(err.code).toBe('teardown-failed');
    expect(err.message).toContain('exit 9');
    expect(err.message.length).toBeLessThan(2100);
  });

  it('times out with the teardown phase while forwarding the same provider budget', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox();
      const execute = vi.fn(() => new Promise<never>(() => {}));
      sandbox.executeCommand = execute;
      const outcome = runTeardownCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm local teardown', {
        timeoutMs: 20,
      }).catch(e => e);
      await vi.advanceTimersByTimeAsync(21);

      const err = await outcome;
      expect(err).toBeInstanceOf(SetupCommandError);
      expect(err.code).toBe('teardown-failed');
      expect(err.message).toContain('Teardown command timed out');
      expect(execute).toHaveBeenCalledWith('sh', ['-c', expect.any(String)], { timeout: 20 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('sh transport retry', () => {
  it('retries a transient 5xx transport error and succeeds (proxy hiccup while VM boots)', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const sandbox = new FakeSandbox(() => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('Platform proxy request failed with 500'), { status: 500 });
        }
        return OK;
      });

      const pending = runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i');
      await vi.advanceTimersByTimeAsync(2000);
      await pending;

      expect(sandbox.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the full budget when a setup command times out after a retried transport error', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox();
      let attempts = 0;
      // The proxy fails once while the VM comes up, then the command hangs.
      sandbox.executeCommand = () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(Object.assign(new Error('Platform proxy request failed with 503'), { status: 503 }));
        }
        return new Promise<never>(() => {});
      };

      const outcome = runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i').catch(e => e);
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1_000);
      const err = await outcome;

      expect(attempts).toBe(2);
      expect(err).toBeInstanceOf(SetupCommandError);
      expect(err.message).toBe('Setup command timed out after 900s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after exhausting retries on persistent 5xx transport errors', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox(() => {
        throw Object.assign(new Error('Platform proxy request failed with 500'), { status: 500 });
      });

      const pending = runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i').catch(e => e);
      await vi.advanceTimersByTimeAsync(10_000);
      const err = await pending;

      expect(err.status).toBe(500);
      expect(sandbox.calls).toHaveLength(3); // initial + 2 retries
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry non-transient transport errors', async () => {
    const sandbox = new FakeSandbox(() => {
      throw Object.assign(new Error('Sandbox not found'), { status: 404 });
    });

    const err = await runSetupCommand(sandbox, '/workspace/worktrees/feat-x', 'pnpm i').catch(e => e);

    expect(err.status).toBe(404);
    expect(sandbox.calls).toHaveLength(1);
  });
});

describe('git transfer retry', () => {
  // A git command that reaches github.com and then loses the connection exits
  // non-zero rather than throwing, so the `sh` transport retry above never sees
  // it. One HTTP/2 hiccup used to permanently fail opening a workspace.
  const HTTP2_GLITCH = {
    exitCode: 128,
    stdout: '',
    stderr: "fatal: unable to access 'https://github.com/octocat/hello.git/': Error in the HTTP2 framing layer",
  };

  it('retries a clone that lost the connection mid-transfer and succeeds', async () => {
    vi.useFakeTimers();
    try {
      let clones = 0;
      const sandbox = new FakeSandbox(script => {
        if (script.includes('git clone')) return ++clones === 1 ? HTTP2_GLITCH : OK;
        return OK;
      });

      const pending = materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok');
      await vi.advanceTimersByTimeAsync(2000);
      await pending;

      expect(clones).toBe(2);
      // The dead attempt leaves a partial directory that git refuses to clone
      // into, so the retry has to clear it first.
      const cloneCalls = sandbox.calls.filter(call => call.includes('git clone'));
      // Skip the pre-clone wipe that clears a dirty destination up front.
      const firstClone = sandbox.calls.indexOf(cloneCalls[0]!);
      const wipe = sandbox.calls.findIndex(
        (call, i) => i > firstClone && call.includes('-mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'),
      );
      expect(cloneCalls).toHaveLength(2);
      expect(wipe).toBeGreaterThan(firstClone);
      expect(wipe).toBeLessThan(sandbox.calls.lastIndexOf(cloneCalls[1]!));
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up and reports the clone failure once the retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = new FakeSandbox(script => (script.includes('git clone') ? HTTP2_GLITCH : OK));

      const pending = materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok').catch(e => e);
      await vi.advanceTimersByTimeAsync(10_000);
      const err = await pending;

      expect(err).toBeInstanceOf(MaterializeError);
      expect(err.code).toBe('clone-failed');
      expect(sandbox.calls.filter(call => call.includes('git clone'))).toHaveLength(3); // initial + 2 retries
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a refusal, which would only fail slower', async () => {
    // Bad credentials, a missing repo, or blocked egress are settled answers:
    // the user needs them now, not in six seconds.
    const sandbox = new FakeSandbox(script =>
      script.includes('git clone')
        ? { exitCode: 128, stdout: '', stderr: 'fatal: Authentication failed for https://github.com/octocat/hello/' }
        : OK,
    );

    const err = await materializeRepo(makeRow(), makeRepoInfo(), sandbox, 'tok').catch(e => e);

    expect(err.code).toBe('clone-failed');
    expect(sandbox.calls.filter(call => call.includes('git clone'))).toHaveLength(1);
  });
});

describe('createPullRequest', () => {
  const PR_URL = 'https://github.com/octocat/hello/pull/7';
  const ghOk = (script: string): SandboxCommandResult => {
    if (script === 'gh --version') return { exitCode: 0, stdout: 'gh version 2.0.0', stderr: '' };
    if (script.startsWith('gh pr create')) return { exitCode: 0, stdout: PR_URL + '\n', stderr: '' };
    return OK;
  };

  it('opens a PR with structured argv and parses the URL', async () => {
    const sandbox = new FakeSandbox(ghOk);
    const result = await createPullRequest(sandbox, '/workspace/worktrees/feat-x', {
      token: 'tok-123',
      base: 'main',
      head: 'feat/x',
      title: 'Add feature',
      body: 'Some body',
    });

    expect(result).toEqual({ url: PR_URL });
    const gh = sandbox.executions.find(entry => entry.command === 'gh' && entry.args[0] === 'pr')!;
    expect(gh.args).toEqual([
      'pr',
      'create',
      '--base',
      'main',
      '--head',
      'feat/x',
      '--title',
      'Add feature',
      '--body',
      'Some body',
    ]);
    expect(gh.options?.cwd).toBe('/workspace/worktrees/feat-x');
  });

  it('passes GH_TOKEN only in the gh process environment', async () => {
    const sandbox = new FakeSandbox(ghOk);
    await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok-secret',
      base: 'main',
      head: 'feat/x',
      title: 't',
    });

    const gh = sandbox.executions.find(entry => entry.command === 'gh' && entry.args[0] === 'pr')!;
    expect(gh.options?.env).toEqual({ GH_TOKEN: 'tok-secret' });
    expect(sandbox.calls.join('\n')).not.toContain('tok-secret');
    expect(gh.args.join('\n')).not.toContain('tok-secret');
  });

  it('passes a malicious title as one inert argv value', async () => {
    const sandbox = new FakeSandbox(ghOk);
    const title = "evil'; rm -rf / #";
    await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title,
    });
    const gh = sandbox.executions.find(entry => entry.command === 'gh' && entry.args[0] === 'pr')!;
    expect(gh.args[gh.args.indexOf('--title') + 1]).toBe(title);
    expect(sandbox.executions.some(entry => entry.command === 'sh')).toBe(false);
  });

  it('defaults body to an empty argv value when omitted', async () => {
    const sandbox = new FakeSandbox(ghOk);
    await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title: 't',
    });
    const gh = sandbox.executions.find(entry => entry.command === 'gh' && entry.args[0] === 'pr')!;
    expect(gh.args[gh.args.indexOf('--body') + 1]).toBe('');
  });

  it('surfaces an actionable gh-missing error when gh is not installed', async () => {
    const sandbox = new FakeSandbox(script =>
      script === 'gh --version' ? { exitCode: 127, stdout: '', stderr: 'gh: not found' } : OK,
    );
    const err = await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title: 't',
    }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('gh-missing');
    expect(sandbox.calls.some(call => call.startsWith('gh pr create'))).toBe(false);
  });

  it('rejects an invalid base before touching the sandbox', async () => {
    const sandbox = new FakeSandbox(ghOk);
    const err = await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok',
      base: 'bad branch',
      head: 'feat/x',
      title: 't',
    }).catch(e => e);
    expect(err).toBeInstanceOf(MaterializeError);
    expect(err.code).toBe('pr-failed');
    expect(sandbox.calls).toHaveLength(0);
  });

  it('classifies gh network failures and other failures', async () => {
    const egress = new FakeSandbox(script => {
      if (script === 'gh --version') return OK;
      if (script.startsWith('gh pr create')) {
        return { exitCode: 1, stdout: '', stderr: 'could not resolve host: github.com' };
      }
      return OK;
    });
    const egressError = await createPullRequest(egress, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title: 't',
    }).catch(e => e);
    expect(egressError.code).toBe('egress-blocked');

    const rejected = new FakeSandbox(script => {
      if (script === 'gh --version') return OK;
      if (script.startsWith('gh pr create')) {
        return { exitCode: 1, stdout: '', stderr: 'pull request already exists' };
      }
      return OK;
    });
    const rejectedError = await createPullRequest(rejected, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title: 't',
    }).catch(e => e);
    expect(rejectedError.code).toBe('pr-failed');
    expect(rejectedError.message).toContain('pull request already exists');
  });

  it('errors when gh succeeds without emitting a PR URL', async () => {
    const sandbox = new FakeSandbox(script => {
      if (script === 'gh --version') return OK;
      if (script.startsWith('gh pr create')) return { exitCode: 0, stdout: 'created\n', stderr: '' };
      return OK;
    });
    const err = await createPullRequest(sandbox, '/workspace/hello', {
      token: 'tok',
      base: 'main',
      head: 'feat/x',
      title: 't',
    }).catch(e => e);
    expect(err.code).toBe('pr-failed');
  });
});

describe('requireExec', () => {
  it('accepts a sandbox that can run commands', () => {
    const sandbox = new FakeSandbox();
    expect(requireExec(sandbox as unknown as WorkspaceSandbox)).toBe(sandbox);
  });

  it('names the missing capability instead of failing later inside a git helper', () => {
    // A filesystem-only provider: `executeCommand` is optional on core's
    // `WorkspaceSandbox`, so this is a legal sandbox that simply cannot serve
    // the git routes.
    const filesystemOnly = { id: 'sbx-1', provider: 'read-only-fs' } as unknown as WorkspaceSandbox;
    expect(() => requireExec(filesystemOnly)).toThrow(/'read-only-fs' does not support executeCommand/);
  });
});
