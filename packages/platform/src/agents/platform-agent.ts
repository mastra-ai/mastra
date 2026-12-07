import type {
  ChannelConnectResult,
  ListMemoryThreadMessagesResponse,
  MastraDBMessage,
  SendAgentSignalParams,
  StreamParamsBaseWithoutMessages,
} from '@mastra/client-js';
import { MastraClient } from '@mastra/client-js';
import { Agent, MessageList, createMessageSignal, createSignal } from '@mastra/core/agent';
import type {
  AgentAbortThreadOptions,
  AgentExecutionOptionsBase,
  AgentListSuspendedRunsOptions,
  AgentListSuspendedRunsResult,
  AgentMessageInput,
  AgentSignal,
  AgentSignalType,
  AgentSubscribeToThreadOptions,
  AgentThreadPeerAdvertisement,
  AgentThreadSubscription,
  CancelQueuedAgentMessagesOptions,
  CancelQueuedAgentMessagesResult,
  CreatedAgentSignal,
  PublicStructuredOutputOptions,
  QueueAgentMessageOptions,
  QueueAgentMessageResult,
  QueueAgentSignalOptions,
  QueueAgentSignalResult,
  SendAgentMessageOptions,
  SendAgentMessageResult,
  SendAgentSignalAccepted,
  SendAgentSignalOptions,
  SendAgentSignalResult,
  ToolsInput,
} from '@mastra/core/agent';
import type { AIV5ResponseMessage, MessageListInput } from '@mastra/core/agent/message-list';
import { getErrorFromUnknown } from '@mastra/core/error';
import type { LanguageModel } from '@mastra/core/llm';
import type { MastraMemory } from '@mastra/core/memory';
import { MASTRA_RESOURCE_ID_KEY, RequestContext, withoutLiveRequestKeys } from '@mastra/core/request-context';
import { toStandardSchema } from '@mastra/core/schema';
import type { GoalObjectiveRecord } from '@mastra/core/storage';
import { MastraModelOutput } from '@mastra/core/stream';
import type { ChunkType, FullOutput } from '@mastra/core/stream';
import { createTool } from '@mastra/core/tools';
import { MastraPlatformError } from '../provisioning/index';

type ClientAgent = ReturnType<MastraClient['getAgent']>;

const SIGNAL_CATEGORY: Record<string, string> = { 'system-reminder': 'reactive', 'user-message': 'user' };

/** Whether a subscriber asked not to see this signal chunk, as `hideSignals` does locally. */
function isHiddenSignal(chunk: unknown, hideSignals: boolean | AgentSignalType[] | undefined): boolean {
  if (!hideSignals || !chunk || typeof chunk !== 'object' || !('type' in chunk) || !('data' in chunk)) return false;
  if (!['data-signal', 'data-user-message', 'data-user-message-pending'].includes(chunk.type as string)) return false;
  const data = chunk.data as { type?: unknown } | null;
  if (typeof data?.type !== 'string') return false;
  if (hideSignals === true) return true;
  const category = SIGNAL_CATEGORY[data.type] ?? data.type;
  return hideSignals.some(type => (SIGNAL_CATEGORY[type] ?? type) === category);
}

/** Agent configuration accepted by the Managed Agents API when creating an agent. */
export interface CreatePlatformAgentInput {
  name: string;
  description?: string;
  instructions: string;
  /**
   * Gateway model as `provider/model`, e.g. `openai/gpt-5-mini`. Inference is billed to the
   * agent's own Mastra Gateway key. Defaults to the Platform's default model.
   */
  model?: string;
  /** Project Connect connections whose tools the agent can use. */
  connectionIds?: string[];
  /** Stored skills in the project to attach to the agent. */
  skillIds?: string[];
  /** Built-in Platform tools to enable, by id (e.g. `list_agents`). */
  builtinTools?: string[];
  /** Expose the agent's tools through code mode. On unless set to `false`. */
  codeMode?: boolean;
  /** Per-connection tool allowlists and approval rules, keyed by connection id. */
  connectionToolSettings?: Record<string, { allowTools?: string[]; requireApproval?: boolean | string[] }>;
  /** Remote MCP servers whose tools the agent can use. `headers` are write-only. */
  mcpServers?: {
    serverId: string;
    name: string;
    url: string;
    environmentId?: string;
    headers?: Record<string, string>;
  }[];
  /** Expose the agent itself as an MCP server. */
  deployMcp?: boolean;
  /** Add the coding prompt to the agent's instructions. */
  codingPrompt?: boolean;
  /** Load `AGENTS.md`-style instructions from the agent's repositories. */
  repositoryInstructions?: boolean;
  avatarUrl?: string | null;
  /** GitHub App the agent answers as; `null` detaches it. */
  githubBotAppId?: string | null;
  /** Defaults for thread goals: judge model as `provider/model`, run budget, and judge prompt. */
  goal?: { enabled?: boolean; judgeModel?: string; maxRuns?: number; prompt?: string };
  /** The agent's hosted browser. On unless set to `false`. */
  browser?: boolean;
}

export type UpdatePlatformAgentInput = Partial<Omit<CreatePlatformAgentInput, 'instructions'>> & {
  /** A plain string, or blocks: inline text, saved prompt blocks, or references to them. */
  instructions?: string | PlatformInstructionBlock[];
  /** Processors and scorers from the project's running Mastra servers (see `listDeploys`). */
  deploys?: PlatformAgentDeployPick[];
};

export type PlatformInstructionBlock =
  | { type: 'text'; content: string }
  | { type: 'prompt_block'; content: string; rules?: unknown }
  | { type: 'prompt_block_ref'; id: string; rules?: unknown };

export interface PlatformAgentDeployPick {
  environmentId: string;
  processors?: { processorId: string; phases: ('input' | 'output')[] }[];
  scorers?: { scorerId: string; sampleRate?: number }[];
}

export interface PlatformBuiltinToolGroup {
  id: string;
  name: string;
  tools: { id: string; name: string; description: string }[];
}

export interface PlatformProjectMcpServer {
  environmentId: string;
  environmentName: string;
  serverId: string;
  name: string;
  url: string;
  isDefault?: boolean;
}

export interface PlatformProjectDeploy {
  environmentId: string;
  environmentName: string;
  url: string;
  processors?: { id: string; name?: string; phases: string[] }[] | null;
  scorers?: { id: string; name?: string }[] | null;
}

