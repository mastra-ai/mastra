import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CLONE_FAILED_MARKER_DIR,
  SETUP_FAILED_MARKER_PATH,
  SETUP_MARKER_DIR,
  SETUP_MARKER_PATH,
  WORKSPACE_SETUP_MARKER_PATH,
  guardedRepoSteps,
  parseRepoResult,
  REPO_HELPER_PATH,
  REPO_RESULT_PREFIX,
  guardedSetupCommand,
  repoHelperInstallCommand,
  normalizeSetupCommands,
  repoCloneFailedPath,
  repoSetupMarkerPath,
  setupMarkerCommand,
  setupMarkerContent,
} from './setup-marker';

describe('setup marker', () => {
  it('digests the non-blank commands joined by newlines, in order', () => {
    const expected = `sha256:${createHash('sha256').update('pnpm i\npnpm build').digest('hex')}`;
    expect(setupMarkerContent(['pnpm i', '', '  ', 'pnpm build'])).toBe(expected);
    expect(setupMarkerContent(['pnpm build', 'pnpm i'])).not.toBe(expected);
    // A single string is a one-entry list, so factory's string and a template's array agree.
    expect(setupMarkerContent('pnpm i')).toBe(setupMarkerContent(['pnpm i']));
    expect(setupMarkerContent(undefined)).toBe(setupMarkerContent([]));
  });

  it('normalizes blank entries away without trimming the rest', () => {
    expect(normalizeSetupCommands([' pnpm i ', '', '   '])).toEqual([' pnpm i ']);
    expect(normalizeSetupCommands('pnpm i')).toEqual(['pnpm i']);
    expect(normalizeSetupCommands(undefined)).toEqual([]);
  });

  it('writes the marker beside the cwd with a shell-safe digest', () => {
    const content = setupMarkerContent('pnpm i');
    expect(content).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Pinned literally: Factory compares against this exact file, so the one-argument form must not drift.
    expect(setupMarkerCommand(content)).toBe(
      `mkdir -p "$(dirname ".mastra-sandbox/setup")" && printf '%s' '${content}' > ".mastra-sandbox/setup"`,
    );
    expect(SETUP_MARKER_PATH).toBe('.mastra-sandbox/setup');
  });

  it('derives the other marker paths from the same directory', () => {
    expect(SETUP_MARKER_DIR).toBe('.mastra-sandbox');
    expect(WORKSPACE_SETUP_MARKER_PATH).toBe('.mastra-sandbox/workspace-setup');
    expect(SETUP_FAILED_MARKER_PATH).toBe('.mastra-sandbox/setup-failed');
    expect(repoSetupMarkerPath('mastra')).toBe('.mastra-sandbox/repos/mastra');
  });

  it('writes a marker at a custom path', () => {
    const content = setupMarkerContent(['exit 7']);
    expect(setupMarkerCommand(content, repoSetupMarkerPath('widgets'))).toBe(
      `mkdir -p "$(dirname ".mastra-sandbox/repos/widgets")" && printf '%s' '${content}' > ".mastra-sandbox/repos/widgets"`,
    );
  });
});

