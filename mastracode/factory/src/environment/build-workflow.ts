/**
 * The `factory-environment-build` workflow: step one decides and starts a
 * build (`runEnvironmentBuild`), step two polls the provider until the build
 * settles and pins the active template on the project row. Registered by
 * `MastraFactory.prepare()` only when the sandbox has `builds`, and driven by
 * the Build now route, the per-project cron schedule, the GitHub push
 * hand-off and saved template inputs.
 */

import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { maskSandboxEnvValues } from '../sandbox/sandbox-env.js';
import {
  ENVIRONMENT_BUILD_TRIGGERS,
  environmentBuildContextWithEnv,
  errorReason,
  MAX_BUILD_WAIT_MS,
  redactCredentials,
  runEnvironmentBuild,
} from './build.js';
import type { EnvironmentBuildDeps, EnvironmentBuildOutcome } from './build.js';
import { recordBuildRepositoryResults } from './repository-results.js';
import { resolveProjectEnvironment } from './session-environment.js';

export const ENVIRONMENT_BUILD_WORKFLOW_ID = 'factory-environment-build';
export const DEFAULT_BUILD_POLL_MS = 15_000;

export const environmentBuildInputSchema = z.object({
  projectId: z.string().min(1),
  trigger: z.enum(ENVIRONMENT_BUILD_TRIGGERS),
});

const startOutputSchema = z.object({
  projectId: z.string(),
  outcome: z.enum(['started', 'skipped', 'unavailable', 'failed']),
  buildId: z.string().optional(),
  templateId: z.string().optional(),
  reason: z.string().optional(),
  heads: z.record(z.string(), z.string()).optional(),
});

export const environmentBuildOutputSchema = z.object({
  outcome: z.enum(['started', 'skipped', 'unavailable', 'failed']),
  buildId: z.string().optional(),
  templateId: z.string().optional(),
  reason: z.string().optional(),
  /** Where the started build ended: `ready`, `failed`, or `unknown` when the provider lost it or the wait ran out. */
  status: z.enum(['ready', 'failed', 'unknown']).optional(),
});

export type EnvironmentBuildWorkflowResult = z.infer<typeof environmentBuildOutputSchema>;

export interface EnvironmentBuildWorkflowOptions {
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxWaitMs?: number;
  /** Called with the first step's answer so a caller can return it without waiting for the poll. */
  onStart?: (runId: string, outcome: EnvironmentBuildOutcome) => void;
  /** Called once a run is over, whoever started it (a route, the scheduler or a hand-off). */
  onSettled?: (projectId: string, result: EnvironmentBuildWorkflowResult) => void;
  /** How the workflow stores new runs (`1` or `2`). Defaults to `1`. @experimental */
  storageVersion?: 1 | 2;
}

export function createEnvironmentBuildWorkflow(
  deps: EnvironmentBuildDeps,
  options: EnvironmentBuildWorkflowOptions = {},
) {
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? DEFAULT_BUILD_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? MAX_BUILD_WAIT_MS;
  const now = deps.now ?? (() => new Date());

  const start = createStep({
    id: 'start',
    inputSchema: environmentBuildInputSchema,
    outputSchema: startOutputSchema,
    execute: async ({ inputData, runId }) => {
      const outcome = await runEnvironmentBuild(deps, inputData);
      options.onStart?.(runId, outcome);
      return { projectId: inputData.projectId, ...outcome };
    },
  });

  // Polls a started build until it settles and pins its template.
  const pollUntilSettled = async (
    inputData: z.infer<typeof startOutputSchema>,
  ): Promise<EnvironmentBuildWorkflowResult> => {
    const { projectId, heads, ...result } = inputData;
    if (result.outcome !== 'started' || !result.buildId || !heads) return result;
    const started = { ...result, buildId: result.buildId };
    const startedAt = now().getTime();
    for (;;) {
      const checked = await checkEnvironmentBuild(deps, { projectId, heads, started });
      if (checked.status !== 'pending') return checked;
      if (now().getTime() - startedAt >= maxWaitMs) {
        return { ...result, status: 'unknown', reason: 'Build wait timed out.' };
      }
      await sleep(pollMs);
    }
  };

  const awaitBuild = createStep({
    id: 'await-build',
    inputSchema: startOutputSchema,
    outputSchema: environmentBuildOutputSchema,
    execute: async ({ inputData }): Promise<EnvironmentBuildWorkflowResult> => {
      const settled = await pollUntilSettled(inputData);
      options.onSettled?.(inputData.projectId, settled);
      return settled;
    },
  });

  return createWorkflow({
    id: ENVIRONMENT_BUILD_WORKFLOW_ID,
    inputSchema: environmentBuildInputSchema,
    outputSchema: environmentBuildOutputSchema,
    options: { storageVersion: options.storageVersion ?? 1 },
  })
    .then(start)
    .then(awaitBuild)
    .commit();
}