export interface PlatformStoredSkill {
  id: string;
  name: string;
  description?: string | null;
  instructions?: string | null;
}

/**
 * Which environment to read or write. Agents use the project's environment by default
 * (`source: 'factory'`); writes through the agent are rejected while it inherits.
 * `scope: 'project'` edits the project environment shared by the project and every inheriting agent;
 * `scope: 'agent'` edits (and on first write, creates) an override private to this agent.
 */
export interface PlatformEnvironmentOptions {
  scope?: 'project' | 'agent';
}

export interface PlatformAgentEnvironment {
  /** `factory` when the agent uses the project environment, `agent` when it overrides it. */
  source?: 'factory' | 'agent';
  sandbox: { capabilities: { builds: { available: boolean; history: boolean } } };
  build?: { buildId: string; attemptedAt: string | null; status?: string } | null;
  settings: Record<string, unknown>;
  sandboxWorkingDirectory: string | null;
  workspaceSetupCommand: string | null;
  repositories: {
    projectRepositoryId: string;
    slug: string | null;
    position: number;
    inEnvironment: boolean;
    setupCommand: string | null;
  }[];
}

export interface PlatformAgentEnvironmentPatch {
  sandboxWorkingDirectory?: string | null;
  workspaceSetupCommand?: string | null;
  settings?: Record<string, unknown>;
  repositories?: {
    projectRepositoryId: string;
    position?: number;
    inEnvironment?: boolean;
    setupCommand?: string | null;
  }[];
}

/** A thread's Observational Memory fill, from {@link PlatformAgent.memoryUsage}. */
export interface PlatformMemoryUsage {
  /** Tokens of messages not yet observed. Observation runs when this reaches `messageThreshold`. */
  messageTokens: number;
  messageThreshold: number;
  /** Tokens of stored observations. Reflection runs when this reaches `observationThreshold`. */
  observationTokens: number;
  observationThreshold: number;
}

type Threshold = number | { min: number; max: number };

/** OM's defaults when the agent's config leaves a threshold unset. */
const OM_DEFAULT_THRESHOLDS = { messageTokens: 30_000, observationTokens: 40_000 };

function threshold(value: Threshold | undefined, fallback: number) {
  if (value === undefined) return fallback;
  return typeof value === 'number' ? value : value.max;
}

export interface PlatformAgentEnvVar {
  name: string;
  appliesTo: 'build' | 'runtime' | 'both';
  updatedAt: string;
}

/** A stored managed agent as the Managed Agents API returns it. */
export interface PlatformAgentRecord {
  id: string;
  name: string;
  description?: string;
  [key: string]: unknown;
}

/** One of a managed agent's tools, as the Platform describes it. */
export interface PlatformAgentToolInfo {
  id: string;
  description?: string;
  /** JSON Schema of the tool's input, serialized as the Platform sends it. */
  inputSchema?: string;
  outputSchema?: string;
  requireApproval?: boolean;
}

/** What a `PlatformAgent` knows about its managed agent before it runs. */
export interface PlatformAgentConfig {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  /** Gateway model as `provider/model`, e.g. `openai/gpt-5-mini`. */
  model?: string;
  /** The agent's tools, keyed by name, as the Platform's agent details list them. */
  tools?: Record<string, PlatformAgentToolInfo>;
  /** Resolves the Memory the agent's conversations are kept in. */
  memory?: () => Promise<MastraMemory | undefined>;
}

/**
 * Run options for a managed agent. The run happens on the Platform, so only options that cross the
 * wire apply: `memory`, `resourceId`, `runId`, `requestContext`, `structuredOutput`,
 * `maxSteps`, `modelSettings`, `toolChoice`, `activeTools`, `instructions`, `system`, `context`,
 * `savePerStep`, `providerOptions`, `requireToolApproval`, and `abortSignal`. `onChunk`,
 * `onStepFinish`, `onFinish`, and `onError` run locally. Options that act on a local run, such as
 * tools or processors, are ignored. A run that waits for tool approval suspends on the Platform;
 * continue it with `approveToolCall`, `declineToolCall`, or `sendToolApproval`.
 *
 * A project access token is not tied to a user, so a run must name the end user it acts for with
 * `resourceId`, `memory.resource`, or the request context's `mastra__resourceId`.
 */
export type PlatformAgentRunOptions<OUTPUT = unknown> = AgentExecutionOptionsBase<OUTPUT> & {
  /** The end user the run acts for. Defaults to `memory.resource`. */
  resourceId?: string;
  structuredOutput?: PublicStructuredOutputOptions<OUTPUT>;
};

const FORWARDED_OPTIONS = [
  'memory',
  'resourceId',
  'runId',
  'maxSteps',
  'modelSettings',
  'toolChoice',
  'activeTools',
  'instructions',
  'system',
  'context',
  'savePerStep',
  'providerOptions',
  'abortSignal',
  'requireToolApproval',
] as const;

export function toAgentBody(input: UpdatePlatformAgentInput): Record<string, unknown> {
  const { model, goal, ...rest } = input;
  const body: Record<string, unknown> = { ...rest };
  if (model !== undefined) body.model = { provider: 'mastra', name: model };
  if (goal !== undefined) {
    const { judgeModel, ...goalRest } = goal;
    body.goal =
      judgeModel === undefined ? goalRest : { ...goalRest, judgeModel: { provider: 'mastra', name: judgeModel } };
  }
  return body;
}

/**
 * The agent's model as the framework sees it: the same Gateway model the Platform runs. With
 * `MASTRA_GATEWAY_API_KEY` set it runs locally through the Mastra Gateway, billed to that key;
 * without one it reports the model and refuses to be called.
 */
function platformModel(model: string | undefined) {
  return (): LanguageModel | string => {
    if (model && process.env.MASTRA_GATEWAY_API_KEY) return `mastra/${model}`;
    const id = model ?? 'platform-default';
    const slash = id.indexOf('/');
    const refuse = () => {
      throw new Error(
        `Set MASTRA_GATEWAY_API_KEY to call managed agent model ${id} locally through the Mastra Gateway`,
      );
    };
    return {
      specificationVersion: 'v2',
      provider: slash > 0 ? id.slice(0, slash) : 'mastra-platform',
      modelId: slash > 0 ? id.slice(slash + 1) : id,
      supportedUrls: {},
      doGenerate: refuse,
      doStream: refuse,
    };
  };
}

