/**
 * DurableAgent Tool Approval Tests
 *
 * Tests for tool approval workflow with requireToolApproval flag.
 * Validates that tools requiring approval properly suspend and can be approved/declined.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { IMastraLogger } from '../../../logger';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { DurableAgent } from '../durable-agent';
import { EventedAgent } from '../evented-agent';

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Creates a mock model that returns a tool call
 */
function createToolCallModel(toolName: string, toolArgs: object) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        {
          type: 'tool-call',
          toolCallType: 'function',
          toolCallId: 'call-1',
          toolName,
          input: JSON.stringify(toolArgs),
          providerExecuted: false,
        },
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/**
 * Creates a mock model that returns text first, then a tool call
 */
function createTextThenToolModel(text: string, toolName: string, toolArgs: object) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'tool-call',
          toolCallType: 'function',
          toolCallId: 'call-1',
          toolName,
          input: JSON.stringify(toolArgs),
          providerExecuted: false,
        },
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/**
 * Creates a mock model that returns multiple tool calls
 */
function createMultipleToolCallsModel(tools: Array<{ name: string; args: object }>) {
  const toolCallChunks = tools.map((tool, index) => ({
    type: 'tool-call' as const,
    toolCallType: 'function' as const,
    toolCallId: `call-${index + 1}`,
    toolName: tool.name,
    input: JSON.stringify(tool.args),
    providerExecuted: false,
  }));

  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        ...toolCallChunks,
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/**
 * Creates a simple text-only model for follow-up responses
 */
function _createTextModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

// ============================================================================
// DurableAgent Tool Approval Tests
// ============================================================================

describe('DurableAgent tool approval', () => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });

  afterEach(async () => {
    await pubsub.close();
  });

  describe('requireToolApproval at agent level', () => {
    it('should include requireToolApproval in workflow options when set globally', async () => {
      const mockModel = createToolCallModel('findUser', { name: 'Alice' });
      const mockExecute = vi.fn().mockResolvedValue({ name: 'Alice', email: 'alice@test.com' });

      const findUserTool = createTool({
        id: 'findUser',
        description: 'Find a user by name',
        inputSchema: z.object({ name: z.string() }),
        execute: mockExecute,
      });

      const baseAgent = new Agent({
        id: 'approval-agent',
        name: 'Approval Agent',
        instructions: 'You can find users',
        model: mockModel as LanguageModelV2,
        tools: { findUser: findUserTool },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const result = await durableAgent.prepare('Find user Alice', {
        requireToolApproval: true,
      });

      expect(result.workflowInput.options.requireToolApproval).toBe(true);
    });

    it('should set requireToolApproval to false by default', async () => {
      const mockModel = createToolCallModel('findUser', { name: 'Alice' });

      const findUserTool = createTool({
        id: 'findUser',
        description: 'Find a user by name',
        inputSchema: z.object({ name: z.string() }),
        execute: async () => ({ name: 'Alice' }),
      });

      const baseAgent = new Agent({
        id: 'no-approval-agent',
        name: 'No Approval Agent',
        instructions: 'You can find users',
        model: mockModel as LanguageModelV2,
        tools: { findUser: findUserTool },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const result = await durableAgent.prepare('Find user Alice');

      // Should be undefined or false by default
      expect(result.workflowInput.options.requireToolApproval).toBeFalsy();
    });
  });

  describe('tool approval workflow serialization', () => {
    it('should serialize tool approval state in workflow input', async () => {
      const mockModel = createToolCallModel('dangerousTool', { action: 'delete' });

      const dangerousTool = createTool({
        id: 'dangerousTool',
        description: 'A dangerous operation that needs approval',
        inputSchema: z.object({ action: z.string() }),
        requireApproval: true,
        execute: async () => ({ result: 'completed' }),
      });

      const baseAgent = new Agent({
        id: 'dangerous-op-agent',
        name: 'Dangerous Operation Agent',
        instructions: 'You can perform dangerous operations',
        model: mockModel as LanguageModelV2,
        tools: { dangerousTool },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const result = await durableAgent.prepare('Delete all data', {
        requireToolApproval: true,
      });

      // Workflow input should be JSON-serializable
      const serialized = JSON.stringify(result.workflowInput);
      expect(serialized).toBeDefined();

      const parsed = JSON.parse(serialized);
      expect(parsed.options.requireToolApproval).toBe(true);
    });

    it('should handle tool approval with autoResumeSuspendedTools option', async () => {
      const mockModel = createToolCallModel('interactiveTool', { input: 'test' });

      const interactiveTool = createTool({
        id: 'interactiveTool',
        description: 'An interactive tool',
        inputSchema: z.object({ input: z.string() }),
        requireApproval: true,
        execute: async () => ({ output: 'result' }),
      });

      const baseAgent = new Agent({
        id: 'interactive-agent',
        name: 'Interactive Agent',
        instructions: 'You can use interactive tools',
        model: mockModel as LanguageModelV2,
        tools: { interactiveTool },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const result = await durableAgent.prepare('Use the interactive tool', {
        requireToolApproval: true,
        autoResumeSuspendedTools: true,
      });

      expect(result.workflowInput.options.requireToolApproval).toBe(true);
      expect(result.workflowInput.options.autoResumeSuspendedTools).toBe(true);
    });
  });

  describe('streaming with tool approval', () => {
    it('checkpoints active goal duration before publishing a durable approval wait', async () => {
      const storage = new InMemoryStore();
      let modelCall = 0;
      const mockModel = new MockLanguageModelV2({
        doStream: async () => {
          modelCall++;
          await new Promise(resolve => setTimeout(resolve, 20));
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream<any>(
              modelCall === 1
                ? [
                    { type: 'stream-start', warnings: [] },
                    { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'call-1',
                      toolName: 'searchTool',
                      input: '{"query":"test"}',
                      providerExecuted: false,
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                    },
                  ]
                : [
                    { type: 'stream-start', warnings: [] },
                    { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
                    { type: 'text-start', id: 'text-1' },
                    { type: 'text-delta', id: 'text-1', delta: 'Finished' },
                    { type: 'text-end', id: 'text-1' },
                    {
                      type: 'finish',
                      finishReason: 'stop',
                      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                    },
                  ],
            ),
          };
        },
      });
      const searchTool = createTool({
        id: 'searchTool',
        description: 'Search for information',
        inputSchema: z.object({ query: z.string() }),
        requireApproval: true,
        execute: async () => ({ results: ['result1'] }),
      });
      const baseAgent = new Agent({
        id: 'goal-duration-durable-agent',
        name: 'Goal Duration Durable Agent',
        instructions: 'You can search for information',
        model: mockModel as LanguageModelV2,
        tools: { searchTool },
        memory: new MockMemory(),
        goal: {},
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      new Mastra({ agents: { durableAgent }, storage, logger: false });
      const memory = { thread: 'durable-goal-thread', resource: 'durable-goal-resource' };
      await durableAgent.setObjective('Finish after approval', {
        threadId: memory.thread,
        resourceId: memory.resource,
      });

      const result = await durableAgent.stream('Search for test', { memory });
      let sawApproval = false;
      const chunkTypes: string[] = [];
      for await (const chunk of result.fullStream) {
        chunkTypes.push(chunk.type === 'error' ? `${chunk.type}:${JSON.stringify(chunk.payload)}` : chunk.type);
        if (chunk.type === 'tool-call-approval') {
          sawApproval = true;
          break;
        }
      }
      expect(sawApproval, `Observed chunks: ${chunkTypes.join(', ')}`).toBe(true);
      let durationAtApproval = 0;
      await vi.waitFor(async () => {
        durationAtApproval = (await durableAgent.getObjective({ threadId: memory.thread }))?.activeDurationMs ?? 0;
        expect(durationAtApproval).toBeGreaterThan(0);
      });

      const resumed = await durableAgent.approveToolCall({ runId: result.runId, memory });
      for await (const _chunk of resumed.fullStream) {
        // Drain the resumed segment.
      }

      await vi.waitFor(async () => {
        expect((await durableAgent.getObjective({ threadId: memory.thread }))?.activeDurationMs).toBeGreaterThanOrEqual(
          durationAtApproval,
        );
      });
    });
  });

  describe('resuming an approved run', () => {
    it.each<[string, typeof DurableAgent]>([
      ['durable', DurableAgent],
      ['evented', EventedAgent],
    ])('starts the %s engine workers again before resuming after they stopped', async (kind, Base) => {
      class WorkerCountingAgent extends Base {
        workerStarts = 0;
        #counted = false;

        protected override get executionEngine() {
          const engine = super.executionEngine;
          if (!this.#counted) {
            this.#counted = true;
            const start = engine.ensureEngineWorkersStarted.bind(engine);
            engine.ensureEngineWorkersStarted = async (logger: IMastraLogger) => {
              this.workerStarts++;
              await start(logger);
            };
          }
          return engine;
        }
      }

      let modelCall = 0;
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream<any>(
            modelCall++ === 0
              ? [
                  { type: 'stream-start', warnings: [] },
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'call-1',
                    toolName: 'searchTool',
                    input: '{"query":"test"}',
                    providerExecuted: false,
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  },
                ]
              : [
                  { type: 'stream-start', warnings: [] },
                  { type: 'text-start', id: 'text-1' },
                  { type: 'text-delta', id: 'text-1', delta: 'Finished' },
                  { type: 'text-end', id: 'text-1' },
                  { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
                ],
          ),
        }),
      });
      const searchTool = createTool({
        id: 'searchTool',
        description: 'Search for information',
        inputSchema: z.object({ query: z.string() }),
        requireApproval: true,
        execute: async () => ({ results: ['result1'] }),
      });
      const agent = new WorkerCountingAgent({
        agent: new Agent({
          id: `worker-start-${kind}`,
          name: `Worker start ${kind}`,
          instructions: 'You can search for information',
          model: model as LanguageModelV2,
          tools: { searchTool },
        }),
        pubsub,
      });
      const mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
      try {
        const result = await agent.stream('Search for test');
        for await (const chunk of result.fullStream) {
          if (chunk.type === 'tool-call-approval') break;
        }
        // Without a restart, nothing consumes the evented approval and the resume hangs.
        await mastra.stopWorkers();
        const startsBeforeResume = agent.workerStarts;

        const resumed = await agent.approveToolCall({ runId: result.runId });
        expect(await resumed.text).toBe('Finished');
        expect(agent.workerStarts).toBeGreaterThan(startsBeforeResume);
      } finally {
        await mastra.shutdown();
      }
    });
  });

  describe('tool call metadata', () => {
    it('should preserve tool metadata through workflow input', async () => {
      const mockModel = createToolCallModel('metadataTool', { key: 'value' });

      const metadataTool = createTool({
        id: 'metadataTool',
        description: 'A tool with rich metadata',
        inputSchema: z.object({
          key: z.string().describe('The key parameter'),
        }),
        outputSchema: z.object({
          result: z.string(),
        }),
        requireApproval: true,
        execute: async () => ({ result: 'success' }),
      });

      const baseAgent = new Agent({
        id: 'metadata-agent',
        name: 'Metadata Agent',
        instructions: 'You use tools with metadata',
        model: mockModel as LanguageModelV2,
        tools: { metadataTool },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const result = await durableAgent.prepare('Use the metadata tool');

      // Tool metadata should be serialized
      expect(result.workflowInput.toolsMetadata).toBeDefined();

      // Verify it's JSON-serializable
      const serialized = JSON.stringify(result.workflowInput.toolsMetadata);
      expect(serialized).toBeDefined();
    });
  });
});