describe('guardedSetupCommand', () => {
  it('is the plain cd step when the guard is off', () => {
    expect(guardedSetupCommand({ repoDir: 'x', command: 'pnpm i && pnpm build', continueOnFailure: false })).toBe(
      'cd "x" && pnpm i && pnpm build',
    );
  });

  it('rejects a repo dir that would need shell quoting', () => {
    for (const repoDir of ['', 'a b', 'a/b', `a'b`, 'a$(x)']) {
      expect(() => guardedSetupCommand({ repoDir, command: 'true', continueOnFailure: true })).toThrow(TypeError);
    }
  });

  it('wraps the command and appends the repo dir to the failure list when the guard is on', () => {
    expect(guardedSetupCommand({ repoDir: 'x', command: 'pnpm i && pnpm build', continueOnFailure: true })).toBe(
      `( cd "x" && sh -c 'pnpm i && pnpm build' ) && printf '%s\\n' '::mastra-repo-result {"repo":"x","step":"setup","status":"ok"}' || { printf '%s\\n' '::mastra-repo-result {"repo":"x","step":"setup","status":"failed"}'; mkdir -p ".mastra-sandbox" && grep -qxF -- 'x' ".mastra-sandbox/setup-failed" 2>/dev/null || printf '%s\\n' 'x' >> ".mastra-sandbox/setup-failed"; }`,
    );
  });

  describe('executed in a shell', () => {
    let tmp: string;
    const run = (cmd: string) => execFileSync('sh', ['-c', cmd], { cwd: tmp, stdio: 'pipe' });
    // The command's own output, without the result line the guard prints after it.
    const commandOutput = (out: Buffer) => out.toString().split(REPO_RESULT_PREFIX)[0];
    const failed = () => join(tmp, SETUP_FAILED_MARKER_PATH);

    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    function setup(...dirs: string[]) {
      tmp = mkdtempSync(join(tmpdir(), 'guard-'));
      for (const dir of dirs) mkdirSync(join(tmp, dir));
    }

    it('records a failure at the build cwd, not inside the repo, and exits 0', () => {
      setup('x');
      run(guardedSetupCommand({ repoDir: 'x', command: 'exit 7', continueOnFailure: true }));
      expect(readFileSync(failed(), 'utf8')).toBe('x\n');
      expect(existsSync(join(tmp, 'x', SETUP_MARKER_DIR))).toBe(false);
    });

    it('writes nothing when the command succeeds', () => {
      setup('x');
      run(guardedSetupCommand({ repoDir: 'x', command: 'true', continueOnFailure: true }));
      expect(existsSync(failed())).toBe(false);
    });

    it('prints the outcome as a result line for the build log', () => {
      setup('x');
      const ok = run(guardedSetupCommand({ repoDir: 'x', command: 'echo built', continueOnFailure: true }));
      const bad = run(guardedSetupCommand({ repoDir: 'x', command: 'exit 3', continueOnFailure: true }));
      expect(
        ok
          .toString()
          .split('\n')
          .flatMap(line => parseRepoResult(line) ?? []),
      ).toEqual([{ repo: 'x', step: 'setup', status: 'ok' }]);
      expect(parseRepoResult(bad.toString())).toEqual({ repo: 'x', step: 'setup', status: 'failed' });
    });

    it('lists each failing repo on its own line, once, however many of its commands fail', () => {
      setup('x', 'y');
      run(guardedSetupCommand({ repoDir: 'x', command: 'exit 1', continueOnFailure: true }));
      run(guardedSetupCommand({ repoDir: 'y', command: 'false', continueOnFailure: true }));
      run(guardedSetupCommand({ repoDir: 'x', command: 'exit 1', continueOnFailure: true }));
      expect(readFileSync(failed(), 'utf8')).toBe('x\ny\n');
    });

    it('does not mistake a prefix or a suffix of a directory name for a prior failure', () => {
      setup('x', 'xy', 'ax');
      run(guardedSetupCommand({ repoDir: 'xy', command: 'exit 1', continueOnFailure: true }));
      run(guardedSetupCommand({ repoDir: 'x', command: 'exit 1', continueOnFailure: true }));
      run(guardedSetupCommand({ repoDir: 'ax', command: 'exit 1', continueOnFailure: true }));
      expect(readFileSync(failed(), 'utf8')).toBe('xy\nx\nax\n');
    });

    it('keeps the step on one line, so a Dockerfile RUN can carry it', () => {
      expect(guardedSetupCommand({ repoDir: 'x', command: 'exit 7', continueOnFailure: true })).not.toContain('\n');
    });

    it('passes single quotes in the command through intact', () => {
      setup('x');
      const out = run(guardedSetupCommand({ repoDir: 'x', command: "printf '%s' \"it's\"", continueOnFailure: true }));
      expect(commandOutput(out)).toBe("it's");
      expect(existsSync(failed())).toBe(false);
    });

    it('survives a command that ends in a shell comment', () => {
      setup('x');
      const out = run(guardedSetupCommand({ repoDir: 'x', command: 'echo hi # note', continueOnFailure: true }));
      expect(commandOutput(out)).toBe('hi\n');
      expect(existsSync(failed())).toBe(false);
    });

    it('runs the command inside the repo dir', () => {
      setup('x');
      const out = run(guardedSetupCommand({ repoDir: 'x', command: 'basename "$PWD"', continueOnFailure: true }));
      expect(commandOutput(out)).toBe('x\n');
    });

    it('fails the step itself when the guard is off', () => {
      setup('x');
      expect(() => run(guardedSetupCommand({ repoDir: 'x', command: 'exit 7', continueOnFailure: false }))).toThrow();
      expect(existsSync(failed())).toBe(false);
    });
  });
});

