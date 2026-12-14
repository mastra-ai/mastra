import { MastraClient } from '@mastra/client-js';
import { ConnectClient } from '@mastra/connect';
import type { MastraStorage } from '@mastra/core/storage';
import { PlatformClient, PlatformFilesystem, PlatformSandbox } from '@mastra/platform-workspace';
import type { PlatformFilesystemOptions, PlatformSandboxOptions } from '@mastra/platform-workspace';
import { PlatformAgent, toAgentBody } from './agents/platform-agent';
import type { CreatePlatformAgentInput, PlatformAgentRecord } from './agents/platform-agent';
import { PlatformBrowsers } from './browser/browsers';
import { PlatformBrowser } from './browser/index';
import type { PlatformBrowserOptions } from './browser/index';
import { PlatformDatasets } from './datasets/platform-datasets';
import { PlatformGateway } from './gateway/index';
import { PlatformKnowledge } from './knowledge/index';
import type { PlatformKnowledgeOptions } from './knowledge/index';
import { PlatformMemory } from './memory/platform-memory';
import type { PlatformMemoryOptions } from './memory/platform-memory';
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
  /** Resolve the signed-in user's bearer session before each request, instead of using a static key. */
  sessionToken?: () => Promise<string>;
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
  fetch?: typeof fetch;
}

/** Gateway transport for a signed-in host: an OpenAI/Anthropic-compatible base URL and an authenticating fetch. */
export interface SessionGateway {
  baseURL: string;
  fetch: typeof fetch;
}

/** `MastraPlatformExporter` options that publish through the signed-in host's project. */
export interface SessionObservability {
  accessToken: () => Promise<string>;
  resolveFromEnv: false;
  tracesEndpoint: string;
  logsEndpoint: string;
  metricsEndpoint: string;
  scoresEndpoint: string;
  feedbackEndpoint: string;
}

