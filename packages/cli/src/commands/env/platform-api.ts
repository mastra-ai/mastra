import { extractApiErrorDetail, throwApiError } from '../auth/client.js';
import type { DeployDiagnosis, DeployDiagnosisLookup } from '../deploy-suggestions.js';

export interface Project {
  id: string;
  name: string;
  slug: string | null;
  organizationId: string;
}

export interface Environment {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  type: 'production' | 'staging' | 'preview';
  region: string | null;
  branch: string | null;
  instanceUrl: string | null;
  customServerUrl: string | null;
  observabilityProjectId: string | null;
  envVars: Record<string, string> | null;
  /**
   * Names of env vars injected at deploy time by managed platform resources
   * (e.g. an attached Turso database). Names only — values are secrets.
   * Absent on platforms that predate the field.
   */
  managedEnvVarNames?: string[];
  /**
   * Railway service ID of this environment's background-worker service, or
   * null when no dedicated worker service has been provisioned. Absent on
   * platforms that predate the field; the CLI treats missing and null the
   * same way (workers currently run inline on the API service).
   */
  workerProviderServiceId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Value the platform returns in place of a write-only secret. Sending it back
 * on a save keeps the stored secret. It is a sentinel, never a real value, so
 * it must not be written to env files or shown to users.
 */
export const SECRET_VALUE_PLACEHOLDER = '__mastra_secret__';

export function isSecretPlaceholder(value: string | undefined): boolean {
  return value === SECRET_VALUE_PLACEHOLDER;
}

export type EnvironmentDeployStatus =
  | 'queued'
  | 'uploading'
  | 'starting'
  | 'building'
  | 'deploying'
  | 'running'
  | 'sleeping'
  | 'stopped'
  | 'failed'
  | 'crashed'
  | 'cancelled'
  | 'unknown';

export interface EnvironmentDeploy {
  id: string;
  projectId: string;
  organizationId: string;
  environmentId: string;
  projectName: string;
  environmentName: string;
  environmentSlug: string;
  region: string | null;
  status: EnvironmentDeployStatus;
  instanceUrl: string | null;
  error: string | null;
  errorCode: string | null;
  createdAt: string | null;
  githubBranch: string | null;
  githubCommitSha: string | null;
}

export async function fetchProjects(token: string, orgId: string, signal?: AbortSignal): Promise<Project[]> {
  const resp = await fetch(`${getApiUrl()}/v1/projects`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
    signal,
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to fetch projects', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { projects: Project[] };
  return data.projects;
}

/** `PATCH /v1/projects/:id`: renames in place; slug and URLs stay. */
export async function renameProject(token: string, orgId: string, projectId: string, name: string): Promise<Project> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name }),
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to rename project', resp.status, token, extractApiErrorDetail(err));
  }

  // Returns the bare project, not `{ project }`.
  return (await resp.json()) as Project;
}

/**
 * Which store a project's deployed runtime reads env vars from.
 *
 * - `environment`: each environment row carries its own vars (the
 *   environment_deploys pipeline). This is the steady state for every
 *   project adopted onto environments.
 * - `project`: a legacy project whose production environment has not been
 *   adopted yet. The runtime still boots from the project row, and the
 *   environment rows' vars are not read by anything.
 */
export type EnvVarsAuthority = 'environment' | 'project';

export interface EnvironmentList {
  environments: Environment[];
  /**
   * Absent on platforms that predate the field. Callers should treat a
   * missing value as `environment`, which is what the hosted platform has
   * been for every adopted project.
   */
  envVarsAuthority?: EnvVarsAuthority;
}

/**
 * List a project's environments together with the platform's report of
 * which store the deployed runtime reads env vars from. Use this when the
 * caller needs to make a decision based on that authority; use
 * `fetchEnvironments` when only the rows are needed.
 */
export async function fetchEnvironmentList(token: string, orgId: string, projectId: string): Promise<EnvironmentList> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to fetch environments', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as EnvironmentList;
  return { environments: data.environments, envVarsAuthority: data.envVarsAuthority };
}

/** List a project's environments. Thin wrapper over `fetchEnvironmentList`. */
export async function fetchEnvironments(token: string, orgId: string, projectId: string): Promise<Environment[]> {
  const { environments } = await fetchEnvironmentList(token, orgId, projectId);
  return environments;
}

