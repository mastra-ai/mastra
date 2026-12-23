import { MastraClient } from '@mastra/client-js';
import type { GetAgentResponse } from '@mastra/client-js';
import { ConnectClient } from '@mastra/connect';
import type { DatasetsStorage, ExperimentsStorage, MastraStorage } from '@mastra/core/storage';
import { PlatformClient, PlatformFilesystem, PlatformSandbox } from '@mastra/platform-workspace';
import type { PlatformFilesystemOptions, PlatformSandboxOptions } from '@mastra/platform-workspace';
import { PlatformAgent, toAgentBody } from './agents/platform-agent';
import type { CreatePlatformAgentInput, PlatformAgentRecord } from './agents/platform-agent';
import { WorkstationAssistant } from './assistant/index';
import type { WorkstationAssistantOptions } from './assistant/index';
import { PlatformBrowsers } from './browser/browsers';
import { PlatformBrowser } from './browser/index';
import type { PlatformBrowserOptions } from './browser/index';
import { PlatformOwnedConnections } from './connections';
import { PlatformDatasets } from './datasets/platform-datasets';
import { DatasetsPlatform, ExperimentsPlatform } from './datasets/storage/index';
import { inspectFilesystem } from './filesystems/inspection';
import type { PlatformFilesystemInspector } from './filesystems/inspection';
import { PlatformGateway } from './gateway/index';
import { KnowledgeHttp, knowledgeApiUrl } from './knowledge/http';
import { PlatformKnowledge } from './knowledge/index';
import type { PlatformKnowledgeOptions } from './knowledge/index';
import { PlatformKnowledgeInspection } from './knowledge/inspection';
import { PlatformMemoryInspection } from './memory/inspection';
import { PlatformMemory } from './memory/platform-memory';
import type { PlatformMemoryOptions } from './memory/platform-memory';
import { openObservability } from './observability/index';
import type { GetObservabilityOptions, ObservabilityEndpoints, PlatformObservability } from './observability/index';
import {
  MastraPlatformError,
  PlatformApi,
  PlatformDatabases,
  PlatformEnvironments,
  PlatformFilesystems,
  PlatformSandboxes,
  PlatformKnowledgeInstances,
  PlatformMemoryInstances,
  PlatformProjects,
  waitUntilReady,
} from './provisioning/index';
import type { WaitOptions } from './provisioning/index';
import { PlatformSchedules } from './schedules';
import { PlatformSkills } from './skills';

export interface PlatformStorageOptions {
  /** The storage's id in Mastra. Defaults to the database id. */
  id?: string;
  /** Skip creating and migrating tables, for runtimes that run migrations separately. */
  disableInit?: boolean;
}

// A project's handles always use its own credentials, never a client made for another project.
type ProjectScoped<T> = Omit<T, 'accessToken' | 'projectId' | 'fetch' | 'client'>;

export interface MastraProjectOptions {
  /**
   * Platform access token, organization API key, or `mastra auth login` session token. Falls back to
   * `MASTRA_PLATFORM_ACCESS_TOKEN`, then `MASTRA_PLATFORM_SECRET_KEY`.
   */
  accessToken?: string;
  /**
   * Mastra Platform project ID. Falls back to `MASTRA_PROJECT_ID`, then to the project a project
   * access token was issued for.
   */
  projectId?: string;
  /**
   * Organization to act in. Needed with a user session token; organization API keys and project
   * tokens already carry it. Falls back to `MASTRA_ORG_ID`.
   */
  organizationId?: string;
  /** Platform API URL. Falls back to `MASTRA_PLATFORM_API_URL`, then `https://platform.mastra.ai`. */
  apiUrl?: string;
  fetch?: typeof fetch;
  /**
   * Observability query endpoints by observability region (`us`, `eu`), used by `getObservability()`.
   * Falls back to the JSON object in `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS`, then, on the production
   * Platform API, to its own endpoints; other APIs need one of the two. Each must be an https URL (http
   * only for localhost). Traces are never read from another region's endpoint.
   */
  observabilityEndpoints?: ObservabilityEndpoints;
}

/**
 * Options for `MastraPlatform`. The same as `MastraProjectOptions`, except that `projectId` is only
 * needed by the methods that work in a project.
 */
export type MastraPlatformOptions = MastraProjectOptions;

