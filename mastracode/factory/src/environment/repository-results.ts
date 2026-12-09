import { parseRepoResult } from '@internal/workspace';
import type { RepoResult } from '@internal/workspace';
import type { FactorySandbox, FactorySandboxContext } from '@mastra/core/workspace';
import { maskSandboxEnvValues } from '../sandbox/sandbox-env.js';
import { repositoryDirectoryName } from '../sandbox/workdir.js';
import type { SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { redactCredentials } from './build.js';
import type { SessionEnvironment } from './session-environment.js';

/** Pages of a build's log read for repository results; at 100 lines a page, about 5,000 lines. */
const MAX_RESULT_LOG_PAGES = 50;

/** The badge error for a repository the environment build couldn't clone. */
export function cloneFailureMessage(gitError: string): string {
  return redactCredentials(
    `The environment build couldn't clone this repository, so its setup command didn't run: ${gitError}`,
  );
}

/** How many of a failed setup command's last output lines its badge shows. */
const SETUP_OUTPUT_LINES = 5;

/** `[builder 11/14] [stderr]: text` → the step and the stream it wrote to. */
const STEP_OUTPUT = /\[builder (\d+)\/\d+\] \[(stdout|stderr)\]: (.*)$/;
const STEP = /\[builder (\d+)\/\d+\]/;

function setupFailureMessage(result: RepoResult, output: Array<{ stream: string; text: string }> = []): string {
  const stderr = output.filter(line => line.stream === 'stderr');
  const tail = (stderr.length ? stderr : output)
    .slice(-SETUP_OUTPUT_LINES)
    .map(line => line.text)
    .join('\n');
  const head =
    result.exitCode === undefined ? 'Setup command failed' : `Setup command exited with code ${result.exitCode}`;
  return redactCredentials(tail ? `${head}: ${tail}` : `${head}.`);
}

/**
 * Each repository's outcome in one build, keyed by clone directory: failed
 * when the last result of any of its steps failed. A failed setup's error is
 * its exit code and the last lines it wrote, preferring stderr. A repository
 * whose steps were all cached printed nothing, so it has no entry and keeps
 * its badge.
 */
export function repositoryOutcomes(
  lines: string[],
): Map<string, { status: 'configured' | 'failed'; error: string | null }> {
  const latest = new Map<string, Map<RepoResult['step'], RepoResult>>();
  const output = new Map<string, Array<{ stream: string; text: string }>>();
  const setupOutput = new Map<string, Array<{ stream: string; text: string }>>();
  for (const line of lines) {
    const result = parseRepoResult(line);
    if (!result) {
      const match = STEP_OUTPUT.exec(line);
      if (match) {
        const step = output.get(match[1]!) ?? [];
        step.push({ stream: match[2]!, text: match[3]! });
        output.set(match[1]!, step);
      }
      continue;
    }
    const steps = latest.get(result.repo) ?? new Map();
    steps.set(result.step, result);
    latest.set(result.repo, steps);
    const step = STEP.exec(line)?.[1];
    if (result.step === 'setup' && step) setupOutput.set(result.repo, output.get(step) ?? []);
  }
  const outcomes = new Map<string, { status: 'configured' | 'failed'; error: string | null }>();
  for (const [repo, steps] of latest) {
    const checkout = [steps.get('clone'), steps.get('checkout')].find(result => result?.status === 'failed');
    const setup = steps.get('setup');
    if (checkout) {
      outcomes.set(repo, { status: 'failed', error: cloneFailureMessage(checkout.error ?? 'git failed.') });
    } else if (setup?.status === 'failed') {
      outcomes.set(repo, { status: 'failed', error: setupFailureMessage(setup, setupOutput.get(repo)) });
    } else {
      outcomes.set(repo, { status: 'configured', error: null });
    }
  }
  return outcomes;
}

/**
 * Reads a finished build's log and sets each environment repository's build
 * badge from the result lines its steps printed. Best effort: a log that
 * can't be read leaves the badges as they were, and a log too long to read to
 * the end only records failures, since a later step may have failed unseen.
 */
export async function recordBuildRepositoryResults(args: {
  builds: NonNullable<FactorySandbox['builds']>;
  ctx: FactorySandboxContext;
  settings: Record<string, unknown>;
  buildId: string;
  orgId: string;
  environment: SessionEnvironment;
  storage: Pick<SourceControlStorageHandle, 'projectRepositories'>;
}): Promise<void> {
  const { builds, ctx, settings, buildId, orgId, environment, storage } = args;
  const lines: string[] = [];
  let complete = false;
  for (let page = 0; page < MAX_RESULT_LOG_PAGES; page++) {
    const read = await builds.get(ctx, settings, buildId, { logsOffset: lines.length });
    const logs = read.logs ?? [];
    if (logs.length === 0) {
      complete = true;
      break;
    }
    lines.push(...logs);
  }
  const outcomes = repositoryOutcomes(lines);
  for (const repo of environment.repos) {
    const outcome = outcomes.get(repositoryDirectoryName(repo.slug));
    if (!outcome || (!complete && outcome.status !== 'failed')) continue;
    await storage.projectRepositories.setBuildStatus({
      orgId,
      id: repo.projectRepositoryId,
      status: outcome.status,
      error: outcome.error === null ? null : maskSandboxEnvValues(outcome.error, ctx.buildEnv).slice(-2000),
    });
  }
}
