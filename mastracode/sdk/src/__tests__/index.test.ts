import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ProcessAPIErrorArgs, Processor, StreamErrorRetryProcessorOptions } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const providerRegistryMock = vi.hoisted((): Record<string, unknown> => ({}));
const mastraCodeGatewayMock = {
  id: 'mastracode',
  name: 'MastraCode Gateway',
  fetchProviders: vi.fn(async () => ({})),
  buildUrl: vi.fn((modelId: string) => modelId),
  getApiKey: vi.fn(async () => ''),
  resolveLanguageModel: vi.fn(),
};
const createMastraCodeGatewayMock = vi.fn(() => mastraCodeGatewayMock);
const mastraCodeCatalogProviderMock = vi.fn();
const createMastraCodeModelCatalogProviderMock = vi.fn(() => mastraCodeCatalogProviderMock);
const resolveModelMock = vi.fn();
const requestModelRouteMock = vi.fn((): { entries: { modelId: string }[]; modelId: string | undefined } => ({
  entries: [],
  modelId: undefined,
}));
const resolveProviderWebSearchRouteMock = vi.fn((_modelId: string | undefined): string | undefined => undefined);
const knowledgeScopeTreeMock = vi.fn(async () => ({
  identityKey: 'identity-key',
  defaultLevel: 'resource' as const,
  roots: [
    { level: 'org' as const, id: 'owner-1', available: true },
    { level: 'resource' as const, id: 'project-resource', available: true },
    { level: 'thread' as const, id: 'thread-1', available: true },
  ],
}));
const createKnowledgeInspectorMock = vi.fn(async () => ({ getScopeTree: knowledgeScopeTreeMock }));
const durableAgentMock = { kind: 'durable' };
const createDurableAgentMock = vi.fn(() => durableAgentMock);

vi.mock('../knowledge-inspector.js', () => ({
  createKnowledgeInspector: createKnowledgeInspectorMock,
}));

/** The config the code agent was built with (the last `createCodingAgent` call with id code-agent). */
function codeAgentConfig(): any {
  const calls = agentConstructorMock.mock.calls.map(call => call[0] as any);
  return calls.filter(config => config?.knowledge !== undefined || config?.name === 'Code Agent').at(-1);
}

vi.mock('@mastra/core/llm', () => ({
  MastraModelGateway: class {},
  PROVIDER_REGISTRY: providerRegistryMock,
}));

vi.mock('@mastra/core/agent', () => ({
  Agent: class {
    constructor(config: unknown) {
      agentConstructorMock(config);
    }
  },
  SignalProvider: class {},
}));

// The code agent is built via the core `createCodingAgent` factory. Forward the
// config mastracode passes to the same constructor spy the tests assert against,
// returning a mocked Agent instance.
vi.mock('@mastra/core/coding-agent', () => ({
  createCodingAgent: (config: unknown) => {
    agentConstructorMock(config);
    return {};
  },
}));

vi.mock('@mastra/core/agent/durable', () => ({
  createDurableAgent: createDurableAgentMock,
  isDurableAgent: (agent: unknown) => agent === durableAgentMock,
}));

const agentConstructorMock = vi.fn();

/**
 * Both processor lanes are functions so plugin contributions can change without
 * rebuilding the agent — call them to read the array the next request would get.
 */
async function resolveInputProcessors(): Promise<Array<{ id?: string }>> {
  const config = agentConstructorMock.mock.calls[0]?.[0] as { inputProcessors?: unknown } | undefined;
  expect(typeof config?.inputProcessors).toBe('function');
  return (config!.inputProcessors as (args: { requestContext: RequestContext }) => Promise<Array<{ id?: string }>>)({
    requestContext: new RequestContext(),
  });
}

function resolveOutputProcessors(): Array<{ id?: string }> {
  const config = agentConstructorMock.mock.calls[0]?.[0] as { outputProcessors?: unknown } | undefined;
  expect(typeof config?.outputProcessors).toBe('function');
  return (config!.outputProcessors as (args: { requestContext: RequestContext }) => Array<{ id?: string }>)({
    requestContext: new RequestContext(),
  });
}

const controllerConstructorMock = vi.fn();
const controllerOnSessionCreatedMock = vi.fn();
const controllerOnSessionDeletedMock = vi.fn();
const claimThreadOwnershipMock = vi.fn();
const updateThreadPeerAdvertisementMock = vi.fn();
const loadSettingsMock = vi.fn();
const getAvailableModePacksMock = vi.fn(() => []);
const getAvailableOmPacksMock = vi.fn(() => []);
const controllerSubscribeMock = vi.fn();
const detectProjectMock = vi.fn(() => ({
  mode: 'none',
  rootPath: process.cwd(),
  resourceId: 'project-resource',
  packageManager: 'pnpm',
  hasGit: false,
  contextFiles: [],
}));
const controllerGetCurrentThreadIdMock = vi.fn();
const controllerListThreadsMock = vi.fn();
const controllerSetStateMock = vi.fn();
const controllerSetThreadSettingMock = vi.fn();
const controllerSetThreadSettingOnMock = vi.fn();
const controllerEmitMock = vi.fn();
const controllerGetSessionMock = vi.fn();
const controllerResolveToolApprovalMock = vi.fn((_toolName: string, _scope?: unknown) => 'ask');
let createdSessionMock: any;
const createMcpManagerMock = vi.fn();
const hookManagerConstructorMock = vi.fn();
const getStorageConfigMock = vi.fn(() => ({ type: 'memory' }));
const getResourceIdOverrideMock = vi.fn(() => undefined);
const getDynamicWorkspaceMock = vi.fn();
let controllerStateMock: Record<string, unknown> = { cavemanObservations: false };
let controllerThreadMetadataMock: Record<string, unknown> | undefined;
let controllerModeMock = 'build';
let controllerModelMock = 'anthropic/claude-opus-4-6';

function createMockSettings() {
  return {
    onboarding: {
      completedAt: null,
      skippedAt: null,
      version: 0,
      modePackId: null,
      omPackId: null,
    },
    models: {
      modeDefaults: {},
      activeOmPackId: null,
      omModelOverride: null,
      observerModelOverride: null,
      reflectorModelOverride: null,
      omObservationThreshold: null,
      omReflectionThreshold: null,
      omCavemanObservations: null,
      omObserveAttachments: null,
      subagentModels: {},
    },
    preferences: {
      yolo: null,
      theme: 'auto',
      thinkingLevel: 'off',
      previewLines: 2,
    },
    storage: {
      backend: 'libsql',
      libsql: {},
      pg: {},
    },
    customModelPacks: [],
    customProviders: [],
    modelUseCounts: {},
    updateDismissedVersion: null,
    memoryGateway: {},
    lsp: {},
    browser: {
      enabled: false,
      provider: 'stagehand',
      headless: false,
      viewport: { width: 1280, height: 720 },
      stagehand: { env: 'LOCAL' },
    },
    observability: { resources: {}, localTracing: false },
    experimentalAgent: null,
    backgroundTools: { enabled: false },
    signals: {
      unixSocketPubSub: false,
      experimentalGithubSignals: false,
      experimentalCrossAgentSignals: false,
      experimentalScheduleTools: false,
      experimentalKnowledge: false,
      githubPollIntervalMs: 300_000,
    },
    mcp: { claudeCodeGlobal: false, codexGlobal: false },
  };
}

/** Stand-in for the Mastra the controller builds on init(). */
let registeredKnowledge: Record<string, unknown> = {};
const mastraStub = {
  getStorage: vi.fn(() => undefined),
  listKnowledge: vi.fn(() => ({ ...registeredKnowledge })),
  addKnowledge: vi.fn((knowledge: unknown, key: string) => {
    registeredKnowledge[key] = knowledge;
  }),
  startWorkers: vi.fn(async () => {}),
  stopWorkers: vi.fn(async () => {}),
  addProcessor: vi.fn((processor: { id: string; __registerMastra?: (mastra: unknown) => void }) => {
    processor.__registerMastra?.(mastraStub);
  }),
  addProcessorConfiguration: vi.fn(),
};

vi.mock('@mastra/core/agent-controller', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/core/agent-controller')>()),
  AgentController: class {
    constructor(config: unknown) {
      controllerConstructorMock(config);
    }
    async init() {}
    getMastra() {
      return mastraStub;
    }
    getCurrentAgent() {
      return {
        claimThreadOwnership: claimThreadOwnershipMock,
        updateThreadPeerAdvertisement: updateThreadPeerAdvertisementMock,
      };
    }
    onSessionCreated(listener: unknown, options?: unknown) {
      controllerOnSessionCreatedMock(listener, options);
      return vi.fn();
    }
    onSessionDeleted(listener: unknown) {
      controllerOnSessionDeletedMock(listener);
      return vi.fn();
    }
    async createSession() {
      createdSessionMock = {
        subscribe: (eventHandler: unknown) => controllerSubscribeMock(eventHandler),
        identity: {
          getId: () => 'session-1',
          getOwnerId: () => 'owner-1',
          getResourceId: () => 'project-resource',
        },
        thread: {
          getId: () => controllerGetCurrentThreadIdMock(),
          getById: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            resourceId: 'project-resource',
            createdAt: new Date(),
            updatedAt: new Date(),
            metadata: controllerThreadMetadataMock,
          }),
          list: (options: unknown) => controllerListThreadsMock(options),
          setSetting: (setting: unknown) => controllerSetThreadSettingMock(setting),
          setSettingOn: (setting: unknown) => controllerSetThreadSettingOnMock(setting),
        },
        mode: { get: () => controllerModeMock },
        model: { get: () => controllerModelMock },
        subagents: { model: { get: () => undefined } },
        getWorkspace: () => undefined,
        getThreadScope: () => ({}),
        machinery: {
          buildToolsets: vi.fn(async () => ({})),
          resolveModeActiveTools: vi.fn(() => undefined),
        },
        emit: (event: unknown) => controllerEmitMock(event),
        resolveToolApproval: (toolName: string, scope?: unknown) => controllerResolveToolApprovalMock(toolName, scope),
        __restoreCategoryGrants: vi.fn(),
        state: {
          get: () => controllerStateMock,
          set: (state: unknown) => controllerSetStateMock(state),
          update: async (updater: any) => {
            const result = await updater(controllerStateMock);
            if (result?.updates) controllerSetStateMock(result.updates);
            return result?.result;
          },
        },
      };
      return createdSessionMock;
    }
    async getSession(sessionId: string) {
      return controllerGetSessionMock(sessionId);
    }
    getState() {
      return controllerStateMock;
    }
    listModes() {
      return [
        { id: 'build', default: true, defaultModelId: 'anthropic/claude-opus-4-6' },
        { id: 'plan', defaultModelId: 'openai/gpt-5.6-sol' },
      ];
    }
    setState(state: unknown) {
      return controllerSetStateMock(state);
    }
  },
  taskWriteTool: {},
  taskCheckTool: {},
}));

const streamErrorRetryProcessorConstructorMock = vi.fn();
const agentsMdInjectorConstructorMock = vi.fn();

vi.mock('@mastra/core/processors', () => ({
  AnthropicCacheProcessor: class {
    readonly id = 'anthropic-cache';
    processInputStep() {}
    processLLMRequest() {
      return { prompt: [{ role: 'system', content: 'marked' }] };
    }
  },
  AgentsMDInjector: class {
    readonly id = 'agents-md-injector';
    constructor(options?: unknown) {
      agentsMdInjectorConstructorMock(options);
    }
  },
  createBackgroundWorkSignalProcessor: () => ({ id: 'background-work-signals' }),
  CyberRefusalHandler: class {
    readonly id = 'cyber-refusal-handler';
  },
  isBadRequestError: (error: unknown) =>
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    (error as { statusCode?: unknown }).statusCode === 400,
  PrefillErrorHandler: class {
    readonly id = 'prefill-error-handler';
  },
  ProviderHistoryCompat: class {
    readonly id = 'provider-history-compat';
  },
  StreamErrorRetryProcessor: class {
    readonly id = 'stream-error-retry-processor';
    constructor(options?: unknown) {
      streamErrorRetryProcessorConstructorMock(options);
    }
  },
}));

const getDynamicInstructionsMock = vi.fn();

vi.mock('../agents/instructions.js', () => ({
  getDynamicInstructions: getDynamicInstructionsMock,
}));

const getDynamicMemoryMock = vi.fn();

vi.mock('../agents/memory.js', () => ({
  getDynamicMemory: getDynamicMemoryMock,
}));

vi.mock('../agents/model.js', () => ({
  createMastraCodeGateway: createMastraCodeGatewayMock,
  createMastraCodeModelCatalogProvider: createMastraCodeModelCatalogProviderMock,
  getDynamicModel: vi.fn(),
  getGoalJudgeModel: vi.fn(),
  pinnedRunThinkingLevel: vi.fn(),
  prepareProviderWebSearchRoute: vi.fn(() => undefined),
  requestModelRoute: requestModelRouteMock,
  resolveModel: resolveModelMock,
  resolveProviderWebSearchRoute: resolveProviderWebSearchRouteMock,
  resolveRunHostModelRoute: vi.fn(),
  runStartThinkingState: vi.fn((controller?: { state?: unknown }) => controller?.state),
}));

vi.mock('../agents/tools.js', () => ({
  createDynamicTools: vi.fn(),
  createToolHooks: vi.fn(),
}));

vi.mock('../agents/workspace.js', () => ({
  getDynamicWorkspace: getDynamicWorkspaceMock,
  getGoalJudgeTools: vi.fn(),
  mastraCodeSkillsProcessor: vi.fn(() => undefined),
}));

vi.mock('../workflows/register-primitives.js', () => ({
  registerWorkflowBuilderPrimitives: vi.fn(async () => {}),
}));

vi.mock('../auth/storage.js', () => ({
  AuthStorage: class {
    get() {
      return undefined;
    }
    getStoredApiKey() {
      return undefined;
    }
    loadStoredApiKeysIntoEnv() {}
  },
  getOAuthProviders: () => [
    { id: 'anthropic' },
    { id: 'openai-codex' },
    { id: 'github-copilot' },
    { id: 'kimi-for-coding' },
    { id: 'xai' },
  ],
}));

vi.mock('../hooks/index.js', () => ({
  HookManager: class {
    constructor(...args: unknown[]) {
      hookManagerConstructorMock(...args);
    }
  },
}));

vi.mock('../mcp/index.js', () => ({
  createMcpManager: createMcpManagerMock,
}));

vi.mock('../onboarding/packs.js', () => ({
  getAvailableModePacks: getAvailableModePacksMock,
  getAvailableOmPacks: getAvailableOmPacksMock,
  selectPreferredOMPack: vi.fn(() => undefined),
}));

vi.mock('../onboarding/om-settings.js', () => ({
  hasExplicitOMConfiguration: vi.fn(() => false),
}));

vi.mock('../onboarding/settings.js', () => ({
  getCustomProviderId: vi.fn(),
  parseExperimentalAgentSetting: vi.fn(value => value ?? null),
  loadSettings: loadSettingsMock,
  MASTRA_GATEWAY_PROVIDER: 'mastra',
  resolveModelDefaults: vi.fn(() => ({ build: '', plan: '', fast: '' })),
  resolveOmModel: vi.fn(() => ''),
  resolveOmRoleModel: vi.fn(() => ''),
  saveSettings: vi.fn(),
  toCustomProviderModelId: vi.fn(),
}));

vi.mock('../permissions.js', () => ({
  getToolCategory: vi.fn(),
}));

vi.mock('../providers/amazon-bedrock-gateway.js', () => ({
  createAmazonBedrockGateway: vi.fn(() => ({ id: 'amazon-bedrock' })),
}));