/** A started build to check: the start step's answer plus the heads it pins. */
export interface StartedEnvironmentBuild {
  projectId: string;
  heads: Record<string, string>;
  started: EnvironmentBuildWorkflowResult & { buildId: string };
}

/**
 * Reads a started build's status once. A ready build pins its template on the
 * project row (skipped when a newer run replaced `last_build_id`); `pending`
 * means it is still running and the caller decides when to read again.
 */
export async function checkEnvironmentBuild(
  deps: EnvironmentBuildDeps,
  { projectId, heads, started }: StartedEnvironmentBuild,
): Promise<EnvironmentBuildWorkflowResult | { status: 'pending' }> {
  const builds = deps.sandbox?.builds;
  const project = await deps.projects.getById({ id: projectId });
  const sourceControl = deps.sourceControl;
  if (!builds || !sourceControl || !project) return { ...started, status: 'unknown' };
  const environment = await resolveProjectEnvironment(sourceControl.storage, project);
  const { ctx } = await environmentBuildContextWithEnv(
    project,
    environment,
    heads,
    sourceControl.versionControl,
    deps.sandboxEnvs,
  );
  // Badges come from the steps that ran in this build; reading them never changes the build's outcome.
  const recordRepositories = async () => {
    try {
      await recordBuildRepositoryResults({
        builds,
        ctx,
        settings: environment.settings,
        buildId: started.buildId,
        orgId: project.orgId,
        environment,
        storage: sourceControl.storage,
      });
    } catch (error) {
      deps.logger?.info('environment build repository results not recorded', {
        factoryProjectId: project.id,
        buildId: started.buildId,
        reason: maskSandboxEnvValues(errorReason(error), ctx.buildEnv),
      });
    }
  };
  try {
    const build = await builds.get(ctx, environment.settings, started.buildId);
    if (build.status === 'ready' || build.status === 'failed') await recordRepositories();
    if (build.status === 'ready') {
      const templateId = build.templateId ?? started.templateId ?? started.buildId;
      const pinned = await deps.projects.pinActiveTemplate({
        id: project.id,
        buildId: started.buildId,
        templateId,
        heads,
      });
      deps.logger?.info(pinned ? 'environment build ready' : 'environment build ready but superseded', {
        factoryProjectId: project.id,
        templateId,
      });
      return { ...started, templateId, status: 'ready' };
    }
    if (build.status === 'failed' || build.status === 'unknown') {
      const reason = build.error ? maskSandboxEnvValues(redactCredentials(build.error), ctx.buildEnv) : undefined;
      deps.logger?.info('environment build did not complete', {
        factoryProjectId: project.id,
        buildId: started.buildId,
        status: build.status,
        ...(reason ? { reason } : {}),
      });
      return { ...started, status: build.status, ...(reason ? { reason } : {}) };
    }
    return { status: 'pending' };
  } catch (error) {
    const reason = maskSandboxEnvValues(errorReason(error), ctx.buildEnv);
    deps.logger?.info('environment build status read failed', { factoryProjectId: project.id, reason });
    return { ...started, status: 'unknown', reason };
  }
}
