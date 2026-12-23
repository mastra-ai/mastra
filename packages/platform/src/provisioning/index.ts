import type { PlatformClient } from '@mastra/platform-workspace';

/** Thrown when the Platform API answers with an error status. */
/**
 * A Platform request or provisioning failure. `status` is the HTTP status when the Platform refused a
 * request; it is undefined when a resource failed to provision or wasn't ready in time, and `body`
 * then holds the resource as last seen.
 */
export class MastraPlatformError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly body: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MastraPlatformError';
  }
}

export interface PlatformApiOptions {
  apiUrl: string;
  accessToken: string;
  organizationId?: string;
  fetch?: typeof fetch;
}

export function errorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  // Problem details (RFC 9457), which the Platform API answers most errors with.
  if ('detail' in body && typeof body.detail === 'string' && body.detail) return body.detail;
  if (!('error' in body)) return undefined;
  const { error } = body;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return undefined;
}

/** JSON requests to the Platform API with the caller's credentials. */
export class PlatformApi {
  constructor(private readonly options: PlatformApiOptions) {}

  async request<T>(method: string, path: string, body?: unknown, init?: { signal?: AbortSignal }): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${this.options.accessToken}`,
    };
    if (this.options.organizationId) headers['x-organization-id'] = this.options.organizationId;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const response = await (this.options.fetch ?? fetch)(`${this.options.apiUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: init?.signal,
      // Never carry the bearer token somewhere the API didn't answer from.
      redirect: 'error',
    });
    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const reason = errorMessage(data) ?? (typeof data === 'string' && data ? data : response.statusText);
      throw new MastraPlatformError(`${method} ${path} failed (${response.status}): ${reason}`, response.status, data);
    }
    return data as T;
  }
}

export interface WaitOptions {
  /** How long to wait before giving up. Defaults to 15 minutes (file systems can take over 5). */
  timeoutMs?: number;
  /** Time between status checks. Defaults to 2 seconds. */
  intervalMs?: number;
}

/** Polls `get` until the resource is ready; throws when it fails, disappears or times out. */
export async function waitUntilReady<T extends { status: string; error?: string | null }>(
  get: () => Promise<T>,
  label: string,
  { timeoutMs = 15 * 60_000, intervalMs = 2_000 }: WaitOptions = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  const timedOut = () => new MastraPlatformError(`${label} was not ready after ${timeoutMs}ms`, undefined, last);
  for (;;) {
    // A status check that stalls still ends at the deadline, and a late answer doesn't count.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resource = await Promise.race([
      get(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timedOut()), Math.max(0, deadline - Date.now()));
      }),
    ]).finally(() => clearTimeout(timer));
    last = resource;
    if (resource.status === 'ready') return resource;
    if (resource.status !== 'provisioning') {
      const reason = resource.error ? `: ${resource.error}` : '';
      throw new MastraPlatformError(`${label} is ${resource.status}${reason}`, undefined, resource);
    }
    if (Date.now() + intervalMs > deadline) throw timedOut();
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

const id = encodeURIComponent;

export type ProvisioningStatus = 'provisioning' | 'ready' | 'failed' | 'deleting' | 'deleted' | 'destroyed';

export interface PlatformProject {
  id: string;
  name: string;
  slug: string;
  organizationId: string;
  [field: string]: unknown;
}

export interface CreatePlatformProjectInput {
  name: string;
  /** Region to run the project in, e.g. `us-east`. */
  region?: string;
}

/** Projects in the organization. Needs a user session or an organization API key. */
export class PlatformProjects {
  constructor(private readonly api: PlatformApi) {}

  async list(): Promise<PlatformProject[]> {
    return (await this.api.request<{ projects: PlatformProject[] }>('GET', '/v1/server/projects')).projects;
  }

  async create(input: CreatePlatformProjectInput): Promise<PlatformProject> {
    return (await this.api.request<{ project: PlatformProject }>('POST', '/v1/server/projects', input)).project;
  }