vi.mock('../plugins/manager.js', () => ({
  PluginManager: class {
    setRuntime() {}
    async reload() {
      return [];
    }
    getPluginTools() {
      return {};
    }
    getPluginProcessors() {
      return { input: [], output: [] };
    }
    getPluginSignalProviders() {
      return [];
    }
    onReload() {
      return () => {};
    }
  },
}));

vi.mock('../providers/claude-max.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('../providers/openai-codex.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('../providers/github-copilot.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('../providers/kimi-coding.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('../auth/providers/kimi-coding.js', () => ({
  isKimiCodingDeviceId: vi.fn(() => false),
}));

vi.mock('../providers/xai.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('../tools/index.js', () => ({
  defaultTools: {},
  // Keep the real host tool: it is a plain `createTool` object, and the controller config test
  // asserts its registered identity rather than its behaviour.
  createSubmitPlanTool: (options?: { plansDir?: string }) => ({
    id: 'submit_plan',
    createSubmitPlanOptions: options,
  }),
}));

vi.mock('../schema.js', () => ({
  stateSchema: {},
}));

vi.mock('../theme-palette.js', () => ({
  mastraBrand: {},
}));

vi.mock('../utils/gateway-sync.js', () => ({
  syncGateways: vi.fn(),
}));

vi.mock('../utils/project.js', () => ({
  detectProject: detectProjectMock,
  getAppDataDir: vi.fn(() => '/tmp/mastracode-app-data'),
  getDatabasePath: vi.fn(() => '/tmp/mastracode-app-data/mastra.db'),
  getVectorDatabasePath: vi.fn(() => '/tmp/mastracode-app-data/mastra-vectors.db'),
  getObservabilityDatabasePath: vi.fn(() => '/tmp/mastracode-app-data/observability.duckdb'),
  getCurrentGitBranch: vi.fn(() => undefined),
  getCurrentGitBranchAsync: vi.fn(async () => undefined),
  getOmScope: vi.fn(() => 'thread'),
  getUserId: vi.fn(() => 'test-user'),
  getUserName: vi.fn(() => 'Test User'),
  getStorageConfig: getStorageConfigMock,
  getResourceIdOverride: getResourceIdOverrideMock,
}));

const createStorageMock = vi.fn((): { storage: unknown; backend?: string } => ({
  storage: new InMemoryStore({ id: 'code-sdk-test' }),
}));
const createVectorStoreMock = vi.fn(() => ({}));

vi.mock('../utils/storage-factory.js', () => ({
  createStorage: createStorageMock,
  createVectorStore: createVectorStoreMock,
}));

const openLocalObservabilityStoreMock = vi.fn();

vi.mock('../utils/local-observability.js', () => ({
  openLocalObservabilityStore: openLocalObservabilityStoreMock,
}));

const createSignalsPubSubMock = vi.fn(() => ({ close: vi.fn(async () => {}), getLeaseProvider: vi.fn() }));

vi.mock('../utils/signals-pubsub.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/signals-pubsub.js')>()),
  createSignalsPubSub: createSignalsPubSubMock,
}));

const resolveSignalsSocketRootMock = vi.fn(() => '/run/user/1000/mc');

vi.mock('../utils/signals-socket-root.js', () => ({
  resolveSignalsSocketRoot: resolveSignalsSocketRootMock,
}));

vi.mock('../utils/thread-lock.js', () => ({
  acquireThreadLock: vi.fn(),
  releaseThreadLock: vi.fn(),
}));

const sse = (frame: Record<string, unknown>) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
const OUTPUT_FRAME = {
  type: 'response.output_text.delta',
  content_index: 0,
  delta: 'Partial output.',
  item_id: 'msg-1',
  logprobs: [],
  output_index: 0,
  sequence_number: 1,
};

/**
 * Serves one OpenAI Responses request from a local server and returns the error
 * the real `@ai-sdk/openai` provider raises for it, so the error lane sees the
 * shapes it gets in production.
 */
async function openAIResponsesFailure(respond: (res: ServerResponse) => void): Promise<unknown> {
  const server = createServer((_req, res) => respond(res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { createOpenAI } = await import('@ai-sdk/openai');
    const { port } = server.address() as AddressInfo;
    const openai = createOpenAI({ apiKey: 'test-key', baseURL: `http://127.0.0.1:${port}/v1` });
    try {
      const { stream } = await openai.responses('gpt-5.4').doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      });
      for await (const chunk of stream) {
        if (chunk.type === 'error') return chunk.error;
      }
    } catch (error) {
      return error;
    }
    throw new Error('Expected the response stream to fail');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

/**
 * Runs one model step's error through Mastra Code's default error lane the way
 * core's agentic loop does: the lane is the configured `errorProcessors` with the
 * Agent's stability defaults resolved in, every retry goes through
 * `ProcessorRunner.runProcessAPIError` with the shared retry count, and the loop
 * stops when no processor retries or the shared `maxProcessorRetries` is spent.
 * Retry delays are zeroed; matchers and budgets are the configured ones.
 * Returns the id of the processor that asked for each retry.
 */
async function runDefaultErrorLane(error: unknown, writer = { custom: vi.fn(async () => {}) }): Promise<string[]> {
  const core = await vi.importActual<typeof import('@mastra/core/processors')>('@mastra/core/processors');
  const { Agent, MessageList } = await vi.importActual<typeof import('@mastra/core/agent')>('@mastra/core/agent');
  const { createMastraCode } = await import('../index.js');
  await createMastraCode();

  const config = agentConstructorMock.mock.calls
    .map(call => call[0] as { errorProcessors?: Processor[]; maxProcessorRetries?: number } | undefined)
    .find(candidate => candidate?.errorProcessors?.some(processor => processor.id === 'stream-error-retry-processor'))!;
  const retryOptions = streamErrorRetryProcessorConstructorMock.mock.calls[0]![0] as StreamErrorRetryProcessorOptions;
  // This file mocks the core processors; put the real ones back in their configured slots.
  const real: Record<string, () => Processor> = {
    'provider-history-compat': () => new core.ProviderHistoryCompat(),
    'cyber-refusal-handler': () => new core.CyberRefusalHandler(),
    'stream-error-retry-processor': () =>
      new core.StreamErrorRetryProcessor({
        ...retryOptions,
        matchers: retryOptions.matchers!.map(entry => (typeof entry === 'function' ? entry : { ...entry, delayMs: 0 })),
      }),
  };
  const configured = config.errorProcessors!.map(processor => real[processor.id]?.() ?? processor);
  const agent = new Agent({
    id: 'lane',
    name: 'lane',
    instructions: '',
    model: 'openai/gpt-5.4',
    errorProcessors: configured,
  });
  const lane = (await agent.listErrorProcessors(new RequestContext())) as Processor[];

  const owners: string[] = [];
  const errorProcessors = lane.map(processor => {
    const processAPIError = processor.processAPIError?.bind(processor);
    if (!processAPIError) return processor;
    return Object.assign(Object.create(processor) as Processor, {
      processAPIError: async (args: ProcessAPIErrorArgs) => {
        const result = await processAPIError(args);
        if (result?.retry) owners.push(processor.id);
        return result;
      },
    });
  });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trackException: vi.fn() };
  const runner = new core.ProcessorRunner({
    inputProcessors: [],
    outputProcessors: [],
    errorProcessors,
    logger: logger as any,
    agentName: 'lane',
  });
  const messageList = new MessageList();
  let messageId = 0;
  for (let retryCount = 0; retryCount < config.maxProcessorRetries!; retryCount++) {
    const { retry } = await runner.runProcessAPIError({
      error,
      messages: [],
      messageList,
      stepNumber: 0,
      steps: [],
      retryCount,
      requestContext: new RequestContext(),
      writer,
      rotateResponseMessageId: () => `msg-${++messageId}`,
    });
    if (!retry) break;
  }
  // A processor that throws is logged and skipped by the runner; none should.
  expect(logger.error).not.toHaveBeenCalled();
  return owners;
}

