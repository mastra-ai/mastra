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

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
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
  /** Set the project up to run managed agents, and wait until it's ready. Off by default. */
  agents?: boolean | ManagedAgentsSetupOptions;
}

export interface ManagedAgentsSetupOptions extends WaitOptions {
  /** Region for the production environment agent sandboxes run in, when the project has none. Defaults to `pdx`. */
  region?: string;
}

export type ManagedAgentsSetupStatus = 'none' | 'provisioning' | 'ready' | 'failed';

/**
 * Sets a project up to run managed agents, then waits until it's ready. Safe to repeat. Agents only
 * get a coding sandbox in a project with a production environment, so one is created if missing.
 */
export async function setupManagedAgents(
  api: PlatformApi,
  projectId: string,
  { region = 'pdx', ...options }: ManagedAgentsSetupOptions = {},
) {
  const environments = `/v1/projects/${id(projectId)}/environments`;
  const existing = await api.request<{ environments: PlatformEnvironment[] }>('GET', environments);
  if (!existing.environments.some(env => env.type === 'production')) {
    await api.request('POST', environments, { name: 'production', type: 'production', region });
  }
  const path = `/v1/server/projects/${id(projectId)}/agents/setup`;
  const { ready } = await api.request<{ ready: boolean }>('POST', path);
  if (ready) return;
  await waitUntilReady(
    async () => {
      const { status } = await api.request<{ status: ManagedAgentsSetupStatus }>('GET', path);
      // `none` until the setup started above is recorded.
      return { status: status === 'none' ? 'provisioning' : status };
    },
    `Managed agents setup for project ${projectId}`,
    options,
  );
}

/** Projects in the organization. Needs a user session or an organization API key. */
export class PlatformProjects {
  constructor(private readonly api: PlatformApi) {}

  async list(): Promise<PlatformProject[]> {
    return (await this.api.request<{ projects: PlatformProject[] }>('GET', '/v1/server/projects')).projects;
  }

  /** Creates a project. Pass `agents` to also set it up to run managed agents. */
  async create({ name, agents }: CreatePlatformProjectInput): Promise<PlatformProject> {
    const project = await this.api.request<PlatformProject>('POST', '/v1/projects', { name });
    if (agents) await setupManagedAgents(this.api, project.id, typeof agents === 'object' ? agents : {});
    return project;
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

  async list(): Promise<PlatformEnvironment[]> {
    return (await this.api.request<{ environments: PlatformEnvironment[] }>('GET', this.#path())).environments;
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

  /** Sandboxes in an environment, newest first. */
  async list(environmentId: string): Promise<PlatformSandboxRecord[]> {
    const path = `/v1/server/projects/${id(this.projectId)}/environments/${id(environmentId)}/sandboxes`;
    const sandboxes: PlatformSandboxRecord[] = [];
    for (let page = 1; ; page++) {
      const result = await this.api.request<{ sandboxes: PlatformSandboxRecord[]; hasMore: boolean }>(
        'GET',
        `${path}?page=${page}`,
      );
      sandboxes.push(...result.sandboxes);
      if (!result.hasMore) return sandboxes;
    }
  }

  get(sandboxId: string): Promise<PlatformSandboxRecord> {
    return this.api.request('GET', `/v1/server/projects/${id(this.projectId)}/sandboxes/${id(sandboxId)}`);
  }
}

function quote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface PlatformGitHubBot {
  id: string;
  name: string;
  preset: string;
  slug: string;
  githubAppId: string;
  githubOrgLogin: string | null;
  disabledAt: string | null;
  installationState: 'none' | 'installed' | 'suspended';
  accountLogin: string | null;
}

export interface CreatePlatformGitHubBotInput {
  name: string;
  /** GitHub organization login that will own the app. */
  githubOrg: string;
  preset?: string;
}

/** What GitHub's app-manifest flow needs: POST `manifest` (as JSON) to `redirectUrl` from a browser. */
export interface PlatformGitHubBotManifest {
  redirectUrl: string;
  manifest: Record<string, unknown>;
}

/**
 * The organization's GitHub bots (GitHub Apps the Platform owns on your behalf). Agents use one by
 * `githubBotAppId`. Creating and installing an app happen on github.com; see
 * `createGitHubBotInBrowser` in `@mastra/platform/auth` for the browser handoff.
 */
export class PlatformGitHubBots {
  constructor(
    private readonly api: PlatformApi,
    private readonly organizationId: string | undefined,
  ) {}

  get #path() {
    if (!this.organizationId)
      throw new Error('GitHub bots need an organization: pass organizationId to MastraPlatform');
    return `/v1/orgs/${encodeURIComponent(this.organizationId)}/vault/bots`;
  }

  async list(): Promise<PlatformGitHubBot[]> {
    return (await this.api.request<{ bots: PlatformGitHubBot[] }>('GET', this.#path)).bots;
  }

  /** Starts creating a bot; finish by submitting the manifest to GitHub in a browser. */
  create(input: CreatePlatformGitHubBotInput): Promise<PlatformGitHubBotManifest> {
    return this.api.request('POST', this.#path, input);
  }

  async remove(botId: string): Promise<void> {
    await this.api.request('DELETE', `${this.#path}/${encodeURIComponent(botId)}`);
  }

  /** Where to install (or change repositories for) a bot on GitHub. */
  installUrl(bot: Pick<PlatformGitHubBot, 'slug'>): string {
    return `https://github.com/apps/${encodeURIComponent(bot.slug)}/installations/new`;
  }
}

export interface PlatformGitHubInstallation {
  installationId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  suspendedAt: string | null;
  usable: boolean;
}

export interface PlatformGitHubRepository {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
}

/** The GitHub repositories the Mastra GitHub App can reach for the signed-in user. */
export class PlatformGitHubRepositories {
  constructor(private readonly api: PlatformApi) {}

  async installations(): Promise<PlatformGitHubInstallation[]> {
    return (
      await this.api.request<{ installations: PlatformGitHubInstallation[] }>(
        'GET',
        '/v1/server/github-app/installations',
      )
    ).installations;
  }

  /** Repositories of one installation, optionally filtered by `query`. */
  async list(installationId: number, query?: string): Promise<PlatformGitHubRepository[]> {
    const params = new URLSearchParams({ limit: '100', ...(query ? { q: query } : {}) });
    return (
      await this.api.request<{ repositories: PlatformGitHubRepository[] }>(
        'GET',
        `/v1/server/github-app/installations/${installationId}/repositories?${params}`,
      )
    ).repositories;
  }

  /**
   * Where to connect the user's GitHub account. Organization installations only list repositories
   * the connected account can see, so `list` fails with a 403 until this is done.
   */
  async connectUrl(): Promise<string> {
    return (await this.api.request<{ url: string }>('GET', '/v1/server/github-app/authenticate')).url;
  }

  /** Where to install the Mastra GitHub App on more accounts or repositories. */
  async installUrl(): Promise<string> {
    return (await this.api.request<{ url: string }>('GET', '/v1/server/github-app/install-url')).url;
  }
}