/** A schema the Platform sent through superjson; plain JSON Schema keeps its body under `json`. */
function wireSchema(serialized: string | undefined) {
  if (!serialized) return undefined;
  const parsed = JSON.parse(serialized) as { json?: unknown };
  return (parsed && typeof parsed === 'object' && 'json' in parsed ? parsed.json : parsed) as never;
}

/**
 * Entries of a request context that can travel to the Platform: caller data only, as JSON. Mastra's
 * own `mastra__`/`__mastra_` keys hold local run state, sometimes live objects, and the Platform
 * would refuse them anyway. The signed-in user, roles and permissions, including the unprefixed
 * aliases the server auth middleware writes next to them, belong to the local request and stay too.
 */
function wireRequestContext(context: AgentExecutionOptionsBase<unknown>['requestContext']) {
  if (!context) return undefined;
  const entries = context instanceof RequestContext ? Object.fromEntries(context.entries()) : context;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(withoutLiveRequestKeys(entries))) {
    if (key.startsWith('mastra__') || key.startsWith('__mastra_') || key === 'MastraMemory') continue;
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) out[key] = JSON.parse(json);
    } catch {
      // Not JSON (a live object or a cycle): it stays local.
    }
  }
  return out;
}

/**
 * A managed agent on Mastra Platform, as a Mastra `Agent`. Register it in `new Mastra({ agents })`,
 * give it to another agent as a sub-agent, or use it as a workflow step like any other agent; its
 * runs happen on the Platform with the agent's own instructions, tools, and memory. Get one from
 * `MastraPlatform.createAgent` or `getAgent`.
 */
export class PlatformAgent extends Agent<string> {
  readonly #client: MastraClient;
  readonly #remote: ClientAgent;
  readonly #memory: PlatformAgentConfig['memory'];
  // Platform serves a project's channel routes under its agents router.
  readonly #channels: MastraClient['channels'];
  // Core's description is fixed at construction; `update()` can change the Platform's.
  #description: string | undefined;
  // Counts tool refreshes, so an older refresh that answers last can't install stale tools.
  #toolsRevision = 0;

