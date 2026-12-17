import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ExecutableSandbox } from '../../sandbox/materialization.js';
import { syncSessionBranchToRemote } from './sandbox.js';

// A session opened a merge request from `session/task`, then the code host
// rebased that branch onto a moved `main`. These run against real Git: an
// origin, the code host's rewrite of the branch, and the session's checkout.
describe('syncing a session checkout after the code host rebased its branch', () => {
  const BRANCH = 'session/task';
  let root: string;
  let origin: string;
  let host: string;
  let checkout: string;
  /** The head the session pushed, before the rebase. */
  let pushedHead: string;
  let sandbox: ExecutableSandbox;
  let duringSync: ((args: readonly string[]) => void) | undefined;

  function gitEnvironment() {
    return {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: root,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
  }

  function git(dir: string, ...args: string[]) {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnvironment() });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  function identify(dir: string) {
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
  }

  /** What the code host does on "Rebase": replay the branch onto main and replace it. Returns the new head. */
  function rebaseOnHost(): string {
    git(host, 'fetch', 'origin');
    git(host, 'checkout', '-B', BRANCH, `origin/${BRANCH}`);
    git(host, 'rebase', 'origin/main');
    git(host, 'push', '--force', 'origin', BRANCH);
    return git(host, 'rev-parse', 'HEAD');
  }

  const access = {
    cloneUrl: 'https://gitlab.example.com/acme/app.git',
    authorization: { scheme: 'bearer' as const, token: 'test-token', username: 'oauth2' },
  };

  const sync = (input: { expectedHeadSha: string; pushedHeads?: string[] }) =>
    syncSessionBranchToRemote(sandbox, checkout, { branch: BRANCH, access, ...input });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'factory-session-sync-'));
    origin = path.join(root, 'origin.git');
    host = path.join(root, 'host');
    checkout = path.join(root, 'checkout');
    git(root, 'init', '--bare', '--initial-branch=main', origin);
    git(root, 'clone', origin, host);
    identify(host);
    await writeFile(path.join(host, 'base.txt'), 'A\n');
    git(host, 'add', '.');
    git(host, 'commit', '-m', 'A');
    git(host, 'push', 'origin', 'main');

    // The session: its own clone, one commit on its branch, pushed.
    git(root, 'clone', '--no-local', origin, checkout);
    identify(checkout);
    git(checkout, 'checkout', '-b', BRANCH);
    await writeFile(path.join(checkout, 'feature.txt'), 'feature\n');
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-m', 'Add feature');
    git(checkout, 'push', 'origin', BRANCH);
    pushedHead = git(checkout, 'rev-parse', 'HEAD');

    // Main moves on, so the merge request now needs a rebase.
    await writeFile(path.join(host, 'base.txt'), 'B\n');
    git(host, 'commit', '-am', 'B');
    git(host, 'push', 'origin', 'main');

    duringSync = undefined;
    sandbox = {
      id: 'real-git',
      async executeCommand(command, args = [], options) {
        duringSync?.(args);
        const result = spawnSync(command, args, {
          encoding: 'utf8',
          cwd: root,
          env: { ...gitEnvironment(), ...options?.env },
          timeout: 10_000,
        });
        if (result.error) throw result.error;
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('moves the checkout onto the rebased head, so the next commit pushes without force', async () => {
    const rebasedHead = rebaseOnHost();
    await writeFile(path.join(checkout, 'scratch.log'), 'untracked\n');

    await expect(sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] })).resolves.toEqual({
      headSha: rebasedHead,
      changed: true,
    });

    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(rebasedHead);
    expect(git(checkout, 'branch', '--show-current')).toBe(BRANCH);
    // The rebased branch carries main's change and the session's own commit.
    expect(await readFile(path.join(checkout, 'base.txt'), 'utf8')).toBe('B\n');
    expect(await readFile(path.join(checkout, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(await readFile(path.join(checkout, 'scratch.log'), 'utf8')).toBe('untracked\n');

    // The session's reported failure: a follow-up push was rejected as non-fast-forward.
    await writeFile(path.join(checkout, 'feature.txt'), 'feature v2\n');
    git(checkout, 'commit', '-am', 'Follow up');
    git(checkout, 'push', 'origin', BRANCH);
    expect(git(origin, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(git(checkout, 'rev-parse', 'HEAD'));
  });

  it('checks out the verified commit even if another fetch changes FETCH_HEAD', async () => {
    const rebasedHead = rebaseOnHost();
    duringSync = args => {
      if (args.includes('checkout')) git(checkout, 'fetch', 'origin', 'main');
    };

    await sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] });

    expect(git(checkout, 'rev-parse', 'FETCH_HEAD')).not.toBe(rebasedHead);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(rebasedHead);
  });

  it('keeps a local commit created while the sandbox fetches the remote branch', async () => {
    const rebasedHead = rebaseOnHost();
    let localCommit: string | undefined;
    duringSync = args => {
      if (!args.includes('fetch')) return;
      git(checkout, 'commit', '--allow-empty', '-m', 'Unpushed work during fetch');
      localCommit = git(checkout, 'rev-parse', 'HEAD');
    };

    await expect(sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] })).rejects.toThrow(
      /changed|never pushed/,
    );
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(localCommit);
  });

  it('keeps a commit the session never pushed and refuses to move', async () => {
    await writeFile(path.join(checkout, 'feature.txt'), 'unpushed work\n');
    git(checkout, 'commit', '-am', 'Unpushed work');
    const unpushed = git(checkout, 'rev-parse', 'HEAD');
    const rebasedHead = rebaseOnHost();

    await expect(sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] })).rejects.toThrow(/never pushed/);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(unpushed);
  });

  it('keeps uncommitted edits and refuses to move', async () => {
    const rebasedHead = rebaseOnHost();
    await writeFile(path.join(checkout, 'feature.txt'), 'half-finished edit\n');

    await expect(sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] })).rejects.toThrow(
      /uncommitted changes/,
    );
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    expect(await readFile(path.join(checkout, 'feature.txt'), 'utf8')).toBe('half-finished edit\n');
  });

  it('refuses a rewritten branch when nothing says the old head was pushed', async () => {
    const rebasedHead = rebaseOnHost();

    await expect(sync({ expectedHeadSha: rebasedHead })).rejects.toThrow(/never pushed/);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
  });

  it('refuses when the remote branch is not at the head the code host reported', async () => {
    const rebasedHead = rebaseOnHost();
    // Someone pushes on top of the rebase before the checkout is synced.
    await writeFile(path.join(host, 'feature.txt'), 'pushed by someone else\n');
    git(host, 'commit', '-am', 'Late push');
    git(host, 'push', 'origin', BRANCH);

    await expect(sync({ expectedHeadSha: rebasedHead, pushedHeads: [pushedHead] })).rejects.toThrow(
      /not at the expected head/,
    );
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
  });

  it.each([
    { kind: 'an ignored', ignored: true },
    { kind: 'an untracked', ignored: false },
  ])('keeps $kind local file when the new head starts tracking its path', async ({ ignored }) => {
    // The session keeps local settings in a file Git ignores (or just has not added).
    if (ignored) await writeFile(path.join(checkout, '.git', 'info', 'exclude'), 'local.env\n');
    await writeFile(path.join(checkout, 'local.env'), 'SESSION_SECRET=keep-me\n');
    // The rebased branch now carries a tracked file at the same path.
    const rebasedHead = rebaseOnHost();
    await writeFile(path.join(host, 'local.env'), 'FROM_REMOTE=1\n');
    git(host, 'add', '-f', 'local.env');
    git(host, 'commit', '-m', 'Track local.env');
    git(host, 'push', 'origin', BRANCH);
    const remoteHead = git(host, 'rev-parse', 'HEAD');
    expect(remoteHead).not.toBe(rebasedHead);

    const failure = await sync({ expectedHeadSha: remoteHead, pushedHeads: [pushedHead] }).catch(error => error);

    expect(failure).toBeInstanceOf(Error);
    // A retry must still check for new work after the collision is removed.
    expect(failure.message).toContain('local.env');
    expect(failure.message).toContain('Resume checkout sync');
    expect(await readFile(path.join(checkout, 'local.env'), 'utf8')).toBe('SESSION_SECRET=keep-me\n');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);

    // Following the message finishes the sync.
    await rm(path.join(checkout, 'local.env'));
    await sync({ expectedHeadSha: remoteHead, pushedHeads: [pushedHead] });
    expect(await readFile(path.join(checkout, 'local.env'), 'utf8')).toBe('FROM_REMOTE=1\n');
  });

  it('fast-forwards a checkout that is only behind its remote branch', async () => {
    git(host, 'fetch', 'origin');
    git(host, 'checkout', '-B', BRANCH, `origin/${BRANCH}`);
    await writeFile(path.join(host, 'feature.txt'), 'pushed from elsewhere\n');
    git(host, 'commit', '-am', 'Pushed from elsewhere');
    git(host, 'push', 'origin', BRANCH);
    const remoteHead = git(host, 'rev-parse', 'HEAD');

    await expect(sync({ expectedHeadSha: remoteHead })).resolves.toEqual({ headSha: remoteHead, changed: true });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead);
  });

  it('leaves a checkout alone when it is already on the remote head', async () => {
    await expect(sync({ expectedHeadSha: pushedHead })).resolves.toEqual({ headSha: pushedHead, changed: false });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
  });
});