  async get(projectId: string): Promise<PlatformProject> {
    return (await this.api.request<{ project: PlatformProject }>('GET', `/v1/server/projects/${id(projectId)}`))
      .project;
  }

  async delete(projectId: string): Promise<void> {
    await this.api.request('DELETE', `/v1/server/projects/${id(projectId)}`);
  }
}

export type PlatformEnvironmentType = 'production' | 'staging' | 'preview';

export interface PlatformEnvironment {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  type: PlatformEnvironmentType;
  branch: string | null;
  region: string | null;
  /** Where the environment's deployed server answers, once it has been deployed. */
  instanceUrl: string | null;
  customServerUrl: string | null;
  /**
   * The environment's variables. Where the project keeps secrets encrypted, a secret's value reads as
   * `__mastra_secret__`; sending that value back keeps the stored secret.
   */
  envVars: Record<string, string> | null;
  /** Names of the variables the project's databases add at deploy time. Their values are never returned. */
  managedEnvVarNames?: string[];
  [field: string]: unknown;
}

export interface CreatePlatformEnvironmentInput {
  name: string;
  type: PlatformEnvironmentType;
  /** Git branch that deploys to this environment on push. */
  branch?: string;
  region?: string;
  customServerUrl?: string;
  envVars?: Record<string, string>;
}

export interface UpdatePlatformEnvironmentInput {
  name?: string;
  /** Git branch that deploys to this environment on push. `null` unbinds it. */
  branch?: string | null;
  customServerUrl?: string | null;
  /** Replaces all of the environment's variables. Use `setVars()` and `unsetVars()` to change some. */
  envVars?: Record<string, string>;
}

export interface DeletedPlatformEnvironment {
  deletedAt?: string;
  /** Until when `restore()` can bring the environment back. `null` for an immediate delete. */
  undoUntil: string | null;
  /** Set when an environment that was already deleted is torn down immediately. */
  teardownAfter?: string;
}

export type PlatformDeployStatus =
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

export interface PlatformDeploy {
  id: string;
  environmentId: string;
  status: PlatformDeployStatus;
  instanceUrl: string | null;
  mastraVersion: string | null;
  error: string | null;
  createdAt: string | null;
  githubBranch: string | null;
  githubCommitSha: string | null;
  [field: string]: unknown;
}

/**
 * A project's environments: their variables, deploys, and lifecycle. Databases, file systems,
 * sandboxes and browsers run in one.
 */