  constructor(client: MastraClient, config: PlatformAgentConfig) {
    super({
      id: config.id,
      name: config.name,
      description: config.description,
      instructions: config.instructions ?? '',
      model: platformModel(config.model),
    });
    this.#client = client;
    this.#remote = client.getAgent(config.id);
    this.#channels = new MastraClient({
      ...client.options,
      apiPrefix: `${client.options.apiPrefix ?? ''}/agents`,
    }).channels;
    this.#memory = config.memory;
    this.#description = config.description;
    this.__setTools(this.#tools(config.tools ?? {}));
  }

  /**
   * The agent's tools, described as the Platform reports them. Calling one runs it on the Platform
   * with the agent's own connections, for the end user named by the calling agent's
   * `resourceId`, or the request context's `mastra__resourceId`.
   */
  #tools(infos: Record<string, PlatformAgentToolInfo>): ToolsInput {
    const tools: ToolsInput = {};
    for (const [name, info] of Object.entries(infos)) {
      tools[name] = createTool({
        id: info.id,
        description: info.description ?? '',
        inputSchema: wireSchema(info.inputSchema),
        outputSchema: wireSchema(info.outputSchema),
        requireApproval: info.requireApproval,
        execute: async (data, context) => {
          const contextResourceId = context?.requestContext?.get(MASTRA_RESOURCE_ID_KEY);
          const resourceId =
            context?.agent?.resourceId ?? (typeof contextResourceId === 'string' ? contextResourceId : undefined);
          const requestContext = wireRequestContext(context?.requestContext);
          return this.#client.request(`${this.#path}/tools/${encodeURIComponent(info.id)}/execute`, {
            method: 'POST',
            body: {
              data,
              ...(resourceId && { resourceId }),
              ...(requestContext && Object.keys(requestContext).length > 0 && { requestContext }),
            },
          });
        },
      });
    }
    return tools;
  }

  /** The agent's resolved configuration on the Platform: instructions, model, tools, and skills. */
  details() {
    return this.#remote.details();
  }

  /** Channel platforms (Slack, Telegram, Teams, …) the project can connect agents to. */
  listChannelPlatforms() {
    return this.#channels.listPlatforms();
  }

  /** This agent's installation on each channel platform it's connected to. */
  async listChannels() {
    const platforms = await this.#channels.listPlatforms();
    const installs = await Promise.all(
      platforms.map(p => this.#channels.listInstallations(p.id, this.id).catch(() => [])),
    );
    return installs.flat();
  }

  /**
   * Starts connecting the agent to a channel platform. An `oauth` or `deep_link` result carries
   * the URL the user must open to finish; `immediate` is already connected.
   */
  connectChannel(platform: string, options?: Record<string, unknown>): Promise<ChannelConnectResult> {
    return this.#channels.connect(platform, this.id, options);
  }

  async disconnectChannel(platform: string): Promise<void> {
    await this.#channels.disconnect(platform, this.id);
  }

  #environment(path: string, { scope }: PlatformEnvironmentOptions) {
    if (scope === 'project') return `/factory/environment${path}`;
    return `${this.#path}/environment${path}${scope ? `?scope=${scope}` : ''}`;
  }

  /** The agent's coding environment: sandbox, repositories, setup command, and last build. */
  async environment(options: PlatformEnvironmentOptions = {}): Promise<PlatformAgentEnvironment> {
    return (await this.#client.request<{ environment: PlatformAgentEnvironment }>(this.#environment('', options)))
      .environment;
  }

  /** Changes the coding environment. A `null` setting clears it back to the provider default. */
  async updateEnvironment(
    patch: PlatformAgentEnvironmentPatch,
    options: PlatformEnvironmentOptions = {},
  ): Promise<PlatformAgentEnvironment> {
    return (
      await this.#client.request<{ environment: PlatformAgentEnvironment }>(this.#environment('', options), {
        method: 'PATCH',
        body: patch,
      })
    ).environment;
  }

  /** Adds a GitHub repository to the coding environment; it's cloned into the sandbox on the next build. */
  async linkRepository(
    link: { installationId: number; repositoryId: number; fullName: string },
    options: PlatformEnvironmentOptions = {},
  ): Promise<void> {
    await this.#client.request(this.#environment('/repositories', options), {
      method: 'POST',
      body: {
        installationId: String(link.installationId),
        repositoryId: String(link.repositoryId),
        fullName: link.fullName,
      },
    });
  }

  /** Removes a repository from the coding environment. */
  async unlinkRepository(projectRepositoryId: string, options: PlatformEnvironmentOptions = {}): Promise<void> {
    await this.#client.request(this.#environment(`/repositories/${encodeURIComponent(projectRepositoryId)}`, options), {
      method: 'DELETE',
    });
  }

  /** Starts a sandbox image build from the current environment. */
  async buildEnvironment(options: PlatformEnvironmentOptions = {}): Promise<void> {
    await this.#client.request(this.#environment('/build', options), { method: 'POST' });
  }

  /** Names of the sandbox's environment variables; values are write-only. */
  async listEnvVars(
    options: PlatformEnvironmentOptions = {},
  ): Promise<{ envs: PlatformAgentEnvVar[]; writable: boolean }> {
    return this.#client.request(this.#environment('/envs', options));
  }

  async setEnvVar(
    name: string,
    value: string,
    {
      appliesTo = 'both',
      ...options
    }: PlatformEnvironmentOptions & { appliesTo?: PlatformAgentEnvVar['appliesTo'] } = {},
  ): Promise<void> {
    await this.#client.request(this.#environment(`/envs/${encodeURIComponent(name)}`, options), {
      method: 'PUT',
      body: { value, appliesTo },
    });
  }

  async deleteEnvVar(name: string, options: PlatformEnvironmentOptions = {}): Promise<void> {
    await this.#client.request(this.#environment(`/envs/${encodeURIComponent(name)}`, options), { method: 'DELETE' });
  }

  /** The agent's stored settings, as {@link update} last saved them. */
  async record(): Promise<PlatformAgentRecord> {
    const body = await this.#client.request<
      PlatformAgentRecord & {
        metadata?: Partial<PlatformAgentRecord> & { kind?: string };
        storedInstructions?: PlatformAgentRecord['instructions'];
      }
    >(this.#path);
    // The editable settings (built-in tools, code mode, goal, …) are stored in `metadata`, the
    // coding prompt as the agent's `kind`, and the instruction blocks as `storedInstructions`
    // (`instructions` is their resolved text).
    const { storedInstructions, ...rest } = body;
    return {
      ...rest,
      ...body.metadata,
      instructions: storedInstructions ?? body.instructions,
      codingPrompt: body.metadata?.kind === 'coding',
    };
  }

  /** The chat models the agent's Mastra Gateway key can call, as `provider/model` ids. */
  async listModels(): Promise<{ id: string; releaseDate?: string }[]> {
    return (await this.#client.request<{ models: { id: string; releaseDate?: string }[] }>(`${this.#path}/models`))
      .models;
  }

  /**
   * Observational Memory usage for a thread: tokens of unobserved messages and of observations,
   * each against the threshold that triggers observation or reflection. `undefined` when OM is off.
   */
  async memoryUsage({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<PlatformMemoryUsage | undefined> {
    const [config, memory] = await Promise.all([
      this.#client.getMemoryConfig({ agentId: this.id }),
      this.#client.getObservationalMemory({ agentId: this.id, threadId, resourceId }),
    ]);
    const om = (
      config.config as
        | { observationalMemory?: { enabled?: boolean; messageTokens?: Threshold; observationTokens?: Threshold } }
        | undefined
    )?.observationalMemory;
    if (!om?.enabled) return undefined;
    return {
      messageTokens: memory.record?.pendingMessageTokens ?? 0,
      messageThreshold: threshold(om.messageTokens, OM_DEFAULT_THRESHOLDS.messageTokens),
      observationTokens: memory.record?.observationTokenCount ?? 0,
      observationThreshold: threshold(om.observationTokens, OM_DEFAULT_THRESHOLDS.observationTokens),
    };
  }

  /** Every built-in tool the Platform offers, grouped; pick ids for `builtinTools`. */
  async listBuiltinTools(): Promise<PlatformBuiltinToolGroup[]> {
    return (await this.#client.request<{ groups: PlatformBuiltinToolGroup[] }>('/agents/builtin-tools')).groups;
  }

  /** The tools a project connection offers; use names for `connectionToolSettings` limits. */
  async listConnectionTools(connectionId: string): Promise<{ name: string; description: string }[]> {
    return (
      await this.#client.request<{ tools: { name: string; description: string }[] }>(
        `/agents/connections/${encodeURIComponent(connectionId)}/tools`,
      )
    ).tools;
  }

  /** MCP servers the project's running Mastra servers serve; pick for `mcpServers`. */
  async listMcpServers(): Promise<PlatformProjectMcpServer[]> {
    return (await this.#client.request<{ servers: PlatformProjectMcpServer[] }>('/agents/mcp-servers')).servers;
  }

  /** The project's running Mastra servers with the processors and scorers each reports; pick for `deploys`. */
  async listDeploys(): Promise<PlatformProjectDeploy[]> {
    return (await this.#client.request<{ deploys: PlatformProjectDeploy[] }>('/agents/deploys')).deploys;
  }

  /** The project's stored skills; attach by id with `skillIds`. */
  async listStoredSkills(): Promise<PlatformStoredSkill[]> {
    const skills: PlatformStoredSkill[] = [];
    for (let page = 0; ; page++) {
      const result = await this.#client.request<{ skills: PlatformStoredSkill[]; hasMore: boolean }>(
        `/agents/stored/skills?perPage=100&page=${page}`,
      );
      skills.push(...result.skills);
      if (!result.hasMore || !result.skills.length) return skills;
    }
  }

  /** Creates a stored skill, or updates it when `id` is given. */
  saveStoredSkill({
    id,
    ...input
  }: {
    id?: string;
    name: string;
    description: string;
    instructions: string;
  }): Promise<PlatformStoredSkill> {
    return this.#client.request(id ? `/agents/stored/skills/${encodeURIComponent(id)}` : '/agents/stored/skills', {
      method: id ? 'PATCH' : 'POST',
      body: input,
    });
  }

  /** Deletes a stored skill; the Platform detaches it from agents first. */
  async deleteStoredSkill(id: string): Promise<void> {
    await this.#client.request(`/agents/stored/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** Shares a thread with the project (`'project'`) or makes it owner-only (`'private'`). */
  async renameThread(threadId: string, title: string): Promise<void> {
    await this.#client.request(
      `/memory/threads/${encodeURIComponent(threadId)}?agentId=${encodeURIComponent(this.id)}`,
      { method: 'PATCH', body: { title } },
    );
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.#client.request(
      `/memory/threads/${encodeURIComponent(threadId)}?agentId=${encodeURIComponent(this.id)}`,
      { method: 'DELETE' },
    );
  }

  async setThreadVisibility(threadId: string, visibility: 'project' | 'private'): Promise<void> {
    await this.#client.request(
      `/memory/threads/${encodeURIComponent(threadId)}?agentId=${encodeURIComponent(this.id)}`,
      {
        method: 'PATCH',
        body: { metadata: { visibility } },
      },
    );
  }

  /** Teammates' threads with this agent that they shared with the project. */
  async listSharedThreads(): Promise<{ id: string; title?: string | null; resourceId: string; updatedAt: string }[]> {
    try {
      return (
        await this.#client.request<{
          threads: { id: string; title?: string | null; resourceId: string; updatedAt: string }[];
        }>(`/memory/threads/shared?agentId=${encodeURIComponent(this.id)}`)
      ).threads;
    } catch (error) {
      // An agent without memory answers 404: nobody has threads with it to share.
      if (error instanceof MastraPlatformError && error.status === 404) return [];
      throw error;
    }
  }

  override getDescription(): string {
    return this.#description ?? '';
  }

  /**
   * Updates the agent and publishes a new version. Only the fields you pass change.
   *
   * Changing connections, skills, built-in tools, or code mode also reloads the agent's tools. If
   * the update is published but that reload fails, this throws a `MastraPlatformError` whose
   * `body` is the published agent; call {@link refreshTools} to retry the reload alone.
   */
  async update(input: UpdatePlatformAgentInput): Promise<PlatformAgentRecord> {
    const record = await this.#client.request<PlatformAgentRecord>(this.#path, {
      method: 'PATCH',
      body: toAgentBody(input),
    });
    if (input.name !== undefined) this.name = input.name;
    if (input.description !== undefined) this.#description = input.description;
    if (typeof input.instructions === 'string') this.__updateInstructions(input.instructions);
    if (input.model !== undefined) this.__updateModel({ model: platformModel(input.model) });
    // Connections, skills, and built-in tools change the agent's tools.
    if (
      input.connectionIds ||
      input.connectionToolSettings ||
      input.skillIds ||
      input.builtinTools ||
      input.mcpServers ||
      input.deploys ||
      input.codeMode !== undefined ||
      input.browser !== undefined
    ) {
      try {
        await this.refreshTools();
      } catch (error) {
        throw new MastraPlatformError(
          `Updated agent ${this.id}, but couldn't reload its tools: ${getErrorFromUnknown(error).message}. Call refreshTools() to retry.`,
          undefined,
          record,
          { cause: error },
        );
      }
    }
    return record;
  }

  /** Reloads the agent's tools from the Platform, e.g. after its connections change elsewhere. */
  async refreshTools(): Promise<void> {
    const revision = ++this.#toolsRevision;
    const { tools } = await this.details();
    // A newer refresh started while this one waited; its tools are the current ones.
    if (revision !== this.#toolsRevision) return;
    this.__setTools(this.#tools(tools ?? {}));
  }

  /** Deletes the agent, its workspace bucket, and its Gateway key. */
  async delete(): Promise<void> {
    // The API answers 204 with no body; `stream` returns the response instead of parsing JSON.
    await this.#client.request(this.#path, { method: 'DELETE', stream: true });
  }

  /** The end user's threads with this agent, most recently updated first. */
  listThreads(params: { resourceId: string; page?: number; perPage?: number }) {
    return this.#client.listMemoryThreads({ ...params, agentId: this.id });
  }

  /** Messages in one of the end user's threads with this agent. */
  listMessages(
    threadId: string,
    params: { resourceId: string; page?: number; perPage?: number },
  ): Promise<Omit<ListMemoryThreadMessagesResponse, 'messages'> & { messages: MastraDBMessage[] }> {
    return this.#client.listThreadMessages(threadId, { ...params, agentId: this.id });
  }

  // Same overloads as `Agent.stream`, so a managed agent types like any other agent.
  override async stream<OUTPUT extends {}>(
    messages: MessageListInput,
    options: PlatformAgentRunOptions<OUTPUT> & { structuredOutput: PublicStructuredOutputOptions<OUTPUT> },
  ): Promise<MastraModelOutput<OUTPUT>>;
  override async stream(
    messages: MessageListInput,
    options?: PlatformAgentRunOptions,
  ): Promise<MastraModelOutput<undefined>>;
  /** Runs the agent on the Platform and streams its output. */
  override async stream(
    messages: MessageListInput,
    options?: PlatformAgentRunOptions<any>,
  ): Promise<MastraModelOutput<any>> {
    return this.#run(messages, options);
  }

  override async generate<OUTPUT extends {}>(
    messages: MessageListInput,
    options: PlatformAgentRunOptions<OUTPUT> & { structuredOutput: PublicStructuredOutputOptions<OUTPUT> },
  ): Promise<FullOutput<OUTPUT>>;
  override async generate(
    messages: MessageListInput,
    options?: PlatformAgentRunOptions,
  ): Promise<FullOutput<undefined>>;
  /** Runs the agent on the Platform to completion. Rejects with the run's error if it fails. */
  override async generate(
    messages: MessageListInput,
    options?: PlatformAgentRunOptions<any>,
  ): Promise<FullOutput<any>> {
    // Rejects with the run's error, as a local agent's `generate` does.
    return (await this.#run(messages, options)).getFullOutput();
  }

  // The thread runtime lives on the Platform: messages, signals, queues, aborts, approvals, and
  // goals act on the Platform's copy of the thread, so every client on it sees the same runs.

  /**
   * Sends a message to a thread on the Platform. The Platform runs the agent, so `accepted`
   * resolves to `deliver` with the run's ID; read the run's output with `subscribeToThread`.
   */
  override sendMessage<OUTPUT = unknown>(
    message: AgentMessageInput,
    target: SendAgentMessageOptions<OUTPUT>,
  ): SendAgentMessageResult<OUTPUT> {
    return this.#signal('signals', createMessageSignal(message), target);
  }

  /** Queues a message to run after the thread's active run on the Platform. */
  override queueMessage<OUTPUT = unknown>(
    message: AgentMessageInput,
    target: QueueAgentMessageOptions<OUTPUT>,
  ): QueueAgentMessageResult<OUTPUT> {
    return this.#signal('queue-signal', createMessageSignal(message), target);
  }

  override sendSignal<OUTPUT = unknown>(
    signal: AgentSignal,
    target: SendAgentSignalOptions<OUTPUT>,
  ): SendAgentSignalResult<OUTPUT> {
    return this.#signal('signals', createSignal(signal), target);
  }

  override queueSignal<OUTPUT = unknown>(
    signal: AgentSignal,
    target: QueueAgentSignalOptions<OUTPUT>,
  ): QueueAgentSignalResult<OUTPUT> {
    return this.#signal('queue-signal', createSignal(signal), target);
  }

  /** Sends a signal created here, so its ID matches the one the Platform stores. */
  #signal<OUTPUT>(
    route: 'signals' | 'queue-signal',
    signal: CreatedAgentSignal,
    target: SendAgentSignalOptions<OUTPUT>,
  ): SendAgentSignalResult<OUTPUT> {
    const accepted = (async (): Promise<SendAgentSignalAccepted<OUTPUT>> => {
      const { ifIdle, ifActive, scopes, runId, threadId, resourceId } = target;
      const streamOptions = (ifIdle?.streamOptions ?? {}) as PlatformAgentRunOptions<any>;
      // The app's own users still need `agents:execute`, as for `stream`.
      const wire = await this.#wireOptions({
        ...streamOptions,
        resourceId: resourceId ?? streamOptions.resourceId,
        memory: threadId ? { ...streamOptions.memory, thread: threadId, resource: resourceId! } : streamOptions.memory,
      });
      if (!streamOptions.runId) delete wire.body.runId;
      const body = {
        signal: {
          id: signal.id,
          type: signal.type,
          tagName: signal.tagName,
          contents: signal.contents,
          createdAt: signal.createdAt.toISOString(),
          ...(signal.attributes ? { attributes: signal.attributes } : {}),
          ...(signal.metadata ? { metadata: signal.metadata } : {}),
          ...(signal.providerOptions ? { providerOptions: signal.providerOptions } : {}),
          ...(signal.transient !== undefined ? { transient: signal.transient } : {}),
        },
        ...(runId ? { runId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(wire.resourceId ? { resourceId: wire.resourceId } : {}),
        ...(ifActive ? { ifActive } : {}),
        ...(scopes ? { scopes } : {}),
        ...(ifIdle || !runId ? { ifIdle: { ...ifIdle, streamOptions: wire.body } } : {}),
      } as unknown as SendAgentSignalParams;
      const response = route === 'signals' ? await this.#remote.sendSignal(body) : await this.#remote.queueSignal(body);
      // The run is the Platform's, not this process's: there's no local output to hand back.
      return { action: 'deliver', runId: response.runId };
    })();
    return { accepted, signal };
  }

  /** Drops signals still queued on the thread on the Platform. */
  override async cancelQueuedMessages(
    target: CancelQueuedAgentMessagesOptions,
  ): Promise<CancelQueuedAgentMessagesResult> {
    if (!target.signalIds) {
      throw new Error(
        `Managed agent ${this.id} can't cancel by queueOwnerId: queue owners are local to one process; pass signalIds`,
      );
    }
    return this.#remote.cancelQueuedMessages({
      resourceId: target.resourceId,
      threadId: target.threadId,
      signalIds: target.signalIds,
    });
  }

  /**
   * Aborts the thread's active run on the Platform. Returns `true` once the abort is sent: the
   * Platform settles it asynchronously, and the subscription reports the run's end.
   */
  override abortThreadStream(options: AgentAbortThreadOptions): boolean {
    // No run of a managed agent is local, so a local-only abort has nothing to stop.
    if (options.localOnly) return false;
    void this.#abortThread(options).catch(error => this.logger.error('Failed to abort thread run', error));
    return true;
  }

  async #abortThread(options: AgentAbortThreadOptions): Promise<boolean> {
    const { aborted } = await this.#remote.abortThread({
      resourceId: options.resourceId,
      threadId: options.threadId,
      clearPendingSignals: options.clearPendingSignals,
      expectedRunId: options.expectedRunId,
    });
    return aborted;
  }

  /**
   * Streams the thread's activity on the Platform, including runs other clients start. The
   * stream reconnects if the connection drops, so a subscriber picks up runs still in progress.
   */
  override async subscribeToThread<OUTPUT = unknown>(
    options: AgentSubscribeToThreadOptions,
  ): Promise<AgentThreadSubscription<OUTPUT, any, any>> {
    const { resourceId, threadId, withInitialHistory, withRunStatus, hideSignals } = options;
    const remote = await this.#remote.subscribeToThread({ resourceId, threadId, withInitialHistory, withRunStatus });
    let activeRunId: string | null = null;
    let cancelled = false;
    const stream = new ReadableStream<any>({
      start: controller => {
        remote
          .processDataStream({
            reconnect: true,
            onChunk: chunk => {
              if (cancelled) return;
              const runId = 'runId' in chunk && typeof chunk.runId === 'string' ? chunk.runId : undefined;
              if (chunk.type === 'thread-run-status' || chunk.type === 'finish' || chunk.type === 'abort') {
                if (runId === undefined || runId === activeRunId) activeRunId = null;
              } else if (runId && chunk.type !== 'thread-history') {
                activeRunId = runId;
              }
              if (!isHiddenSignal(chunk, hideSignals)) controller.enqueue(chunk);
            },
          })
          .then(
            () => !cancelled && controller.close(),
            error => !cancelled && controller.error(error),
          );
      },
      cancel: () => {
        cancelled = true;
        remote.unsubscribe();
      },
    });
    return {
      stream,
      activeRunId: () => activeRunId,
      abort: abortOptions => this.abortThreadStream({ resourceId, threadId, ...abortOptions }),
      unsubscribe: () => remote.unsubscribe(),
    };
  }

  /** The Platform holds each thread's run lease, so a client can't claim a thread. */
  override async claimThreadOwnership(_options: unknown): Promise<{ claimed: boolean; unsubscribe: () => void }> {
    throw new Error(
      `PlatformAgent "${this.id}": threads are owned by the Platform, which runs every message sent to them. Call sendMessage or queueMessage instead of claimThreadOwnership.`,
    );
  }

  /** Peers are advertised in-process; a Platform thread has none, so nothing is advertised. */
  override updateThreadPeerAdvertisement(_options: unknown): boolean {
    return false;
  }

  override async discoverThreadPeers(_options?: unknown): Promise<AgentThreadPeerAdvertisement[]> {
    return [];
  }

  /**
   * Runs execute on the Platform, not in this process, so there are no local runs to look up.
   * Use `subscribeToThread(...).activeRunId()` for the run active on a thread.
   */
  override getActiveThreadRunId(_options: unknown): string | undefined {
    return undefined;
  }

  override listActiveThreadRuns(): ReturnType<Agent['listActiveThreadRuns']> {
    return [];
  }

  override getThreadRunTarget(_runId: string): undefined {
    return undefined;
  }

  override async listSuspendedRuns(options: AgentListSuspendedRunsOptions = {}): Promise<AgentListSuspendedRunsResult> {
    const { runs, total } = await this.#remote.listSuspendedRuns(options);
    return { runs: runs.map(run => ({ ...run, suspendedAt: new Date(run.suspendedAt) })), total };
  }

  /** Approves a tool call a run on the Platform is waiting on, and streams the rest of the run. */
  override async approveToolCall<OUTPUT = undefined>(
    options: PlatformAgentRunOptions<OUTPUT> & { runId: string; toolCallId?: string },
  ): Promise<MastraModelOutput<OUTPUT>> {
    return this.#resume('approve', options);
  }

  /** Declines a tool call a run on the Platform is waiting on, and streams the rest of the run. */
  override async declineToolCall<OUTPUT = undefined>(
    options: PlatformAgentRunOptions<OUTPUT> & { runId: string; toolCallId?: string; reason?: string },
  ): Promise<MastraModelOutput<OUTPUT>> {
    return this.#resume('decline', options);
  }

  async #resume(
    decision: 'approve' | 'decline',
    options: PlatformAgentRunOptions<any> & { runId: string; toolCallId?: string; reason?: string },
  ) {
    const toolCallId = options.toolCallId ?? (await this.#pendingToolCallId(options.runId, options));
    const { runId, resourceId, threadId, localContext, body } = await this.#wireOptions(options);
    const cancel = new AbortController();
    const params = {
      runId,
      toolCallId,
      // The Platform reads a project token's end user from the top-level `resourceId`.
      ...(resourceId !== undefined && { resourceId }),
      memory: body.memory as StreamParamsBaseWithoutMessages['memory'],
      requestContext: body.requestContext as Record<string, unknown> | undefined,
      abortSignal: AbortSignal.any([cancel.signal, options.abortSignal].filter(s => !!s)),
    };
    const response =
      decision === 'approve'
        ? await this.#remote.approveToolCall(params)
        : await this.#remote.declineToolCall({ ...params, reason: options.reason });
    return this.#output(response as never, { options, runId, resourceId, threadId, localContext, cancel });
  }

  /** The tool call a suspended run waits on, when the caller didn't name one. */
  async #pendingToolCallId(runId: string, options: PlatformAgentRunOptions<any>) {
    const thread = options.memory?.thread;
    const { runs } = await this.#remote.listSuspendedRuns({
      threadId: typeof thread === 'string' ? thread : thread?.id,
      resourceId: options.resourceId ?? options.memory?.resource,
    });
    const toolCalls = (runs.find(run => run.runId === runId)?.toolCalls ?? []).filter(
      (call): call is typeof call & { toolCallId: string } => typeof call.toolCallId === 'string',
    );
    if (toolCalls.length !== 1) {
      throw new Error(
        `Managed agent ${this.id} can't tell which tool call of run ${runId} to resume: ` +
          `it waits on ${toolCalls.length}; pass toolCallId`,
      );
    }
    return toolCalls[0]!.toolCallId;
  }

  /**
   * Approves or declines a tool call on a thread on the Platform without waiting for the run;
   * the thread's subscribers see the run continue.
   */
  override async sendToolApproval<OUTPUT = undefined>(
    options: PlatformAgentRunOptions<OUTPUT> & {
      threadId: string;
      resourceId: string;
      toolCallId?: string;
      approved: boolean;
      resumeData?: unknown;
      declineContext?: { reason?: string; message?: string };
      messages?: MessageListInput;
      streamOptions?: PlatformAgentRunOptions<OUTPUT>;
    },
  ): Promise<{ accepted: true; runId: string; toolCallId?: string }> {
    const { threadId, resourceId, toolCallId, approved, resumeData, declineContext, messages, streamOptions } = options;
    if (!toolCallId) throw new Error(`Managed agent ${this.id} needs the toolCallId to send a tool approval`);
    const wire = await this.#wireOptions({
      ...streamOptions,
      resourceId,
      memory: { thread: threadId, resource: resourceId },
    });
    delete wire.body.runId;
    return this.#remote.sendToolApproval({
      threadId,
      resourceId,
      toolCallId,
      approved,
      ...(resumeData !== undefined ? { resumeData } : {}),
      ...(declineContext ? { declineContext } : {}),
      ...(messages !== undefined ? { messages } : {}),
      streamOptions: wire.body as StreamParamsBaseWithoutMessages,
    } as Parameters<ClientAgent['sendToolApproval']>[0]);
  }

  // `resourceId` names the end user that owns the thread, as for `stream`.

  override async getObjective(options: { threadId: string; resourceId?: string }) {
    return (await this.#remote.getObjective(options)).goal as GoalObjectiveRecord | undefined;
  }

  override async setObjective(
    objective: string,
    options: Parameters<Agent['setObjective']>[1],
  ): Promise<GoalObjectiveRecord | undefined> {
    return (await this.#remote.setObjective({ objective, ...options })).goal as GoalObjectiveRecord | undefined;
  }

  override async updateObjectiveOptions(
    options: Parameters<Agent['updateObjectiveOptions']>[0] & { resourceId?: string },
  ): Promise<GoalObjectiveRecord | undefined> {
    return (await this.#remote.updateObjective(options)).goal as GoalObjectiveRecord | undefined;
  }

  override async clearObjective(options: { threadId: string; resourceId?: string }): Promise<void> {
    await this.#remote.clearObjective(options);
  }

  /**
   * Run options as the Platform takes them, after the app's own `agents:execute` check. The
   * Platform reads the caller's end user from a top-level `resourceId`; `memory.resource` alone is
   * not enough for a project access token. A server that authenticated the end user carries it in
   * the request context, which also reaches agents run as workflow steps.
   */
  async #wireOptions(options: PlatformAgentRunOptions<any>) {
    const runId = options.runId ?? crypto.randomUUID();
    const localContext = options.requestContext instanceof RequestContext ? options.requestContext : undefined;
    // The Platform authorizes the project token; the app's own users still need `agents:execute`.
    await this.requireAgentExecutionFGA({ requestContext: localContext, memory: options.memory, runId });
    const contextResourceId = localContext?.get(MASTRA_RESOURCE_ID_KEY);
    // As in a local run, the request context's end user wins over `memory.resource`.
    const resourceId =
      options.resourceId ??
      (typeof contextResourceId === 'string' && contextResourceId ? contextResourceId : undefined) ??
      options.memory?.resource;
    const thread = options.memory?.thread;
    const threadId = typeof thread === 'string' ? thread : thread?.id;

    const body: Record<string, unknown> = { runId };
    for (const key of FORWARDED_OPTIONS) {
      if (options[key] !== undefined) body[key] = options[key];
    }
    if (resourceId !== undefined) body.resourceId = resourceId;
    const requestContext = wireRequestContext(options.requestContext);
    if (requestContext && Object.keys(requestContext).length > 0) body.requestContext = requestContext;
    // The model that would repair structured output locally cannot cross the wire.
    if (options.structuredOutput) body.structuredOutput = { ...options.structuredOutput, model: undefined };
    return { body, runId, resourceId, threadId, localContext };
  }

  async #run(messages: MessageListInput, options: PlatformAgentRunOptions<any> = {}) {
    const { body, runId, resourceId, threadId, localContext } = await this.#wireOptions(options);
    const cancel = new AbortController();
    body.abortSignal = AbortSignal.any([cancel.signal, options.abortSignal].filter(s => !!s));
    const response = await this.#remote.stream(messages, body as StreamParamsBaseWithoutMessages);
    return this.#output(response, { messages, options, runId, resourceId, threadId, localContext, cancel });
  }

  /** A run streaming from the Platform, as the `MastraModelOutput` a local run returns. */
  async #output(
    response: { processDataStream: (o: { onChunk: (chunk: ChunkType) => Promise<void> }) => Promise<void> },
    {
      messages,
      options,
      runId,
      resourceId,
      threadId,
      localContext,
      cancel,
    }: {
      messages?: MessageListInput;
      options: PlatformAgentRunOptions<any>;
      runId: string;
      resourceId?: string;
      threadId?: string;
      localContext?: RequestContext;
      cancel: AbortController;
    },
  ) {
    let replyId: string | undefined;
    const messageList = new MessageList({
      threadId,
      resourceId,
      generateMessageId: () => replyId ?? crypto.randomUUID(),
    });
    if (messages !== undefined) messageList.add(messages, 'input');

    // Each part of the reply keeps the ID the Platform saved it under, so saving the reply again
    // (as a supervisor does with a sub-agent's transcript) updates those messages instead of
    // adding copies. Observational Memory can move the reply to a new message between steps; each
    // step reports the message its output went to and the reply so far, tool results included.
    const steps: { messageId?: string; replied: number }[] = [];
    const addReply = (reply: AIV5ResponseMessage[]) => {
      let from = 0;
      for (const [index, step] of steps.entries()) {
        const to = index === steps.length - 1 ? reply.length : step.replied;
        if (index > 0 && step.messageId !== steps[index - 1]!.messageId) messageList.markResponseMessageBoundary();
        replyId = step.messageId;
        if (to > from) messageList.add(reply.slice(from, to), 'response');
        from = Math.max(from, to);
      }
      replyId = undefined;
      if (from < reply.length) messageList.add(reply.slice(from), 'response');
    };
    const { onChunk } = options;
    // A failed run arrives as an error chunk and then fails the stream too; report it once. The
    // run's own error is what callers see, so an onError that throws is logged, not passed on.
    let failed = false;
    const onError = async (error: unknown) => {
      if (failed) return;
      failed = true;
      try {
        await options.onError?.({ error: getErrorFromUnknown(error) });
      } catch (callbackError) {
        this.logger.error('onError callback failed', callbackError);
      }
    };
    const chunks = new ReadableStream<ChunkType<any>>({
      start(controller) {
        response
          .processDataStream({
            onChunk: async chunk => {
              if (chunk.type === 'step-finish') {
                const { messageId } = chunk.payload;
                steps.push({
                  messageId: typeof messageId === 'string' ? messageId : undefined,
                  replied: chunk.payload.messages?.nonUser.length ?? 0,
                });
              }
              // Mastra's output reads the run's reply from its message list, which the Platform
              // filled on its side; the finish chunk carries it.
              if (chunk.type === 'finish' && chunk.payload.messages?.nonUser) {
                addReply(chunk.payload.messages.nonUser);
              }
              if (chunk.type === 'error') {
                await onError(chunk.payload.error);
              }
              await onChunk?.(chunk as never);
              controller.enqueue(chunk as ChunkType<any>);
            },
          })
          .then(
            () => controller.close(),
            async error => {
              await onError(error);
              controller.error(error);
            },
          );
      },
      cancel() {
        cancel.abort();
      },
    });

    const model = await this.getModel();
    return new MastraModelOutput<any>({
      model: { modelId: model.modelId, provider: model.provider, version: 'v2' },
      stream: chunks,
      messageList,
      messageId: crypto.randomUUID(),
      options: {
        runId,
        logger: this.logger,
        // Without the schema, `object` resolves to `undefined` before the Platform's object arrives.
        structuredOutput: options.structuredOutput && {
          ...options.structuredOutput,
          model: undefined,
          schema: toStandardSchema(options.structuredOutput.schema),
        },
        requestContext: localContext,
        onFinish: options.onFinish,
        onStepFinish: options.onStepFinish,
      },
    });
  }

  /** A managed agent always keeps its conversations on the Platform. */
  override hasOwnMemory(): boolean {
    return true;
  }

  /**
   * The Platform Memory the agent's conversations are kept in, to read its threads directly.
   * `undefined` until the project's agent memory is ready.
   */
  override async getMemory(): Promise<MastraMemory | undefined> {
    return this.#memory?.();
  }

  get #path() {
    return `/agents/${encodeURIComponent(this.id)}`;
  }
}