export type ManagedAgentsSetupStatus = 'none' | 'provisioning' | 'ready' | 'failed';

const DEFAULT_API_URL = 'https://platform.mastra.ai';

function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/** The `projectId` claim of a project access token (a JWT), read without verifying it. */
function tokenProjectId(token: string): string | undefined {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' && 'projectId' in claims && typeof claims.projectId === 'string'
      ? claims.projectId
      : undefined;
  } catch {
    return undefined;
  }
}

interface ProjectServices {
  client: MastraClient;
  connect: ConnectClient;
  environments: PlatformEnvironments;
  gateway: PlatformGateway;
  memoryInstances: PlatformMemoryInstances;
  knowledgeInstances: PlatformKnowledgeInstances;
  databases: PlatformDatabases;
  filesystems: PlatformFilesystems;
  sandboxes: PlatformSandboxes;
  browsers: PlatformBrowsers;
  workspaceProxy: PlatformClient;
}

/** Credentials and endpoints from options, falling back to the environment. */
function resolveOptions(options: MastraProjectOptions, client: string) {
  const accessToken = options.accessToken ?? env('MASTRA_PLATFORM_ACCESS_TOKEN') ?? env('MASTRA_PLATFORM_SECRET_KEY');
  if (!accessToken) {
    throw new Error(`${client}: accessToken is required. Pass it or set MASTRA_PLATFORM_ACCESS_TOKEN`);
  }
  const apiUrl = options.apiUrl ?? env('MASTRA_PLATFORM_API_URL') ?? DEFAULT_API_URL;
  const organizationId = options.organizationId ?? env('MASTRA_ORG_ID');
  const api = new PlatformApi({ apiUrl, accessToken, organizationId, fetch: options.fetch });
  return { accessToken, apiUrl, organizationId, api };
}

/**
 * One Mastra Platform project: its managed agents, services, and provisioning, without passing the
 * project ID to each call. Get one from `MastraPlatform.getProject(projectId)`.
 *
 * @example
 * ```ts
 * const project = platform.getProject('proj_123');
 * const agents = await project.listAgents();
 * const agent = await project.createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
 * ```
 */
export class MastraProject {
  readonly #options: MastraProjectOptions;
  readonly #accessToken: string;
  readonly #apiUrl: string;
  readonly #organizationId: string | undefined;
  readonly #api: PlatformApi;
  readonly #projectId: string | undefined;
  #project: ProjectServices | undefined;
  #datasets: PlatformDatasets | undefined;
  #schedules: PlatformSchedules | undefined;
  #skills: PlatformSkills | undefined;

  constructor(options: MastraProjectOptions = {}) {
    const { accessToken, apiUrl, organizationId, api } = resolveOptions(options, new.target.name);
    this.#options = options;
    this.#accessToken = accessToken;
    this.#apiUrl = apiUrl;
    this.#organizationId = organizationId;
    this.#api = api;
    this.#projectId = options.projectId ?? env('MASTRA_PROJECT_ID') ?? tokenProjectId(accessToken);
  }

  /**
   * The same project and organization reading with another credential. Makes no request. Knowledge,
   * file systems, sandboxes and browser sessions accept organization API keys and project tokens but
   * not a person's CLI sign-in, so a tool signed in as a person reads them with a key through this.
   */
  withAccessToken(accessToken: string): MastraProject {
    return new MastraProject({
      ...this.#options,
      accessToken,
      apiUrl: this.#apiUrl,
      organizationId: this.#organizationId,
      projectId: this.#projectId,
    });
  }