/** A repository's steps in the order a single-repository template runs them. */
const allSteps = (options: Parameters<typeof guardedRepoSteps>[0]) => {
  const { clone, checkout, setup } = guardedRepoSteps(options);
  return [...clone, ...checkout, ...setup];
};

describe('guardedRepoSteps', () => {
  it('puts the clone, the checkout, and the setup in their own phases, the last one writing the marker', () => {
    const { clone, checkout, setup } = guardedRepoSteps({
      repoDir: 'x',
      cloneUrl: 'https://github.com/acme/x',
      sha: 'abc',
      setupCommands: ['pnpm i'],
      marker: { path: repoSetupMarkerPath('x'), content: 'sha256:x' },
      continueOnFailure: true,
    });
    const action = (step: string) => step.split(`${REPO_HELPER_PATH} `)[1]?.split(' ')[0];
    expect(clone.map(action)).toEqual(['clone']);
    expect(checkout.map(action)).toEqual(['checkout']);
    expect(setup.map(action)).toEqual(['setup']);
  });

  const steps = (continueOnFailure: boolean, overrides: Partial<Parameters<typeof guardedRepoSteps>[0]> = {}) =>
    allSteps({
      repoDir: 'x',
      cloneUrl: 'https://github.com/acme/x',
      sha: 'abc',
      setupCommands: ['pnpm i'],
      marker: { path: repoSetupMarkerPath('x'), content: 'sha256:x' },
      continueOnFailure,
      ...overrides,
    });

  it('is the plain steps when the guard is off', () => {
    expect(steps(false)).toEqual([
      "git clone --depth=1 --single-branch 'https://github.com/acme/x' 'x'",
      'git -C "x" fetch origin abc',
      'git -C "x" checkout abc',
      'cd "x" && pnpm i',
      setupMarkerCommand('sha256:x', repoSetupMarkerPath('x')),
    ]);
  });

  it('reads as one helper call per step when the guard is on', () => {
    expect(steps(true, { tokenEnv: 'X_TOKEN', setupCommands: ["echo 'hi'"] })).toEqual([
      `sh ${REPO_HELPER_PATH} clone x 'https://github.com/acme/x' X_TOKEN`,
      `sh ${REPO_HELPER_PATH} checkout x 'https://github.com/acme/x' 'abc' X_TOKEN`,
      `MASTRA_REPO_MARKER_PATH="${repoSetupMarkerPath('x')}" MASTRA_REPO_MARKER='sha256:x' sh ${REPO_HELPER_PATH} setup x 'echo '\\''hi'\\'''`,
    ]);
  });

  it('rejects a repo dir that would need shell quoting', () => {
    expect(() => steps(true, { repoDir: 'a b' })).toThrow(TypeError);
  });

  it('installs the helper as plain, readable text', () => {
    const install = repoHelperInstallCommand();
    expect(install).not.toContain('base64 -d');
    expect(install).toContain('\'case "$action" in\'');
  });

  it('keeps every step, and the helper install, on one line', () => {
    for (const step of [repoHelperInstallCommand(), ...steps(true)]) expect(step).not.toContain('\n');
  });

  describe('executed in a shell against real git', () => {
    let tmp: string;
    let build: string;
    let origin: string;
    let head: string;
    let path = process.env.PATH ?? '';
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
        .toString()
        .trim();
    // Each step runs in a fresh shell at the build cwd and must exit 0, like a template build step.
    // The helper is installed first, as a template's first step does.
    // Returns the repository results the steps printed, as a reader of the build log sees them.
    const runAll = (list: string[]) =>
      [repoHelperInstallCommand(), ...list].flatMap(step =>
        execFileSync('sh', ['-c', step], {
          cwd: build,
          stdio: 'pipe',
          env: { ...process.env, PATH: path, GIT_TERMINAL_PROMPT: '0', REPO_TOKEN: 's3cr3t', exit_code: 'oops' },
        })
          .toString()
          .split('\n')
          .flatMap(line => parseRepoResult(line) ?? []),
      );
    const repoSteps = (
      repoDir: string,
      url: string,
      sha: string | undefined = head,
      setupCommands: string[] = ['touch setup-ran'],
    ) =>
      allSteps({
        repoDir,
        cloneUrl: url,
        ...(sha ? { sha } : {}),
        setupCommands,
        marker: { path: repoSetupMarkerPath(repoDir), content: 'sha256:x' },
        continueOnFailure: true,
        retryDelaySeconds: 0,
      });

    afterEach(() => {
      path = process.env.PATH ?? '';
      rmSync(tmp, { recursive: true, force: true });
    });

    function setup() {
      tmp = mkdtempSync(join(tmpdir(), 'repo-steps-'));
      origin = join(tmp, 'origin');
      build = join(tmp, 'build');
      mkdirSync(origin);
      mkdirSync(build);
      git(origin, 'init', '-q', '-b', 'main');
      git(origin, '-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one');
      head = git(origin, 'rev-parse', 'HEAD');
    }

    it('marks a repository without a setup command from its checkout, or its clone when nothing is pinned', () => {
      setup();
      expect(runAll(repoSteps('pinned', `file://${origin}`, head, [])).map(r => r.step)).toEqual(['clone', 'checkout']);
      expect(readFileSync(join(build, repoSetupMarkerPath('pinned')), 'utf8')).toBe('sha256:x');
      expect(runAll(repoSteps('unpinned', `file://${origin}`, '', [])).map(r => r.step)).toEqual(['clone']);
      expect(readFileSync(join(build, repoSetupMarkerPath('unpinned')), 'utf8')).toBe('sha256:x');
    });

    it('clones, checks out the commit, sets up and marks a reachable repository, recording no failure', () => {
      setup();
      const path = join(realpathSync(build), 'widgets');
      expect(runAll(repoSteps('widgets', `file://${origin}`))).toEqual([
        { repo: 'widgets', step: 'clone', status: 'ok', path, url: `file://${origin}` },
        { repo: 'widgets', step: 'checkout', status: 'ok', path },
        { repo: 'widgets', step: 'setup', status: 'ok', path },
      ]);
      expect(git(join(build, 'widgets'), 'rev-parse', 'HEAD')).toBe(head);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
      expect(readFileSync(join(build, repoSetupMarkerPath('widgets')), 'utf8')).toBe('sha256:x');
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, `${repoCloneFailedPath('widgets')}.err`))).toBe(false);
    });

    it("records why a repository couldn't be cloned, skips its setup and marker, and leaves the others alone", () => {
      setup();
      const results = runAll([
        ...repoSteps('gone', `file://${join(tmp, 'missing')}`),
        ...repoSteps('widgets', `file://${origin}`),
      ]);
      // The checkout step clones again before giving up, so the clone fails twice and nothing else of `gone` runs.
      const gone = results.filter(result => result.repo === 'gone');
      expect(gone.map(({ step, status }) => [step, status])).toEqual([
        ['clone', 'failed'],
        ['clone', 'failed'],
      ]);
      expect(gone[0]?.error).toContain('Could not read from remote repository');
      expect(gone[0]?.error).not.toMatch(/[\n"]/);
      expect(results.filter(result => result.repo === 'widgets').every(result => result.status === 'ok')).toBe(true);
      expect(readFileSync(join(build, repoCloneFailedPath('gone')), 'utf8')).toContain(
        'Could not read from remote repository',
      );
      expect(existsSync(join(build, 'gone'))).toBe(false);
      expect(existsSync(join(build, repoSetupMarkerPath('gone')))).toBe(false);
      expect(existsSync(join(build, SETUP_FAILED_MARKER_PATH))).toBe(false);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
    });

    it('clones on the second try when the first one fails', () => {
      setup();
      // A git that fails its first clone, like a network blip, then passes through.
      const bin = join(tmp, 'bin');
      mkdirSync(bin);
      const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\nif [ ! -e "${tmp}/blip" ]; then touch "${tmp}/blip"; echo blip >&2; exit 1; fi\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      path = `${bin}:${path}`;
      // No commit to pin, so no checkout step that would clone again on its own.
      expect(runAll(repoSteps('widgets', `file://${origin}`, undefined))[0]).toMatchObject({
        repo: 'widgets',
        step: 'clone',
        status: 'ok',
      });
      expect(existsSync(join(tmp, 'blip'))).toBe(true);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
    });

    it("keeps a clone's error readable when git prints control characters", () => {
      setup();
      // A git whose error carries an escape sequence, a form feed and a quote, then fails every clone.
      const bin = join(tmp, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf 'fatal: \\033[31mno\\033[0m "access"\\f\\n' >&2\nexit 1\n`, {
        mode: 0o755,
      });
      path = `${bin}:${path}`;
      expect(runAll(repoSteps('widgets', `file://${origin}`, undefined))[0]).toMatchObject({
        repo: 'widgets',
        step: 'clone',
        status: 'failed',
        error: expect.stringContaining('fatal: [31mno[0m access'),
      });
    });

    it('sends the token named by the step as a header, never in the URL or the checkout', () => {
      setup();
      const bin = join(tmp, 'bin');
      mkdirSync(bin);
      const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${tmp}/git-calls"\nexec "${realGit}" "$@"\n`,
        {
          mode: 0o755,
        },
      );
      path = `${bin}:${path}`;
      runAll(
        allSteps({
          repoDir: 'widgets',
          cloneUrl: `file://${origin}`,
          tokenEnv: 'REPO_TOKEN',
          setupCommands: [],
          marker: { path: repoSetupMarkerPath('widgets'), content: 'sha256:x' },
          continueOnFailure: true,
          retryDelaySeconds: 0,
        }),
      );
      const header = `AUTHORIZATION: basic ${Buffer.from('x-access-token:s3cr3t').toString('base64')}`;
      expect(readFileSync(join(tmp, 'git-calls'), 'utf8')).toContain(`http.extraheader=${header} clone`);
      expect(readFileSync(join(build, 'widgets', '.git', 'config'), 'utf8')).not.toContain('s3cr3t');
    });

    it('records a failing setup command and carries on', () => {
      setup();
      const results = runAll(
        allSteps({
          repoDir: 'widgets',
          cloneUrl: `file://${origin}`,
          setupCommands: ['exit 3', 'touch second-ran'],
          marker: { path: repoSetupMarkerPath('widgets'), content: 'sha256:x' },
          continueOnFailure: true,
          retryDelaySeconds: 0,
        }),
      );
      expect(results.filter(result => result.step === 'setup').map(result => [result.status, result.exitCode])).toEqual(
        [
          ['failed', 3],
          ['ok', undefined],
        ],
      );
      expect(readFileSync(join(build, SETUP_FAILED_MARKER_PATH), 'utf8')).toBe('widgets\n');
      expect(existsSync(join(build, 'widgets', 'second-ran'))).toBe(true);
    });

    it('records a commit that cannot be fetched and skips the setup', () => {
      setup();
      const results = runAll(repoSteps('widgets', `file://${origin}`, 'f'.repeat(40)));
      expect(results.map(({ step, status }) => [step, status])).toEqual([
        ['clone', 'ok'],
        ['checkout', 'failed'],
      ]);
      expect(readFileSync(join(build, repoCloneFailedPath('widgets')), 'utf8')).not.toBe('');
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(false);
      expect(existsSync(join(build, repoSetupMarkerPath('widgets')))).toBe(false);
    });

    it('clones again in the checkout step when a cached clone step had failed', () => {
      setup();
      const [clone, ...rest] = repoSteps('widgets', `file://${origin}`);
      // The clone step's earlier failure is what a cached build layer carries.
      mkdirSync(join(build, CLONE_FAILED_MARKER_DIR), { recursive: true });
      writeFileSync(join(build, repoCloneFailedPath('widgets')), 'no access');
      expect(clone).toBeDefined();
      expect(runAll(rest).map(({ step }) => step)).toEqual(['clone', 'checkout', 'setup']);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
      expect(existsSync(join(build, repoSetupMarkerPath('widgets')))).toBe(true);
    });
  });
});

describe('parseRepoResult', () => {
  it('reads a result wherever the provider put it in the log line', () => {
    expect(
      parseRepoResult(
        '[2026-12-07T21:41:38.000Z] [info] [builder 4/15] [stdout]: ::mastra-repo-result {"repo":"mastra","step":"clone","status":"ok"}',
      ),
    ).toEqual({ repo: 'mastra', step: 'clone', status: 'ok' });
  });

  it('ignores lines that only look like results', () => {
    expect(parseRepoResult('RUN printf ::mastra-repo-result {"repo"')).toBeUndefined();
    expect(parseRepoResult('::mastra-repo-result {"repo":"x","step":"deploy","status":"ok"}')).toBeUndefined();
    expect(parseRepoResult('::mastra-repo-result {"repo":"x","step":"clone","status":"maybe"}')).toBeUndefined();
    expect(parseRepoResult('plain output')).toBeUndefined();
  });
});