export async function fetchEnvironmentDeploys(
  token: string,
  orgId: string,
  projectId: string,
): Promise<EnvironmentDeploy[]> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environment-deploys`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to fetch deploys', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { deploys: EnvironmentDeploy[] };
  return data.deploys;
}

export async function createEnvironment(
  token: string,
  orgId: string,
  projectId: string,
  env: { name: string; type: 'production' | 'staging' | 'preview'; region?: string },
): Promise<Environment> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
    body: JSON.stringify(env),
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to create environment', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { environment: Environment };
  return data.environment;
}

/**
 * Restart an environment's running service so saved env vars take effect once
 * the returned restart deploy reaches `running`. 409 means the environment has
 * never been deployed.
 */
export async function restartEnvironment(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
): Promise<{ id: string; status: string }> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments/${envId}/restart`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to restart environment', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json().catch(() => ({}))) as { id?: unknown; status?: unknown };
  if (typeof data.id !== 'string' || !data.id) {
    throw new Error('Restart started, but the API returned no deploy ID to track');
  }
  return { id: data.id, status: typeof data.status === 'string' ? data.status : 'unknown' };
}

/**
 * Save an environment's env vars and/or their kinds.
 *
 * `envVars` replaces the whole stored map, so callers must send every var
 * they want to keep. Write-only secrets can be kept by sending
 * `SECRET_VALUE_PLACEHOLDER` as their value. `envVarMeta` flags apply to the
 * named vars only; other vars keep their stored kind.
 */
export async function updateEnvironmentVars(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
  updates: { envVars?: Record<string, string>; envVarMeta?: Record<string, { secret: boolean }> },
): Promise<Environment> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments/${envId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
    body: JSON.stringify(updates),
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to update environment variables', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { environment: Environment };
  return data.environment;
}

/** When a deleted environment can still be restored; `undoUntil` is null when it was torn down at once. */
export interface DeletedEnvironment {
  deletedAt?: string;
  undoUntil: string | null;
}

export async function deleteEnvironment(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
): Promise<DeletedEnvironment> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments/${envId}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to delete environment', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json().catch(() => ({}))) as Partial<DeletedEnvironment>;
  return { ...data, undoUntil: data.undoUntil ?? null };
}

/** Brings back an environment deleted within its undo window. */
export async function restoreEnvironment(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
): Promise<Environment> {
  const resp = await fetch(`${getApiUrl()}/v1/projects/${projectId}/environments/${envId}/undelete`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-organization-id': orgId,
    },
  });

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to restore environment', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { environment: Environment };
  return data.environment;
}

/**
 * Look up an existing diagnosis for a failed environment deploy.
 *
 * - 204: deploy has not failed; nothing to diagnose ({ state: 'healthy' })
 * - 200 with `{ diagnosis: null }`: no diagnosis row yet ({ state: 'missing' })
 * - 200 with `{ diagnosis: … }`: diagnosis exists ({ state: 'ready', diagnosis })
 *
 * The diagnosis may still be PENDING — callers should poll via
 * `pollForDiagnosis`.
 */
export async function fetchEnvironmentDeployDiagnosis(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
  deployId: string,
): Promise<DeployDiagnosisLookup> {
  const resp = await fetch(
    `${getApiUrl()}/v1/projects/${projectId}/environments/${envId}/deploys/${deployId}/diagnosis`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-organization-id': orgId,
      },
    },
  );

  if (resp.status === 204) return { state: 'healthy' };

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throwApiError('Failed to fetch deploy diagnosis', resp.status, token, extractApiErrorDetail(err));
  }

  const data = (await resp.json()) as { diagnosis: DeployDiagnosis | null };
  if (!data.diagnosis) return { state: 'missing' };
  return { state: 'ready', diagnosis: data.diagnosis };
}

/**
 * Kick off a diagnosis run for a failed environment deploy. Idempotent:
 * the API returns 304 if a non-failed diagnosis already exists.
 */
export async function startEnvironmentDeployDiagnosis(
  token: string,
  orgId: string,
  projectId: string,
  envId: string,
  deployId: string,
): Promise<void> {
  const resp = await fetch(
    `${getApiUrl()}/v1/projects/${projectId}/environments/${envId}/deploys/${deployId}/diagnosis`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-organization-id': orgId,
      },
    },
  );

  if (resp.status === 304 || resp.ok) return;

  const err = await resp.json().catch(() => ({}));
  throwApiError('Failed to start deploy diagnosis', resp.status, token, extractApiErrorDetail(err));
}

function getApiUrl(): string {
  return process.env.MASTRA_PLATFORM_API_URL || 'https://platform.mastra.ai';
}
