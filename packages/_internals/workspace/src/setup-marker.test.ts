import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  guardedSetupCommand,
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
      `( cd "x" && sh -c 'pnpm i && pnpm build' ) || { mkdir -p ".mastra-sandbox" && grep -qxF -- 'x' ".mastra-sandbox/setup-failed" 2>/dev/null || printf '%s\\n' 'x' >> ".mastra-sandbox/setup-failed"; }`,
    );
  });

  describe('executed in a shell', () => {
    let tmp: string;
    const run = (cmd: string) => execFileSync('sh', ['-c', cmd], { cwd: tmp, stdio: 'pipe' });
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
      expect(out.toString()).toBe("it's");
      expect(existsSync(failed())).toBe(false);
    });

    it('survives a command that ends in a shell comment', () => {
      setup('x');
      const out = run(guardedSetupCommand({ repoDir: 'x', command: 'echo hi # note', continueOnFailure: true }));
      expect(out.toString()).toBe('hi\n');
      expect(existsSync(failed())).toBe(false);
    });

    it('runs the command inside the repo dir', () => {
      setup('x');
      const out = run(guardedSetupCommand({ repoDir: 'x', command: 'basename "$PWD"', continueOnFailure: true }));
      expect(out.toString()).toBe('x\n');
    });

    it('fails the step itself when the guard is off', () => {
      setup('x');
      expect(() => run(guardedSetupCommand({ repoDir: 'x', command: 'exit 7', continueOnFailure: false }))).toThrow();
      expect(existsSync(failed())).toBe(false);
    });
  });
});

describe('guardedRepoSteps', () => {
  const steps = (continueOnFailure: boolean, overrides: Partial<Parameters<typeof guardedRepoSteps>[0]> = {}) =>
    guardedRepoSteps({
      repoDir: 'x',
      cloneCommand: 'git clone origin x',
      pinCommands: ['git -C "x" fetch origin abc', 'git -C "x" checkout abc'],
      setupCommands: ['pnpm i'],
      markerCommand: 'write-marker',
      continueOnFailure,
      ...overrides,
    });

  it('is the plain steps when the guard is off', () => {
    expect(steps(false)).toEqual([
      'git clone origin x',
      'git -C "x" fetch origin abc',
      'git -C "x" checkout abc',
      'cd "x" && pnpm i',
      'write-marker',
    ]);
  });

  it('rejects a repo dir that would need shell quoting', () => {
    expect(() => steps(true, { repoDir: 'a b' })).toThrow(TypeError);
  });

  it('keeps every step on one line', () => {
    for (const step of steps(true)) expect(step).not.toContain('\n');
  });

  describe('executed in a shell against real git', () => {
    let tmp: string;
    let build: string;
    let origin: string;
    let head: string;
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
        .toString()
        .trim();
    // Each step runs in a fresh shell at the build cwd and must exit 0, like a template build step.
    const runAll = (list: string[]) => {
      for (const step of list) execFileSync('sh', ['-c', step], { cwd: build, stdio: 'pipe' });
    };
    const repoSteps = (repoDir: string, url: string, sha = head) =>
      guardedRepoSteps({
        repoDir,
        cloneCommand: `git clone --depth=1 --single-branch '${url}' '${repoDir}'`,
        pinCommands: [`git -C "${repoDir}" fetch origin ${sha}`, `git -C "${repoDir}" checkout ${sha}`],
        setupCommands: ['touch setup-ran'],
        markerCommand: setupMarkerCommand('sha256:x', repoSetupMarkerPath(repoDir)),
        continueOnFailure: true,
        retryDelaySeconds: 0,
      });

    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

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

    it('clones, pins, sets up and marks a reachable repository, recording no failure', () => {
      setup();
      runAll(repoSteps('widgets', `file://${origin}`));
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
      expect(existsSync(join(build, repoSetupMarkerPath('widgets')))).toBe(true);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, `${repoCloneFailedPath('widgets')}.err`))).toBe(false);
    });

    it("records why a repository couldn't be cloned, skips its setup and marker, and leaves the others alone", () => {
      setup();
      runAll([...repoSteps('gone', `file://${join(tmp, 'missing')}`), ...repoSteps('widgets', `file://${origin}`)]);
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
      // Fails once, like a network blip, then clones.
      const flaky = `[ -e blip ] && git clone --depth=1 --single-branch 'file://${origin}' 'widgets' || { touch blip; echo blip >&2; false; }`;
      runAll(
        guardedRepoSteps({
          repoDir: 'widgets',
          cloneCommand: flaky,
          // No pin step, which would clone again on its own.
          pinCommands: [],
          setupCommands: ['touch setup-ran'],
          markerCommand: setupMarkerCommand('sha256:x', repoSetupMarkerPath('widgets')),
          continueOnFailure: true,
          retryDelaySeconds: 0,
        }),
      );
      expect(existsSync(join(build, 'blip'))).toBe(true);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
    });

    it('records a commit that cannot be fetched and skips the setup', () => {
      setup();
      runAll(repoSteps('widgets', `file://${origin}`, 'f'.repeat(40)));
      expect(readFileSync(join(build, repoCloneFailedPath('widgets')), 'utf8')).not.toBe('');
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(false);
      expect(existsSync(join(build, repoSetupMarkerPath('widgets')))).toBe(false);
    });

    it('clones again in the pin step when a cached clone step had failed', () => {
      setup();
      const [clone, ...rest] = repoSteps('widgets', `file://${origin}`);
      // The clone step's earlier failure is what a cached build layer carries.
      mkdirSync(join(build, CLONE_FAILED_MARKER_DIR), { recursive: true });
      writeFileSync(join(build, repoCloneFailedPath('widgets')), 'no access');
      expect(clone).toBeDefined();
      runAll(rest);
      expect(existsSync(join(build, repoCloneFailedPath('widgets')))).toBe(false);
      expect(existsSync(join(build, 'widgets', 'setup-ran'))).toBe(true);
      expect(existsSync(join(build, repoSetupMarkerPath('widgets')))).toBe(true);
    });
  });
});
