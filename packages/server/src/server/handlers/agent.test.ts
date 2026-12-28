import { openai } from '@ai-sdk/openai';
import { openai as openaiV5 } from '@ai-sdk/openai-v5';
import type { AgentConfig } from '@mastra/core/agent';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { MastraModelGateway } from '@mastra/core/llm';
import type { GatewayLanguageModel, ModelRouterLanguageModel, ProviderConfig } from '@mastra/core/llm';
import { Mastra } from '@mastra/core/mastra';
import { UnicodeNormalizer, TokenLimiterProcessor } from '@mastra/core/processors';
import type { MastraStorage } from '@mastra/core/storage';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { z } from 'zod/v4';
import { MASTRA_IS_STUDIO_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { checkRouteFGA } from '../server-adapter';
import {
  LIST_AGENTS_ROUTE,
  GET_AGENT_BY_ID_ROUTE,
  GENERATE_AGENT_ROUTE,
  getSerializedAgentTools,
  UPDATE_AGENT_MODEL_ROUTE,
  REORDER_AGENT_MODEL_LIST_ROUTE,
  UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE,
  STREAM_GENERATE_LEGACY_ROUTE,
  STREAM_GENERATE_ROUTE,
  ENHANCE_INSTRUCTIONS_ROUTE,
  STREAM_UNTIL_IDLE_GENERATE_ROUTE,
} from './agents';
import { createTestServerContext } from './test-utils';
class MockAgent extends Agent {
  constructor(config: AgentConfig) {
    super(config);

    this.generate = vi.fn();
    this.stream = vi.fn();
    this.streamUntilIdle = vi.fn();
    this.__updateInstructions = vi.fn();
  }

  generate(args: any) {
    return this.generate(args);
  }

  stream(args: any) {
    return this.stream(args);
  }

  streamUntilIdle(args: any) {
    return this.streamUntilIdle(args);
  }

  __updateInstructions(args: any) {
    return this.__updateInstructions(args);
  }
}

const makeMockAgent = (config?: Partial<AgentConfig>) =>
  new MockAgent({
    name: 'test-agent',
    description: 'A test agent for unit testing',
    instructions: 'test instructions',
    model: openai('gpt-4o'),
    ...(config || {}),
  });

const makeMastraMock = ({ agents }: { agents: Record<string, ReturnType<typeof makeMockAgent>> }) =>
  new Mastra({
    logger: false,
    agents,
    storage: {
      init: vi.fn(),
      __setLogger: vi.fn(),
      getEvalsByAgentName: vi.fn(),
      getStorage: () => {
        return {
          getEvalsByAgentName: vi.fn(),
        };
      },
    } as unknown as MastraStorage,
  });

describe('Agent Handlers', () => {
  let mockMastra: Mastra;
  let mockAgent: Agent;
  let mockMultiModelAgent: Agent;
  const requestContext = new RequestContext();

  beforeEach(() => {
    mockAgent = makeMockAgent();

    mockMultiModelAgent = makeMockAgent({
      name: 'test-multi-model-agent',
      description: 'A test agent with multiple model configurations',
      model: [{ model: openaiV5('gpt-4o-mini') }, { model: openaiV5('gpt-4o') }, { model: openaiV5('gpt-4.1') }],
    });

    mockMastra = makeMastraMock({
      agents: {
        'test-agent': mockAgent,
        'test-multi-model-agent': mockMultiModelAgent,
      },
    });
  });

  describe('listAgentsHandler', () => {
    it('should return serialized agents', async () => {
      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        requestContext,
      });

      expect(result).toMatchObject({
        'test-agent': {
          id: 'test-agent',
          name: 'test-agent',
          description: 'A test agent for unit testing',
          instructions: 'test instructions',
          tools: {},
          agents: {},
          workflows: {},
          skills: [],
          workspaceTools: [],
          browserTools: [],
          workspaceId: undefined,
          inputProcessors: [],
          outputProcessors: [],
          provider: 'openai.chat',
          requestContextSchema: undefined,
          hasDraft: false,
          modelId: 'gpt-4o',
          modelVersion: 'v1',
          supportsMemory: true,
          defaultOptions: {},
          defaultGenerateOptionsLegacy: {},
          defaultStreamOptionsLegacy: {},
          modelList: undefined,
          source: 'code',
        },
        'test-multi-model-agent': {
          id: 'test-multi-model-agent',
          name: 'test-multi-model-agent',
          description: 'A test agent with multiple model configurations',
          instructions: 'test instructions',
          tools: {},
          agents: {},
          workflows: {},
          hasDraft: false,
          requestContextSchema: undefined,
          skills: [],
          workspaceTools: [],
          browserTools: [],
          inputProcessors: [],
          outputProcessors: [],
          provider: 'openai.responses',
          modelId: 'gpt-4o-mini',
          modelVersion: 'v2',
          supportsMemory: true,
          defaultOptions: {},
          defaultGenerateOptionsLegacy: {},
          defaultStreamOptionsLegacy: {},
          workspaceId: undefined,
          modelList: [
            {
              id: expect.any(String),
              enabled: true,
              maxRetries: 0,
              headers: undefined,
              model: { modelId: 'gpt-4o-mini', provider: 'openai.responses', modelVersion: 'v2' },
            },
            {
              id: expect.any(String),
              enabled: true,
              maxRetries: 0,
              headers: undefined,
              model: { modelId: 'gpt-4o', provider: 'openai.responses', modelVersion: 'v2' },
            },
            {
              id: expect.any(String),
              enabled: true,
              maxRetries: 0,
              headers: undefined,
              model: { modelId: 'gpt-4.1', provider: 'openai.responses', modelVersion: 'v2' },
            },
          ],
          source: 'code',
        },
      });
    });

    it('should return agents with serialized processors', async () => {
      const unicodeNormalizer = new UnicodeNormalizer();
      const tokenLimiter = new TokenLimiterProcessor({ limit: 1000 });

      const agentWithCoreProcessors = makeMockAgent({
        name: 'agent-with-core-processors',
        description: 'A test agent with input and output processors',
        inputProcessors: [unicodeNormalizer],
        outputProcessors: [tokenLimiter],
      });

      const mastraWithCoreProcessors = makeMastraMock({
        agents: {
          'agent-with-core-processors': agentWithCoreProcessors,
        },
      });

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithCoreProcessors }),
        requestContext,
      });

      expect(result['agent-with-core-processors']).toMatchObject({
        name: 'agent-with-core-processors',
        description: 'A test agent with input and output processors',
        inputProcessors: [
          {
            id: 'agent-with-core-processors-input-processor',
            name: 'agent-with-core-processors-input-processor',
          },
        ],
        outputProcessors: [
          {
            id: 'agent-with-core-processors-output-processor',
            name: 'agent-with-core-processors-output-processor',
          },
        ],
      });
    });

    it('should return serialized agents with partial data when partial=true query param is provided', async () => {
      const firstStep = createStep({
        id: 'first',
        description: 'First step',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({ name: z.string() }),
        execute: async ({ inputData }) => ({
          name: inputData.name,
        }),
      });

      const workflow = createWorkflow({
        id: 'hello-world',
        description: 'A simple hello world workflow',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({
          greeting: z.string(),
        }),
      });

      workflow.then(firstStep);

      const agentWithSchemas = makeMockAgent({
        name: 'agent-with-schemas',
        workflows: { hello: workflow },
        tools: {
          testTool: {
            id: 'test-tool',
            description: 'A test tool',
            inputSchema: z.object({ input: z.string() }),
            outputSchema: z.object({ output: z.string() }),
          },
        },
      });

      const mastraWithSchemas = makeMastraMock({
        agents: { 'agent-with-schemas': agentWithSchemas },
      });

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithSchemas }),
        requestContext,
        partial: 'true',
      });

      // When partial=true, inputSchema, outputSchema, resumeSchema, suspendSchema should be pruned
      const agent = result['agent-with-schemas'];
      expect(agent).toBeDefined();
      expect(agent.name).toBe('agent-with-schemas');
      expect(agent.description).toBe('A test agent for unit testing');

      // Verify tools have no schemas when partial=true
      expect(agent.tools.testTool).toBeDefined();
      expect(agent.tools.testTool.id).toBe('test-tool');
      expect(agent.tools.testTool.description).toBe('A test tool');
      expect(agent.tools.testTool.inputSchema).toBeUndefined();
      expect(agent.tools.testTool.outputSchema).toBeUndefined();

      // Verify workflows return stepCount instead of full steps when partial=true
      expect(agent.workflows.hello).toBeDefined();
      expect(agent.workflows.hello.name).toBe('hello-world');
      expect(agent.workflows.hello.steps).toBeUndefined();
    });

    it('should return serialized agents with full schemas when partial param is not provided', async () => {
      const firstStep = createStep({
        id: 'first',
        description: 'First step',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({ name: z.string() }),
        execute: async ({ inputData }) => ({
          name: inputData.name,
        }),
      });

      const workflow = createWorkflow({
        id: 'hello-world',
        description: 'A simple hello world workflow',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({
          greeting: z.string(),
        }),
      });

      workflow.then(firstStep);

      const agentWithSchemas = makeMockAgent({
        name: 'agent-with-schemas',
        workflows: { hello: workflow },
        tools: {
          testTool: {
            id: 'test-tool',
            description: 'A test tool',
            inputSchema: z.object({ input: z.string() }),
            outputSchema: z.object({ output: z.string() }),
          },
        },
      });

      const mastraWithSchemas = makeMastraMock({
        agents: { 'agent-with-schemas': agentWithSchemas },
      });

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithSchemas }),
        requestContext,
        // No partial parameter provided
      });

      // When partial is not provided, schemas should be included
      const agent = result['agent-with-schemas'];
      expect(agent).toBeDefined();

      // Verify tools have schemas when partial is not provided
      expect(agent.tools.testTool.inputSchema).toBeDefined();
      expect(agent.tools.testTool.outputSchema).toBeDefined();
      expect(typeof agent.tools.testTool.inputSchema).toBe('string');
      expect(typeof agent.tools.testTool.outputSchema).toBe('string');
    });

    it('should serialize plain JSON Schema tool schemas', async () => {
      const inputSchema = {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
      };

      const outputSchema = {
        type: 'object',
        properties: {
          result: { type: 'string' },
        },
      };

      const requestContextSchema = {
        type: 'object',
        properties: {
          userId: { type: 'string' },
        },
      };

      const tools = await getSerializedAgentTools({
        composioTool: {
          id: 'composio-tool',
          inputSchema,
          outputSchema,
          requestContextSchema,
        },
      });

      expect(tools.composioTool.inputSchema).toBeDefined();
      expect(tools.composioTool.outputSchema).toBeDefined();
      expect(tools.composioTool.requestContextSchema).toBeDefined();
      expect(tools.composioTool.inputSchema).toContain('"query"');
      expect(tools.composioTool.outputSchema).toContain('"result"');
      expect(tools.composioTool.requestContextSchema).toContain('"userId"');
      expect(tools.composioTool.inputSchema).toContain('https://json-schema.org/draft/2020-12/schema');
      expect(tools.composioTool.outputSchema).toContain('https://json-schema.org/draft/2020-12/schema');
      expect(tools.composioTool.requestContextSchema).toContain('https://json-schema.org/draft/2020-12/schema');
    });

    it('should not expose a model list for agents with dynamic single-model selection', async () => {
      const dynamicSingleModelAgent = makeMockAgent({
        name: 'dynamic-single-model-agent',
        description: 'A test agent with dynamic single-model selection',
        model: ({ requestContext }) => {
          return requestContext.get('foo') ? openaiV5('gpt-4o-mini') : openaiV5('gpt-4.1');
        },
      });

      const mastraWithDynamicSingleModel = makeMastraMock({
        agents: { 'dynamic-single-model-agent': dynamicSingleModelAgent },
      });

      const dynamicRequestContext = new RequestContext();
      dynamicRequestContext.set('foo', true);

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithDynamicSingleModel }),
        requestContext: dynamicRequestContext,
      });

      expect(result['dynamic-single-model-agent']).toMatchObject({
        name: 'dynamic-single-model-agent',
        description: 'A test agent with dynamic single-model selection',
        provider: 'openai.responses',
        modelId: 'gpt-4o-mini',
        modelVersion: 'v2',
        modelList: undefined,
      });
    });

    it("should still list other agents when one agent's dynamic instructions throws", async () => {
      const healthyAgent = makeMockAgent({
        name: 'agent-b',
        description: 'Healthy agent',
        instructions: 'healthy instructions',
      });

      // Simulate the MRE: a dynamic instructions callback that throws when the
      // active request context doesn't satisfy the agent's expected shape.
      const throwingAgent = makeMockAgent({
        name: 'agent-a',
        description: 'Throwing agent',
        instructions: () => {
          throw new Error("Cannot destructure property 'name' of 'requestContext.get(...)' as it is undefined.");
        },
      });

      const mastraWithThrowingAgent = makeMastraMock({
        agents: {
          'agent-a': throwingAgent,
          'agent-b': healthyAgent,
        },
      });

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithThrowingAgent }),
        requestContext,
      });

      // The handler must resolve and include both agents — the throwing agent
      // should be returned with `instructions: undefined`.
      expect(result['agent-a']).toBeDefined();
      expect(result['agent-a'].name).toBe('agent-a');
      expect(result['agent-a'].instructions).toBeUndefined();

      expect(result['agent-b']).toBeDefined();
      expect(result['agent-b'].name).toBe('agent-b');
      expect(result['agent-b'].instructions).toBe('healthy instructions');
    });

    it('should still list other agents when an agent throws from a non-instructions dynamic getter', async () => {
      const healthyAgent = makeMockAgent({
        name: 'agent-b',
        description: 'Healthy agent',
        instructions: 'healthy instructions',
      });

      const throwingAgent = makeMockAgent({
        name: 'agent-a',
        description: 'Throwing agent',
        instructions: 'agent-a instructions',
      });
      vi.spyOn(throwingAgent, 'getLLM').mockImplementation(async () => {
        throw new Error('boom from getLLM');
      });

      const mastraWithThrowingAgent = makeMastraMock({
        agents: {
          'agent-a': throwingAgent,
          'agent-b': healthyAgent,
        },
      });

      const result = await LIST_AGENTS_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithThrowingAgent }),
        requestContext,
      });

      // The throwing agent is still listed with safe defaults; the healthy
      // agent is unaffected.
      expect(result['agent-a']).toBeDefined();
      expect(result['agent-a'].name).toBe('agent-a');
      expect(result['agent-a'].instructions).toBe('agent-a instructions');
      expect(result['agent-a'].provider).toBeUndefined();
      expect(result['agent-a'].modelId).toBeUndefined();

      expect(result['agent-b']).toBeDefined();
      expect(result['agent-b'].provider).toBe('openai.chat');
      expect(result['agent-b'].modelId).toBe('gpt-4o');
    });
  });

  describe('getAgentByIdHandler', () => {
    it('should declare FGA for agent reads', async () => {
      const fgaRequestContext = new RequestContext();
      fgaRequestContext.set('user', { id: 'user-1' });
      const check = vi.fn().mockResolvedValue(true);
      vi.spyOn(mockMastra, 'getServer').mockReturnValue({ fga: { check } } as any);

      const result = await checkRouteFGA(mockMastra, GET_AGENT_BY_ID_ROUTE as any, fgaRequestContext as any, {
        agentId: 'test-agent',
      });

      expect(result).toBeNull();
      expect(check).toHaveBeenCalledWith(
        { id: 'user-1' },
        {
          resource: { type: 'agent', id: 'test-agent' },
          permission: 'agents:read',
          context: { resourceId: 'test-agent', requestContext: fgaRequestContext },
        },
      );
    });

    it('should return serialized agent', async () => {
      const firstStep = createStep({
        id: 'first',
        description: 'First step',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({ name: z.string() }),
        execute: async ({ inputData }) => ({
          name: inputData.name,
        }),
      });

      const secondStep = createStep({
        id: 'second',
        description: 'Second step',
        inputSchema: z.object({ name: z.string() }),
        outputSchema: z.object({ greeting: z.string() }),
        execute: async () => ({ greeting: 'Hello, world!' }),
      });

      const workflow = createWorkflow({
        id: 'hello-world',
        description: 'A simple hello world workflow with two steps',
        inputSchema: z.object({
          name: z.string(),
        }),
        outputSchema: z.object({
          greeting: z.string(),
        }),
      });

      workflow.then(firstStep).then(secondStep);
      mockAgent = makeMockAgent({ workflows: { hello: workflow } });
      mockMastra = makeMastraMock({ agents: { 'test-agent': mockAgent } });
      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
      });

      expect(result).toMatchObject({
        name: 'test-agent',
        description: 'A test agent for unit testing',
        instructions: 'test instructions',
        tools: {},
        agents: {},
        workflows: {
          hello: {
            name: 'hello-world',
            steps: {
              first: {
                id: 'first',
                description: 'First step',
              },
              second: {
                id: 'second',
                description: 'Second step',
              },
            },
          },
        },
        skills: [],
        workspaceTools: [],
        browserTools: [],
        workspaceId: undefined,
        inputProcessors: [],
        outputProcessors: [],
        provider: 'openai.chat',
        modelId: 'gpt-4o',
        modelVersion: 'v1',
        supportsMemory: true,
        defaultOptions: {},
        defaultGenerateOptionsLegacy: {},
        defaultStreamOptionsLegacy: {},
        modelList: undefined,
        requestContextSchema: undefined,
        source: 'code',
      });
    });

    it('should return serialized agent with model list', async () => {
      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-multi-model-agent',
        requestContext,
      });
      if (!result) {
        expect.fail('Result should be defined');
      }
      expect(result.modelList).toMatchObject([
        {
          id: expect.any(String),
          enabled: true,
          maxRetries: 0,
          model: { modelId: 'gpt-4o-mini', provider: 'openai.responses', modelVersion: 'v2' },
        },
        {
          id: expect.any(String),
          enabled: true,
          maxRetries: 0,
          model: { modelId: 'gpt-4o', provider: 'openai.responses', modelVersion: 'v2' },
        },
        {
          id: expect.any(String),
          enabled: true,
          maxRetries: 0,
          model: { modelId: 'gpt-4.1', provider: 'openai.responses', modelVersion: 'v2' },
        },
      ]);
    });

    it('should use Studio placeholder context when serializing an agent from Studio', async () => {
      const studioAgent = makeMockAgent({
        name: 'studio-agent',
        instructions: ({ requestContext }) => `Hello ${String(requestContext.get('displayName'))}`,
      });

      const mastraWithStudioAgent = makeMastraMock({
        agents: { 'studio-agent': studioAgent },
      });
      const studioRequestContext = new RequestContext();
      studioRequestContext.set(MASTRA_IS_STUDIO_KEY, true);

      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithStudioAgent }),
        agentId: 'studio-agent',
        requestContext: studioRequestContext,
      });

      expect(result.instructions).toBe('Hello <displayName>');
    });

    it.each([false, 'true', 1])(
      'should not use Studio placeholder context for non-true isStudio value %s',
      async isStudio => {
        const agent = makeMockAgent({
          name: 'non-studio-agent',
          instructions: ({ requestContext }) => `Hello ${String(requestContext.get('displayName'))}`,
        });

        const mastraWithAgent = makeMastraMock({
          agents: { 'non-studio-agent': agent },
        });
        const nonStudioRequestContext = new RequestContext();
        nonStudioRequestContext.set(MASTRA_IS_STUDIO_KEY, isStudio);

        const result = await GET_AGENT_BY_ID_ROUTE.handler({
          ...createTestServerContext({ mastra: mastraWithAgent }),
          agentId: 'non-studio-agent',
          requestContext: nonStudioRequestContext,
        });

        expect(result.instructions).toBe('Hello undefined');
      },
    );

    it('should not use Studio placeholder context for user-supplied isStudio request context', async () => {
      const agent = makeMockAgent({
        name: 'user-is-studio-agent',
        instructions: ({ requestContext }) => `Hello ${String(requestContext.get('displayName'))}`,
      });

      const mastraWithAgent = makeMastraMock({
        agents: { 'user-is-studio-agent': agent },
      });
      const requestContextWithUserKey = new RequestContext();
      requestContextWithUserKey.set('isStudio', true);

      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithAgent }),
        agentId: 'user-is-studio-agent',
        requestContext: requestContextWithUserKey,
      });

      expect(result.instructions).toBe('Hello undefined');
    });

    it('should return serialized agent without a model list for dynamic single-model selection', async () => {
      const dynamicSingleModelAgent = makeMockAgent({
        name: 'dynamic-single-model-agent',
        description: 'A test agent with dynamic single-model selection',
        model: ({ requestContext }) => {
          return requestContext.get('foo') ? openaiV5('gpt-4o-mini') : openaiV5('gpt-4.1');
        },
      });

      const mastraWithDynamicSingleModel = makeMastraMock({
        agents: { 'dynamic-single-model-agent': dynamicSingleModelAgent },
      });

      const dynamicRequestContext = new RequestContext();
      dynamicRequestContext.set('foo', true);

      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithDynamicSingleModel }),
        agentId: 'dynamic-single-model-agent',
        requestContext: dynamicRequestContext,
      });

      expect(result).toMatchObject({
        name: 'dynamic-single-model-agent',
        description: 'A test agent with dynamic single-model selection',
        provider: 'openai.responses',
        modelId: 'gpt-4o-mini',
        modelVersion: 'v2',
        modelList: undefined,
      });
    });

    it('should keep the gateway as the provider for dynamic gateway models', async () => {
      vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'test-key');
      onTestFinished(() => vi.unstubAllEnvs());
      const gatewayAgent = makeMockAgent({
        name: 'gateway-agent',
        model: () => 'mastra/openai/gpt-5-mini',
      });
      const mastraWithGatewayAgent = makeMastraMock({ agents: { 'gateway-agent': gatewayAgent } });
      const context = { ...createTestServerContext({ mastra: mastraWithGatewayAgent }), requestContext };

      const agentById = await GET_AGENT_BY_ID_ROUTE.handler({ ...context, agentId: 'gateway-agent' });
      const agents = await LIST_AGENTS_ROUTE.handler(context);

      for (const result of [agentById, agents['gateway-agent']]) {
        expect(result).toMatchObject({ provider: 'mastra', modelId: 'openai/gpt-5-mini' });
      }
    });

    it('should throw 404 when agent not found', async () => {
      await expect(
        GET_AGENT_BY_ID_ROUTE.handler({ ...createTestServerContext({ mastra: mockMastra }), agentId: 'non-existing' }),
      ).rejects.toThrow(
        new HTTPException(404, {
          message: 'Agent with id non-existing not found',
        }),
      );
    });

    it('should return serialized agent with browser tools when browser is configured', async () => {
      const mockBrowser = {
        providerType: 'sdk' as const,
        getTools: () => ({
          navigate: { name: 'navigate' },
          click: { name: 'click' },
          screenshot: { name: 'screenshot' },
        }),
      };

      const agentWithBrowser = makeMockAgent({
        name: 'browser-agent',
        browser: mockBrowser as any,
      });

      const mastraWithBrowser = makeMastraMock({
        agents: { 'browser-agent': agentWithBrowser },
      });

      const result = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra: mastraWithBrowser }),
        agentId: 'browser-agent',
        requestContext,
      });

      expect(result?.browserTools).toEqual(['navigate', 'click', 'screenshot']);
    });
  });

  describe('generateHandler', () => {
    it('should generate response from agent', async () => {
      const mockResult = { response: 'test' };
      (mockAgent.generate as any).mockResolvedValue(mockResult);

      const result = await GENERATE_AGENT_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
        messages: ['test message'],
        resourceId: 'test-resource',
        threadId: 'test-thread',
        experimental_output: undefined,
      });

      expect(result).toEqual(mockResult);
    });

    it('should throw 404 when agent not found', async () => {
      await expect(
        GENERATE_AGENT_ROUTE.handler({
          ...createTestServerContext({ mastra: mockMastra }),
          agentId: 'non-existing',
          messages: ['test message'],
          resourceId: 'test-resource',
          threadId: 'test-thread',
          experimental_output: undefined,
        }),
      ).rejects.toThrow(new HTTPException(404, { message: 'Agent with id non-existing not found' }));
    });
  });

  describe('streamGenerateHandler', () => {
    it('should stream response from agent', async () => {
      const mockStreamResult = {
        toTextStreamResponse: vi.fn().mockReturnValue(new Response()),
        toDataStreamResponse: vi.fn().mockReturnValue(new Response()),
      };
      (mockAgent.stream as any).mockResolvedValue(mockStreamResult);

      const result = await STREAM_GENERATE_LEGACY_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
        messages: ['test message'],
        resourceId: 'test-resource',
        threadId: 'test-thread',
        experimental_output: undefined,
      });

      expect(result).toBeInstanceOf(Response);
    });

    it('should throw 404 when agent not found', async () => {
      await expect(
        STREAM_GENERATE_LEGACY_ROUTE.handler({
          ...createTestServerContext({ mastra: mockMastra }),
          agentId: 'non-existing',
          messages: ['test message'],
          resourceId: 'test-resource',
          threadId: 'test-thread',
          experimental_output: undefined,
        }),
      ).rejects.toThrow(new HTTPException(404, { message: 'Agent with id non-existing not found' }));
    });
  });

  describe('streamUntilIdleGenerateHandler', () => {
    it('should stream response from agent', async () => {
      const mockStreamResult = {
        toTextStreamResponse: vi.fn().mockReturnValue(new Response()),
        toDataStreamResponse: vi.fn().mockReturnValue(new Response()),
        fullStream: new ReadableStream(),
      };
      (mockAgent.streamUntilIdle as any).mockResolvedValue(mockStreamResult);

      const result = await STREAM_UNTIL_IDLE_GENERATE_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
        messages: ['test message'],
        resourceId: 'test-resource',
        threadId: 'test-thread',
        experimental_output: undefined,
      });

      expect(result).toBeDefined();
      expect(result).toBeInstanceOf(ReadableStream);
      expect(mockAgent.streamUntilIdle).toHaveBeenCalled();
    });

    it('should throw 404 when agent not found', async () => {
      await expect(
        STREAM_UNTIL_IDLE_GENERATE_ROUTE.handler({
          ...createTestServerContext({ mastra: mockMastra }),
          agentId: 'non-existing',
          messages: ['test message'],
          resourceId: 'test-resource',
          threadId: 'test-thread',
          experimental_output: undefined,
        }),
      ).rejects.toThrow(new HTTPException(404, { message: 'Agent with id non-existing not found' }));
    });
  });

  describe('updateAgentModelHandler', () => {
    it('should update agent model', async () => {
      const mockFullStream = new ReadableStream();
      const mockStreamResult = {
        toTextStreamResponse: vi.fn().mockReturnValue(new Response()),
        toDataStreamResponse: vi.fn().mockReturnValue(new Response()),
        fullStream: mockFullStream,
      };
      (mockAgent.stream as any).mockResolvedValue(mockStreamResult);
      const updateResult = await UPDATE_AGENT_MODEL_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
        modelId: 'gpt-4o-mini',
        provider: 'openai',
      });

      const agent = mockMastra.getAgentById('test-agent');
      const llm = await agent.getLLM();
      const modelId = llm.getModelId();
      expect(updateResult).toEqual({ message: 'Agent model updated' });
      expect(modelId).toEqual('gpt-4o-mini');
      //confirm that stream works fine after the model update

      const result = await STREAM_GENERATE_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-agent',
        messages: ['test message'],
        resourceId: 'test-resource',
        threadId: 'test-thread',
        experimental_output: undefined,
      });

      expect(result).toBeDefined();
    });
  });

  describe('reorderAgentModelListHandler', () => {
    it('should reorder list of models for agent', async () => {
      const agent = mockMastra.getAgentById('test-multi-model-agent');
      const modelList = await agent.getModelList();

      if (!modelList) {
        expect.fail('Model list should be defined');
      }

      const modelListIds = modelList.map(m => m.id);
      const reversedModelListIds = modelListIds.reverse();

      await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-multi-model-agent',
        reorderedModelIds: reversedModelListIds,
      });

      const reorderedModelList = await agent.getModelList();
      expect(reorderedModelList?.length).toBe(3);
      expect(reorderedModelList?.[0].model.modelId).toBe('gpt-4.1');
      expect(reorderedModelList?.[1].model.modelId).toBe('gpt-4o');
      expect(reorderedModelList?.[2].model.modelId).toBe('gpt-4o-mini');
    });

    it('persists reordered Editor-owned model lists as a draft', async () => {
      const agent = makeMockAgent({
        id: 'editor-owned-models',
        model: [
          { id: 'primary', model: 'openai/gpt-4o' },
          { id: 'fallback', model: 'openai/gpt-4o-mini', maxRetries: 1 },
        ],
        editor: { model: true },
      });
      mockMastra = makeMastraMock({ agents: { 'editor-owned-models': agent } });

      const create = vi.fn().mockResolvedValue(agent);
      vi.spyOn(mockMastra, 'getEditor').mockReturnValue({
        agent: {
          applyStoredOverrides: vi.fn().mockResolvedValue(agent),
          create,
        },
      } as never);
      vi.spyOn(mockMastra, 'getStorage').mockReturnValue({
        getStore: vi.fn().mockResolvedValue({
          getById: vi.fn().mockResolvedValue(null),
          getByIdResolved: vi.fn().mockResolvedValue(null),
        }),
      } as never);

      await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'editor-owned-models',
        reorderedModelIds: ['fallback', 'primary'],
        requestContext,
      });

      expect(await agent.getModelList()).toMatchObject([
        { id: 'primary', model: { modelId: 'gpt-4o' } },
        { id: 'fallback', model: { modelId: 'gpt-4o-mini' } },
      ]);
      expect(create).toHaveBeenCalledWith({
        id: 'editor-owned-models',
        name: 'test-agent',
        authorId: undefined,
        visibility: 'public',
        metadata: undefined,
        modelList: [
          { id: 'fallback', provider: 'openai', modelId: 'gpt-4o-mini', enabled: true, maxRetries: 1 },
          { id: 'primary', provider: 'openai', modelId: 'gpt-4o', enabled: true, maxRetries: 0 },
        ],
      });
    });
  });

  describe('updateAgentModelInModelListHandler', () => {
    it('should update a model in the model list', async () => {
      const agent = mockMastra.getAgentById('test-multi-model-agent');
      const modelList = await agent.getModelList();
      expect(modelList?.length).toBe(3);
      const model1Id = modelList?.[1].id!;
      await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'test-multi-model-agent',
        modelConfigId: model1Id,
        model: {
          modelId: 'gpt-5',
          provider: 'openai',
        },
        maxRetries: 4,
      });
      const updatedModelList = await agent.getModelList();
      expect(updatedModelList?.[0].model.modelId).toBe('gpt-4o-mini');
      expect(updatedModelList?.[1].model.modelId).toBe('gpt-5');
      expect(updatedModelList?.[1].maxRetries).toBe(4);
      expect(updatedModelList?.[2].model.modelId).toBe('gpt-4.1');
    });

    it('persists updated Editor-owned model lists as a draft', async () => {
      const agent = makeMockAgent({
        id: 'editor-owned-models',
        model: [
          { id: 'primary', model: 'openai/gpt-4o' },
          { id: 'fallback', model: 'openai/gpt-4o-mini', maxRetries: 1 },
        ],
        editor: { model: true },
      });
      mockMastra = makeMastraMock({ agents: { 'editor-owned-models': agent } });

      const update = vi.fn().mockResolvedValue(agent);
      vi.spyOn(mockMastra, 'getEditor').mockReturnValue({
        agent: {
          applyStoredOverrides: vi.fn().mockResolvedValue(agent),
          update,
        },
      } as never);
      vi.spyOn(mockMastra, 'getStorage').mockReturnValue({
        getStore: vi.fn().mockResolvedValue({
          getById: vi.fn().mockResolvedValue({ id: 'editor-owned-models' }),
          getByIdResolved: vi.fn().mockResolvedValue({ id: 'editor-owned-models' }),
        }),
      } as never);

      await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra: mockMastra }),
        agentId: 'editor-owned-models',
        modelConfigId: 'fallback',
        model: { modelId: 'gpt-4.1', provider: 'openai' },
        maxRetries: 4,
        enabled: false,
        requestContext,
      });

      expect(await agent.getModelList()).toMatchObject([
        { id: 'primary', model: { modelId: 'gpt-4o' } },
        { id: 'fallback', model: { modelId: 'gpt-4o-mini' }, enabled: true, maxRetries: 1 },
      ]);
      expect(update).toHaveBeenCalledWith({
        id: 'editor-owned-models',
        modelList: [
          { id: 'primary', provider: 'openai', modelId: 'gpt-4o', enabled: true, maxRetries: 0 },
          { id: 'fallback', provider: 'openai', modelId: 'gpt-4.1', enabled: false, maxRetries: 4 },
        ],
      });
    });
  });

  describe('model list edits', () => {
    it('should preserve an earlier draft toggle when the model list is reordered', async () => {
      const agent = makeMockAgent({
        id: 'editor-owned-models',
        model: [
          { id: 'primary', model: 'openai/gpt-4o' },
          { id: 'secondary', model: 'openai/gpt-4o-mini' },
        ],
        editor: { model: true },
      });
      const draftAgent = agent.__fork();
      draftAgent.__updateModel({
        model: [
          { id: 'primary', model: 'openai/gpt-4o', enabled: true },
          { id: 'secondary', model: 'openai/gpt-4o-mini', enabled: false },
        ],
      });
      const mastra = makeMastraMock({ agents: { 'editor-owned-models': agent } });
      const update = vi.fn().mockResolvedValue(draftAgent);
      vi.spyOn(mastra, 'getEditor').mockReturnValue({
        agent: {
          applyStoredOverrides: vi
            .fn()
            .mockImplementation((_agent, options) => (options?.status === 'draft' ? draftAgent : agent)),
          update,
        },
      } as never);
      vi.spyOn(mastra, 'getStorage').mockReturnValue({
        getStore: vi.fn().mockResolvedValue({
          getById: vi.fn().mockResolvedValue({ id: 'editor-owned-models' }),
          getByIdResolved: vi.fn().mockResolvedValue({ id: 'editor-owned-models' }),
        }),
      } as never);

      await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'editor-owned-models',
        reorderedModelIds: ['secondary', 'primary'],
        requestContext,
      });

      expect(update).toHaveBeenCalledWith({
        id: 'editor-owned-models',
        modelList: [
          { id: 'secondary', provider: 'openai', modelId: 'gpt-4o-mini', enabled: false, maxRetries: 0 },
          { id: 'primary', provider: 'openai', modelId: 'gpt-4o', enabled: true, maxRetries: 0 },
        ],
      });
    });

    describe('custom gateway entries', () => {
      class ExampleGateway extends MastraModelGateway {
        readonly id = 'example';
        readonly name = 'Example';
        fetchProviders(): Promise<Record<string, ProviderConfig>> {
          return Promise.resolve({
            'example-provider': {
              name: 'Example Provider',
              models: ['example-model'],
              apiKeyEnvVar: [],
              gateway: 'example',
            },
          });
        }
        buildUrl(): undefined {
          return undefined;
        }
        getApiKey(): Promise<string> {
          return Promise.resolve('test-key');
        }
        resolveLanguageModel(): GatewayLanguageModel {
          throw new Error('inference is not used by these tests');
        }
      }

      const setup = () => {
        const agent = makeMockAgent({
          id: 'gateway-models',
          name: 'gateway-models',
          model: [
            { id: 'gateway', model: 'example/example-provider/example-model', maxRetries: 1 },
            { id: 'direct', model: 'openai/gpt-4o' },
          ],
          editor: { model: true },
        });
        const mastra = new Mastra({
          logger: false,
          agents: { 'gateway-models': agent },
          gateways: { example: new ExampleGateway() },
        });
        const update = vi.fn().mockResolvedValue(agent);
        vi.spyOn(mastra, 'getEditor').mockReturnValue({
          agent: { applyStoredOverrides: vi.fn().mockImplementation(a => a), update },
        } as never);
        vi.spyOn(mastra, 'getStorage').mockReturnValue({
          getStore: vi.fn().mockResolvedValue({
            getById: vi.fn().mockResolvedValue({ id: 'gateway-models' }),
            getByIdResolved: vi.fn().mockResolvedValue({ id: 'gateway-models' }),
          }),
        } as never);
        return { agent, mastra, update };
      };

      const expectedGatewayEntry = { provider: 'example', modelId: 'example-provider/example-model' };
      const expectedDirectEntry = { provider: 'openai', modelId: 'gpt-4o' };

      it('should keep the custom gateway in detail and list model-list responses', async () => {
        const { mastra } = setup();
        const context = { ...createTestServerContext({ mastra }), requestContext };

        const agentById = await GET_AGENT_BY_ID_ROUTE.handler({ ...context, agentId: 'gateway-models' });
        const agents = await LIST_AGENTS_ROUTE.handler(context);

        for (const result of [agentById, agents['gateway-models']]) {
          expect(result.modelList).toMatchObject([
            { id: 'gateway', model: expectedGatewayEntry },
            { id: 'direct', model: expectedDirectEntry },
          ]);
        }
      });

      it('should persist gateway-qualified entries when the model list is reordered or updated', async () => {
        const { mastra, update } = setup();

        await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'gateway-models',
          reorderedModelIds: ['direct', 'gateway'],
          requestContext,
        });
        await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'gateway-models',
          modelConfigId: 'gateway',
          maxRetries: 2,
          requestContext,
        });

        expect(update).toHaveBeenNthCalledWith(1, {
          id: 'gateway-models',
          modelList: [
            { id: 'direct', ...expectedDirectEntry, enabled: true, maxRetries: 0 },
            { id: 'gateway', ...expectedGatewayEntry, enabled: true, maxRetries: 1 },
          ],
        });
        expect(update).toHaveBeenNthCalledWith(2, {
          id: 'gateway-models',
          modelList: [
            { id: 'gateway', ...expectedGatewayEntry, enabled: true, maxRetries: 2 },
            { id: 'direct', ...expectedDirectEntry, enabled: true, maxRetries: 0 },
          ],
        });
      });

      it('should resolve persisted entries back through the same gateway when the draft is reloaded', async () => {
        const { agent, mastra, update } = setup();

        await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'gateway-models',
          modelConfigId: 'gateway',
          maxRetries: 2,
          requestContext,
        });

        // The Editor reloads each stored entry as `${provider}/${modelId}`.
        const storedModelList = update.mock.calls[0]![0].modelList as Array<{
          id: string;
          provider: string;
          modelId: string;
        }>;
        const reloaded = agent.__fork();
        reloaded.__updateModel({
          model: storedModelList.map(entry => ({ id: entry.id, model: `${entry.provider}/${entry.modelId}` })),
        });
        const reloadedModels = (await reloaded.getModelList())!.map(entry => entry.model as ModelRouterLanguageModel);

        expect(reloadedModels.map(model => [model.gatewayId, model.provider, model.modelId])).toEqual([
          ['example', 'example-provider', 'example-model'],
          ['models.dev', 'openai', 'gpt-4o'],
        ]);
      });
    });

    it('should mutate published sub-agent model lists when Editor does not own them', async () => {
      const subAgent = makeMockAgent({
        id: 'sub-agent',
        model: [
          { id: 'primary', model: 'openai/gpt-4o' },
          { id: 'fallback', model: 'openai/gpt-4o-mini' },
        ],
      });
      const parentAgent = makeMockAgent({ id: 'parent-agent' });
      vi.spyOn(parentAgent, 'listAgents').mockResolvedValue({ 'sub-agent': subAgent });
      const mastra = makeMastraMock({ agents: { 'parent-agent': parentAgent } });

      await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'sub-agent',
        reorderedModelIds: ['fallback', 'primary'],
        requestContext,
      });
      await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'sub-agent',
        modelConfigId: 'fallback',
        enabled: false,
        requestContext,
      });

      expect(await subAgent.getModelList()).toMatchObject([
        { id: 'fallback', enabled: false },
        { id: 'primary', enabled: true },
      ]);
    });

    it('should resolve stored-only agents before reordering or updating their model lists', async () => {
      const agent = makeMockAgent({
        id: 'stored-only-agent',
        model: [
          { id: 'primary', model: 'openai/gpt-4o' },
          { id: 'fallback', model: 'openai/gpt-4o-mini' },
        ],
        editor: { model: true },
      });
      const mastra = makeMastraMock({ agents: {} });
      const getById = vi.fn().mockResolvedValue(agent);
      const update = vi.fn().mockResolvedValue(agent);
      vi.spyOn(mastra, 'getEditor').mockReturnValue({
        agent: {
          applyStoredOverrides: vi.fn(),
          getById,
          update,
        },
      } as never);
      vi.spyOn(mastra, 'getStorage').mockReturnValue({
        getStore: vi.fn().mockResolvedValue({
          getById: vi.fn().mockResolvedValue({ id: 'stored-only-agent' }),
          getByIdResolved: vi.fn().mockResolvedValue({ id: 'stored-only-agent' }),
        }),
      } as never);

      await REORDER_AGENT_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'stored-only-agent',
        reorderedModelIds: ['fallback', 'primary'],
        requestContext,
      });
      await UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'stored-only-agent',
        modelConfigId: 'fallback',
        enabled: false,
        requestContext,
      });

      expect(getById).toHaveBeenCalledTimes(4);
      expect(getById).toHaveBeenNthCalledWith(1, 'stored-only-agent', { status: 'published' });
      expect(getById).toHaveBeenNthCalledWith(2, 'stored-only-agent', { status: 'draft' });
      expect(getById).toHaveBeenNthCalledWith(3, 'stored-only-agent', { status: 'published' });
      expect(getById).toHaveBeenNthCalledWith(4, 'stored-only-agent', { status: 'draft' });
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          id: 'stored-only-agent',
          modelList: [expect.objectContaining({ id: 'fallback' }), expect.objectContaining({ id: 'primary' })],
        }),
      );
      expect(update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          id: 'stored-only-agent',
          modelList: [
            expect.objectContaining({ id: 'primary' }),
            expect.objectContaining({ id: 'fallback', enabled: false }),
          ],
        }),
      );
      expect(await agent.getModelList()).toMatchObject([
        { id: 'primary', enabled: true },
        { id: 'fallback', enabled: true },
      ]);
    });

    it('should return 409 for function-valued model lists and leave the function in place', async () => {
      const modelFn = () => [{ model: openaiV5('gpt-4o-mini') }, { model: openaiV5('gpt-4o') }];
      const mastra = makeMastraMock({
        agents: { 'fn-model-agent': makeMockAgent({ name: 'fn-model-agent', model: modelFn }) },
      });

      await expect(
        REORDER_AGENT_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'fn-model-agent',
          reorderedModelIds: ['model-1', 'model-0'],
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'fn-model-agent',
          modelConfigId: 'model-0',
          enabled: false,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(mastra.getAgentById('fn-model-agent').model).toBe(modelFn);
    });

    it('should report whether the model list can be edited', async () => {
      const mastra = makeMastraMock({
        agents: {
          'fn-model-agent': makeMockAgent({
            name: 'fn-model-agent',
            model: () => [{ model: openaiV5('gpt-4o-mini') }, { model: openaiV5('gpt-4o') }],
          }),
          'static-model-agent': makeMockAgent({
            name: 'static-model-agent',
            model: [{ model: openaiV5('gpt-4o-mini') }, { model: openaiV5('gpt-4o') }],
          }),
        },
      });

      const dynamic = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'fn-model-agent',
      });
      const fixed = await GET_AGENT_BY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'static-model-agent',
      });

      expect(dynamic.modelList?.map(m => m.model.modelId)).toEqual(['gpt-4o-mini', 'gpt-4o']);
      expect(dynamic.modelListEditable).toBe(false);
      expect(fixed.modelList?.map(m => m.model.modelId)).toEqual(['gpt-4o-mini', 'gpt-4o']);
      expect(fixed.modelListEditable).toBe(true);
    });

    it('should return 404 for an unknown model config id', async () => {
      await expect(
        UPDATE_AGENT_MODEL_IN_MODEL_LIST_ROUTE.handler({
          ...createTestServerContext({ mastra: mockMastra }),
          agentId: 'test-multi-model-agent',
          modelConfigId: 'missing',
          enabled: false,
        }),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('enhanceInstructionsHandler', () => {
    it('should enhance instructions and return structured output', async () => {
      // Set OPENAI_API_KEY so isProviderConnected returns true
      const originalEnv = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'test-key';

      const mockEnhancedResult = {
        object: {
          explanation: 'Added more specific guidelines for tone and response format.',
          new_prompt:
            'You are a helpful assistant. Always respond in a friendly, professional tone. Keep responses concise.',
        },
      };

      // Spy on Agent.prototype.generate since the handler creates a new Agent instance
      const generateSpy = vi.spyOn(Agent.prototype, 'generate').mockResolvedValue(mockEnhancedResult as any);

      try {
        const result = await ENHANCE_INSTRUCTIONS_ROUTE.handler({
          ...createTestServerContext({ mastra: mockMastra }),
          agentId: 'test-agent',
          instructions: 'You are a helpful assistant.',
          comment: 'Make it more specific about tone',
        });

        expect(result).toEqual({
          explanation: 'Added more specific guidelines for tone and response format.',
          new_prompt:
            'You are a helpful assistant. Always respond in a friendly, professional tone. Keep responses concise.',
        });

        expect(generateSpy).toHaveBeenCalledOnce();
      } finally {
        generateSpy.mockRestore();
        // Restore original env var
        if (originalEnv === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalEnv;
        }
      }
    });

    // An agent built with an explicit AI SDK model instance (e.g. `openai('gpt-4o')`)
    // carries its credentials on the instance, not in the provider's env var. The
    // enhance endpoint must not require that env var for such agents. (#31608)
    it('should enhance instructions for an explicit AI SDK model without a provider env var', async () => {
      const originalEnv = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      onTestFinished(() => {
        if (originalEnv === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalEnv;
        }
      });

      const mockEnhancedResult = {
        object: {
          explanation: 'Clarified the tone.',
          new_prompt: 'You are a concise, friendly assistant.',
        },
      };

      const generateSpy = vi.spyOn(Agent.prototype, 'generate').mockResolvedValue(mockEnhancedResult as any);
      onTestFinished(() => generateSpy.mockRestore());

      // Use a v2+ SDK instance (`@ai-sdk/openai-v5`) so the chosen model is one
      // generate() actually accepts; the default 1.x fixture is a v1 model that
      // generate() rejects, which would make this success path depend on the spy.
      const explicitAgent = makeMockAgent({ name: 'test-explicit-model-agent', model: openaiV5('gpt-4o') });
      const explicitMastra = makeMastraMock({ agents: { 'test-explicit-model-agent': explicitAgent } });
      const result = await ENHANCE_INSTRUCTIONS_ROUTE.handler({
        ...createTestServerContext({ mastra: explicitMastra }),
        agentId: 'test-explicit-model-agent',
        instructions: 'You are a helpful assistant.',
      });

      expect(result).toEqual({
        explanation: 'Clarified the tone.',
        new_prompt: 'You are a concise, friendly assistant.',
      });
      expect(generateSpy).toHaveBeenCalledOnce();
    });

    // A model list can mix router ids (which need the provider env var) with explicit
    // SDK instances (which do not). The enhancer must skip a router model whose provider
    // is not connected and fall through to the explicit instance. (#31608)
    it('should fall back to an explicit AI SDK model when an earlier router model has no env var', async () => {
      const originalEnv = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      onTestFinished(() => {
        if (originalEnv === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalEnv;
        }
      });

      const mixedAgent = makeMockAgent({
        name: 'test-mixed-model-agent',
        model: [{ model: 'openai/gpt-4o' }, { model: openaiV5('gpt-4o-mini') }],
      });
      const mixedMastra = makeMastraMock({ agents: { 'test-mixed-model-agent': mixedAgent } });

      let usedProvider: string | undefined;
      const generateSpy = vi.spyOn(Agent.prototype, 'generate').mockImplementation(function (this: Agent) {
        usedProvider = (this.model as { provider?: string }).provider;
        return Promise.resolve({ object: { explanation: 'x', new_prompt: 'y' } } as any);
      });
      onTestFinished(() => generateSpy.mockRestore());

      const result = await ENHANCE_INSTRUCTIONS_ROUTE.handler({
        ...createTestServerContext({ mastra: mixedMastra }),
        agentId: 'test-mixed-model-agent',
        instructions: 'You are a helpful assistant.',
      });

      expect(result).toEqual({ explanation: 'x', new_prompt: 'y' });
      // The explicit `@ai-sdk/openai-v5` instance was chosen, not the router entry.
      expect(usedProvider).toBe('openai.responses');
    });

    // Control case: an agent whose only model is a router id still requires its provider
    // env var, so the endpoint keeps returning a 400 when nothing is connected. (#31608)
    it('should reject when the only model is a router id with no configured provider', async () => {
      const originalEnv = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      onTestFinished(() => {
        if (originalEnv === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalEnv;
        }
      });

      const routerAgent = makeMockAgent({
        name: 'test-router-model-agent',
        model: 'openai/gpt-4o',
      });
      const routerMastra = makeMastraMock({ agents: { 'test-router-model-agent': routerAgent } });

      await expect(
        ENHANCE_INSTRUCTIONS_ROUTE.handler({
          ...createTestServerContext({ mastra: routerMastra }),
          agentId: 'test-router-model-agent',
          instructions: 'You are a helpful assistant.',
        }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });
});
