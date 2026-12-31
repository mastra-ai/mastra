import { describe, expect, it } from 'vitest';
import { pairRepoResults, parseBuildLogLine } from './build-log-line';

const DIGEST = 'f'.repeat(64);

describe('parseBuildLogLine', () => {
  it('reads an E2B step line: time, level, step and command, without the layer digest', () => {
    expect(
      parseBuildLogLine(`[2026-12-07T18:36:31.123Z] [info] [builder 8/15] RUN gh auth status [${DIGEST}]`),
    ).toEqual({
      kind: 'step',
      at: Date.parse('2026-12-07T18:36:31.123Z'),
      level: 'info',
      label: 'Step 8/15',
      step: { index: '8', total: '15' },
      text: 'RUN gh auth status',
    });
  });

  it('reads a repository step that also writes its setup marker', () => {
    const line = parseBuildLogLine(
      `[info] [builder 9/15] RUN MASTRA_REPO_MARKER_PATH=".mastra-sandbox/repos/site" MASTRA_REPO_MARKER='sha256:ab' sh .mastra-sandbox/mastra-repo setup site 'pnpm i' [${DIGEST}]`,
    );
    expect(line.repoStep).toEqual({ action: 'setup', repo: 'site', args: ['pnpm i'] });
  });

  it('marks a cached step and names the base image', () => {
    expect(parseBuildLogLine(`[info] CACHED [builder 3/15] WORKDIR /workspace [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Step 3/15',
      step: { index: '3', total: '15' },
      cached: true,
      text: 'WORKDIR /workspace',
    });
    expect(parseBuildLogLine(`[info] CACHED [base] DEFAULT USER user [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Base',
      cached: true,
      text: 'DEFAULT USER user',
    });
  });

  it("reads a command's output under its step, without the stream prefix", () => {
    expect(parseBuildLogLine('[info] [builder 7/15] [stderr]: You are not logged into any GitHub hosts')).toEqual({
      kind: 'stderr',
      level: 'info',
      label: 'Step 7/15',
      step: { index: '7', total: '15' },
      text: 'You are not logged into any GitHub hosts',
    });
    expect(parseBuildLogLine('[info] [builder 7/15] [stdout]: rig-check-4')).toMatchObject({
      kind: 'stdout',
      text: 'rig-check-4',
    });
  });

  it("reads E2B's finishing phases and their output", () => {
    expect(parseBuildLogLine('[info] [certs] [stderr]: rehash: warning: skipping ca-certificates.crt')).toEqual({
      kind: 'stderr',
      level: 'info',
      label: 'Certs',
      text: 'rehash: warning: skipping ca-certificates.crt',
    });
    expect(parseBuildLogLine(`[info] [optimize] Optimizing template [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Optimize',
      text: 'Optimizing template',
    });
  });

  it('keeps any other line as written, minus terminal color codes', () => {
    expect(parseBuildLogLine('[error] Build failed: \u001b[31mexit status 1\u001b[0m')).toEqual({
      kind: 'plain',
      level: 'error',
      text: 'Build failed: exit status 1',
    });
    expect(parseBuildLogLine('[debug] Uploading layer: c4d0e9eb [x]')).toEqual({
      kind: 'plain',
      level: 'debug',
      text: 'Uploading layer: c4d0e9eb [x]',
    });
  });

  it('reads a repository result line the template printed', () => {
    expect(
      parseBuildLogLine(
        '[2026-12-07T21:41:38.000Z] [info] [builder 4/15] [stdout]: ::mastra-repo-result {"repo":"docs","step":"clone","status":"failed","error":"fatal: repository not found"}',
      ),
    ).toMatchObject({
      kind: 'result',
      label: 'Step 4/15',
      result: { repo: 'docs', step: 'clone', status: 'failed', error: 'fatal: repository not found' },
    });
    expect(
      parseBuildLogLine(
        '[builder 4/15] [stdout]: ::mastra-repo-result {"repo":"mastra","step":"clone","status":"ok","path":"/home/user/mastra","url":"https://github.com/mastra-ai/mastra"}',
      ).result,
    ).toEqual({
      repo: 'mastra',
      step: 'clone',
      status: 'ok',
      path: '/home/user/mastra',
      url: 'https://github.com/mastra-ai/mastra',
    });
    expect(parseBuildLogLine('[builder 4/15] [stdout]: ::mastra-repo-result {broken').kind).toBe('stdout');
  });

  it('reads a build helper step as its action and unquoted arguments', () => {
    expect(
      parseBuildLogLine(
        "[builder 7/15] RUN sh .mastra-sandbox/mastra-repo setup mastra 'sleep 30 && echo '\\''rig-check-4'\\'''",
      ).repoStep,
    ).toEqual({ action: 'setup', repo: 'mastra', args: ["sleep 30 && echo 'rig-check-4'"] });
    expect(
      parseBuildLogLine(
        "[builder 4/15] RUN sh .mastra-sandbox/mastra-repo clone mastra 'https://github.com/mastra-ai/mastra' GH_TOKEN_0",
      ).repoStep,
    ).toEqual({ action: 'clone', repo: 'mastra', args: ['https://github.com/mastra-ai/mastra', 'GH_TOKEN_0'] });
    expect(
      parseBuildLogLine('CACHED [builder 3/15] RUN : install the mastra-repo build helper && mkdir -p x').repoStep,
    ).toEqual({
      action: 'install',
      args: [],
    });
    expect(
      parseBuildLogLine(
        `[builder 14/14] RUN mkdir -p "$(dirname ".mastra-sandbox/workspace-setup")" && printf '%s' 'sha256:46a4' > ".mastra-sandbox/workspace-setup"`,
      ).repoStep,
    ).toEqual({ action: 'workspace-done', args: [] });
    expect(parseBuildLogLine('[builder 2/15] RUN pnpm install').repoStep).toBeUndefined();
  });

  it('reads the last workspace setup command, which also writes the workspace marker, as that command', () => {
    expect(
      parseBuildLogLine(
        `[builder 12/12] RUN mkdir -p "$(dirname ".mastra-sandbox/workspace-setup")" && printf '%s' 'sha256:46a4' > ".mastra-sandbox/workspace-setup" && pnpm -r build`,
      ).repoStep,
    ).toEqual({ action: 'workspace-setup', args: ['pnpm -r build'] });
  });

  it('pairs each helper step with the result it printed, and only that one', () => {
    const lines = pairRepoResults(
      [
        "[builder 4/9] RUN sh .mastra-sandbox/mastra-repo setup web 'exit 1'",
        '[builder 4/9] [stdout]: ::mastra-repo-result {"repo":"api","step":"setup","status":"ok"}',
        '[builder 4/9] [stdout]: ::mastra-repo-result {"repo":"web","step":"setup","status":"failed"}',
      ].map(parseBuildLogLine),
    );
    expect(lines[0]?.outcome).toEqual({ repo: 'web', step: 'setup', status: 'failed' });
    expect(lines.map(line => line.paired ?? false)).toEqual([false, false, true]);
  });

  it('names the plain RUN steps after the repository steps as workspace setup commands', () => {
    const lines = pairRepoResults(
      [
        '[2026-12-08T12:00:00Z] [info] [builder 2/5] RUN pnpm --version',
        "[2026-12-08T12:00:01Z] [info] [builder 3/5] RUN sh .mastra-sandbox/mastra-repo done mastra 'abc'",
        '[2026-12-08T12:00:02Z] [info] [builder 4/5] RUN pnpm -r build',
        '[2026-12-08T12:00:03Z] [info] [builder 5/5] RUN mkdir -p "$(dirname ".mastra-sandbox/workspace-setup")" && printf x > ".mastra-sandbox/workspace-setup"',
      ].map(parseBuildLogLine),
    );
    expect(lines.map(line => line.repoStep?.action)).toEqual([undefined, 'done', 'workspace-setup', 'workspace-done']);
    expect(lines[2]?.repoStep?.args).toEqual(['pnpm -r build']);
  });

  it("reads a failed setup's exit code from its result line", () => {
    expect(
      parseBuildLogLine(
        '[2026-12-08T12:00:00Z] [info] [builder 9/12] [stdout]: ::mastra-repo-result {"repo":"site","step":"setup","status":"failed","path":"/workspace/site","exitCode":3}',
      ).result,
    ).toEqual({ repo: 'site', step: 'setup', status: 'failed', path: '/workspace/site', exitCode: 3 });
  });
});