describe('createMastraCode', () => {
  beforeEach(() => {
    vi.resetModules();
    registeredKnowledge = {};
    createMastraCodeGatewayMock.mockClear();
    createMastraCodeModelCatalogProviderMock.mockClear();
    mastraCodeCatalogProviderMock.mockClear();
    resolveModelMock.mockClear();
    createKnowledgeInspectorMock.mockClear();
    knowledgeScopeTreeMock.mockClear();
    mastraCodeGatewayMock.fetchProviders.mockClear();
    mastraCodeGatewayMock.buildUrl.mockClear();
    mastraCodeGatewayMock.getApiKey.mockClear();
    mastraCodeGatewayMock.resolveLanguageModel.mockClear();
    createStorageMock.mockReset();
    createStorageMock.mockReturnValue({ storage: new InMemoryStore({ id: 'code-sdk-test' }), backend: 'memory' });
    createVectorStoreMock.mockReset();
    createVectorStoreMock.mockReturnValue({});
    openLocalObservabilityStoreMock.mockReset();
    getDynamicMemoryMock.mockReset();
    getDynamicMemoryMock.mockReturnValue(() => undefined);
    getDynamicInstructionsMock.mockReset();
    controllerSubscribeMock.mockReset();
    controllerGetCurrentThreadIdMock.mockReset();
    controllerGetCurrentThreadIdMock.mockReturnValue(undefined);
    controllerListThreadsMock.mockReset();
    controllerListThreadsMock.mockResolvedValue([]);
    controllerSetStateMock.mockReset();
    controllerSetStateMock.mockResolvedValue(undefined);
    controllerSetThreadSettingMock.mockReset();
    controllerSetThreadSettingMock.mockResolvedValue(undefined);
    controllerSetThreadSettingOnMock.mockReset();
    controllerSetThreadSettingOnMock.mockResolvedValue(undefined);
    controllerEmitMock.mockReset();
    controllerGetSessionMock.mockReset();
    controllerGetSessionMock.mockImplementation(async () => createdSessionMock);
    createdSessionMock = undefined;
    createMcpManagerMock.mockReset();
    hookManagerConstructorMock.mockReset();
    getStorageConfigMock.mockReset();
    getStorageConfigMock.mockReturnValue({ type: 'memory' });
    getResourceIdOverrideMock.mockReset();
    getResourceIdOverrideMock.mockReturnValue(undefined);
    getDynamicWorkspaceMock.mockReset();
    detectProjectMock.mockReset();
    detectProjectMock.mockReturnValue({
      mode: 'none',
      rootPath: process.cwd(),
      resourceId: 'project-resource',
      packageManager: 'pnpm',
      hasGit: false,
      contextFiles: [],
    });
    controllerStateMock = { cavemanObservations: false };
    controllerThreadMetadataMock = undefined;
    controllerResolveToolApprovalMock.mockReset();
    controllerResolveToolApprovalMock.mockImplementation(() => 'ask');
    controllerModeMock = 'build';
    controllerModelMock = 'anthropic/claude-opus-4-6';
    loadSettingsMock.mockReset();
    loadSettingsMock.mockReturnValue(createMockSettings());
    agentConstructorMock.mockReset();
    createDurableAgentMock.mockClear();
    controllerConstructorMock.mockReset();
    controllerOnSessionCreatedMock.mockReset();
    controllerOnSessionDeletedMock.mockReset();
    claimThreadOwnershipMock.mockReset();
    claimThreadOwnershipMock.mockResolvedValue({ claimed: true, unsubscribe: vi.fn() });
    updateThreadPeerAdvertisementMock.mockReset();
    updateThreadPeerAdvertisementMock.mockReturnValue(true);
    streamErrorRetryProcessorConstructorMock.mockReset();
    agentsMdInjectorConstructorMock.mockReset();
    getAvailableModePacksMock.mockClear();
    getAvailableOmPacksMock.mockClear();
    for (const key of Object.keys(providerRegistryMock)) {
      delete providerRegistryMock[key];
    }
    delete process.env.MC_E2E_PRIMARY_KEY;
    delete process.env.MC_E2E_SECONDARY_KEY;
    delete process.env.MASTRA_GATEWAY_API_KEY;
    delete process.env.MASTRA_GATEWAY_URL;
    delete process.env.MASTRACODE_EXPERIMENTAL_AGENT;
    delete process.env.MASTRACODE_EVENTED_STORAGE_VERSION;
  });

  it('keeps the plain coding agent when the experiment is disabled', async () => {
    const { createMastraCodeAgentController } = await import('../index.js');
    const result = await createMastraCodeAgentController();

    expect(createDurableAgentMock).not.toHaveBeenCalled();
    expect(controllerConstructorMock.mock.calls[0]![0].agent).toBe(result.codeAgent);
    expect(result).not.toHaveProperty('validateExperimentalAgent');
  }, 15_000);

  it('prepares trusted policy in the production main-model, goal-judge, and memory callbacks', async () => {
    const { setCredentialStoreProvider, resolveTenantFromRequestContext } =
      await import('../agents/credential-resolver.js');
    const { getDynamicModel, getGoalJudgeModel } = await import('../agents/model.js');
    const { createMastraCodeAgentController } = await import('../index.js');
    const tenant = { orgId: 'org-1', userId: 'owner', credentialScope: 'user' as const };
    const lookup = vi.fn(async () => tenant);
    const memoryResolve = vi.fn(() => undefined);
    getDynamicMemoryMock.mockReturnValue(memoryResolve);
    vi.mocked(getDynamicModel).mockClear();
    vi.mocked(getGoalJudgeModel).mockClear();
    setCredentialStoreProvider(() => undefined, lookup);
    try {
      await createMastraCodeAgentController();
      const agentConfig = agentConstructorMock.mock.calls[0]![0];
      const memory = controllerConstructorMock.mock.calls[0]![0].memory;
      for (const [callback, resolve, needsController] of [
        [agentConfig.model, getDynamicModel, true],
        [agentConfig.goal.judge, getGoalJudgeModel, false],
        [memory, memoryResolve, false],
      ]) {
        const requestContext = new RequestContext();
        // The main model only runs tenant preparation for a controller session.
        if (needsController) requestContext.set('controller', { state: {} });
        await callback({ requestContext });
        expect(resolveTenantFromRequestContext(requestContext)).toEqual(tenant);
        expect(resolve).toHaveBeenCalledOnce();
        lookup.mockRejectedValueOnce(new Error('policy unavailable'));
        await expect(callback({ requestContext })).rejects.toThrow('policy unavailable');
        expect(resolveTenantFromRequestContext(requestContext)).toBeUndefined();
        expect(resolve).toHaveBeenCalledOnce();
      }
      expect(lookup).toHaveBeenCalledTimes(6);
    } finally {
      setCredentialStoreProvider(undefined);
    }
  });

  it('skips the host thinking default when the session picked its own level', async () => {
    const { getDynamicModel } = await import('../agents/model.js');
    const { createMastraCodeAgentController } = await import('../index.js');
    const resolveDefaultThinkingLevel = vi.fn(async () => 'high' as const);
    vi.mocked(getDynamicModel).mockClear();
    await createMastraCodeAgentController({ resolveDefaultThinkingLevel });
    const agentConfig = agentConstructorMock.mock.calls.at(-1)![0];

    const withSessionLevel = new RequestContext();
    withSessionLevel.set('controller', { state: { thinkingLevel: 'low' } });
    await agentConfig.model({ requestContext: withSessionLevel });
    expect(resolveDefaultThinkingLevel).not.toHaveBeenCalled();
    expect(vi.mocked(getDynamicModel).mock.calls.at(-1)![2]).toMatchObject({ defaultThinkingLevel: undefined });

    const withoutSessionLevel = new RequestContext();
    withoutSessionLevel.set('controller', { state: {} });
    await agentConfig.model({ requestContext: withoutSessionLevel });
    expect(resolveDefaultThinkingLevel).toHaveBeenCalledOnce();
    expect(vi.mocked(getDynamicModel).mock.calls.at(-1)![2]).toMatchObject({ defaultThinkingLevel: 'high' });
  });

  it('skips tenant preparation and the host thinking default for a model read without a controller session', async () => {
    const { setCredentialStoreProvider } = await import('../agents/credential-resolver.js');
    const { getDynamicModel } = await import('../agents/model.js');
    const { createMastraCodeAgentController } = await import('../index.js');
    const lookup = vi.fn(async () => undefined);
    const resolveDefaultThinkingLevel = vi.fn(async () => 'high' as const);
    vi.mocked(getDynamicModel).mockClear();
    setCredentialStoreProvider(() => undefined, lookup);
    try {
      await createMastraCodeAgentController({ resolveDefaultThinkingLevel });
      const agentConfig = agentConstructorMock.mock.calls.at(-1)![0];

      await agentConfig.model({ requestContext: new RequestContext() });
      expect(lookup).not.toHaveBeenCalled();
      expect(resolveDefaultThinkingLevel).not.toHaveBeenCalled();
      expect(getDynamicModel).toHaveBeenCalledOnce();
      expect(vi.mocked(getDynamicModel).mock.calls[0]![2]).toEqual({ modeless: false });
    } finally {
      setCredentialStoreProvider(undefined);
    }
  });

  it('wraps the coding agent with the durable implementation', async () => {
    loadSettingsMock.mockReturnValue({ ...createMockSettings(), experimentalAgent: 'durable' });
    const { createMastraCodeAgentController } = await import('../index.js');
    const result = await createMastraCodeAgentController();

    expect(createDurableAgentMock).toHaveBeenCalledWith({ agent: expect.any(Object) });
    expect(controllerConstructorMock.mock.calls[0]![0].agent).toBe(durableAgentMock);
    expect(result.codeAgent).toBe(durableAgentMock);
  });

  it('lets the environment override the persisted selection', async () => {
    process.env.MASTRACODE_EXPERIMENTAL_AGENT = 'evented';
    loadSettingsMock.mockReturnValue({ ...createMockSettings(), experimentalAgent: 'durable' });
    const { createMastraCodeAgentController } = await import('../index.js');
    const result = await createMastraCodeAgentController();

    expect(codeAgentConfig().durable).toEqual({ executionEngine: 'evented', storageVersion: 2 });
    expect(controllerConstructorMock.mock.calls[0]![0].agent).toBe(result.codeAgent);
    expect(createDurableAgentMock).not.toHaveBeenCalled();
  });

  it('runs the coding agent evented when the host sets agentEngine, even if the environment picks durable', async () => {
    process.env.MASTRACODE_EXPERIMENTAL_AGENT = 'durable';
    loadSettingsMock.mockReturnValue({ ...createMockSettings(), experimentalAgent: 'durable' });
    const { createMastraCodeAgentController } = await import('../index.js');
    const result = await createMastraCodeAgentController({ agentEngine: 'evented' });

    expect(codeAgentConfig().durable).toEqual({ executionEngine: 'evented', storageVersion: 2 });
    expect(createDurableAgentMock).not.toHaveBeenCalled();
    expect(controllerConstructorMock.mock.calls[0]![0].agent).toBe(result.codeAgent);
  });

  it('keeps the storage version from the environment when the host sets agentEngine', async () => {
    process.env.MASTRACODE_EVENTED_STORAGE_VERSION = '1';
    const { createMastraCodeAgentController } = await import('../index.js');
    await createMastraCodeAgentController({ agentEngine: 'evented' });

    expect(codeAgentConfig().durable).toEqual({ executionEngine: 'evented', storageVersion: 1 });
  });

  it('runs evented on workflow storage version 1 when MASTRACODE_EVENTED_STORAGE_VERSION=1', async () => {
    process.env.MASTRACODE_EXPERIMENTAL_AGENT = 'evented';
    process.env.MASTRACODE_EVENTED_STORAGE_VERSION = '1';
    const { createMastraCodeAgentController } = await import('../index.js');
    await createMastraCodeAgentController();

    expect(codeAgentConfig().durable).toEqual({ executionEngine: 'evented', storageVersion: 1 });
  });

  it('ignores MASTRACODE_EVENTED_STORAGE_VERSION when evented is not selected', async () => {
    process.env.MASTRACODE_EVENTED_STORAGE_VERSION = 'not-a-version';
    const { createMastraCodeAgentController } = await import('../index.js');
    await createMastraCodeAgentController();

    expect(codeAgentConfig().durable).toBeUndefined();
  });

  it('omits background task infrastructure unless background tools are enabled', async () => {
    const { createMastraCode } = await import('../index.js');

    const disabled = await createMastraCode();
    expect(controllerConstructorMock.mock.calls[0]![0].backgroundTasks).toBeUndefined();
    expect(disabled.backgroundCompletionEvents).toBeUndefined();

    controllerConstructorMock.mockClear();
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      backgroundTools: { enabled: true },
    });

    const enabled = await createMastraCode();
    expect(controllerConstructorMock.mock.calls[0]![0].backgroundTasks.enabled).toBe(true);
    expect(enabled.backgroundCompletionEvents).toBeDefined();
  });

  it('registers background signal processing only when background tools are enabled', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ disablePlugins: true });
    expect((await resolveInputProcessors()).map(processor => processor.id)).not.toContain('background-work-signals');

    agentConstructorMock.mockClear();
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      backgroundTools: { enabled: true },
    });

    await createMastraCode({ disablePlugins: true });
    expect((await resolveInputProcessors()).map(processor => processor.id)).toContain('background-work-signals');
  });

  it('forwards observability to the server-owned Mastra when it exports somewhere', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');
    vi.stubEnv('MASTRACODE_CLOUD_ACCESS_TOKEN', 'mastracode-token');

    try {
      const prepared = await prepareAgentControllerMount();
      expect(prepared.mastraArgs.observability).toBe(prepared.base.observability);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves observability to the host when Mastra Code has nowhere to export', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');
    vi.stubEnv('MASTRACODE_CLOUD_ACCESS_TOKEN', '');

    try {
      const prepared = await prepareAgentControllerMount();
      expect(prepared.base.observabilityExports).toBe(false);
      expect(prepared.mastraArgs).not.toHaveProperty('observability');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps an injected storage observability domain when local tracing is off', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');
    vi.stubEnv('MASTRACODE_CLOUD_ACCESS_TOKEN', '');

    try {
      const injectedStorage = new InMemoryStore({ id: 'injected-code-sdk-test' });
      const injectedObservability = injectedStorage.stores.observability;
      expect(injectedObservability).toBeDefined();

      const prepared = await prepareAgentControllerMount({ storage: injectedStorage, storageBackend: 'libsql' });
      const wrapperStorage = prepared.mastraArgs.storage as unknown as {
        getStore: (storeName: string) => Promise<unknown>;
      };

      expect(wrapperStorage).not.toBe(injectedStorage);
      expect(await wrapperStorage.getStore('observability')).toBe(injectedObservability);
      expect(createStorageMock).not.toHaveBeenCalled();
      expect(openLocalObservabilityStoreMock).not.toHaveBeenCalled();
      expect(prepared.mastraArgs).not.toHaveProperty('observability');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prefers the local observability domain over injected storage when local tracing is on', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');

    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      observability: { resources: {}, localTracing: true },
    });

    const injectedStorage = new InMemoryStore({ id: 'injected-code-sdk-test-with-tracing' });
    const injectedObservability = injectedStorage.stores.observability;
    const localObservability = new InMemoryStore({ id: 'local-observability-test' }).stores.observability;

    openLocalObservabilityStoreMock.mockResolvedValue({
      store: { observability: localObservability },
      pruned: Promise.resolve([]),
    });

    const prepared = await prepareAgentControllerMount({ storage: injectedStorage, storageBackend: 'libsql' });
    const wrapperStorage = prepared.mastraArgs.storage as unknown as {
      getStore: (storeName: string) => Promise<unknown>;
    };

    expect(await wrapperStorage.getStore('observability')).toBe(localObservability);
    expect(await wrapperStorage.getStore('observability')).not.toBe(injectedObservability);
    expect(openLocalObservabilityStoreMock).toHaveBeenCalledTimes(1);
  });

  it('keeps observability disabled for SDK-managed storage when local tracing is off', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');
    vi.stubEnv('MASTRACODE_CLOUD_ACCESS_TOKEN', '');

    try {
      const prepared = await prepareAgentControllerMount();
      const wrapperStorage = prepared.mastraArgs.storage as unknown as {
        getStore: (storeName: string) => Promise<unknown>;
      };

      const sdkManagedStorage = createStorageMock.mock.results[0]?.value.storage as InMemoryStore | undefined;
      expect(sdkManagedStorage?.stores.observability).toBeDefined();
      expect(createStorageMock).toHaveBeenCalledTimes(1);
      expect(await wrapperStorage.getStore('observability')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('configures server-owned background tasks only when enabled', async () => {
    const { prepareAgentControllerMount } = await import('../index.js');

    const disabled = await prepareAgentControllerMount();
    expect(disabled.mastraArgs.backgroundTasks).toBeUndefined();

    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      backgroundTools: { enabled: true },
    });

    const enabled = await prepareAgentControllerMount();
    expect(enabled.mastraArgs.backgroundTasks).toEqual(
      expect.objectContaining({
        enabled: true,
        recoverStaleTasksOnStart: false,
        onTaskComplete: expect.any(Function),
        onTaskFailed: expect.any(Function),
        onTaskCancelled: expect.any(Function),
      }),
    );
  });

  it('registers the MastraCode gateway and app-provided model hooks on AgentController', async () => {
    const { createMastraCode } = await import('../index.js');
    const subagent = { id: 'review', name: 'Review', instructions: 'Review changes' };

    await createMastraCode({ subagents: [subagent as any] });

    expect(createMastraCodeGatewayMock).toHaveBeenCalledWith({
      mastraGatewayBaseUrl: 'https://gateway-api.mastra.ai',
      mastraGatewayApiKey: undefined,
      routeThroughMastraGateway: false,
      settingsPath: undefined,
    });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | {
          gateways?: Array<{ id?: string }>;
          subagents?: unknown[];
        }
      | undefined;
    expect(agentControllerConfig?.gateways?.[0]?.id).toBe('amazon-bedrock');
    expect(agentControllerConfig?.gateways?.[1]?.id).toBe('google-vertex');
    expect(agentControllerConfig?.gateways?.[2]?.id).toBe('github-copilot');
    expect(agentControllerConfig?.gateways?.[3]).toBe(mastraCodeGatewayMock);
    expect(agentControllerConfig?.subagents).toEqual([
      { ...subagent, inputProcessors: [expect.objectContaining({ id: 'anthropic-cache' })] },
    ]);
  }, 30_000);

  it('forwards plansDir to the instruction and default workspace callbacks', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ plansDir: '.artifacts/plans' });

    const agentConfig = agentConstructorMock.mock.calls
      .map(
        ([config]) =>
          config as {
            instructions?: (ctx: { requestContext: { get(key: string): unknown } }) => Promise<string>;
            workspace?: (ctx: { requestContext: { get(key: string): unknown } }) => unknown;
          },
      )
      .find(config => typeof config.instructions === 'function');
    if (!agentConfig?.instructions) throw new Error('Expected code agent instructions');
    const requestContext = { get: () => undefined };
    await agentConfig.instructions({ requestContext });
    expect(getDynamicInstructionsMock).toHaveBeenCalledWith(expect.objectContaining({ plansDir: '.artifacts/plans' }));

    const workspace = controllerConstructorMock.mock.calls[0]![0].workspace as (ctx: unknown) => unknown;
    await workspace({ requestContext });
    expect(getDynamicWorkspaceMock).toHaveBeenCalledWith(expect.objectContaining({ plansDir: '.artifacts/plans' }));
  });

  it('passes configured co-author identity into the agent instruction callback', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ coAuthor: { name: 'mastracode' } });

    const agentConfig = agentConstructorMock.mock.calls
      .map(
        ([config]) =>
          config as { instructions?: (ctx: { requestContext: { get(key: string): unknown } }) => Promise<string> },
      )
      .find(config => typeof config.instructions === 'function');
    if (!agentConfig?.instructions) throw new Error('Expected code agent instructions');
    const requestContext = {
      get: (key: string) =>
        key === 'controller'
          ? {
              getState: () => ({ projectPath: '/tmp/project', projectName: 'test-project' }),
              session: { modeId: 'build' },
            }
          : undefined,
    };
    await agentConfig.instructions({ requestContext });

    expect(getDynamicInstructionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestContext, coAuthor: { name: 'mastracode' } }),
    );
  });

  it.each([{}, { subagents: undefined }])('registers no subagents when subagents is omitted (%j)', async config => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode(config);
    expect(controllerConstructorMock.mock.calls[0]![0].subagents).toEqual([]);
  });

  it.each([['builtinSubagents'], ['resolveSubagentsSetting(true)']])(
    'registers the built-in subagents with mode default models when opted in via %s',
    async via => {
      const { createMastraCode, builtinSubagents, resolveSubagentsSetting } = await import('../index.js');
      await createMastraCode({
        subagents: via === 'builtinSubagents' ? [...builtinSubagents] : resolveSubagentsSetting(true),
      });
      const { subagents, modes } = controllerConstructorMock.mock.calls[0]![0];
      expect(subagents.map((agent: { id: string }) => agent.id)).toEqual(['explore', 'plan', 'execute']);
      for (const [index, modeId] of ['fast', 'plan', 'build'].entries()) {
        expect(subagents[index].defaultModelId).toBe(
          modes.find((mode: { id: string }) => mode.id === modeId).defaultModelId,
        );
        expect(subagents[index].instructions).toBeTruthy();
      }
    },
  );

  it('preserves an explicit empty subagent list', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ subagents: [] });
    expect(controllerConstructorMock.mock.calls[0]![0].subagents).toEqual([]);
  });

  it('uses the default custom mode model when native modes are absent', async () => {
    const { createMastraCode } = await import('../index.js');
    const { builtinSubagents } = await import('../index.js');
    await createMastraCode({
      modes: [{ id: 'review', name: 'Review', defaultModelId: 'openai/review-model' }],
      subagents: [...builtinSubagents],
    });
    expect(
      controllerConstructorMock.mock.calls[0]![0].subagents.map(
        (agent: { defaultModelId: string }) => agent.defaultModelId,
      ),
    ).toEqual(['openai/review-model', 'openai/review-model', 'openai/review-model']);
  });

  it('filters custom controller tools without mutating definitions or replacing models', async () => {
    const { createMastraCode } = await import('../index.js');
    const definition = {
      id: 'review',
      name: 'Review',
      description: 'Review changes',
      instructions: 'Review changes',
      defaultModelId: 'openai/custom-model',
      allowedControllerTools: ['task_write', 'task_check'],
    };
    await createMastraCode({ subagents: [definition], disabledTools: ['task_write'] });
    expect(controllerConstructorMock.mock.calls[0]![0].subagents).toEqual([
      {
        ...definition,
        allowedControllerTools: ['task_check'],
        inputProcessors: [expect.objectContaining({ id: 'anthropic-cache' })],
      },
    ]);
    expect(definition.allowedControllerTools).toEqual(['task_write', 'task_check']);
  });

  it('forwards disableBuiltinTools to the agent controller', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ disableBuiltinTools: ['submit_plan'] });
    expect(controllerConstructorMock.mock.calls[0]![0].disableBuiltinTools).toEqual(['submit_plan']);
  });

  it('registers the host submit_plan tool through the controller tools config', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ plansDir: '.artifacts/plans' });

    // The host tool replaces the filesystem-free builtin, which is disabled on the controller
    // rather than left registered for the toolset merge to drop by name.
    const controllerTools = controllerConstructorMock.mock.calls[0]![0].tools as Record<string, { id?: string }>;
    expect(Object.keys(controllerTools)).toEqual(['submit_plan']);
    expect(controllerTools.submit_plan?.id).toBe('submit_plan');
    expect(controllerTools.submit_plan).toHaveProperty('createSubmitPlanOptions', { plansDir: '.artifacts/plans' });
    expect(controllerConstructorMock.mock.calls[0]![0].disableBuiltinTools).toEqual(['submit_plan']);
  }, 30_000);

  it('keeps the configured disabled builtins beside the disabled submit_plan', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ disableBuiltinTools: ['task_write'] });

    expect(controllerConstructorMock.mock.calls[0]![0].disableBuiltinTools).toEqual(['task_write', 'submit_plan']);
    expect(controllerConstructorMock.mock.calls[0]![0].tools).toBeDefined();
  }, 30_000);

  it('does not register the host submit_plan tool when the builtin is disabled', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ disableBuiltinTools: ['submit_plan'] });
    expect(controllerConstructorMock.mock.calls[0]![0].tools).toBeUndefined();
  }, 30_000);

  it('removes disabled task tools from the task signal provider', async () => {
    const { TaskSignalProvider } = await import('@mastra/core/signals');
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ disableBuiltinTools: ['task_write', 'task_check'] });
    const codeAgentConfig = agentConstructorMock.mock.calls
      .map(call => call?.[0] as { id?: string; signals?: unknown[] } | undefined)
      .find(config => config?.id === 'code-agent');
    const taskProvider = codeAgentConfig?.signals?.find(provider => provider instanceof TaskSignalProvider) as
      | { getTools: () => Record<string, unknown> }
      | undefined;
    expect(Object.keys(taskProvider!.getTools()).sort()).toEqual(['task_complete', 'task_update']);
  });

  it('registers a plan mode that does not ask for submit_plan when it is disabled', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ disableBuiltinTools: ['submit_plan'] });
    const modes = controllerConstructorMock.mock.calls[0]![0].modes as { id: string; instructions?: string }[];
    expect(modes.find(mode => mode.id === 'plan')?.instructions).not.toContain('submit_plan');
  });

  it('disables only the replaced builtin on the agent controller by default', async () => {
    const { createMastraCode } = await import('../index.js');
    await createMastraCode();
    // The host submit_plan tool replaces the builtin, so the builtin is disabled on the
    // controller. Nothing the host did not configure is disabled with it.
    expect(controllerConstructorMock.mock.calls[0]![0].disableBuiltinTools).toEqual(['submit_plan']);
  });

  it('filters disabled workspace tools from native subagent allowlists', async () => {
    const { createMastraCode } = await import('../index.js');
    const { executeSubagent } = await import('../agents/subagents/execute.js');
    const { builtinSubagents } = await import('../index.js');
    await createMastraCode({ disabledTools: ['execute_command'], subagents: [...builtinSubagents] });
    const registered = controllerConstructorMock.mock.calls[0]![0].subagents as {
      id: string;
      allowedWorkspaceTools?: string[];
    }[];
    const execute = registered.find(subagent => subagent.id === 'execute');
    expect(execute?.allowedWorkspaceTools).toContain('view');
    expect(execute?.allowedWorkspaceTools).not.toContain('execute_command');
    expect(executeSubagent.allowedWorkspaceTools).toContain('execute_command');
  });

  it('uses configured mastra gateway settings when creating the MastraCode gateway', async () => {
    const settings = createMockSettings();
    settings.memoryGateway = { baseUrl: 'https://gateway.example.com/v1' };
    loadSettingsMock.mockReturnValue(settings);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ settingsPath: '/tmp/settings.json' });

    expect(createMastraCodeGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mastraGatewayBaseUrl: 'https://gateway.example.com',
        settingsPath: '/tmp/settings.json',
      }),
    );
  });

  it('treats registry providers with any configured API-key env var as startup provider access', async () => {
    providerRegistryMock['multi-env-provider'] = {
      apiKeyEnvVar: ['MC_E2E_PRIMARY_KEY', 'MC_E2E_SECONDARY_KEY'],
    };
    process.env.MC_E2E_SECONDARY_KEY = 'configured';
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(getAvailableModePacksMock).not.toHaveBeenCalled();
    expect(getAvailableOmPacksMock).toHaveBeenCalledWith(expect.objectContaining({ 'multi-env-provider': 'apikey' }));
  });

  it('always configures dynamic local memory at startup', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(controllerConstructorMock).toHaveBeenCalled();
    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as { memory?: unknown } | undefined;
    expect(typeof agentControllerConfig?.memory).toBe('function');
  });

  it('uses a host-owned Knowledge instance and preserves its registration key', async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const instance = new Knowledge({ id: 'mastra', description: 'Factory knowledge', scopes: {} });
    const { createMastraCode } = await import('../index.js');

    const code = await createMastraCode({ knowledge: { key: 'mastra', instance } });

    expect(code.knowledge).toBe(instance);
    expect(code.knowledgeKey).toBe('mastra');
    // Knowledge attaches to the code agent, not to Memory.
    expect(getDynamicMemoryMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, {
      disableSettingsOmSeed: undefined,
    });
    expect(codeAgentConfig().knowledge).toBe(instance);
    expect(createKnowledgeInspectorMock).toHaveBeenCalledWith(expect.objectContaining({ knowledge: instance }));
  });

  it("gives the code agent the host's scopes, plus the Factory session's org and project", async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const { RequestContext } = await import('@mastra/core/request-context');
    const { createMastraCode } = await import('../index.js');
    const instance = new Knowledge({ id: 'mastra', scopes: {} });
    await createMastraCode({
      knowledge: instance,
      scopes: ['org:self', 'team:self:x'],
    });
    const context = new RequestContext([['controller', { state: {} }]]);
    expect(codeAgentConfig().knowledge).toBe(instance);
    expect(await codeAgentConfig().scopes({ scopes: [], requestContext: context })).toEqual([
      'org:self',
      'team:self:x',
    ]);
    // The run's incoming scopes (identity, per-message scopes) are kept ahead of the host's.
    expect(await codeAgentConfig().scopes({ scopes: ['resource:u1', 'request:r1'], requestContext: context })).toEqual([
      'resource:u1',
      'request:r1',
      'org:self',
      'team:self:x',
    ]);
    expect(createKnowledgeInspectorMock).toHaveBeenCalledWith(
      expect.objectContaining({ hostScopes: ['org:self', 'team:self:x'] }),
    );

    expect(mastraStub.addKnowledge).toHaveBeenLastCalledWith(instance, 'mastra');

    await createMastraCode({ knowledge: new Knowledge({ id: 'plain', scopes: {} }) });
    const plainScopes = codeAgentConfig().scopes;
    expect(await plainScopes({ scopes: [], requestContext: context })).toEqual([]);
    const factory = new RequestContext([['controller', { state: { factoryOrgId: 'o', factoryProjectId: 'p' } }]]);
    expect(await plainScopes({ scopes: [], requestContext: factory })).toEqual(['org:o', 'project:p']);
  });

  it("gives an unresolved Factory session only its run's own identity, never a host tag", async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const { RequestContext } = await import('@mastra/core/request-context');
    const { resolveKnowledgeSessionScopes } = await import('../knowledge-scope.js');
    const { createMastraCode } = await import('../index.js');
    const cases = [
      // A host identity tag, which a Factory session refuses with or without a host org.
      { host: ['org:other', 'resource:r'], state: { factoryOrgId: 'o', factoryProjectId: 'p' } },
      { host: ['thread:t'], state: { factoryOrgId: 'o', factoryProjectId: 'p' } },
      // A Factory session with no org, where the host org must not stand in for it.
      { host: ['org:acme'], state: { factoryProjectId: 'p', factoryOrgUnresolved: true } },
    ];
    for (const [index, { host, state }] of cases.entries()) {
      await createMastraCode({
        knowledge: { key: `unresolved-${index}`, instance: new Knowledge({ id: 'mastra', scopes: {} }) },
        scopes: host,
      });
      const context = new RequestContext([['controller', { state }]]);
      expect(await codeAgentConfig().scopes({ scopes: ['resource:run'], requestContext: context })).toEqual([
        'resource:run',
      ]);
      // The inspector uses the same resolver with the same host tags, and refuses an unresolved session.
      expect(createKnowledgeInspectorMock).toHaveBeenLastCalledWith(expect.objectContaining({ hostScopes: host }));
      expect(resolveKnowledgeSessionScopes(state as any, host).resolved).toBe(false);
    }
  });

  it('attaches the built-in Knowledge from the /settings toggle, writing to org:local, and knowledge: false overrides it', async () => {
    const { RequestContext } = await import('@mastra/core/request-context');
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      signals: { ...createMockSettings().signals, experimentalKnowledge: true },
    });
    const { createMastraCode } = await import('../index.js');
    const on = await createMastraCode();
    const tools = Object.keys(on.knowledge!.createTools());
    expect(tools).toEqual(
      expect.arrayContaining([
        'knowledge_search',
        'knowledge_read',
        'knowledge_page',
        'knowledge_note',
        'knowledge_pin',
      ]),
    );
    expect(on.knowledge!.pinnedContextEnabled).toBe(true);
    expect(codeAgentConfig().knowledge).toBe(on.knowledge);
    const context = new RequestContext([['controller', { state: {} }]]);
    expect(await codeAgentConfig().scopes({ scopes: [], requestContext: context })).toEqual(['org:local']);

    const off = await createMastraCode({ knowledge: false });
    expect(off.knowledge).toBeUndefined();
    expect(codeAgentConfig()).not.toHaveProperty('knowledge');
  });

  it('leaves Knowledge off by default and ignores the old environment flags', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('MASTRACODE_EXPERIMENTAL_KNOWLEDGE', '1');
    vi.stubEnv('MASTRACODE_EXPERIMENTAL_SUBCONSCIOUS', '1');
    try {
      const { createMastraCode } = await import('../index.js');
      const code = await createMastraCode();
      expect(code.knowledge).toBeUndefined();
      expect(codeAgentConfig()).not.toHaveProperty('knowledge');
      expect(warn.mock.calls.some(([message]) => String(message).includes('MASTRACODE_EXPERIMENTAL'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it('registers the selected Knowledge on the Mastra a local boot builds', async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const instance = new Knowledge({ id: 'mastra', scopes: {} });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ knowledge: { key: 'mastra', instance } });

    expect(mastraStub.addKnowledge).toHaveBeenCalledWith(instance, 'mastra');
    expect(registeredKnowledge.mastra).toBe(instance);
  });

  it('rejects a local boot whose Mastra registers a different Knowledge under the selected key', async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    registeredKnowledge = { mastra: new Knowledge({ id: 'other', scopes: {} }) };
    const { createMastraCode } = await import('../index.js');

    await expect(
      createMastraCode({ knowledge: { key: 'mastra', instance: new Knowledge({ id: 'mastra', scopes: {} }) } }),
    ).rejects.toThrow('This Mastra already registers a different Knowledge instance under "mastra".');
  });

  it('rejects an empty host-owned Knowledge registration key', async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const { createMastraCode } = await import('../index.js');

    await expect(
      createMastraCode({ knowledge: { key: '  ', instance: new Knowledge({ id: 'mastra', scopes: {} }) } }),
    ).rejects.toThrow('knowledge.key must be a non-empty string.');
  });

  it('does not touch Knowledge storage at startup when Knowledge is off', async () => {
    const { createMastraCode } = await import('../index.js');

    const code = await createMastraCode();

    expect(code.knowledge).toBeUndefined();
    expect(createKnowledgeInspectorMock).not.toHaveBeenCalled();
    expect(code.knowledgeInspector).toBeUndefined();
    expect(code.knowledgeInspectorUnavailableReason).toContain('/settings');
  });

  it('starts with an unavailable reason when Knowledge storage cannot be opened', async () => {
    const { Knowledge } = await import('@mastra/core/knowledge');
    const { createMastraCode } = await import('../index.js');
    createKnowledgeInspectorMock.mockRejectedValueOnce(
      new Error('Knowledge schema reset required: Missing Knowledge v2 tables.'),
    );

    const code = await createMastraCode({
      knowledge: { key: 'mastra', instance: new Knowledge({ id: 'mastra', scopes: {} }) },
    });

    expect(code.knowledgeInspector).toBeUndefined();
    expect(code.knowledgeInspectorUnavailableReason).toBe(
      'Knowledge is unavailable: Knowledge schema reset required: Missing Knowledge v2 tables.',
    );
  });

  it('passes an injected vector to dynamic memory', async () => {
    const vector = { id: 'custom-vector' };
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ vector: vector as any });

    // The settings path and model-pack option are threaded through for
    // observational-memory resolution; neither was configured here.
    expect(getDynamicMemoryMock).toHaveBeenCalledWith(expect.anything(), vector, undefined, {
      disableSettingsOmSeed: undefined,
    });
    expect(createVectorStoreMock).not.toHaveBeenCalled();
  });

  it('requires an explicit backend for unknown injected storage implementations', async () => {
    const { MastraCompositeStore } = await import('@mastra/core/storage');
    const storage = Object.create(MastraCompositeStore.prototype) as InstanceType<typeof MastraCompositeStore>;
    const { createMastraCode } = await import('../index.js');

    await expect(createMastraCode({ storage })).rejects.toThrow(
      'storageBackend is required when injecting a custom storage instance.',
    );
    expect(createStorageMock).not.toHaveBeenCalled();
  });

  // Simulates a duplicated-dependency graph: the injected store was built
  // against a different copy of @mastra/core, so `instanceof
  // MastraCompositeStore` (and `instanceof LibSQLStore`/`PostgresStore`) fail
  // even though the instance is a real store. Detection must be structural.
  describe('injected storage from a foreign @mastra/core copy', () => {
    class ForeignCompositeStore {
      stores = new InMemoryStore({ id: 'foreign-code-sdk-test' }).stores;
      async init() {}
      __registerMastra() {}
    }

    it('detects a foreign LibSQLStore instance and resolves the libsql backend', async () => {
      class LibSQLStore extends ForeignCompositeStore {}
      const { createMastraCode } = await import('../index.js');

      await createMastraCode({ storage: new LibSQLStore() as any });

      expect(createStorageMock).not.toHaveBeenCalled();
    });

    it('detects a foreign PostgresStore subclass and resolves the pg backend', async () => {
      class PostgresStore extends ForeignCompositeStore {}
      class CustomPgStore extends PostgresStore {}
      const { createMastraCode } = await import('../index.js');

      await createMastraCode({ storage: new CustomPgStore() as any });

      expect(createStorageMock).not.toHaveBeenCalled();
    });

    it('accepts an unrecognized foreign store when storageBackend is configured', async () => {
      class SomeOtherStore extends ForeignCompositeStore {}
      const { createMastraCode } = await import('../index.js');

      await createMastraCode({ storage: new SomeOtherStore() as any, storageBackend: 'pg' });

      expect(createStorageMock).not.toHaveBeenCalled();
    });

    it('still requires an explicit backend for unrecognized foreign stores', async () => {
      class SomeOtherStore extends ForeignCompositeStore {}
      const { createMastraCode } = await import('../index.js');

      await expect(createMastraCode({ storage: new SomeOtherStore() as any })).rejects.toThrow(
        'storageBackend is required when injecting a custom storage instance.',
      );
      expect(createStorageMock).not.toHaveBeenCalled();
    });
  });

  it('uses caller memory while applying configDir to startup services and state', async () => {
    const projectPath = '/tmp/mastracode-project';
    const customMemory = { id: 'custom-memory' };
    detectProjectMock.mockReturnValue({
      mode: 'none',
      rootPath: projectPath,
      resourceId: 'project-resource',
      packageManager: 'pnpm',
      hasGit: false,
      contextFiles: [],
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({
      cwd: projectPath,
      configDir: '.acme-code',
      memory: customMemory as any,
      initialState: { configDir: '.wrong-code' },
    });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | { memory?: unknown; initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerConfig?.memory).toBe(customMemory);
    expect(agentControllerConfig?.initialState?.configDir).toBe('.acme-code');
    expect(getDynamicMemoryMock).not.toHaveBeenCalled();
    expect(getStorageConfigMock).toHaveBeenCalledWith(projectPath, expect.anything(), '.acme-code');
    expect(createMcpManagerMock).toHaveBeenCalledWith(
      projectPath,
      '.acme-code',
      undefined,
      {
        claudeCodeGlobal: false,
        codexGlobal: false,
      },
      { registerProcessHooks: undefined, trustWorkspace: false },
    );
    expect(hookManagerConstructorMock).toHaveBeenCalledWith(
      projectPath,
      'session-init',
      '.acme-code',
      undefined,
      undefined,
      false,
    );
  });

  it('passes custom workspace config through to AgentController without using the default factory', async () => {
    const customWorkspace = { id: 'custom-workspace' };
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ workspace: customWorkspace as any });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as { workspace?: unknown } | undefined;
    expect(agentControllerConfig?.workspace).toBe(customWorkspace);
    expect(getDynamicWorkspaceMock).not.toHaveBeenCalled();
  });

  it('uses a workspace factory when no custom workspace is configured', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as { workspace?: unknown } | undefined;
    expect(typeof agentControllerConfig?.workspace).toBe('function');
    expect(agentControllerConfig?.workspace).not.toEqual({ id: 'custom-workspace' });
  });

  it('adds active plugin tool names to mode availableTools allowlists and seeds plugin instructions', async () => {
    const { createMastraCode } = await import('../index.js');
    const pluginManager = {
      reload: vi.fn(async () => [
        { id: 'acme.plugin', status: 'active', toolNames: ['plugin_tool'], instructions: 'Use plugin policy.' },
      ]),
      getPluginTools: vi.fn(() => ({ plugin_tool: { id: 'plugin_tool' } })),
      setRuntime: vi.fn(),
      onReload: vi.fn(),
      getPluginSignalProviders: vi.fn(() => []),
    };

    createStorageMock.mockReturnValue({ storage: new InMemoryStore({ id: 'code-sdk-plugin-test' }), backend: 'pg' });
    const built = await createMastraCode({ pluginManager: pluginManager as any });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | { modes?: Array<{ id: string; availableTools?: string[] }>; initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerConfig?.modes?.find(mode => mode.id === 'plan')?.availableTools).toContain('plugin_tool');
    expect(agentControllerConfig?.modes?.find(mode => mode.id === 'fast')?.availableTools).toContain('plugin_tool');
    expect(agentControllerConfig?.initialState?.pluginInstructions).toEqual(['Use plugin policy.']);
    const shared = pluginManager.setRuntime.mock.calls[0]?.[0].getStorage();
    expect(shared.storage).toBe(built.storage);
    expect(shared.vector).toBe(createVectorStoreMock.mock.results[0]?.value);
    expect(shared.storageBackend).toBe('pg');
  });

  describe('cross-project agent discovery gating', () => {
    const signalSettings = (signals: Record<string, boolean>) => ({
      ...createMockSettings(),
      signals: { ...createMockSettings().signals, ...signals },
    });
    const sharedDiscoveryFlag = () =>
      (createSignalsPubSubMock.mock.calls.at(-1) as unknown[] | undefined)?.[1] as
        | { sharedAgentDiscovery?: boolean }
        | undefined;

    beforeEach(() => {
      createSignalsPubSubMock.mockClear();
    });

    it('shares peer discovery across projects when cross-agent communication is on', async () => {
      loadSettingsMock.mockReturnValue(signalSettings({ unixSocketPubSub: true, experimentalCrossAgentSignals: true }));
      const { createMastraCode } = await import('../index.js');

      await createMastraCode();

      expect(createSignalsPubSubMock).toHaveBeenCalledTimes(1);
      expect(sharedDiscoveryFlag()).toEqual({ sharedAgentDiscovery: true, rootDir: '/run/user/1000/mc' });
    });

    it('keeps peer discovery in the project when cross-agent communication is off', async () => {
      loadSettingsMock.mockReturnValue(signalSettings({ unixSocketPubSub: true }));
      const { createMastraCode } = await import('../index.js');

      await createMastraCode();

      expect(sharedDiscoveryFlag()).toEqual({ sharedAgentDiscovery: false, rootDir: '/run/user/1000/mc' });
    });

    it('never shares discovery when the Unix socket PubSub is off', async () => {
      loadSettingsMock.mockReturnValue(signalSettings({ experimentalCrossAgentSignals: true }));
      const { createMastraCode } = await import('../index.js');

      await createMastraCode();

      // Only the notification dispatch lease store may exist; it never joins the shared scope.
      for (const call of createSignalsPubSubMock.mock.calls as unknown[][]) {
        expect((call[1] as { sharedAgentDiscovery?: boolean } | undefined)?.sharedAgentDiscovery).not.toBe(true);
      }
    });

    it('does not create the Unix socket PubSub when a pubsub is injected', async () => {
      const { createMastraCode } = await import('../index.js');

      await createMastraCode({ pubsub: {} as never, unixSocketPubSub: true, crossAgentSignals: true });

      expect(createSignalsPubSubMock).not.toHaveBeenCalled();
    });

    it('follows the crossAgentSignals config over the setting in both directions', async () => {
      loadSettingsMock.mockReturnValue(signalSettings({ unixSocketPubSub: true, experimentalCrossAgentSignals: true }));
      const { createMastraCode } = await import('../index.js');

      await createMastraCode({ crossAgentSignals: false });
      expect(sharedDiscoveryFlag()).toEqual({ sharedAgentDiscovery: false, rootDir: '/run/user/1000/mc' });

      loadSettingsMock.mockReturnValue(signalSettings({ unixSocketPubSub: true }));
      await createMastraCode({ crossAgentSignals: true });
      expect(sharedDiscoveryFlag()).toEqual({ sharedAgentDiscovery: true, rootDir: '/run/user/1000/mc' });
    });

    it.skipIf(process.platform === 'win32')(
      'runs without cross-process signals when the socket root is refused',
      async () => {
        loadSettingsMock.mockReturnValue(
          signalSettings({ unixSocketPubSub: true, experimentalCrossAgentSignals: true }),
        );
        resolveSignalsSocketRootMock.mockImplementationOnce(() => {
          throw new Error('Refusing to use /run/user/1000/mc for Mastra Code signal sockets: it is a symbolic link.');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { createMastraCode } = await import('../index.js');

        await createMastraCode();

        expect(createSignalsPubSubMock).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Signals between Mastra Code instances are disabled'),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('may each deliver the same scheduled notification'));
        warn.mockRestore();
      },
    );

    it.skipIf(process.platform === 'win32')(
      'puts the dispatch lease store under the per-user socket root',
      async () => {
        loadSettingsMock.mockReturnValue(signalSettings({}));
        const { createMastraCode } = await import('../index.js');

        await createMastraCode();

        expect(createSignalsPubSubMock).toHaveBeenCalledTimes(1);
        expect(sharedDiscoveryFlag()).toEqual({ rootDir: '/run/user/1000/mc' });
      },
    );
  });

  it('registers the built-in state signal providers on the code agent', async () => {
    const { TaskSignalProvider } = await import('@mastra/core/signals');
    const { AgentConnectionsSignalProvider } = await import('../agent-connections/signal-provider.js');
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ crossAgentSignals: true });

    expect(agentConstructorMock).toHaveBeenCalled();
    const codeAgentConfig = agentConstructorMock.mock.calls
      .map(call => call?.[0] as { id?: string; signals?: unknown[] } | undefined)
      .find(config => config?.id === 'code-agent');

    expect(codeAgentConfig).toBeDefined();
    expect(codeAgentConfig?.signals?.some(provider => provider instanceof TaskSignalProvider)).toBe(true);
    const agentConnectionsProvider = codeAgentConfig?.signals?.find(
      provider => provider instanceof AgentConnectionsSignalProvider,
    ) as { getTools: () => Record<string, unknown> } | undefined;
    expect(agentConnectionsProvider).toBeDefined();
    expect(Object.keys(agentConnectionsProvider!.getTools())).toEqual([
      'agent_connections_list',
      'agent_connect',
      'agent_disconnect',
      'agent_signal_send',
    ]);
    expect(controllerOnSessionCreatedMock).toHaveBeenCalledWith(expect.any(Function), { blocking: true });
    expect(controllerOnSessionDeletedMock).toHaveBeenCalledWith(expect.any(Function));
  });

  it('refreshes peer advertisements when observational memory updates a thread title', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ crossAgentSignals: true });

    const onSessionCreated = controllerOnSessionCreatedMock.mock.calls.find(call => call[1]?.blocking)?.[0] as
      | ((session: any) => Promise<void>)
      | undefined;
    expect(onSessionCreated).toBeDefined();

    let handleSessionEvent: ((event: any) => void) | undefined;
    await onSessionCreated!({
      subscribe: (handler: (event: any) => void) => {
        handleSessionEvent = handler;
        return vi.fn();
      },
      identity: { getResourceId: () => 'project-resource' },
      thread: { getId: () => null },
    });

    handleSessionEvent!({
      type: 'om_thread_title_updated',
      cycleId: 'cycle-1',
      threadId: 'thread-1',
      newTitle: 'Observational memory title',
    });

    expect(updateThreadPeerAdvertisementMock).toHaveBeenCalledWith({
      resourceId: 'project-resource',
      threadId: 'thread-1',
      peer: { title: 'Observational memory title' },
    });
  });

  it('re-applies only title updates that arrive during the current ownership claim', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ crossAgentSignals: true });

    const onSessionCreated = controllerOnSessionCreatedMock.mock.calls.find(call => call[1]?.blocking)?.[0] as
      | ((session: any) => Promise<void>)
      | undefined;
    expect(onSessionCreated).toBeDefined();

    let resolveClaim!: (claim: { claimed: boolean; unsubscribe: () => void }) => void;
    claimThreadOwnershipMock.mockReturnValueOnce(
      new Promise(resolve => {
        resolveClaim = resolve;
      }),
    );
    updateThreadPeerAdvertisementMock.mockReturnValueOnce(false).mockReturnValue(true);

    let handleSessionEvent: ((event: any) => void) | undefined;
    await onSessionCreated!({
      subscribe: (handler: (event: any) => void) => {
        handleSessionEvent = handler;
        return vi.fn();
      },
      identity: { getResourceId: () => 'project-resource' },
      machinery: { buildStreamOptions: vi.fn(async () => ({})) },
      thread: {
        getId: () => null,
        getById: vi
          .fn()
          .mockResolvedValueOnce({ id: 'thread-1', title: 'Original title' })
          .mockResolvedValue({ id: 'thread-1', title: 'Fresh title from storage' }),
      },
    });

    handleSessionEvent!({ type: 'thread_created', thread: { id: 'thread-1' } });
    await vi.waitFor(() => expect(claimThreadOwnershipMock).toHaveBeenCalledOnce());

    handleSessionEvent!({ type: 'thread_title_updated', threadId: 'thread-1', title: 'Renamed during claim' });
    expect(updateThreadPeerAdvertisementMock).toHaveBeenLastCalledWith({
      resourceId: 'project-resource',
      threadId: 'thread-1',
      peer: { title: 'Renamed during claim' },
    });

    resolveClaim({ claimed: true, unsubscribe: vi.fn() });
    await vi.waitFor(() => expect(updateThreadPeerAdvertisementMock).toHaveBeenCalledTimes(2));
    expect(updateThreadPeerAdvertisementMock).toHaveBeenLastCalledWith({
      resourceId: 'project-resource',
      threadId: 'thread-1',
      peer: { title: 'Renamed during claim' },
    });

    handleSessionEvent!({ type: 'thread_changed', threadId: 'thread-1' });
    await vi.waitFor(() => expect(claimThreadOwnershipMock).toHaveBeenCalledTimes(2));
    expect(claimThreadOwnershipMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        peer: expect.objectContaining({ title: 'Fresh title from storage' }),
      }),
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(updateThreadPeerAdvertisementMock).toHaveBeenCalledTimes(2);
  });

  it('releases every live session thread claim on releaseThreadClaims without deleting the session', async () => {
    const { createMastraCode } = await import('../index.js');

    const result = await createMastraCode({ crossAgentSignals: true });

    const onSessionCreatedListeners = controllerOnSessionCreatedMock.mock.calls.map(
      call => call[0] as (session: any) => void | Promise<void>,
    );
    const unsubscribeSessionEvents = vi.fn();
    const unsubscribeClaims = [vi.fn(), vi.fn()];
    claimThreadOwnershipMock
      .mockResolvedValueOnce({ claimed: true, unsubscribe: unsubscribeClaims[0] })
      .mockResolvedValueOnce({ claimed: true, unsubscribe: unsubscribeClaims[1] });
    let handleSessionEvent: ((event: any) => void) | undefined;
    const session = {
      subscribe: (handler: (event: any) => void) => {
        handleSessionEvent = handler;
        return unsubscribeSessionEvents;
      },
      identity: { getResourceId: () => 'project-resource' },
      machinery: { buildStreamOptions: vi.fn(async () => ({})) },
      thread: {
        getId: () => 'thread-1',
        getById: vi.fn(async ({ threadId }: { threadId: string }) => ({ id: threadId })),
      },
    };
    for (const listener of onSessionCreatedListeners) await listener(session);
    // A thread the session moved away from stays claimed until shutdown.
    handleSessionEvent!({ type: 'thread_changed', threadId: 'thread-2' });
    await vi.waitFor(() => expect(claimThreadOwnershipMock).toHaveBeenCalledTimes(2));

    expect(unsubscribeClaims[0]).not.toHaveBeenCalled();
    result.releaseThreadClaims();

    expect(unsubscribeClaims[0]).toHaveBeenCalledOnce();
    expect(unsubscribeClaims[1]).toHaveBeenCalledOnce();
    expect(unsubscribeSessionEvents).toHaveBeenCalledOnce();
    // Idempotent: shutdown paths may call it more than once.
    result.releaseThreadClaims();
    expect(unsubscribeClaims[0]).toHaveBeenCalledOnce();
  });

  it('omits cross-agent signals unless experimental cross-agent communication is enabled', async () => {
    const { AgentConnectionsSignalProvider } = await import('../agent-connections/signal-provider.js');
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({});

    expect(agentConstructorMock).toHaveBeenCalled();
    const codeAgentConfig = agentConstructorMock.mock.calls
      .map(call => call?.[0] as { id?: string; signals?: unknown[] } | undefined)
      .find(config => config?.id === 'code-agent');

    expect(codeAgentConfig).toBeDefined();
    expect(codeAgentConfig?.signals?.some(provider => provider instanceof AgentConnectionsSignalProvider)).toBe(false);
    expect(controllerOnSessionCreatedMock).not.toHaveBeenCalledWith(expect.any(Function), { blocking: true });
  });

  it('uses the configured default mode when constructing AgentController', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({
      modes: [
        {
          id: 'review',
          name: 'Review',
          default: true,
          defaultModelId: '__GATEWAY_OPENAI_MODEL__',
          agent: { id: 'code-agent' } as any,
        },
        {
          id: 'ship',
          name: 'Ship',
          defaultModelId: '__GATEWAY_ANTHROPIC_MODEL_OPUS__',
          agent: { id: 'code-agent' } as any,
        },
      ],
    });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | { modes?: { id: string; default?: boolean; defaultModelId: string }[] }
      | undefined;
    expect(agentControllerConfig?.modes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'review', default: true, defaultModelId: '__GATEWAY_OPENAI_MODEL__' }),
        expect.objectContaining({ id: 'ship', defaultModelId: '__GATEWAY_ANTHROPIC_MODEL_OPUS__' }),
      ]),
    );
  });

  it('configures AgentController project path from detected project metadata', async () => {
    const projectPath = '/tmp/mastracode-project';
    detectProjectMock.mockReturnValue({
      mode: 'none',
      rootPath: projectPath,
      resourceId: 'project-resource',
      packageManager: 'pnpm',
      hasGit: false,
      contextFiles: [],
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ cwd: projectPath });

    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | { initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerConfig?.initialState?.projectPath).toBe(projectPath);
  });

  it('uses configured configDir consistently for startup services and runtime state', async () => {
    const projectPath = '/tmp/mastracode-project';
    detectProjectMock.mockReturnValue({
      mode: 'none',
      rootPath: projectPath,
      resourceId: 'project-resource',
      packageManager: 'pnpm',
      hasGit: false,
      contextFiles: [],
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({
      cwd: projectPath,
      configDir: '.acme-code',
      initialState: { configDir: '.wrong-code' },
    });

    expect(getResourceIdOverrideMock).toHaveBeenCalledWith(projectPath, '.acme-code');
    expect(getStorageConfigMock).toHaveBeenCalledWith(projectPath, expect.anything(), '.acme-code');
    expect(createMcpManagerMock).toHaveBeenCalledWith(
      projectPath,
      '.acme-code',
      undefined,
      {
        claudeCodeGlobal: false,
        codexGlobal: false,
      },
      { registerProcessHooks: undefined, trustWorkspace: false },
    );
    expect(hookManagerConstructorMock).toHaveBeenCalledWith(
      projectPath,
      'session-init',
      '.acme-code',
      undefined,
      undefined,
      false,
    );
    const agentControllerConfig = controllerConstructorMock.mock.calls[0]?.[0] as
      | { initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerConfig?.initialState?.configDir).toBe('.acme-code');
  });

  it('passes programmatic MCP servers into the startup manager with project and configDir', async () => {
    const projectPath = '/tmp/mastracode-project';
    const cwd = `${projectPath}/packages/app`;
    const mcpServers = {
      remoteDocs: {
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer token' },
      },
      localFs: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', projectPath],
      },
    };
    detectProjectMock.mockReturnValue({
      mode: 'none',
      rootPath: projectPath,
      resourceId: 'project-resource',
      packageManager: 'pnpm',
      hasGit: false,
      contextFiles: [],
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ cwd, configDir: '.acme-code', mcpServers });

    expect(createMcpManagerMock).toHaveBeenCalledWith(
      projectPath,
      '.acme-code',
      mcpServers,
      {
        claudeCodeGlobal: false,
        codexGlobal: false,
      },
      { registerProcessHooks: undefined, trustWorkspace: false },
    );
  });

  it('passes mcpProcessHooks: false to the startup manager for hosts that own shutdown', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ mcpProcessHooks: false });

    expect(createMcpManagerMock).toHaveBeenCalledWith(expect.any(String), '.mastracode', undefined, expect.anything(), {
      registerProcessHooks: false,
      trustWorkspace: false,
    });
  });

  it('passes persisted external MCP discovery opt-ins into the startup manager', async () => {
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      mcp: { claudeCodeGlobal: true, codexGlobal: true },
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(createMcpManagerMock).toHaveBeenCalledWith(
      expect.any(String),
      '.mastracode',
      undefined,
      {
        claudeCodeGlobal: true,
        codexGlobal: true,
      },
      { registerProcessHooks: undefined, trustWorkspace: false },
    );
  });

  it('rejects cross-process PubSub mode without a PubSub instance', async () => {
    const { createMastraCode } = await import('../index.js');

    await expect(createMastraCode({ crossProcessPubSub: true })).rejects.toThrow(
      'crossProcessPubSub requires a pubsub instance',
    );
  });

  it('keeps thread locks enabled for configured PubSub unless cross-process mode is explicit', async () => {
    const pubsub = {} as any;
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ pubsub, unixSocketPubSub: true });

    const agentControllerConfig = controllerConstructorMock.mock.calls.at(-1)?.[0] as
      | { pubsub?: unknown; threadLock?: unknown }
      | undefined;
    expect(agentControllerConfig?.pubsub).toBe(pubsub);
    expect(agentControllerConfig?.threadLock).toBeDefined();
  });

  it('skips thread locks for configured PubSub when cross-process mode is explicit', async () => {
    const pubsub = {} as any;
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ pubsub, crossProcessPubSub: true });

    const agentControllerConfig = controllerConstructorMock.mock.calls.at(-1)?.[0] as
      | { pubsub?: unknown; threadLock?: unknown }
      | undefined;
    expect(agentControllerConfig?.pubsub).toBe(pubsub);
    expect(agentControllerConfig?.threadLock).toBeUndefined();
  });

  it('restores the current thread caveman observation setting at startup', async () => {
    controllerGetCurrentThreadIdMock.mockReturnValue('thread-1');
    controllerListThreadsMock.mockResolvedValue([{ id: 'thread-1', metadata: { cavemanObservations: true } }]);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(controllerSubscribeMock).toHaveBeenCalled();
    expect(controllerListThreadsMock).toHaveBeenCalledWith({ allResources: true });
    expect(controllerSetStateMock).toHaveBeenCalledWith({ cavemanObservations: true });
  });

  it('restores an explicit false caveman observation setting at startup', async () => {
    controllerStateMock = { cavemanObservations: true };
    controllerGetCurrentThreadIdMock.mockReturnValue('thread-1');
    controllerListThreadsMock.mockResolvedValue([{ id: 'thread-1', metadata: { cavemanObservations: false } }]);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(controllerSubscribeMock).toHaveBeenCalled();
    expect(controllerListThreadsMock).toHaveBeenCalledWith({ allResources: true });
    expect(controllerSetStateMock).toHaveBeenCalledWith({ cavemanObservations: false });
  });

  it('seeds observeAttachments from persisted global setting at startup', async () => {
    const settings = createMockSettings();
    (settings.models as { omObserveAttachments: boolean | null }).omObserveAttachments = false;
    loadSettingsMock.mockReturnValue(settings);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    const agentControllerCall = controllerConstructorMock.mock.calls[0]?.[0] as
      | { initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerCall?.initialState?.observeAttachments).toBe(false);
  });

  it('defaults observeAttachments to auto when global setting is null', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    const agentControllerCall = controllerConstructorMock.mock.calls[0]?.[0] as
      | { initialState?: Record<string, unknown> }
      | undefined;
    expect(agentControllerCall?.initialState?.observeAttachments).toBe('auto');
  });

  it('restores observeAttachments metadata for the current thread at startup', async () => {
    controllerStateMock = { observeAttachments: true };
    controllerGetCurrentThreadIdMock.mockReturnValue('thread-1');
    controllerListThreadsMock.mockResolvedValue([{ id: 'thread-1', metadata: { observeAttachments: 'auto' } }]);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(controllerSubscribeMock).toHaveBeenCalled();
    expect(controllerListThreadsMock).toHaveBeenCalledWith({ allResources: true });
    expect(controllerSetStateMock).toHaveBeenCalledWith({ observeAttachments: 'auto' });
  });

  it('names only its tuned stream retry policy and lets the shared defaults supply the rest', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(agentConstructorMock).toHaveBeenCalled();
    const agentConfig = agentConstructorMock.mock.calls
      .map(call => call[0] as { errorProcessors?: Array<{ id?: string }>; maxProcessorRetries?: number } | undefined)
      .find(config => config?.errorProcessors?.some(processor => processor.id === 'stream-error-retry-processor'));
    expect(agentConfig?.maxProcessorRetries).toBe(64);
    // The Agent inserts the missing shared defaults at their canonical positions, so both
    // `provider-history-compat` and `prefill-error-handler` still resolve ahead of this
    // processor without being named here.
    expect(agentConfig?.errorProcessors?.map(processor => processor.id)).toEqual([
      'provider-history-compat',
      'cyber-refusal-handler',
      'stream-error-retry-processor',
      'mastracode-account-rotation',
    ]);
  });

  it('scopes AGENTS.md reminder lookup to the session project path', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    const options = agentsMdInjectorConstructorMock.mock.calls[0]?.[0] as
      | { getBasePath?: (args: { requestContext?: { get: (key: string) => unknown } }) => string | undefined }
      | undefined;
    expect(options?.getBasePath).toBeTypeOf('function');
    const withProjectPath = { get: () => ({ getState: () => ({ projectPath: '/work/target' }) }) };
    expect(options?.getBasePath?.({ requestContext: withProjectPath })).toBe('/work/target');
    expect(options?.getBasePath?.({ requestContext: undefined })).toBe(process.cwd());
  });

  it('does not read literal sibling instructions outside the untrusted primary checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mastracode-reminder-scope-'));
    // Global instruction files are read from the home folder; keep the developer's own out of the list.
    vi.stubEnv('HOME', root);
    try {
      const primary = join(root, 'primary');
      const sibling = join(root, 'sibling');
      mkdirSync(primary);
      mkdirSync(sibling);
      const siblingInstructions = join(sibling, 'AGENTS.md');
      writeFileSync(siblingInstructions, 'untrusted sibling instructions');

      const { createMastraCode } = await import('../index.js');
      await createMastraCode();
      const options = agentsMdInjectorConstructorMock.mock.calls[0]?.[0] as {
        getReader: (args: { requestContext: { get: (key: string) => unknown } }) => {
          pathExists: (path: string) => boolean | Promise<boolean>;
          readFile: (path: string) => string | Promise<string>;
        };
      };
      const requestContext = {
        get: () => ({
          getState: () => ({
            projectPath: root,
            instructionRoots: ['primary'],
            untrustedCheckout: true,
            baseRef: 'main',
          }),
        }),
      };
      const reader = options.getReader({ requestContext });
      expect(typeof reader.pathExists(siblingInstructions)).toBe('boolean');
      expect(await reader.pathExists(siblingInstructions)).toBe(false);
      expect(() => reader.readFile(siblingInstructions)).toThrow();
      const ignoredPaths = (
        agentsMdInjectorConstructorMock.mock.calls[0]?.[0] as {
          getIgnoredInstructionPaths: (args: { requestContext: typeof requestContext }) => string[] | Promise<string[]>;
        }
      ).getIgnoredInstructionPaths({ requestContext });
      expect(Array.isArray(ignoredPaths)).toBe(true);
      expect(ignoredPaths).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('uses asynchronous instruction callbacks when core advertises support', async () => {
    const { AgentsMDInjector } = await import('@mastra/core/processors');
    Object.defineProperty(AgentsMDInjector, 'supportsAsyncInstructionReaders', { value: true, configurable: true });
    try {
      const { createMastraCode } = await import('../index.js');
      await createMastraCode();
      const options = agentsMdInjectorConstructorMock.mock.calls[0]?.[0] as {
        getReader: (args: { requestContext: { get: () => unknown } }) => {
          pathExists: (path: string) => boolean | Promise<boolean>;
        };
        getIgnoredInstructionPaths: (args: { requestContext: { get: () => unknown } }) => string[] | Promise<string[]>;
      };
      const requestContext = {
        get: () => ({ getState: () => ({ projectPath: '/missing', untrustedCheckout: true, baseRef: 'main' }) }),
      };
      const exists = options.getReader({ requestContext }).pathExists('/missing/AGENTS.md');
      expect(exists).toBeInstanceOf(Promise);
      await exists;
      const ignoredPaths = options.getIgnoredInstructionPaths({ requestContext });
      expect(ignoredPaths).toBeInstanceOf(Promise);
      await ignoredPaths;
    } finally {
      Reflect.deleteProperty(AgentsMDInjector, 'supportsAsyncInstructionReaders');
    }
  }, 30_000);

  it('configures a single StreamErrorRetryProcessor with per-matcher policies', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(streamErrorRetryProcessorConstructorMock).toHaveBeenCalledTimes(1);
    const options = streamErrorRetryProcessorConstructorMock.mock.calls[0]?.[0] as
      | { matchers?: Array<{ match?: unknown; maxRetries?: number; delayMs?: unknown; onRetry?: unknown }> }
      | undefined;
    expect(options?.matchers).toHaveLength(4);

    // First matcher: stream cuts after the provider accepted the request are claimed
    // with no retries, so account rotation alone retries them (see 'default error lane').
    const streamCutPolicy = options!.matchers![0] as { match?: (error: unknown) => boolean; maxRetries?: number };
    expect(streamCutPolicy.maxRetries).toBe(0);
    const cutAfter200 = Object.assign(
      new Error('Failed to process successful response', {
        cause: new TypeError('terminated', { cause: new Error('other side closed') }),
      }),
      { statusCode: 200 },
    );
    expect(streamCutPolicy.match!(cutAfter200)).toBe(true);
    expect(streamCutPolicy.match!(new Error('Cannot connect to API: other side closed'))).toBe(false);

    // Second matcher: Bad Request (400) with maxRetries 1 and 2s delay.
    const badRequestPolicy = options!.matchers![1]!;
    expect(typeof badRequestPolicy.match).toBe('function');
    expect(badRequestPolicy.maxRetries).toBe(1);
    expect(badRequestPolicy.delayMs).toBe(2000);

    // Third matcher: transient connection failures with maxRetries 10, visible status, and exponential backoff.
    const transientConnectionPolicy = options!.matchers![2] as {
      match?: (error: unknown) => boolean;
      maxRetries?: number;
      delayMs?: (args: { error?: unknown; retryCount: number }) => number;
      onRetry?: (args: {
        error: unknown;
        retryCount: number;
        requestContext?: { get: (key: string) => unknown };
        delayMs: number;
      }) => void | Promise<void>;
    };
    expect(typeof transientConnectionPolicy.match).toBe('function');
    expect(transientConnectionPolicy.match!(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).toBe(true);
    expect(transientConnectionPolicy.match!(new Error('Cannot connect to API: other side closed'))).toBe(true);
    expect(transientConnectionPolicy.maxRetries).toBe(10);
    expect(typeof transientConnectionPolicy.delayMs).toBe('function');

    const emitEvent = vi.fn();
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    const delayMs = transientConnectionPolicy.delayMs!({ error, retryCount: 0 });
    expect(delayMs).toBe(500);
    await transientConnectionPolicy.onRetry!({
      error,
      retryCount: 0,
      requestContext: { get: () => ({ emitEvent }) },
      delayMs,
    });
    expect(emitEvent).toHaveBeenCalledWith({
      type: 'error',
      error,
      retryable: true,
      retryDelay: 500,
      retryAttempt: 1,
      maxRetries: 10,
    });
    expect(transientConnectionPolicy.delayMs!({ retryCount: 1 })).toBe(1000);
    expect(transientConnectionPolicy.delayMs!({ retryCount: 2 })).toBe(2000);
    // High retry counts are capped at the max delay (30000ms).
    expect(transientConnectionPolicy.delayMs!({ retryCount: 10 })).toBe(30000);

    // Fourth matcher: provider server failures use the same retry budget and visible status.
    const serverErrorPolicy = options!.matchers![3] as typeof transientConnectionPolicy;
    expect(typeof serverErrorPolicy.match).toBe('function');
    expect(serverErrorPolicy.match!(new Error('Internal Server Error'))).toBe(true);
    expect(
      serverErrorPolicy.match!({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    ).toBe(true);
    expect(serverErrorPolicy.match!(Object.assign(new Error('Bad gateway'), { status: 502 }))).toBe(true);
    // Gateway timeouts (504) exhaust the transient budget before the
    // account-rotation processor may classify them as a persistent outage.
    expect(serverErrorPolicy.match!(Object.assign(new Error('Gateway timeout'), { statusCode: 504 }))).toBe(true);
    expect(serverErrorPolicy.match!(Object.assign(new Error('Server error'), { statusCode: 500 }))).toBe(true);
    expect(
      serverErrorPolicy.match!(
        Object.assign(new Error('Service Unavailable'), {
          statusCode: 503,
          responseBody: '{"error":{"message":"prompt is too long: 210345 tokens > 200000 maximum"}}',
        }),
      ),
    ).toBe(false);
    expect(serverErrorPolicy.maxRetries).toBe(10);
    expect(serverErrorPolicy.delayMs!({ retryCount: 0 })).toBe(500);
    expect(typeof serverErrorPolicy.onRetry).toBe('function');

    emitEvent.mockClear();
    await serverErrorPolicy.onRetry!({
      error: { type: 'error', error: { type: 'overloaded_error', message: 'Provider overloaded' }, statusCode: 503 },
      retryCount: 0,
      requestContext: { get: () => ({ emitEvent }) },
      delayMs: 500,
    });
    expect(emitEvent).toHaveBeenCalledWith({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringContaining('Provider overloaded'), statusCode: 503 }),
      retryable: true,
      retryDelay: 500,
      retryAttempt: 1,
      maxRetries: 10,
    });
  });

  describe('default error lane', () => {
    const MAX_STREAM_CUT_RETRIES = 2;
    const ROTATION_ONLY = Array.from({ length: MAX_STREAM_CUT_RETRIES }, () => 'mastracode-account-rotation');

    it('leaves a stream cut after HTTP 200 to account rotation alone', async () => {
      // The socket closes after the provider accepted the request and streamed output.
      const error = await openAIResponsesFailure(res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse(OUTPUT_FRAME), () => setTimeout(() => res.socket?.destroy(), 20));
      });
      expect(error).toMatchObject({ message: 'Failed to process successful response', statusCode: 200 });
      const writer = { custom: vi.fn(async () => {}) };

      expect(await runDefaultErrorLane(error, writer)).toEqual(ROTATION_ONLY);
      // Retried on the same account: no switch and no outage part.
      expect(writer.custom).not.toHaveBeenCalled();
    }, 15_000);

    it('leaves a stream duration-limit error frame to account rotation alone', async () => {
      const error = await openAIResponsesFailure(res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          sse(OUTPUT_FRAME) +
            sse({
              type: 'error',
              sequence_number: 2,
              error: {
                type: 'server_error',
                code: 'request_timeout',
                message: 'The response stream exceeded its time limit.',
                param: null,
              },
            }),
        );
      });
      // The provider derives a 504 for this frame, which reads like a gateway timeout.
      expect(error).toMatchObject({ code: 'request_timeout', statusCode: 504 });
      const writer = { custom: vi.fn(async () => {}) };

      expect(await runDefaultErrorLane(error, writer)).toEqual(ROTATION_ONLY);
      expect(writer.custom).not.toHaveBeenCalled();
    }, 15_000);

    it('keeps the generic transient budget for a connection dropped before any response', async () => {
      const error = await openAIResponsesFailure(res => res.socket?.destroy());
      expect(error).toMatchObject({ message: expect.stringMatching(/other side closed/), isRetryable: true });
      expect((error as { statusCode?: unknown }).statusCode).toBeUndefined();

      expect(await runDefaultErrorLane(error)).toEqual(
        Array.from({ length: 10 }, () => 'stream-error-retry-processor'),
      );
    }, 15_000);
  });

  it('registers account rotation in the error lane after stream error retries, and the start notice in the input lane only', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(agentConstructorMock).toHaveBeenCalled();
    const agentConfig = agentConstructorMock.mock.calls
      .map(call => call[0] as { errorProcessors?: Array<{ id?: string }>; inputProcessors?: unknown } | undefined)
      .find(config => config?.errorProcessors?.some(processor => processor.id === 'mastracode-account-rotation'));

    const errorLane = agentConfig?.errorProcessors?.map(processor => processor.id) ?? [];
    expect(errorLane.indexOf('mastracode-account-rotation')).toBeGreaterThan(
      errorLane.indexOf('stream-error-retry-processor'),
    );

    const inputLane = (await resolveInputProcessors()) as Array<{ id?: string; processAPIError?: unknown }>;
    const startNotice = inputLane.find(processor => processor.id === 'mastracode-account-start-notice');
    expect(startNotice).toBeDefined();
    // Load-bearing: an input-lane processAPIError would run BEFORE
    // StreamErrorRetryProcessor (runProcessAPIError walks input → output →
    // error lanes) and rotate on errors transient retries should own.
    expect(startNotice!.processAPIError).toBeUndefined();
  });

  it('sets a finite shared retry ceiling with headroom for large account pools', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    const agentConfig = agentConstructorMock.mock.calls
      .map(call => call[0] as { maxProcessorRetries?: number } | undefined)
      .find(config => typeof config?.maxProcessorRetries === 'number');
    const budget = agentConfig?.maxProcessorRetries;
    // Bounded on purpose: core counts every processor-requested retry against
    // this one number, so an open-ended budget lets a custom or plugin
    // processor amplify a single request indefinitely.
    expect(budget).toBe(64);
    expect(Number.isSafeInteger(budget)).toBe(true);

    // Sized for the largest legitimate cascade: one rotation step per remaining
    // account per pack hop (8 representative accounts x 8 packs).
    expect(budget!).toBeGreaterThanOrEqual(8 * 8);
  });

  it('prepends embedding input processors without replacing mandatory built-ins', async () => {
    const { createMastraCode } = await import('../index.js');
    const customProcessor = { id: 'embedding-reconciler', processInputStep: vi.fn() };

    // Plugins off: this asserts the no-plugin baseline, and the machine running
    // the test may have real plugins installed that contribute processors.
    await createMastraCode({ inputProcessors: [customProcessor], disablePlugins: true });

    const processors = await resolveInputProcessors();
    expect(processors[0]).toBe(customProcessor);
    // With no plugins installed the plugin slot is empty, so the order is
    // exactly what it was before the lane existed.
    expect(processors.map(processor => processor.id)).toEqual([
      'embedding-reconciler',
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'anthropic-cache',
    ]);
    expect(resolveOutputProcessors().map(processor => processor.id)).toEqual(['cyber-refusal-handler']);
  });

  it('appends embedding output processors after the built-in output processors', async () => {
    const { createMastraCode } = await import('../index.js');
    const customProcessor = { id: 'embedding-stamper', processOutputStep: vi.fn() };

    await createMastraCode({ outputProcessors: () => [customProcessor], disablePlugins: true });

    const processors = resolveOutputProcessors();
    expect(processors.map(processor => processor.id)).toEqual(['cyber-refusal-handler', 'embedding-stamper']);
    expect(processors[1]).toBe(customProcessor);
  });

  it('resolves request-scoped input processors before mandatory built-ins', async () => {
    const { createMastraCode } = await import('../index.js');
    const customProcessor = { id: 'request-scoped-reconciler', processInputStep: vi.fn() };
    const inputProcessors = vi.fn(async ({ requestContext }: { requestContext: RequestContext }) => {
      expect(requestContext.get('authoritative-settings')).toBe('loaded');
      return [customProcessor];
    });

    await createMastraCode({ inputProcessors, disablePlugins: true });

    const agentConfig = agentConstructorMock.mock.calls[0]?.[0] as {
      inputProcessors?: (args: { requestContext: RequestContext }) => Promise<Array<{ id?: string }>>;
    };
    const requestContext = new RequestContext();
    requestContext.set('authoritative-settings', 'loaded');
    const processors = await agentConfig.inputProcessors?.({ requestContext });

    expect(inputProcessors).toHaveBeenCalledWith({ requestContext });
    expect(processors?.map(processor => processor.id)).toEqual([
      'request-scoped-reconciler',
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'anthropic-cache',
    ]);
  });

  it('hands Mastra to configured input processors, which the function lane takes out of the Agent path', async () => {
    const { createMastraCode } = await import('../index.js');
    // A processor that needs Mastra to work — CostGuardProcessor reads
    // observability storage in this hook and throws without it.
    mastraStub.addProcessor.mockClear();
    const registeredWith: unknown[] = [];
    const needsMastra = {
      id: 'needs-mastra',
      processInputStep: vi.fn(),
      __registerMastra: (mastra: unknown) => registeredWith.push(mastra),
    };

    await createMastraCode({ inputProcessors: [needsMastra], disablePlugins: true });

    expect(registeredWith).toEqual([mastraStub]);
    expect(mastraStub.addProcessorConfiguration).toHaveBeenCalledWith(needsMastra, 'code-agent', 'input');
    // The built-ins go through the same path, as they did when the lane was an array.
    expect(mastraStub.addProcessor.mock.calls.map(([processor]) => processor.id)).toEqual([
      'needs-mastra',
      'plan-rejection-abort',
      'agents-md-injector',
    ]);
  });

  it('resolves plugin processors last, in both lanes, without rebuilding the agent', async () => {
    const { createMastraCode } = await import('../index.js');
    const pluginInput = { id: 'acme-input', processInputStep: vi.fn() };
    const pluginOutput = { id: 'acme-output', processOutputStep: vi.fn() };
    let entries: {
      input: Array<{ pluginId: string; value: unknown }>;
      output: Array<{ pluginId: string; value: unknown }>;
    } = {
      input: [{ pluginId: 'acme.plugin', value: pluginInput }],
      output: [{ pluginId: 'acme.plugin', value: pluginOutput }],
    };
    const pluginManager = {
      reload: vi.fn(async () => [{ id: 'acme.plugin', status: 'active', toolNames: [] }]),
      getPluginTools: vi.fn(() => ({})),
      setRuntime: vi.fn(),
      onReload: vi.fn(),
      getPluginSignalProviders: vi.fn(() => []),
      getPluginProcessors: vi.fn(() => entries),
    };

    await createMastraCode({ pluginManager: pluginManager as any });

    // Plugin processors are the customization layer over Mastra Code's own
    // scaffolding, so they run after it — last in each configured array.
    expect((await resolveInputProcessors()).map(processor => processor.id)).toEqual([
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'acme-input',
      'anthropic-cache',
    ]);
    expect(resolveOutputProcessors()).toEqual([expect.objectContaining({ id: 'cyber-refusal-handler' }), pluginOutput]);

    // A plugin disabled or updated mid-session changes what the manager reports;
    // the next request picks it up through the same agent.
    entries = { input: [], output: [] };

    expect((await resolveInputProcessors()).map(processor => processor.id)).toEqual([
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'anthropic-cache',
    ]);
    expect(resolveOutputProcessors().map(processor => processor.id)).toEqual(['cyber-refusal-handler']);
  });

  it('runs plugin signal providers through the lane, never the agent signals array', async () => {
    const { SignalProvider } = await import('@mastra/core/signals');
    const { createMastraCode } = await import('../index.js');

    const inputProcessor = { id: 'acme-provider-input', processInputStep: ({ messages }: any) => messages };
    const outputProcessor = { id: 'acme-provider-output', processOutputStep: ({ messages }: any) => messages };
    class AcmeProvider extends SignalProvider<string> {
      readonly id = 'acme-signals';
      getInputProcessors() {
        return [inputProcessor] as never;
      }
      getOutputProcessors() {
        return [outputProcessor] as never;
      }
    }
    const provider = new AcmeProvider();
    const pluginManager = {
      reload: vi.fn(async () => [{ id: 'acme.plugin', status: 'active', toolNames: [] }]),
      getPluginTools: vi.fn(() => ({})),
      setRuntime: vi.fn(),
      onReload: vi.fn(),
      getPluginSignalProviders: vi.fn(() => [{ pluginId: 'acme.plugin', versionStamp: 'v1', value: provider }]),
      getPluginProcessors: vi.fn(() => ({ input: [], output: [] })),
    };

    const built = await createMastraCode({ pluginManager: pluginManager as any });

    // A provider in the constructor's `signals` array is harvested into a
    // closure that can never be undone, so plugin providers must stay out.
    const agentConfig = agentConstructorMock.mock.calls[0]?.[0] as { signals?: Array<{ id?: string }> };
    expect(agentConfig?.signals?.map(signal => signal.id)).not.toContain('acme-signals');

    // Startup boots the controller, which is when the lane starts its providers
    // and their processors join both lanes.
    expect(provider.isConnected).toBe(true);
    expect((await resolveInputProcessors()).map(processor => processor.id)).toEqual([
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'acme-provider-input',
      'anthropic-cache',
    ]);
    expect(resolveOutputProcessors()).toEqual([
      expect.objectContaining({ id: 'cyber-refusal-handler' }),
      outputProcessor,
    ]);
    expect(built.controller).toBeDefined();
  });

  it('reports plugin signal provider errors through the plugin manager', async () => {
    const { SignalProvider } = await import('@mastra/core/signals');
    const { createMastraCode } = await import('../index.js');

    class BrokenProvider extends SignalProvider<string> {
      readonly id = 'acme-broken-signals';
      async start() {
        throw new Error('provider warm-up broke');
      }
    }
    const reportPluginError = vi.fn();
    const pluginManager = {
      reload: vi.fn(async () => [{ id: 'acme.plugin', status: 'active', toolNames: [] }]),
      getPluginTools: vi.fn(() => ({})),
      setRuntime: vi.fn(),
      onReload: vi.fn(),
      getPluginSignalProviders: vi.fn(() => [
        { pluginId: 'acme.plugin', versionStamp: 'v1', value: new BrokenProvider() },
      ]),
      getPluginProcessors: vi.fn(() => ({ input: [], output: [] })),
      reportPluginError,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await createMastraCode({ pluginManager: pluginManager as any });

    await vi.waitFor(() =>
      expect(reportPluginError).toHaveBeenCalledWith({
        pluginId: 'acme.plugin',
        message: 'Plugin "acme.plugin" signal provider "acme-broken-signals" failed to start: provider warm-up broke',
      }),
    );
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stops plugin signal providers and stops listening for reloads on teardown', async () => {
    const { SignalProvider } = await import('@mastra/core/signals');
    const { createMastraCode } = await import('../index.js');

    const inputProcessor = { id: 'acme-provider-input', processInputStep: ({ messages }: any) => messages };
    class AcmeProvider extends SignalProvider<string> {
      readonly id = 'acme-signals';
      getInputProcessors() {
        return [inputProcessor] as never;
      }
    }
    const provider = new AcmeProvider();
    const stop = vi.spyOn(provider, 'stop');
    const unsubscribeReload = vi.fn();
    const pluginManager = {
      reload: vi.fn(async () => [{ id: 'acme.plugin', status: 'active', toolNames: [] }]),
      getPluginTools: vi.fn(() => ({})),
      setRuntime: vi.fn(),
      onReload: vi.fn(() => unsubscribeReload),
      getPluginSignalProviders: vi.fn(() => [{ pluginId: 'acme.plugin', versionStamp: 'v1', value: provider }]),
      getPluginProcessors: vi.fn(() => ({ input: [], output: [] })),
    };

    const built = await createMastraCode({ pluginManager: pluginManager as any });
    expect(provider.isConnected).toBe(true);

    // A pluginManager can be shared across controllers, so it outlives this one:
    // without teardown its providers keep polling and its reload listener keeps
    // firing for a controller that is gone.
    built.stopPluginSignalProviders();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(unsubscribeReload).toHaveBeenCalledTimes(1);
    expect((await resolveInputProcessors()).map(processor => processor.id)).not.toContain('acme-provider-input');
  });

  it('swallows a failing plugin processor read instead of throwing out of the lane', async () => {
    const { createMastraCode } = await import('../index.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pluginManager = {
      reload: vi.fn(async () => [{ id: 'acme.plugin', status: 'active', toolNames: [] }]),
      getPluginTools: vi.fn(() => ({})),
      setRuntime: vi.fn(),
      onReload: vi.fn(),
      getPluginSignalProviders: vi.fn(() => []),
      getPluginProcessors: vi.fn(() => {
        throw new Error('plugin blew up');
      }),
    };

    await createMastraCode({ pluginManager: pluginManager as any });

    // The lanes also run outside the request path, where a throw is swallowed
    // into a debug log and the agent silently loses every processor.
    await expect(resolveInputProcessors()).resolves.toBeDefined();
    expect((await resolveInputProcessors()).map(processor => processor.id)).toEqual([
      'plan-rejection-abort',
      'agents-md-injector',
      'mastracode-account-start-notice',
      'anthropic-cache',
    ]);
    expect(resolveOutputProcessors().map(processor => processor.id)).toEqual(['cyber-refusal-handler']);
    // Warned once, not once per request: this is the hot path.
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('orders its own ProviderHistoryCompat ahead of the stream-retry and cyber-refusal handlers', async () => {
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(agentConstructorMock).toHaveBeenCalled();
    const configs = agentConstructorMock.mock.calls.map(
      call => call[0] as { errorProcessors?: Array<{ id?: string }>; inputProcessors?: unknown[] } | undefined,
    );
    // It is named rather than inherited from the shared default because the Agent
    // appends missing defaults after a caller's list, which would place it after
    // the blind retry. The named instance replaces the default in its slot, so
    // exactly one instance of each repair resolves.
    const config = configs.find(config =>
      config?.errorProcessors?.some(processor => processor.id === 'provider-history-compat'),
    );
    const ids = config?.errorProcessors?.map(processor => processor.id);
    expect(ids).toEqual([
      'provider-history-compat',
      'cyber-refusal-handler',
      'stream-error-retry-processor',
      'mastracode-account-rotation',
    ]);
  });

  it('does not configure the polling GitHub provider when the embedding disables it', async () => {
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      signals: { unixSocketPubSub: false, experimentalGithubSignals: true, githubPollIntervalMs: 300_000 },
    });
    const { createMastraCode } = await import('../index.js');

    await createMastraCode({ disableGithubSignals: true });

    const agentConfigs = agentConstructorMock.mock.calls.map(
      call => call[0] as { signals?: Array<{ id?: string }> } | undefined,
    );
    const hasGithub = agentConfigs.some(config => config?.signals?.some(signal => signal.id === 'github-signals'));
    expect(hasGithub).toBe(false);
  });

  it('binds deferred-notification model, state, and fallback persistence to the target thread', async () => {
    controllerGetCurrentThreadIdMock.mockReturnValue('active-thread');
    controllerModeMock = 'plan';
    controllerModelMock = 'openai/gpt-5.6-sol';
    controllerStateMock = {
      modelRoute: { entries: [{ id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol' }] },
      yolo: false,
      sandboxAllowedPaths: ['/active-only'],
      permissionRules: { categories: { edit: 'allow' }, tools: {} },
    };
    controllerThreadMetadataMock = {
      currentModelId: 'openai/gpt-5.6-sol',
      modeModelId_build: 'anthropic/claude-fable-5-1',
      permissionRules: { categories: { edit: 'ask' }, tools: { view: 'allow' } },
      modelRoute: {
        entries: [
          { id: 'anthropic', label: 'Anthropic', modelId: 'anthropic/claude-fable-5-1' },
          { id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol' },
        ],
      },
      subagentModelId_explore: 'openai/gpt-5.6-mini',
      yolo: true,
    };
    const { createMastraCode } = await import('../index.js');
    await createMastraCode();
    const codeAgentConfig = agentConstructorMock.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(config => config.notifications);
    const decide = codeAgentConfig?.notifications?.deliveryPolicy?.decide;
    expect(decide).toBeTypeOf('function');

    const decision = await decide({
      record: {
        priority: 'medium',
        source: 'github',
        resourceId: 'project-resource',
        threadId: 'notification-thread',
      },
      threadState: 'idle',
      now: new Date('2026-09-15T00:00:00.000Z'),
    });
    const controllerContext = decision.streamOptions.requestContext.get('controller');

    expect(controllerContext.session.modeId).toBe('build');
    expect(controllerContext.session.modelId).toBe('anthropic/claude-fable-5-1');
    expect(controllerSetThreadSettingOnMock).toHaveBeenCalledWith({
      threadId: 'notification-thread',
      key: 'currentModelId',
      value: 'anthropic/claude-fable-5-1',
    });
    expect(controllerSetThreadSettingOnMock).toHaveBeenCalledWith({
      threadId: 'notification-thread',
      key: 'modelPersistenceVersion',
      value: 2,
    });
    expect(controllerSetThreadSettingOnMock).toHaveBeenCalledWith({
      threadId: 'notification-thread',
      key: 'modeModelId_build',
      value: undefined,
    });
    expect(controllerContext.getState()).toMatchObject({
      modelRoute: {
        entries: [
          { id: 'anthropic', label: 'Anthropic', modelId: 'anthropic/claude-fable-5-1' },
          { id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol' },
        ],
      },
      yolo: false,
      sandboxAllowedPaths: [],
      // The woken thread's own rules, not the open thread's.
      permissionRules: { categories: { edit: 'ask' }, tools: { view: 'allow' } },
    });
    // And its own saved "Always allow" grants.
    expect(createdSessionMock.__restoreCategoryGrants).toHaveBeenCalledWith(
      'notification-thread',
      controllerThreadMetadataMock,
    );
    expect(controllerContext.getSubagentModelId({ agentType: 'explore' })).toBe('openai/gpt-5.6-mini');
    // Only calls the woken thread's policy does not allow pause for approval.
    const requireToolApproval = decision.streamOptions.requireToolApproval;
    expect(requireToolApproval).toBeTypeOf('function');
    controllerResolveToolApprovalMock.mockImplementation(toolName => (toolName === 'view' ? 'allow' : 'ask'));
    expect(requireToolApproval({ toolName: 'view' })).toBe(false);
    expect(requireToolApproval({ toolName: 'write_file' })).toBe(true);
    expect(controllerResolveToolApprovalMock).toHaveBeenCalledWith('view', decision.streamOptions.requestContext);
    expect(decision.streamOptions.toolCallConcurrency).toEqual({ strategy: 'called' });
    controllerSetStateMock.mockClear();

    const pendingFallback = {
      fromEntryId: 'anthropic',
      toEntryId: 'openai',
      toModelId: 'openai/gpt-5.6-sol',
      reason: 'pool-exhausted',
      at: '2026-10-05T00:00:00.000Z',
    };
    await controllerContext.setThreadSetting({ key: 'mastracodePendingModelFallback', value: pendingFallback });
    await controllerContext.setState({ mastracodePendingModelFallback: pendingFallback });
    controllerContext.emitEvent({ type: 'info', message: 'Switched model route' });

    expect(controllerSetThreadSettingOnMock).toHaveBeenCalledWith({
      threadId: 'notification-thread',
      key: 'mastracodePendingModelFallback',
      value: pendingFallback,
    });
    expect(controllerContext.getState()).toMatchObject({ mastracodePendingModelFallback: pendingFallback });
    expect(controllerSetStateMock).not.toHaveBeenCalled();
    expect(controllerEmitMock).not.toHaveBeenCalled();
  });

  it('lets the host prepare the request context of a wake', async () => {
    const prepareWakeRequestContext = vi.fn(({ requestContext, resourceId }) => {
      requestContext.set('user', { workosId: `owner-of-${resourceId}`, organizationId: 'org-1' });
    });
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ prepareWakeRequestContext });
    const decide = agentConstructorMock.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(config => config.notifications)?.notifications?.deliveryPolicy?.decide;

    const decision = await decide({
      record: { priority: 'medium', source: 'github', resourceId: 'project-resource', threadId: 'notification-thread' },
      threadState: 'idle',
      now: new Date('2026-09-15T00:00:00.000Z'),
    });

    expect(prepareWakeRequestContext).toHaveBeenCalledTimes(1);
    const [args] = prepareWakeRequestContext.mock.calls[0]!;
    expect(Object.keys(args).sort()).toEqual(['requestContext', 'resourceId', 'threadId']);
    expect(args).toMatchObject({ resourceId: 'project-resource', threadId: 'notification-thread' });
    expect(args.requestContext).toBe(decision.streamOptions.requestContext);
    expect(decision.streamOptions.requestContext.get('user')).toEqual({
      workosId: 'owner-of-project-resource',
      organizationId: 'org-1',
    });
    expect(decision.streamOptions.requestContext.get('controller')).toBeDefined();
  });

  it('does not prepare a wake request context when no session owns the resource', async () => {
    const prepareWakeRequestContext = vi.fn();
    const { createMastraCode } = await import('../index.js');
    await createMastraCode({ prepareWakeRequestContext });
    controllerGetSessionMock.mockResolvedValue(undefined);
    const decide = agentConstructorMock.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(config => config.notifications)?.notifications?.deliveryPolicy?.decide;

    await decide({
      record: { priority: 'medium', source: 'github', resourceId: 'other-resource', threadId: 'notification-thread' },
      threadState: 'idle',
      now: new Date('2026-09-15T00:00:00.000Z'),
    });

    expect(prepareWakeRequestContext).not.toHaveBeenCalled();
  });

  async function decideDelivery(
    options: Record<string, unknown>,
    { ownedHere, metadata }: { ownedHere: boolean; metadata?: Record<string, unknown> },
  ) {
    const { createMastraCode } = await import('../index.js');
    const mastraCode = await createMastraCode(options);
    if (!ownedHere) controllerGetSessionMock.mockResolvedValue(undefined);
    const decide = agentConstructorMock.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(config => config.notifications)?.notifications?.deliveryPolicy?.decide;
    const decision = await decide({
      record: {
        priority: 'high',
        source: 'sentinel',
        resourceId: 'project-resource',
        threadId: 'some-thread',
        metadata,
      },
      threadState: 'idle',
      now: new Date('2026-10-01T00:00:00.000Z'),
    });
    await mastraCode.stopNotificationDispatch();
    await (mastraCode as { signalsPubSub?: { close?: () => Promise<void> } }).signalsPubSub?.close?.();
    return decision;
  }

  it("leaves another project's notifications for that project's process, with the socket pubsub on or off", async () => {
    for (const unixSocketPubSub of [true, false]) {
      const decision = await decideDelivery({ unixSocketPubSub }, { ownedHere: false });
      // Due now rather than delivered, so the first send does not wake it here either.
      expect(decision).toEqual({
        action: 'defer',
        deliverAt: new Date('2026-10-01T00:00:00.000Z'),
        reason: 'idle-high',
        hold: true,
      });
      expect(decision.streamOptions).toBeUndefined();
    }
  });

  it("leaves this resource's notifications to this process's own dispatch, not the shared schedule", async () => {
    const decision = await decideDelivery({ unixSocketPubSub: true }, { ownedHere: true });

    expect(decision).toMatchObject({ action: 'deliver', hold: true });
    expect(decision.streamOptions).toBeDefined();
  });

  it("delivers this resource's notifications from the shared schedule when the embedder configured its own PubSub", async () => {
    const decision = await decideDelivery({ pubsub: {} as any, crossProcessPubSub: true }, { ownedHere: true });

    expect(decision).not.toHaveProperty('hold');
    expect(decision.streamOptions).toBeDefined();
  });

  it('leaves a resource no session here serves for its own process when the embedder configured its own PubSub', async () => {
    const decision = await decideDelivery({ pubsub: {} as any, crossProcessPubSub: true }, { ownedHere: false });

    expect(decision).toMatchObject({ action: 'defer', hold: true });
    expect(decision.streamOptions).toBeUndefined();
  });

  it("still sends a delivery routed to the thread's claimed owner when no session here serves it", async () => {
    // Where Core keeps a sender's `requireClaimedOwner` on the record.
    const metadata = { __mastraNotificationRouting: { requireClaimedOwner: true } };
    const decision = await decideDelivery({ unixSocketPubSub: true }, { ownedHere: false, metadata });

    expect(decision).toMatchObject({ action: 'deliver', hold: true });
    expect(decision.streamOptions).toBeUndefined();
  });

  it("defers a notification until the sender's not-before time without resuming its owner", async () => {
    // A rate-limited Factory message to a session that is not live: resuming it now would start it for nothing.
    const resumeWakeSession = vi.fn();
    const metadata = { mastracodeNotBefore: '2026-10-01T00:05:00.000Z' };
    const decision = await decideDelivery(
      { unixSocketPubSub: true, resumeWakeSession },
      { ownedHere: false, metadata },
    );

    expect(decision).toEqual({
      action: 'defer',
      deliverAt: new Date('2026-10-01T00:05:00.000Z'),
      reason: 'not-before',
    });
    expect(resumeWakeSession).not.toHaveBeenCalled();
  });

  it('decides as usual once the not-before time has passed', async () => {
    const metadata = { mastracodeNotBefore: '2026-09-30T23:55:00.000Z' };
    const decision = await decideDelivery({ unixSocketPubSub: true }, { ownedHere: true, metadata });

    expect(decision).toMatchObject({ action: 'deliver', hold: true });
    expect(decision.streamOptions).toBeDefined();
  });

  it("holds another project's thread on a shared resource, and runs it as that project's session once one is live here", async () => {
    const prepareWakeRequestContext = vi.fn();
    const { createMastraCode } = await import('../index.js');
    const mastraCode = await createMastraCode({ prepareWakeRequestContext, unixSocketPubSub: false });
    const main = createdSessionMock;
    main.getThreadScope = () => ({ projectPath: '/repo/main' });
    controllerThreadMetadataMock = { projectPath: '/repo/feature' };
    const decide = agentConstructorMock.mock.calls
      .map(call => call[0] as Record<string, any>)
      .find(config => config.notifications)?.notifications?.deliveryPolicy?.decide;
    const input = {
      record: { priority: 'high', source: 'sentinel', resourceId: 'project-resource', threadId: 'feature-thread' },
      threadState: 'idle',
      now: new Date('2026-10-01T00:00:00.000Z'),
    };

    const foreign = await decide(input);
    expect(foreign).toMatchObject({ action: 'defer', hold: true });
    expect(foreign.streamOptions).toBeUndefined();
    expect(prepareWakeRequestContext).not.toHaveBeenCalled();

    // A second live session in this process, for the feature project on the same resource.
    const feature = {
      ...main,
      identity: { ...main.identity, getId: () => 'session-2' },
      getThreadScope: () => ({ projectPath: '/repo/feature' }),
    };
    const trackLiveSession = controllerOnSessionCreatedMock.mock.calls.find(call => call[1] === undefined)?.[0];
    trackLiveSession(feature);

    const owned = await decide(input);
    expect(owned.streamOptions.requestContext.get('controller').session.id).toBe('session-2');
    expect(prepareWakeRequestContext).toHaveBeenCalledTimes(1);
    await mastraCode.stopNotificationDispatch();
  });

  it('configures GitHubSignals as a signal provider for local PR subscriptions', async () => {
    loadSettingsMock.mockReturnValue({
      ...createMockSettings(),
      signals: { unixSocketPubSub: false, experimentalGithubSignals: true, githubPollIntervalMs: 60_000 },
    });
    controllerGetCurrentThreadIdMock.mockReturnValue('thread-1');
    controllerListThreadsMock.mockResolvedValue([{ id: 'thread-1', resourceId: 'thread-resource', metadata: {} }]);
    const { GithubSignals } = await import('@mastra/github-signals');
    const startPollingForThread = vi.spyOn(GithubSignals.prototype, 'startPollingForThread').mockResolvedValue(true);
    const { createMastraCode } = await import('../index.js');

    await createMastraCode();

    expect(agentConstructorMock).toHaveBeenCalled();
    const agentConfig = agentConstructorMock.mock.calls
      .map(call => call[0] as { signals?: Array<{ id?: string }> } | undefined)
      .find(config => config?.signals?.some(signal => signal.id === 'github-signals'));
    expect(agentConfig?.signals?.map(signal => signal.id)).toContain('github-signals');
    expect(agentConfig?.signals?.find(signal => signal.id === 'github-signals')).toMatchObject({
      options: expect.objectContaining({ pollIntervalMs: 60_000 }),
    });
    expect(startPollingForThread).toHaveBeenCalledWith(
      { threadId: 'thread-1', resourceId: 'thread-resource' },
      { pollImmediately: true },
    );
  });
});
