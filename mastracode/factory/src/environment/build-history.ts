import type { FactorySandboxBuild, FactorySandboxContext } from '@mastra/core/workspace';
import { maskSandboxEnvValues } from '../sandbox/sandbox-env.js';
import { environmentBuildContextWithEnv, redactCredentials, resolveEnvironmentHeads } from './build.js';
import type { EnvironmentBuildDeps } from './build.js';
import { resolveProjectEnvironment } from './session-environment.js';

export interface EnvironmentBuildReadContext {
  ctx: FactorySandboxContext;
  settings: Record<string, unknown>;
}

/**
 * The context a status or history read hands the provider. Heads come from
 * the stored last attempt (the build being read was pinned to them), else
 * the active template, so a read never calls GitHub; before the first build
 * they are resolved live once.
 */
export async function readEnvironmentBuildContext(
  deps: Pick<EnvironmentBuildDeps, 'projects' | 'sourceControl' | 'sandboxEnvs'>,
  projectId: string,
): Promise<EnvironmentBuildReadContext | undefined> {
  const sourceControl = deps.sourceControl;
  if (!sourceControl) return undefined;
  const project = await deps.projects.getById({ id: projectId });
  if (!project) return undefined;
  const environment = await resolveProjectEnvironment(sourceControl.storage, project, deps.projects);
  const heads =
    project.lastBuildHeads ??
    project.activeTemplateHeads ??
    (await resolveEnvironmentHeads(sourceControl, project, environment));
  return {
    ctx: (
      await environmentBuildContextWithEnv(project, environment, heads, sourceControl.versionControl, deps.sandboxEnvs)
    ).ctx,
    settings: environment.settings,
  };
}

/**
 * Provider output is shown to the user; strip any clone credential and any
 * Build variable value from it first.
 */
export function redactBuild<T extends { error?: string; logs?: string[] }>(
  build: T,
  buildEnv?: Record<string, string>,
): T {
  const redact = (text: string) => maskSandboxEnvValues(redactCredentials(text), buildEnv);
  return {
    ...build,
    ...(build.error !== undefined ? { error: redact(build.error) } : {}),
    ...(build.logs ? { logs: build.logs.map(redact) } : {}),
  };
}

/** The environment's past builds, newest first and redacted; `undefined` when the sandbox keeps no history. */
export async function listEnvironmentBuilds(
  deps: Pick<EnvironmentBuildDeps, 'sandbox' | 'projects' | 'sourceControl' | 'sandboxEnvs'>,
  projectId: string,
): Promise<FactorySandboxBuild[] | undefined> {
  const sandboxBuilds = deps.sandbox?.builds;
  if (!sandboxBuilds?.list) return undefined;
  const read = await readEnvironmentBuildContext(deps, projectId);
  if (!read) return undefined;
  const builds = await sandboxBuilds.list(read.ctx, read.settings);
  return builds.map(build => redactBuild(build, read.ctx.buildEnv));
}