  /**
   * Sends one request to the Platform's hosted MCP server (`/v1/mcp`, the tools the Platform offers
   * MCP clients: observability queries, dashboards, deploys, knowledge, memory and more) with this
   * client's credentials, organization and `fetch`. The response is returned unread, as JSON or an
   * event stream, so a host can relay it to an MCP client that holds no credentials of its own.
   */
  requestMcp(init: {
    method: string;
    headers?: RequestInit['headers'];
    body?: RequestInit['body'];
    signal?: AbortSignal;
  }): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.#accessToken}`);
    if (this.#organizationId) headers.set('x-organization-id', this.#organizationId);
    else headers.delete('x-organization-id');
    return (this.#options.fetch ?? fetch)(`${this.#apiUrl.replace(/\/$/, '')}/v1/mcp`, {
      method: init.method,
      headers,
      body: init.body ?? null,
      signal: init.signal,
    });
  }

  /** The organization this client acts in, when one was given or resolved. */
  get organizationId(): string | undefined {
    return this.#organizationId;
  }

  /** The project this client works in. Throws when none was given or found. */
  get projectId(): string {
    if (!this.#projectId) {
      throw new Error(
        this instanceof MastraPlatform
          ? 'MastraPlatform: projectId is required. Pass it, set MASTRA_PROJECT_ID, or use platform.getProject(id)'
          : 'MastraProject: projectId is required. Pass it or set MASTRA_PROJECT_ID',
      );
    }
    return this.#projectId;
  }

  get #services(): ProjectServices {
    if (this.#project) return this.#project;
    const projectId = this.projectId;
    const organizationId = this.#organizationId;
    this.#project = {
      client: new MastraClient({
        baseUrl: this.#apiUrl,
        apiPrefix: `/v1/server/projects/${encodeURIComponent(projectId)}`,
        headers: {
          authorization: `Bearer ${this.#accessToken}`,
          ...(organizationId ? { 'x-organization-id': organizationId } : {}),
        },
        fetch: this.#options.fetch,
      }),
      connect: new ConnectClient({
        accessToken: this.#accessToken,
        projectId,
        orgId: organizationId,
        fetch: this.#options.fetch,
      }),
      environments: new PlatformEnvironments(this.#api, projectId),
      gateway: new PlatformGateway(this.#api, projectId),
      memoryInstances: new PlatformMemoryInstances(this.#api, projectId),
      knowledgeInstances: new PlatformKnowledgeInstances(this.#api, projectId),
      databases: new PlatformDatabases(this.#api, projectId),
      filesystems: new PlatformFilesystems(this.#api, projectId),
      sandboxes: new PlatformSandboxes(
        this.#api,
        projectId,
        new PlatformClient({
          accessToken: this.#accessToken,
          projectId,
          fetch: this.#options.fetch,
        }),
      ),
      workspaceProxy: new PlatformClient({
        accessToken: this.#accessToken,
        projectId,
        fetch: this.#options.fetch,
      }),
      browsers: new PlatformBrowsers(
        new PlatformClient({
          accessToken: this.#accessToken,
          projectId,
          fetch: this.#options.fetch,
        }),
      ),
    };
    return this.#project;
  }

  /**
   * Mastra Connect for the project: the provider accounts its agents and tools act through. Use
   * `connect.withResource(userId)` to connect, list, and remove an end user's own accounts.
   */
  get connect(): ConnectClient {
    return this.#services.connect;
  }

  /** The project's environments. */
  get environments(): PlatformEnvironments {
    return this.#services.environments;
  }

  /** The project's Mastra Gateway: API keys, their spend, the models they can call, and usage. */
  get gateway(): PlatformGateway {
    return this.#services.gateway;
  }

  /**
   * The project's traces, spans and logs. Resolves the region the project's spans are stored in
   * (its production environment's, otherwise its oldest environment's) and queries that region's
   * configured endpoint with the project's scope. `environmentId` only filters results; it never
   * changes the region. Throws `PlatformObservabilitySetupError` when no endpoint is configured for
   * the region or the region can't be determined.
   */
  getObservability(options: GetObservabilityOptions = {}): Promise<PlatformObservability> {
    return openObservability(
      {
        api: this.#api,
        environments: this.#services.environments,
        projectId: this.projectId,
        organizationId: this.#organizationId,
        accessToken: this.#accessToken,
        apiUrl: this.#apiUrl,
        endpoints: this.#options.observabilityEndpoints,
        fetch: this.#options.fetch,
      },
      options,
    );
  }

  /** Provision and manage the project's hosted Memory instances. Use `getMemory()` to read and write one. */
  get memoryInstances(): PlatformMemoryInstances {
    return this.#services.memoryInstances;
  }

  /** Provision and manage the project's hosted Knowledge instances. Use `getKnowledge()` to use one. */
  get knowledgeInstances(): PlatformKnowledgeInstances {
    return this.#services.knowledgeInstances;
  }

  /** Provision and manage the project's managed databases. */
  get databases(): PlatformDatabases {
    return this.#services.databases;
  }

  /** Provision and manage file systems in the project's environments. */
  get filesystems(): PlatformFilesystems {
    return this.#services.filesystems;
  }

  /** The Platform's records of the project's sandboxes. Use `createSandbox` or `getSandbox` to run commands. */
  get sandboxes(): PlatformSandboxes {
    return this.#services.sandboxes;
  }

  /** The project's hosted browser sessions. Use `createBrowser` to give an agent a hosted browser. */
  get browsers(): PlatformBrowsers {
    return this.#services.browsers;
  }

  /**
   * The project's datasets and experiments, with the same methods as core's `mastra.datasets`.
   * Run experiments from your own code and save them with `createExperiment`, `submitExperimentResult` and
   * `finalizeExperiment`; `startExperiment` isn't supported. Needs managed agents set up.
   */
  get datasets(): PlatformDatasets {
    this.#datasets ??= new PlatformDatasets(this.#services.client);
    return this.#datasets;
  }

  /**
   * The project's agent schedules — standing instructions that run a managed agent on a cadence.
   * Needs managed agents set up.
   */
  get schedules(): PlatformSchedules {
    this.#schedules ??= new PlatformSchedules(this.#services.client);
    return this.#schedules;
  }

  /**
   * The project's stored skills — reusable instruction sets managed agents attach by reference.
   * Needs managed agents set up.
   */
  get skills(): PlatformSkills {
    this.#skills ??= new PlatformSkills(this.#services.client);
    return this.#skills;
  }

  /** Whether the project is set up to run managed agents. */
  async agentsSetupStatus(): Promise<ManagedAgentsSetupStatus> {
    return (await this.#api.request<{ status: ManagedAgentsSetupStatus }>('GET', `${this.#agentsPath}/setup`)).status;
  }

  /**
   * Sets the project up to run managed agents (provisions its agents database), then waits until
   * it is ready. Safe to call on a project that is already set up.
   */
  async setupAgents(options: WaitOptions = {}): Promise<void> {
    const { ready } = await this.#api.request<{ ready: boolean }>('POST', `${this.#agentsPath}/setup`);
    if (ready) return;
    await waitUntilReady(
      async () => {
        const status = await this.agentsSetupStatus();
        // `none` until the setup started above is recorded.
        return { status: status === 'none' ? 'provisioning' : status };
      },
      `Managed agents setup for project ${this.projectId}`,
      options,
    );
  }

  get #agentsPath() {
    return `/v1/server/projects/${encodeURIComponent(this.projectId)}/agents`;
  }

  /**
   * Creates a managed agent in the project. If the agent is created but reading it back fails, the
   * `MastraPlatformError` thrown has the created agent as its `body`, so it can be found or deleted.
   */
  async createAgent(input: CreatePlatformAgentInput): Promise<PlatformAgent> {
    const created = await this.#services.client.request<PlatformAgentRecord>('/agents', {
      method: 'POST',
      body: toAgentBody(input),
    });
    // The Platform resolves the default model and the tools the connections bring.
    try {
      return await this.getAgent(created.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const status = (error as { status?: unknown }).status;
      throw new MastraPlatformError(
        `Created agent ${created.id}, but reading it back failed: ${reason}`,
        typeof status === 'number' ? status : undefined,
        created,
        { cause: error },
      );
    }
  }

  /**
   * Deletes a managed agent by id, along with its workspace bucket and Gateway key, without
   * reading it first.
   */
  async deleteAgent(agentId: string): Promise<void> {
    // The API answers 204 with no body; `stream` returns the response instead of parsing JSON.
    await this.#services.client.request(`/agents/${encodeURIComponent(agentId)}`, {
      method: 'DELETE',
      stream: true,
    });
  }

  /**
   * An existing managed agent, with its name, instructions, model, and tools read from the
   * Platform. `signal` cancels the read.
   */
  async getAgent(agentId: string, options: { signal?: AbortSignal } = {}): Promise<PlatformAgent> {
    const client = this.#services.client;
    // `details()` takes no signal; this is its request, with one.
    const details = await client.request<GetAgentResponse>(`/agents/${agentId}`, { signal: options.signal });
    return new PlatformAgent(client, {
      id: agentId,
      name: details.name,
      description: details.description,
      instructions: typeof details.instructions === 'string' ? details.instructions : undefined,
      model: gatewayModel(details.provider, details.modelId),
      tools: details.tools,
      memory: () => this.#agentMemoryLookup(),
    });
  }

  #agentMemory?: Promise<PlatformMemory | undefined>;

  /** The Platform Memory the project's managed agents keep their conversations in, once it's ready. */
  #agentMemoryLookup() {
    const lookup = (this.#agentMemory ??= this.#api
      .request<{ memoryInstanceId?: string }>('GET', `${this.#agentsPath}/setup`)
      .then(({ memoryInstanceId }) =>
        memoryInstanceId ? this.getMemory({ instanceId: memoryInstanceId }) : undefined,
      ));
    // Look again next time until the memory is ready.
    return lookup.then(
      memory => {
        if (!memory) this.#agentMemory = undefined;
        return memory;
      },
      error => {
        this.#agentMemory = undefined;
        throw error;
      },
    );
  }

  /**
   * The ID of the Memory instance the project's managed agents keep their conversations in, as
   * the Platform reports it. `undefined` until the agents' memory is set up.
   */
  async getAgentMemoryInstanceId(options: { signal?: AbortSignal } = {}): Promise<string | undefined> {
    const { memoryInstanceId } = await this.#api.request<{ memoryInstanceId?: string }>(
      'GET',
      `${this.#agentsPath}/setup`,
      undefined,
      options,
    );
    return memoryInstanceId || undefined;
  }

  /** Read-only access to a hosted Memory instance's threads and messages. */
  inspectMemory(instanceId: string): PlatformMemoryInspection {
    return new PlatformMemoryInspection(this.#api, this.projectId, instanceId);
  }

  /**
   * A prompt-driven assistant over this project: a local agent whose model runs through the
   * project's Mastra Gateway and whose tools read and change the project through this SDK. Every
   * change first asks the person through `options.confirm`. Needs a Gateway API key
   * (`MASTRA_GATEWAY_API_KEY` or `options.gatewayApiKey`); without one this throws
   * {@link PlatformAssistantSetupError}.
   */
  getAssistant(options: WorkstationAssistantOptions): WorkstationAssistant {
    return new WorkstationAssistant(this, options);
  }

  /**
   * Accounts the signed-in Platform user connected for themselves. Needs a user's session: a
   * project token has no user to own them. Project-wide connections are on {@link connect}.
   */
  getUserConnections(): PlatformOwnedConnections {
    return new PlatformOwnedConnections({ api: this.#api, apiUrl: this.#apiUrl, projectId: this.projectId });
  }

  /**
   * Accounts connected for one managed agent, which it uses in place of the project's and the
   * user's own. Needs a signed-in user's session, like {@link getUserConnections}.
   */
  getAgentConnections(agentId: string): PlatformOwnedConnections {
    return new PlatformOwnedConnections({ api: this.#api, apiUrl: this.#apiUrl, projectId: this.projectId, agentId });
  }

  /** The project's managed agents, keyed by agent ID. `signal` cancels the request. */
  listAgents(options: { signal?: AbortSignal } = {}): Promise<Record<string, GetAgentResponse>> {
    const { client } = this.#services;
    if (!options.signal) return client.listAgents();
    return client.request<Record<string, GetAgentResponse>>('/agents', { signal: options.signal });
  }

  /**
   * A Platform Memory instance. Use it as an agent's `memory`, or read and write threads directly
   * through `memory.client`. `instanceId` falls back to `MASTRA_MEMORY_INSTANCE_ID`.
   */
  getMemory(options: ProjectScoped<PlatformMemoryOptions> = {}): PlatformMemory {
    const { client: _client, ...rest } = options as PlatformMemoryOptions;
    return new PlatformMemory({
      ...rest,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
  }

  /** A Platform Knowledge instance. `instanceId` falls back to `MASTRA_KNOWLEDGE_INSTANCE_ID`. */
  getKnowledge(options: ProjectScoped<PlatformKnowledgeOptions> = {}): PlatformKnowledge {
    return new PlatformKnowledge({
      ...options,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
  }

  /**
   * Read-only views of one of the project's Knowledge instances: its page tree, pages with their
   * notes, search, activity, and importers with their runs. Checks that the instance is this
   * project's before reading anything from it. Makes no request until the first read.
   */
  getKnowledgeInspection(options: { instanceId: string; apiUrl?: string }): PlatformKnowledgeInspection {
    const http = new KnowledgeHttp({
      apiUrl: knowledgeApiUrl(options.apiUrl),
      instanceId: options.instanceId,
      token: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
    return new PlatformKnowledgeInspection(options.instanceId, http);
  }

  /**
   * The project's datasets as the `datasets` storage domain of your own Mastra. Use it with
   * `getExperimentsStorage()` in a `MastraCompositeStore`: your app's datasets, experiment runs
   * (including `startExperiment`) and local Studio then use the project's rows, and Platform Studio
   * shows them too. Everything else stays in your default store.
   *
   * Platform failures throw `PlatformDatasetsStorageError`. A large `batchInsertItems` is sent in
   * chunks of up to 500 items or 4 MiB, each creating one dataset version.
   *
   * @example
   * ```ts
   * const project = new MastraProject();
   * export const mastra = new Mastra({
   *   storage: new MastraCompositeStore({
   *     id: 'storage',
   *     default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
   *     domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
   *   }),
   * });
   * ```
   */
  getDatasetsStorage(): DatasetsStorage {
    return new DatasetsPlatform(this.#storageDomainOptions());
  }

  /**
   * The project's experiments as the `experiments` storage domain of your own Mastra. Use it with
   * `getDatasetsStorage()`: experiment rows reference dataset ids and versions, so both domains must
   * be in the same project. See `getDatasetsStorage()` for an example.
   */
  getExperimentsStorage(): ExperimentsStorage {
    return new ExperimentsPlatform(this.#storageDomainOptions());
  }

  #storageDomainOptions() {
    return {
      apiUrl: this.#apiUrl,
      projectId: this.projectId,
      accessToken: this.#accessToken,
      organizationId: this.#organizationId,
      fetch: this.#options.fetch,
    };
  }

  /**
   * A project file system, by the `id` it was provisioned with, ready to hand to a `Workspace`.
   * Throws while the file system is still provisioning or if provisioning failed.
   */
  async getFilesystem(
    filesystemId: string,
    options: ProjectScoped<Omit<PlatformFilesystemOptions, 'bucketName'>> = {},
  ): Promise<PlatformFilesystem> {
    const record = await this.filesystems.get(filesystemId);
    if (record.status !== 'ready' || !record.bucketName) {
      throw new Error(`File system ${filesystemId} is ${record.status}${record.error ? `: ${record.error}` : ''}`);
    }
    return new PlatformFilesystem({
      id: filesystemId,
      ...options,
      bucketName: record.bucketName,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
  }

  /**
   * Read-only access to a ready project file system's files: list a directory a page at a time and
   * preview the start of a file (64 KiB by default, 256 KiB at most) without downloading the rest.
   * Throws while the file system is still provisioning, if provisioning failed, or if it belongs to
   * another project.
   */
  inspectFilesystem(filesystemId: string): Promise<PlatformFilesystemInspector> {
    return inspectFilesystem(this.filesystems, this.projectId, this.#services.workspaceProxy, filesystemId);
  }

  /**
   * A project database as Mastra storage, for `new Mastra({ storage })`, `new Memory({ storage })`
   * and anything else that takes one. Needs the store package for the database's kind installed:
   * `@mastra/libsql` for Turso, `@mastra/pg` for Neon and Postgres, `@mastra/redis` for Redis.
   */
  async getStorage(databaseId: string, options: PlatformStorageOptions = {}): Promise<MastraStorage> {
    const database = await this.databases.get(databaseId);
    if (database.status !== 'ready') {
      throw new Error(`Database ${databaseId} is ${database.status}${database.error ? `: ${database.error}` : ''}`);
    }
    const { envVars } = await this.databases.connection(databaseId);
    const env = (name: string) => {
      const value = envVars.find(v => v.name === name)?.value;
      if (!value) throw new Error(`Database ${databaseId} has no ${name}`);
      return value;
    };
    const config = { id: options.id ?? databaseId, disableInit: options.disableInit };
    switch (database.kind) {
      case 'turso': {
        const { LibSQLStore } = await import('@mastra/libsql');
        return new LibSQLStore({ ...config, url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_AUTH_TOKEN') });
      }
      case 'neon':
      case 'postgres': {
        const { PostgresStore } = await import('@mastra/pg');
        return new PostgresStore({ ...config, connectionString: env('DATABASE_URL') });
      }
      case 'redis': {
        const { RedisStore } = await import('@mastra/redis');
        return new RedisStore({ ...config, connectionString: env('REDIS_URL') });
      }
    }
  }

  /**
   * Starts a Platform sandbox, on E2B, and resolves once it is running. Pass `sandboxId` to
   * reattach to an existing sandbox instead of provisioning a new one.
   */
  async createSandbox(options: ProjectScoped<PlatformSandboxOptions> = {}): Promise<PlatformSandbox> {
    const sandbox = new PlatformSandbox({
      ...options,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
    await sandbox.start();
    return sandbox;
  }

  /**
   * Reconnects to a sandbox started earlier, by the `sandboxId` you saved. Throws instead of
   * starting a replacement when the sandbox no longer exists.
   */
  async getSandbox(
    sandboxId: string,
    options: ProjectScoped<Omit<PlatformSandboxOptions, 'sandboxId' | 'reattach'>> = {},
  ): Promise<PlatformSandbox> {
    if (!sandboxId) throw new Error('getSandbox: sandboxId is required');
    return this.createSandbox({ ...options, sandboxId, reattach: 'required' });
  }

  /**
   * Hosted browsers for an agent's `browser`, in this project. Each thread gets its own browser by
   * default, ended when the thread's browser closes; with `scope: 'shared'`, every thread drives one
   * browser, ended when this one closes. Pass `environmentId` or set `MASTRA_ENVIRONMENT_ID`. Makes
   * no request: browsers start when an agent first uses them.
   */
  createBrowser(options: ProjectScoped<PlatformBrowserOptions> = {}): PlatformBrowser {
    return new PlatformBrowser({
      ...options,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.fetch,
    });
  }
}

/** An agent's model as `provider/model`, however the Platform splits it into provider and ID. */
function gatewayModel(provider: string | undefined, modelId: string | undefined) {
  if (!modelId) return undefined;
  return modelId.includes('/') || !provider || provider === 'mastra' ? modelId : `${provider}/${modelId}`;
}

/** One organization the signed-in user belongs to, as `/v1/auth/orgs` reports it. */
export interface PlatformOrganization {
  id: string;
  name: string;
  role: string;
  /** Whether the server's saved session currently points at this organization. */
  isCurrent: boolean;
}

/**
 * Client for the Mastra Platform API: the organization's projects, plus everything a
 * `MastraProject` has for the project the credentials name (`projectId`, `MASTRA_PROJECT_ID`, or a
 * project access token's project).
 *
 * @example
 * ```ts
 * const platform = new MastraPlatform({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });
 * const agent = await platform.createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
 * const response = await agent.stream('Where is my invoice?', { memory: { thread: 'thread-1', resource: 'user-1' } });
 * ```
 */
export class MastraPlatform extends MastraProject {
  /** The organization's projects. */
  readonly projects: PlatformProjects;
  readonly #options: MastraPlatformOptions;
  readonly #api: PlatformApi;

  constructor(options: MastraPlatformOptions = {}) {
    super(options);
    const { accessToken, apiUrl, organizationId, api } = resolveOptions(options, 'MastraPlatform');
    // Projects keep what this client resolved, even if the environment changes later.
    this.#options = { ...options, accessToken, apiUrl, organizationId };
    this.#api = api;
    this.projects = new PlatformProjects(api);
  }

  /**
   * One project in the organization, with the same credentials. Makes no request: a project that
   * doesn't exist fails on first use.
   */
  getProject(projectId: string): MastraProject {
    return new MastraProject({ ...this.#options, projectId });
  }

  /**
   * The organizations the signed-in user belongs to. Needs a user session token; an organization
   * API key that cannot list organizations gets the server's error.
   */
  async listOrganizations(options?: { signal?: AbortSignal }): Promise<PlatformOrganization[]> {
    return (
      await this.#api.request<{ organizations: PlatformOrganization[] }>('GET', '/v1/auth/orgs', undefined, options)
    ).organizations;
  }

  /**
   * The same credentials acting in another organization. Makes no request. The new client starts
   * without a project: organizations don't share project IDs.
   */
  withOrganization(organizationId: string): MastraPlatform {
    return new MastraPlatform({ ...this.#options, organizationId, projectId: undefined });
  }
}
