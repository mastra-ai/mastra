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

const SETUP_FAILED_MESSAGE = 'The setup command failed in the environment build.';

/**
 * Each repository's outcome in one build, keyed by clone directory: failed
 * when the last result of any of its steps failed. A repository whose steps
 * were all cached printed nothing, so it has no entry and keeps its badge.
 */
export function repositoryOutcomes(
  lines: string[],
): Map<string, { status: 'configured' | 'failed'; error: string | null }> {
  const latest = new Map<string, Map<RepoResult['step'], RepoResult>>();
  for (const line of lines) {
    const result = parseRepoResult(line);
    if (!result) continue;
    const steps = latest.get(result.repo) ?? new Map();
    steps.set(result.step, result);
    latest.set(result.repo, steps);
  }
  const outcomes = new Map<string, { status: 'configured' | 'failed'; error: string | null }>();
  for (const [repo, steps] of latest) {
    const checkout = [steps.get('clone'), steps.get('fetch'), steps.get('checkout')].find(
      result => result?.status === 'failed',
    );
    const setup = steps.get('setup');
    if (checkout) {
      outcomes.set(repo, { status: 'failed', error: cloneFailureMessage(checkout.error ?? 'git failed.') });
    } else if (setup?.status === 'failed') {
      outcomes.set(repo, { status: 'failed', error: SETUP_FAILED_MESSAGE });
    } else {
      outcomes.set(repo, { status: 'configured', error: null });
    }
  }
  return outcomes;
}

/**
 * Reads a finished build's log and sets each environment repository's build
 * badge from the result lines its steps printed. Best effort: a log that
 * can't be read leaves the badges as they were.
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
  for (let page = 0; page < MAX_RESULT_LOG_PAGES; page++) {
    const read = await builds.get(ctx, settings, buildId, { logsOffset: lines.length });
    const logs = read.logs ?? [];
    if (logs.length === 0) break;
    lines.push(...logs);
  }
  const outcomes = repositoryOutcomes(lines);
  for (const repo of environment.repos) {
    const outcome = outcomes.get(repositoryDirectoryName(repo.slug));
    if (!outcome) continue;
    await storage.projectRepositories.setBuildStatus({
      orgId,
      id: repo.projectRepositoryId,
      status: outcome.status,
      error: outcome.error === null ? null : maskSandboxEnvValues(outcome.error, ctx.buildEnv).slice(-2000),
    });
  }
}
