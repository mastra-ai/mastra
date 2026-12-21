import type {
  EnvironmentBuild,
  EnvironmentBuildState,
  EnvironmentBuildTriggers,
  EnvironmentBuildTriggersPatch,
  EnvironmentLastBuild,
} from '@mastra/playground-ui/components/EnvironmentBuild';

/**
 * Browser-side helpers for a Factory's environment: the sandbox resources, the
 * ordered repository list with per-repository setup and the workspace setup
 * command. Mirrors the factory's `GET`/`PATCH /web/factory/projects/:id/environment`
 * contract.
 */

import { readJsonOrThrow } from './http';

export type EnvironmentRepositoryBuildStatus = 'unbuilt' | 'configured' | 'failed';

export interface FactoryEnvironmentRepository {
  projectRepositoryId: string;
  connectionId: string;
  repositoryId: string;
  /** Null when the repository row behind the link is missing. */
  slug: string | null;
  defaultBranch: string | null;
  position: number;
  inEnvironment: boolean;
  setupCommand: string | null;
  teardownCommand: string | null;
  lastBuildStatus: EnvironmentRepositoryBuildStatus;
  lastBuildError: string | null;
}

/** The host's FactorySandbox as the route describes it: provider id, settings JSON Schema, capabilities. */
export interface FactoryEnvironmentSandbox {
  provider: string;
  settingsSchema: Record<string, unknown>;
  capabilities: { template: boolean; builds: { available: boolean; history: boolean } };
}

/** When the environment builds on its own; present only when the sandbox can build. */
export type FactoryEnvironmentBuildTriggers = EnvironmentBuildTriggers;

export interface FactoryEnvironmentBuildStart {
  outcome: 'started' | 'skipped' | 'unavailable' | 'failed';
  buildId?: string;
  templateId?: string;
  reason?: string;
}

export interface FactoryEnvironmentPayload {
  sandbox: FactoryEnvironmentSandbox;
  /** Provider settings the user set; absent keys use the provider default. */
  settings: Record<string, unknown>;
  sandboxWorkingDirectory: string | null;
  workspaceSetupCommand: string | null;
  activeTemplateId: string | null;
  activeTemplateHeads: Record<string, string> | null;
  repositories: FactoryEnvironmentRepository[];
  buildTriggers?: FactoryEnvironmentBuildTriggers;
  build?: EnvironmentLastBuild | null;
}

export interface FactoryEnvironmentResponse {
  environment: FactoryEnvironmentPayload;
}

export interface FactoryEnvironmentRepositoryPatch {
  projectRepositoryId: string;
  position?: number;
  inEnvironment?: boolean;
  setupCommand?: string | null;
  teardownCommand?: string | null;
}

export interface FactoryEnvironmentPatch {
  sandboxWorkingDirectory?: string | null;
  /** Merged onto the stored settings; null removes a key. */
  settings?: Record<string, unknown | null>;
  workspaceSetupCommand?: string | null;
  /** Only accepted when the sandbox can build. */
  buildTriggers?: EnvironmentBuildTriggersPatch;
  /** Positions, when given, must be a permutation of 1..n over the listed repositories. */
  repositories?: FactoryEnvironmentRepositoryPatch[];
}

function environmentUrl(baseUrl: string, factoryProjectId: string): string {
  return `${baseUrl}/web/factory/projects/${encodeURIComponent(factoryProjectId)}/environment`;
}

export async function getFactoryEnvironment(
  baseUrl: string,
  factoryProjectId: string,
): Promise<FactoryEnvironmentPayload> {
  const res = await fetch(environmentUrl(baseUrl, factoryProjectId), {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const { environment } = await readJsonOrThrow<FactoryEnvironmentResponse>(res, 'Failed to load environment');
  return environment;
}

export async function patchFactoryEnvironment(
  baseUrl: string,
  factoryProjectId: string,
  input: FactoryEnvironmentPatch,
): Promise<FactoryEnvironmentResponse> {
  const res = await fetch(environmentUrl(baseUrl, factoryProjectId), {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  });
  return readJsonOrThrow<FactoryEnvironmentResponse>(res, 'Failed to save environment');
}

export async function requestEnvironmentBuild(
  baseUrl: string,
  factoryProjectId: string,
): Promise<FactoryEnvironmentBuildStart> {
  const res = await fetch(`${environmentUrl(baseUrl, factoryProjectId)}/build`, {
    method: 'POST',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  return readJsonOrThrow<FactoryEnvironmentBuildStart>(res, 'Failed to start the build');
}

export async function listEnvironmentBuilds(baseUrl: string, factoryProjectId: string): Promise<EnvironmentBuild[]> {
  const res = await fetch(`${environmentUrl(baseUrl, factoryProjectId)}/builds`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const { builds } = await readJsonOrThrow<{ builds: EnvironmentBuild[] }>(res, 'Failed to load builds');
  return builds;
}

/**
 * The build id may be composite (E2B: `<templateId>:<buildId>`), so it travels encoded.
 * With `logsOffset`, the build also carries one page of its log from that line.
 */
export async function getEnvironmentBuild(
  baseUrl: string,
  factoryProjectId: string,
  buildId: string,
  options: { logsOffset?: number } = {},
): Promise<EnvironmentBuild> {
  const query = options.logsOffset === undefined ? '' : `?logsOffset=${options.logsOffset}`;
  const url = `${environmentUrl(baseUrl, factoryProjectId)}/builds/${encodeURIComponent(buildId)}${query}`;
  const res = await fetch(url, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const { build } = await readJsonOrThrow<{ build: EnvironmentBuild }>(res, 'Failed to load the build');
  return build;
}