export class PlatformEnvironments {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
  ) {}

  #path(environmentId?: string, rest = '') {
    const base = `/v1/projects/${id(this.projectId)}/environments`;
    return environmentId === undefined ? base : `${base}/${id(environmentId)}${rest}`;
  }

  async list(options: { signal?: AbortSignal } = {}): Promise<PlatformEnvironment[]> {
    return (await this.api.request<{ environments: PlatformEnvironment[] }>('GET', this.#path(), undefined, options))
      .environments;
  }

  async create(input: CreatePlatformEnvironmentInput): Promise<PlatformEnvironment> {
    return (await this.api.request<{ environment: PlatformEnvironment }>('POST', this.#path(), input)).environment;
  }

  async get(environmentId: string): Promise<PlatformEnvironment> {
    return (await this.api.request<{ environment: PlatformEnvironment }>('GET', this.#path(environmentId))).environment;
  }

  async update(environmentId: string, input: UpdatePlatformEnvironmentInput): Promise<PlatformEnvironment> {
    const { environment } = await this.api.request<{ environment: PlatformEnvironment | null }>(
      'PATCH',
      this.#path(environmentId),
      input,
    );
    if (!environment) {
      throw new MastraPlatformError(`Environment ${environmentId} was deleted during the update`, 404, null);
    }
    return environment;
  }

  /**
   * Sets variables, keeping the others. Reads the variables and writes them all back, so a change
   * someone else saves in between is overwritten. Takes effect on the next deploy or `restart()`.
   */
  async setVars(environmentId: string, vars: Record<string, string>): Promise<PlatformEnvironment> {
    const { envVars } = await this.get(environmentId);
    return this.update(environmentId, { envVars: { ...envVars, ...vars } });
  }

  /** Removes variables, keeping the others. Same caveats as `setVars()`. */
  async unsetVars(environmentId: string, names: string[]): Promise<PlatformEnvironment> {
    const envVars = { ...(await this.get(environmentId)).envVars };
    for (const name of names) delete envVars[name];
    return this.update(environmentId, { envVars });
  }

  /**
   * Deletes the environment. It can be restored until `undoUntil`; `immediate` skips that window
   * and tears it down on the next pass.
   */
  async delete(environmentId: string, options: { immediate?: boolean } = {}): Promise<DeletedPlatformEnvironment> {
    const query = options.immediate ? '?immediate=true' : '';
    const { success: _, ...deleted } = await this.api.request<DeletedPlatformEnvironment & { success: true }>(
      'DELETE',
      this.#path(environmentId, query),
    );
    return deleted;
  }

  /** Brings back an environment deleted within its undo window. */
  async restore(environmentId: string): Promise<PlatformEnvironment> {
    return (
      await this.api.request<{ environment: PlatformEnvironment }>('POST', this.#path(environmentId, '/undelete'))
    ).environment;
  }

  /** Restarts the deployed server, so saved variables take effect without a deploy. */
  async restart(environmentId: string): Promise<{ id: string; status: string }> {
    return this.api.request('POST', this.#path(environmentId, '/restart'));
  }

  /** The environment's deploys, newest first. */
  async listDeploys(environmentId: string): Promise<PlatformDeploy[]> {
    return (await this.api.request<{ deploys: PlatformDeploy[] }>('GET', this.#path(environmentId, '/deploys')))
      .deploys;
  }

  async getDeploy(environmentId: string, deployId: string): Promise<PlatformDeploy> {
    return (
      await this.api.request<{ deploy: PlatformDeploy }>('GET', this.#path(environmentId, `/deploys/${id(deployId)}`))
    ).deploy;
  }

  /** A deploy's build and runtime logs. */
  async deployLogs(environmentId: string, deployId: string): Promise<string> {
    return (await this.api.request<{ logs: string }>('GET', this.#path(environmentId, `/deploys/${id(deployId)}/logs`)))
      .logs;
  }

  /** Cancels a deploy that is still queued or uploading. */
  async cancelDeploy(environmentId: string, deployId: string): Promise<{ id: string; status: PlatformDeployStatus }> {
    return this.api.request('POST', this.#path(environmentId, `/deploys/${id(deployId)}/cancel`));
  }
}

export interface PlatformMemoryInstance {
  id: string;
  projectId: string;
  environmentId: string | null;
  name: string;
  status: ProvisioningStatus;
  error: string | null;
  region: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlatformMemoryInstanceInput {
  /** Lowercase letters, numbers and dashes. */
  name: string;
  environmentId?: string;
}

/** Hosted Memory instances. Creating and deleting them needs an organization admin. */
export class PlatformMemoryInstances {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
  ) {}

  private get path() {
    return `/v1/server/projects/${id(this.projectId)}/memory`;
  }

  async list(): Promise<PlatformMemoryInstance[]> {
    return (await this.api.request<{ instances: PlatformMemoryInstance[] }>('GET', this.path)).instances;
  }

  /** Starts provisioning an instance. Pass the result's `id` to `waitUntilReady` before using it. */
  async create(input: CreatePlatformMemoryInstanceInput): Promise<PlatformMemoryInstance> {
    return (await this.api.request<{ instance: PlatformMemoryInstance }>('POST', this.path, input)).instance;
  }

  async get(instanceId: string): Promise<PlatformMemoryInstance> {
    return (await this.api.request<{ instance: PlatformMemoryInstance }>('GET', `${this.path}/${id(instanceId)}`))
      .instance;
  }

  async delete(instanceId: string): Promise<void> {
    await this.api.request('DELETE', `${this.path}/${id(instanceId)}`);
  }

  waitUntilReady(instanceId: string, options?: WaitOptions): Promise<PlatformMemoryInstance> {
    return waitUntilReady(() => this.get(instanceId), `Memory instance ${instanceId}`, options);
  }
}

export interface PlatformKnowledgeInstance {
  id: string;
  projectId: string;
  projectDatabaseId: string | null;
  status: ProvisioningStatus;
  error: string | null;
  region: string | null;
  createdAt: string;
  updatedAt: string;
  [field: string]: unknown;
}

/** Hosted Knowledge instances. Creating and deleting them needs an organization admin. */
export class PlatformKnowledgeInstances {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
  ) {}

  private get path() {
    return `/v1/server/projects/${id(this.projectId)}/knowledge`;
  }

  async list(): Promise<PlatformKnowledgeInstance[]> {
    return (await this.api.request<{ instances: PlatformKnowledgeInstance[] }>('GET', this.path)).instances;
  }

  /** Starts provisioning an instance. Pass the result's `id` to `waitUntilReady` before using it. */
  async create(): Promise<PlatformKnowledgeInstance> {
    return (await this.api.request<{ instance: PlatformKnowledgeInstance }>('POST', this.path, {})).instance;
  }

  async get(instanceId: string): Promise<PlatformKnowledgeInstance> {
    return (await this.api.request<{ instance: PlatformKnowledgeInstance }>('GET', `${this.path}/${id(instanceId)}`))
      .instance;
  }

  async delete(instanceId: string): Promise<void> {
    await this.api.request('DELETE', `${this.path}/${id(instanceId)}`);
  }

  waitUntilReady(instanceId: string, options?: WaitOptions): Promise<PlatformKnowledgeInstance> {
    return waitUntilReady(() => this.get(instanceId), `Knowledge instance ${instanceId}`, options);
  }
}

export type PlatformDatabaseKind = 'turso' | 'neon' | 'redis' | 'postgres';

export interface PlatformDatabase {
  id: string;
  platformProjectId: string;
  environmentId: string | null;
  kind: PlatformDatabaseKind;
  name: string;
  status: ProvisioningStatus;
  region: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  [field: string]: unknown;
}

export type CreatePlatformDatabaseInput =
  | { kind: 'turso' | 'neon'; name: string; regionId?: string; environmentId?: string }
  | { kind: 'redis' | 'postgres'; name: string; environmentId: string };

export interface PlatformDatabaseConnection {
  envVars: { name: string; value: string }[];
  snippets: unknown[];
  docsUrl: string;
}

/** Managed databases. Creating and deleting them needs an organization admin. */
export class PlatformDatabases {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
  ) {}

  private get path() {
    return `/v1/server/projects/${id(this.projectId)}/databases`;
  }

  async list(): Promise<PlatformDatabase[]> {
    return (await this.api.request<{ databases: PlatformDatabase[] }>('GET', this.path)).databases;
  }

  /** Starts provisioning a database. Pass the result's `id` to `waitUntilReady` before connecting. */
  async create(input: CreatePlatformDatabaseInput): Promise<PlatformDatabase> {
    return (await this.api.request<{ database: PlatformDatabase }>('POST', this.path, input)).database;
  }

  async get(databaseId: string): Promise<PlatformDatabase> {
    return (await this.api.request<{ database: PlatformDatabase }>('GET', `${this.path}/${id(databaseId)}`)).database;
  }

  /** Environment variables and snippets for connecting to a ready database. */
  connection(databaseId: string): Promise<PlatformDatabaseConnection> {
    return this.api.request('GET', `${this.path}/${id(databaseId)}/connection`);
  }

  async delete(databaseId: string): Promise<void> {
    await this.api.request('DELETE', `${this.path}/${id(databaseId)}`);
  }

  waitUntilReady(databaseId: string, options?: WaitOptions): Promise<PlatformDatabase> {
    return waitUntilReady(() => this.get(databaseId), `Database ${databaseId}`, options);
  }
}

/** A file system as the Platform records it. Read and write its files through `MastraPlatform.getFilesystem`. */
export interface PlatformFilesystemRecord {
  id: string;
  environmentId: string;
  platformProjectId: string;
  provider?: 'railway' | 'neon';
  name?: string | null;
  bucketName: string | null;
  endpoint: string | null;
  status: 'provisioning' | 'ready' | 'failed' | 'destroyed';
  error: string | null;
  createdAt: string;
  updatedAt: string;
  [field: string]: unknown;
}

export interface CreatePlatformFilesystemInput {
  environmentId: string;
  /** Lowercase letters, numbers and dashes. */
  name: string;
}

/** File systems (storage buckets) in a project's environments. */
export class PlatformFilesystems {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
  ) {}

  private envPath(environmentId: string) {
    return `/v1/server/projects/${id(this.projectId)}/environments/${id(environmentId)}/buckets`;
  }

  list(environmentId: string): Promise<PlatformFilesystemRecord[]> {
    return this.api.request('GET', this.envPath(environmentId));
  }

  /** Starts provisioning a file system. Pass the result's `id` to `waitUntilReady` before using it. */
  create({ environmentId, name }: CreatePlatformFilesystemInput): Promise<PlatformFilesystemRecord> {
    return this.api.request('POST', this.envPath(environmentId), { name });
  }

  get(filesystemId: string): Promise<PlatformFilesystemRecord> {
    return this.api.request('GET', `/v1/server/projects/${id(this.projectId)}/buckets/${id(filesystemId)}`);
  }

  async delete(filesystem: Pick<PlatformFilesystemRecord, 'id' | 'environmentId'>): Promise<void> {
    await this.api.request('DELETE', `${this.envPath(filesystem.environmentId)}/${id(filesystem.id)}`);
  }

  waitUntilReady(filesystemId: string, options?: WaitOptions): Promise<PlatformFilesystemRecord> {
    return waitUntilReady(() => this.get(filesystemId), `File system ${filesystemId}`, options);
  }
}

/** A sandbox as the Platform records it. Start and run commands through `MastraPlatform.getSandbox`. */
export interface PlatformSandboxRecord {
  id: string;
  environmentId: string;
  status: 'provisioning' | 'ready' | 'paused' | 'failed' | 'destroyed';
  provider: 'railway' | 'e2b';
  createdAt: string;
  updatedAt: string;
  [field: string]: unknown;
}

export interface PlatformSandboxExecOptions {
  /** Directory to run the command in. The command fails with exit code 1 when it doesn't exist. */
  cwd?: string;
  env?: Record<string, string>;
  /** Stop the command after this many seconds. Omit for no limit. */
  timeoutSeconds?: number;
}

export interface PlatformSandboxExecResult {
  /** `null` when the command was stopped at its timeout. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the provider cut the output short. */
  truncated: boolean;
}

export interface PlatformSandboxSshLeaseOptions {
  /** One OpenSSH public key line (`<type> <base64> [comment]`), authorized for the sandbox's SSH user. */
  publicKey: string;
  signal?: AbortSignal;
}

/**
 * SSH access to a sandbox, carried over a WebSocket tunnel. Open a WebSocket to `url` with
 * `headers` on the handshake and run SSH over it as `user`, authenticating with the private half
 * of the posted key — e.g. `ssh -o ProxyCommand='websocat --binary -H … <url>' user@sandbox`.
 * The headers are a credential for the sandbox's ports: don't log or persist them. Mint a new
 * lease after `expiresAt`, or when the connection is refused.
 */
export interface PlatformSandboxSshLease {
  provider: string;
  sandboxId: string;
  providerResourceId: string;
  /** The WebSocket URL the SSH stream runs over. */
  url: string;
  /** Handshake headers for the WebSocket. A credential — never log or persist. */
  headers: Record<string, string>;
  /** The SSH user to connect as. */
  user: string;
  /** ISO time to re-lease by; `null` when the lease doesn't expire. */
  expiresAt: string | null;
}

/** One page of an environment's sandboxes, newest first. */
export interface PlatformSandboxPage {
  sandboxes: PlatformSandboxRecord[];
  /** 1-based. */
  page: number;
  hasMore: boolean;
  /** Every sandbox recorded in the environment, when the Platform reports it. */
  total?: number;
}

function pageNumber(page: number): number {
  if (!Number.isInteger(page) || page < 1) throw new TypeError(`page must be a positive integer, got ${page}`);
  return page;
}

/** The Platform's records of a project's sandboxes, including destroyed ones. */
export class PlatformSandboxes {
  constructor(
    private readonly api: PlatformApi,
    private readonly projectId: string,
    private readonly proxy: PlatformClient,
  ) {}

  /**
   * Runs a shell command in a sandbox through the Platform and resolves with its output once it
   * exits. Pass untrusted values quoted, or through `env`.
   */
  async exec(
    sandboxId: string,
    command: string,
    options: PlatformSandboxExecOptions = {},
  ): Promise<PlatformSandboxExecResult> {
    const { timeoutSeconds } = options;
    const timeoutSec = timeoutSeconds ? Math.ceil(timeoutSeconds) : undefined;
    // The Platform answers a missing cwd with a 500, so change directory in the shell instead.
    const script = options.cwd ? `cd -- ${quote(options.cwd)} || exit 1\n${command}` : command;
    const response = await this.proxy.request(`/sandbox/${id(sandboxId)}/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: script, env: options.env, timeoutSec }),
      // The request lasts as long as the command, so it gets the command's limit plus a margin.
      signal: timeoutSec ? AbortSignal.timeout((timeoutSec + 60) * 1000) : new AbortController().signal,
    });
    const { exitCode, stdout, stderr, timedOut, truncated } = (await response.json()) as PlatformSandboxExecResult;
    return { exitCode, stdout, stderr, timedOut, truncated };
  }

  /**
   * Authorizes `publicKey` for the sandbox's SSH user and resolves with the lease to connect
   * through: a WebSocket tunnel plus the user to SSH as. Fails with a `PlatformApiError` whose
   * `code` is `ssh_unsupported` (501) when the sandbox's provider has no SSH, or
   * `ssh_unavailable` (409) when the sandbox was created from an image without it.
   */
  async createSshLease(
    sandboxId: string,
    { publicKey, signal }: PlatformSandboxSshLeaseOptions,
  ): Promise<PlatformSandboxSshLease> {
    const response = await this.proxy.request(`/sandbox/${id(sandboxId)}/ssh-lease`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicKey }),
      ...(signal ? { signal } : {}),
    });
    const {
      provider,
      sandboxId: leasedId,
      providerResourceId,
      url,
      headers,
      user,
      expiresAt,
    } = (await response.json()) as PlatformSandboxSshLease;
    return { provider, sandboxId: leasedId, providerResourceId, url, headers, user, expiresAt };
  }

  /** Sandboxes in an environment, newest first. */
  async list(environmentId: string): Promise<PlatformSandboxRecord[]> {
    const sandboxes: PlatformSandboxRecord[] = [];
    for (let page = 1; ; page++) {
      const result = await this.listPage(environmentId, { page });
      sandboxes.push(...result.sandboxes);
      if (!result.hasMore) return sandboxes;
    }
  }

  /** One page of an environment's sandboxes, newest first. Pages start at 1. */
  async listPage(
    environmentId: string,
    options: { page?: number; signal?: AbortSignal } = {},
  ): Promise<PlatformSandboxPage> {
    const page = pageNumber(options.page ?? 1);
    const path = `/v1/server/projects/${id(this.projectId)}/environments/${id(environmentId)}/sandboxes`;
    const result = await this.api.request<{ sandboxes: PlatformSandboxRecord[]; hasMore: boolean; total?: number }>(
      'GET',
      `${path}?page=${page}`,
      undefined,
      { signal: options.signal },
    );
    return {
      sandboxes: result.sandboxes,
      page,
      hasMore: result.hasMore,
      ...(typeof result.total === 'number' ? { total: result.total } : {}),
    };
  }

  get(sandboxId: string): Promise<PlatformSandboxRecord> {
    return this.api.request('GET', `/v1/server/projects/${id(this.projectId)}/sandboxes/${id(sandboxId)}`);
  }
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