/** Credentials and endpoints from options, falling back to the environment. */
function resolveOptions(options: MastraProjectOptions, client: string) {
  if (options.sessionToken && options.accessToken) throw new Error('Specify either sessionToken or accessToken');
  const accessToken = options.sessionToken
    ? undefined
    : (options.accessToken ?? env('MASTRA_PLATFORM_ACCESS_TOKEN') ?? env('MASTRA_PLATFORM_SECRET_KEY'));
  if (!accessToken && !options.sessionToken) {
    throw new Error(`${client}: accessToken is required. Pass it or set MASTRA_PLATFORM_ACCESS_TOKEN`);
  }
  const apiUrl = options.apiUrl ?? env('MASTRA_PLATFORM_API_URL') ?? DEFAULT_API_URL;
  const organizationId = options.organizationId ?? env('MASTRA_ORG_ID');
  const api = new PlatformApi({
    apiUrl,
    accessToken: options.sessionToken ?? accessToken!,
    organizationId,
    fetch: options.fetch,
  });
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
  readonly #accessToken: string | (() => Promise<string>);
  readonly #apiUrl: string;
  readonly #organizationId: string | undefined;
  readonly #api: PlatformApi;
  readonly #projectId: string | undefined;
  #project: ProjectServices | undefined;
  #datasets: PlatformDatasets | undefined;

  constructor(options: MastraProjectOptions = {}) {
    const { accessToken, apiUrl, organizationId, api } = resolveOptions(options, new.target.name);
    this.#options = options;
    this.#accessToken = options.sessionToken ?? accessToken!;
    this.#apiUrl = apiUrl;
    this.#organizationId = organizationId;
    this.#api = api;
    this.#projectId = options.projectId ?? env('MASTRA_PROJECT_ID') ?? (accessToken && tokenProjectId(accessToken));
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
    const token = this.#accessToken;
    // Managed agents and Connect still accept only static header values.
    const clientFetch: typeof fetch | undefined =
      typeof token === 'string'
        ? this.#options.fetch
        : async (input, init) => {
            const request = new Request(input, init);
            const { signal } = request;
            signal.throwIfAborted();
            let onAbort: () => void = () => {};
            const cancelled = new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
            });
            const value = await Promise.race([token(), cancelled]).finally(() => {
              signal.removeEventListener('abort', onAbort);
            });
            signal.throwIfAborted();
            if (!value?.trim()) throw new Error('Missing session credential');
            try {
              request.headers.set('authorization', `Bearer ${value}`);
              const response = await (this.#options.fetch ?? fetch)(request, {
                redirect: request.redirect === 'manual' ? 'manual' : 'error',
              });
              if (response.status < 400) return response;
              const bytes = response.body === null ? null : await response.arrayBuffer();
              const text = bytes ? new TextDecoder().decode(bytes) : '';
              let decoded = text;
              try {
                decoded = JSON.stringify(JSON.parse(text));
              } catch {
                // Plain-text error.
              }
              const redact = (field: string) => field.split(value).join('[REDACTED]');
              const headers = new Headers(response.headers);
              response.headers.forEach((field, name) => {
                if (field.includes(value)) headers.set(name, redact(field));
              });
              const body = decoded.includes(value) || text.includes(value) ? redact(decoded) : bytes;
              if (typeof body === 'string') {
                headers.delete('content-length');
                headers.delete('content-encoding');
              }
              return new Response(body, { status: response.status, statusText: redact(response.statusText), headers });
            } catch (error) {
              // Connect only knows the placeholder, so redact before its telemetry sees the error.
              const redact = (text: string) => text.split(value).join('[REDACTED]');
              if (error instanceof DOMException) {
                throw new DOMException(redact(error.message), redact(error.name));
              }
              const safe = new Error(redact(error instanceof Error ? error.message : String(error)));
              if (error instanceof Error) safe.name = redact(error.name);
              throw safe;
            }
          };
    const clientToken = typeof token === 'string' ? token : `host-session-${crypto.randomUUID()}`;
    this.#project = {
      client: new MastraClient({
        baseUrl: this.#apiUrl,
        apiPrefix: `/v1/server/projects/${encodeURIComponent(projectId)}`,
        headers: {
          authorization: `Bearer ${clientToken}`,
          ...(organizationId ? { 'x-organization-id': organizationId } : {}),
        },
        fetch: clientFetch,
      }),
      connect: new ConnectClient({
        accessToken: clientToken,
        projectId,
        orgId: organizationId,
        fetch: clientFetch,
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
      browsers: new PlatformBrowsers(
        new PlatformClient({
          accessToken: this.#accessToken,
          projectId,
          fetch: this.#options.fetch,
        }),
      ),
      fetch: clientFetch,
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
   * An existing managed agent, with its name, instructions, model, and tools read from the
   * Platform.
   */
  async getAgent(agentId: string): Promise<PlatformAgent> {
    const client = this.#services.client;
    const details = await client.getAgent(agentId).details();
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

  /** The project's managed agents, keyed by agent ID. */
  listAgents() {
    return this.#services.client.listAgents();
  }

  /**
   * A Platform Memory instance. Use it as an agent's `memory`, or read and write threads directly
   * through `memory.client`. `instanceId` falls back to `MASTRA_MEMORY_INSTANCE_ID`.
   */
  getMemory(options: ProjectScoped<PlatformMemoryOptions> = {}): PlatformMemory {
    const { client: _client, ...rest } = options as PlatformMemoryOptions;
    if (this.#options.sessionToken) {
      const project = this.projectId;
      const instance = rest.instanceId ?? env('MASTRA_MEMORY_INSTANCE_ID');
      if (!instance || !/^[\w-]+$/.test(instance) || !/^[\w-]+$/.test(project))
        throw new Error('Invalid session Memory scope');
      rest.instanceId = instance;
      rest.apiUrl = this.#apiUrl;
    }
    return new PlatformMemory({
      ...rest,
      accessToken: this.#accessToken,
      projectId: this.projectId,
      fetch: this.#options.sessionToken
        ? async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input.toString());
            url.pathname = url.pathname.replace('/v1/memory/', `/v1/server/projects/${this.projectId}/memory/`);
            return (this.#options.fetch ?? fetch)(url, { ...init, redirect: 'error' });
          }
        : this.#options.fetch,
    });
  }

  #sessionBase(service: string): string {
    if (!this.#options.sessionToken) throw new Error(`${service} through the project requires sessionToken`);
    if (!/^[\w-]+$/.test(this.projectId)) throw new Error(`Invalid session ${service} project`);
    return `${this.#apiUrl.replace(/\/$/, '')}/v1/server/projects/${this.projectId}`;
  }

  /**
   * The project's Gateway for a signed-in host. Requests carry a fresh session credential, never follow
   * redirects, and have the credential redacted from error responses; the Platform calls the Gateway
   * with the project's key. Requires `sessionToken`.
   */
  getSessionGateway(): SessionGateway {
    const base = this.#sessionBase('Gateway');
    const sessionFetch = this.#services.fetch!;
    return {
      baseURL: `${base}/gateway/v1`,
      fetch: (input, init) => {
        const request = new Request(input, init);
        if (!request.url.startsWith(`${base}/gateway/v1/`)) throw new Error('Request is outside the session Gateway');
        return sessionFetch(request);
      },
    };
  }

  /**
   * `MastraPlatformExporter` options that publish this host's traces to the project with the session
   * credential. Requires `sessionToken`.
   */
  getSessionObservability(): SessionObservability {
    const base = `${this.#sessionBase('Observability')}/observability`;
    const token = this.#options.sessionToken!;
    return {
      accessToken: async () => {
        const value = await token();
        if (!value?.trim()) throw new Error('Missing session credential');
        return value;
      },
      resolveFromEnv: false,
      tracesEndpoint: `${base}/spans/publish`,
      logsEndpoint: `${base}/logs/publish`,
      metricsEndpoint: `${base}/metrics/publish`,
      scoresEndpoint: `${base}/scores/publish`,
      feedbackEndpoint: `${base}/feedback/publish`,
    };
  }

  /** A Platform Knowledge instance. `instanceId` falls back to `MASTRA_KNOWLEDGE_INSTANCE_ID`. */
  getKnowledge(options: ProjectScoped<PlatformKnowledgeOptions> = {}): PlatformKnowledge {
    if (this.#options.sessionToken) {
      if (!/^[\w-]+$/.test(this.projectId)) throw new Error('Invalid session Knowledge project');
      const base = options.apiUrl ?? env('MASTRA_KNOWLEDGE_API_URL') ?? 'https://knowledge-api.mastra.ai';
      options = { ...options, apiUrl: `${base.replace(/\/$/, '')}/projects/${this.projectId}` };
    }
    return new PlatformKnowledge({ ...options, accessToken: this.#accessToken, projectId: this.projectId });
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

  constructor(options: MastraPlatformOptions = {}) {
    super(options);
    const { accessToken, apiUrl, organizationId, api } = resolveOptions(options, 'MastraPlatform');
    // Projects keep what this client resolved, even if the environment changes later.
    this.#options = { ...options, accessToken, apiUrl, organizationId };
    this.projects = new PlatformProjects(api);
  }

  /**
   * One project in the organization, with the same credentials. Makes no request: a project that
   * doesn't exist fails on first use.
   */
  getProject(projectId: string): MastraProject {
    return new MastraProject({ ...this.#options, projectId });
  }
}
