import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedRepoSteps, repoHelperInstallCommand, repoSetupMarkerPath } from '@internal/workspace';
import type { FactorySandbox, FactorySandboxContext } from '@mastra/core/workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordBuildRepositoryResults } from './repository-results.js';
import type { SessionEnvironment } from './session-environment.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    .toString()
    .trim();

/**
 * Runs each repository's template build steps in a real shell against real
 * git, and returns the log the way E2B reports it: one line per output line,
 * tagged with its builder step.
 */
function buildLog(build: string, repos: Array<{ dir: string; url: string; setup: string }>): string[] {
  const steps = [
    repoHelperInstallCommand(),
    ...repos.flatMap(({ dir, url, setup }) =>
      Object.values(
        guardedRepoSteps({
          repoDir: dir,
          cloneUrl: url,
          setupCommands: [setup],
          marker: { path: repoSetupMarkerPath(dir), content: 'sha256:x' },
          continueOnFailure: true,
          retryDelaySeconds: 0,
        }),
      ).flat(),
    ),
  ];
  const lines: string[] = [];
  steps.forEach((step, index) => {
    const tag = `[2026-12-07T21:41:39.000Z] [info] [builder ${index + 1}/${steps.length}]`;
    lines.push(`[2026-12-07T21:41:38.000Z] [info] [builder ${index + 1}/${steps.length}] RUN ${step.slice(0, 40)}`);
    const run = spawnSync('sh', ['-c', step], { cwd: build, encoding: 'utf8' });
    for (const [stream, text] of [
      ['stdout', run.stdout],
      ['stderr', run.stderr],
    ] as const) {
      for (const line of text.split('\n').filter(Boolean)) lines.push(`${tag} [${stream}]: ${line}`);
    }
  });
  return lines;
}

/** Serves a log the way providers do: up to 100 lines a read, from `logsOffset`. */
function builds(log: string[]): NonNullable<FactorySandbox['builds']> {
  return {
    start: async () => ({ buildId: 'build-1', status: 'building' }),
    get: async (_ctx, _settings, buildId, options) => ({
      buildId,
      status: 'ready',
      ...(options?.logsOffset === undefined ? {} : { logs: log.slice(options.logsOffset, options.logsOffset + 100) }),
    }),
  };
}

const environment = (slugs: string[]): SessionEnvironment => ({
  factoryName: 'Widgets',
  repos: slugs.map((slug, index) => ({
    projectRepositoryId: `link-${index + 1}`,
    repositoryId: `repo-${index + 1}`,
    slug,
    defaultBranch: 'main',
    templateBranch: 'main',
    position: index,
    setupCommand: 'true',
    teardownCommand: undefined,
  })),
  workspaceSetupCommand: undefined,
  workingDirectory: undefined,
  settings: {},
});

describe('recordBuildRepositoryResults', () => {
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function setup() {
    tmp = mkdtempSync(join(tmpdir(), 'repo-results-'));
    const origin = join(tmp, 'origin');
    const build = join(tmp, 'build');
    mkdirSync(origin);
    mkdirSync(build);
    git(origin, 'init', '-q', '-b', 'main');
    git(origin, '-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one');
    return { origin, build };
  }

  it("sets each repository's badge from the result lines its build steps printed", async () => {
    const { origin, build } = setup();
    const log = buildLog(build, [
      { dir: 'hello', url: `file://${origin}`, setup: 'echo ready' },
      { dir: 'docs', url: `file://${join(tmp, 'missing')}`, setup: 'echo never' },
      { dir: 'legacy', url: `file://${origin}`, setup: 'echo reading config && cat site.config.json' },
      { dir: 'quiet', url: `file://${origin}`, setup: 'exit 2' },
    ]);
    // Long enough that the results span several log pages.
    const padded = [...Array.from({ length: 250 }, (_, n) => `[builder 0/9] [stdout]: noise ${n}`), ...log];
    const setBuildStatus = vi.fn(async () => null);

    await recordBuildRepositoryResults({
      builds: builds(padded),
      ctx: { orgId: 'org-1', buildEnv: {} } as FactorySandboxContext,
      settings: {},
      buildId: 'build-1',
      orgId: 'org-1',
      environment: environment(['octocat/hello', 'octocat/docs', 'octocat/legacy', 'octocat/quiet', 'octocat/cached']),
      storage: { projectRepositories: { setBuildStatus } } as never,
    });

    const writes = setBuildStatus.mock.calls.map(call => call[0] as Record<string, unknown>);
    expect(writes).toEqual([
      { orgId: 'org-1', id: 'link-1', status: 'configured', error: null },
      {
        orgId: 'org-1',
        id: 'link-2',
        status: 'failed',
        error: expect.stringMatching(
          /^The environment build couldn't clone this repository, so its setup command didn't run: .*Could not read from remote repository/,
        ),
      },
      // Its own error output, not the echo before it.
      {
        orgId: 'org-1',
        id: 'link-3',
        status: 'failed',
        error: 'Setup command exited with code 1: cat: site.config.json: No such file or directory',
      },
      // Printed nothing, so only its exit code.
      { orgId: 'org-1', id: 'link-4', status: 'failed', error: 'Setup command exited with code 2.' },
      // Its steps were cached, so they printed nothing and its badge stays as it was.
    ]);
  });

  it("doesn't call a repository configured when the log is too long to reach its setup result", async () => {
    const { origin, build } = setup();
    const log = buildLog(build, [{ dir: 'hello', url: `file://${origin}`, setup: 'exit 1' }]);
    // The clone's result comes first; the setup's failure lies past the last page read.
    const setupAt = log.findIndex(line => line.includes('"step":"setup"'));
    expect(setupAt).toBeGreaterThan(0);
    const noise = Array.from({ length: 5_000 }, (_, n) => `[builder 3/9] [stdout]: noise ${n}`);
    const setBuildStatus = vi.fn(async () => null);

    await recordBuildRepositoryResults({
      builds: builds([...log.slice(0, setupAt), ...noise, ...log.slice(setupAt)]),
      ctx: { orgId: 'org-1', buildEnv: {} } as FactorySandboxContext,
      settings: {},
      buildId: 'build-1',
      orgId: 'org-1',
      environment: environment(['octocat/hello']),
      storage: { projectRepositories: { setBuildStatus } } as never,
    });

    expect(setBuildStatus).not.toHaveBeenCalled();
  });

  it('masks build variable values in a clone error', async () => {
    const { build } = setup();
    const log = buildLog(build, [{ dir: 'docs', url: 'file:///nowhere/s3cr3t-value', setup: 'true' }]);
    const setBuildStatus = vi.fn(async () => null);

    await recordBuildRepositoryResults({
      builds: builds(log),
      ctx: { orgId: 'org-1', buildEnv: { DOCS_TOKEN: 's3cr3t-value' } } as unknown as FactorySandboxContext,
      settings: {},
      buildId: 'build-1',
      orgId: 'org-1',
      environment: environment(['octocat/docs']),
      storage: { projectRepositories: { setBuildStatus } } as never,
    });

    const error = (setBuildStatus.mock.calls[0]?.[0] as { error: string }).error;
    expect(error).toContain('nowhere');
    expect(error).not.toContain('s3cr3t-value');
  });
});
