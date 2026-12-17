/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

import { FGADeniedError } from '../../auth/ee/fga-check';
import type { IFGAProvider } from '../../auth/ee/interfaces/fga';
import { EventEmitterPubSub } from '../../events';
import { ConsoleLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { MessageHistory } from '../../processors/memory/message-history';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { DurableStepIds } from '../durable/constants';
import { createDurableAgent } from '../durable/create-durable-agent';
import { globalRunRegistry } from '../durable/run-registry';

function createMockFGAProvider(authorized = true): IFGAProvider {
  return {
    check: vi.fn().mockResolvedValue(authorized),
    require: authorized
      ? vi.fn().mockResolvedValue(undefined)
      : vi
          .fn()
          .mockRejectedValue(
            new FGADeniedError({ id: 'user-1' }, { type: 'agent', id: 'test-agent' }, 'agents:execute'),
          ),
    filterAccessible: vi.fn(),
  };
}

function createMockMastra(fgaProvider?: IFGAProvider) {
  return {
    getServer: () => (fgaProvider ? { fga: fgaProvider } : {}),
    getLogger: () => undefined,
    getMemory: () => undefined,
    getStorage: () => undefined,
    getWorkspace: () => undefined,
    getVersionOverrides: () => undefined,
    generateId: () => 'test-run-id',
    listGateways: () => [],
  } as any;
}

function createMockModel() {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
      content: [{ type: 'text', text: 'ok' }],
    }),
  });
}

describe('Agent FGA checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('generate()', () => {
    it('should call FGA provider check when FGA provider is configured', async () => {
      const fgaProvider = createMockFGAProvider(true);
      const mastra = createMockMastra(fgaProvider);

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: {} as any });
      (agent as any).__registerMastra(mastra);

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      try {
        await agent.generate('test', { requestContext: requestContext as any });
      } catch {
        // Expected to fail due to no real model
      }

      expect(fgaProvider.require).toHaveBeenCalledWith(
        { id: 'user-1', organizationMembershipId: 'om-1' },
        {
          resource: { type: 'agent', id: 'test-agent' },
          permission: 'agents:execute',
          context: expect.objectContaining({
            requestContext,
            metadata: expect.objectContaining({
              agentId: 'test-agent',
              agentName: 'test-agent',
            }),
          }),
        },
      );
    });

    it('should throw FGADeniedError when FGA check fails', async () => {
      const fgaProvider = createMockFGAProvider(false);
      const mastra = createMockMastra(fgaProvider);

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: {} as any });
      (agent as any).__registerMastra(mastra);

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1' });

      await expect(agent.generate('test', { requestContext: requestContext as any })).rejects.toThrow(FGADeniedError);
    });

    it('should fail closed when FGA is configured and no user is available', async () => {
      const fgaProvider = createMockFGAProvider(true);
      const mastra = createMockMastra(fgaProvider);

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: {} as any });
      (agent as any).__registerMastra(mastra);

      await expect(agent.generate('test', { requestContext: new RequestContext() as any })).rejects.toThrow(
        FGADeniedError,
      );
      expect(fgaProvider.require).not.toHaveBeenCalled();
    });

    it('should bypass membership resolution for a tenant-scoped trusted actor', async () => {
      const fgaProvider = createMockFGAProvider(true);
      const model = createMockModel();

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model });
      const mastra = new Mastra({
        agents: { testAgent: agent },
        logger: false,
        pubsub: new EventEmitterPubSub(),
        server: { fga: fgaProvider },
      });
      await mastra.startWorkers();

      const requestContext = new RequestContext();
      requestContext.set('organizationId', 'org-1');

      try {
        await agent.generate('test', {
          requestContext: requestContext as any,
          actor: { actorKind: 'system', sourceWorkflow: 'nightly-workflow' },
        });
      } finally {
        await mastra.stopWorkers();
      }

      expect(fgaProvider.require).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(1);
    });

    it('should not call FGA check when no FGA provider configured', async () => {
      const model = createMockModel();

      // No Mastra is registered, so the agent runs on its ephemeral Mastra,
      // which has no FGA provider — exercising the "FGA not configured" path
      // while still giving the evented loop the pubsub/workers it needs.
      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model });

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1' });

      await agent.generate('test', { requestContext: requestContext as any });

      expect(model.doGenerateCalls).toHaveLength(1);
    });
  });

  describe('agent memory', () => {
    for (const method of ['generate', 'stream'] as const) {
      it(`denies ${method} before reading memory`, async () => {
        const fgaProvider = createMockFGAProvider(true);
        vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
          if (input.permission === 'memory:read') {
            throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
          }
        });
        const memory = new MockMemory();
        const getThreadById = vi.spyOn(memory, 'getThreadById');
        const agent = new Agent({
          id: 'test-agent',
          name: 'test-agent',
          instructions: 'test',
          model: createMockModel(),
          memory,
        });
        new Mastra({ agents: { testAgent: agent }, logger: false, server: { fga: fgaProvider } });
        const requestContext = new RequestContext();
        requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

        await expect(
          agent[method]('test', {
            memory: { thread: 'thread-1', resource: 'resource-1' },
            requestContext: requestContext as any,
          } as any),
        ).rejects.toThrow('FGA authorization denied: user user-1 cannot memory:read on thread:thread-1');

        expect(getThreadById).not.toHaveBeenCalled();
        expect(fgaProvider.require).toHaveBeenCalledWith(
          { id: 'user-1', organizationMembershipId: 'om-1' },
          {
            resource: { type: 'thread', id: 'thread-1' },
            permission: 'memory:read',
            context: {
              requestContext,
              resourceId: 'resource-1',
              metadata: {
                threadId: 'thread-1',
                resourceId: 'resource-1',
                agentId: 'test-agent',
              },
            },
          },
        );
      });
    }

    it('denies writes before creating a memory thread', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const memory = new MockMemory();
      const createThread = vi.spyOn(memory, 'createThread');
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        memory,
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await expect(
        agent.generate('test', {
          memory: { thread: 'thread-1', resource: 'resource-1' },
          requestContext: requestContext as any,
        }),
      ).rejects.toThrow('FGA authorization denied: user user-1 cannot memory:write on thread:thread-1');

      expect(createThread).not.toHaveBeenCalled();
    });

    it('authorizes each memory permission once per run', async () => {
      const fgaProvider = createMockFGAProvider(true);
      const memory = new MockMemory();
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        memory,
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await agent.generate('test', {
        memory: { thread: 'thread-1', resource: 'resource-1' },
        requestContext: requestContext as any,
      });

      const memoryPermissions = vi
        .mocked(fgaProvider.require)
        .mock.calls.map(([, input]) => input.permission)
        .filter(permission => permission === 'memory:read' || permission === 'memory:write');
      expect(memoryPermissions).toEqual(['memory:read', 'memory:write']);
    });

    it('does not save the turn at the total deadline without write access', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const memory = new MockMemory();
      // An existing thread with unchanged metadata is read, not written, before the run.
      await memory.createThread({ threadId: 'thread-1', resourceId: 'resource-1' });
      const hang = createTool({
        id: 'hang',
        description: 'never finishes',
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) =>
          new Promise(resolve => abortSignal?.addEventListener('abort', () => resolve({ done: true }))),
      });
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'tool-calls',
          usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
          content: [
            { type: 'tool-call', toolCallType: 'function', toolCallId: 'call_hang', toolName: 'hang', input: '{}' },
          ],
        }),
      });
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        memory,
        tools: { hang },
      });
      const logs: { level: string; message: string }[] = [];
      class SpyLogger extends ConsoleLogger {
        override child() {
          return this;
        }
        override warn(message: string) {
          logs.push({ level: 'warn', message });
        }
        override error(message: string) {
          logs.push({ level: 'error', message });
        }
      }
      new Mastra({
        agents: { testAgent: agent },
        logger: new SpyLogger(),
        storage: new InMemoryStore(),
        server: { fga: fgaProvider },
      });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await expect(
        agent.generate('test', {
          memory: { thread: 'thread-1', resource: 'resource-1' },
          requestContext: requestContext as any,
          modelSettings: { timeout: { totalMs: 300 } },
        } as any),
      ).rejects.toThrow();

      expect(vi.mocked(fgaProvider.require).mock.calls.map(([, input]) => input.permission)).toContain('memory:write');
      // Give a save that slipped through time to land.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      const { messages } = await memory.recall({ threadId: 'thread-1', resourceId: 'resource-1', perPage: false });
      expect(messages).toEqual([]);
      // A denied write is reported as such, not as an output processor failure.
      expect(logs).toContainEqual({
        level: 'warn',
        message: 'Memory write denied at the total deadline, the turn is not saved',
      });
      expect(logs.map(log => log.message)).not.toContain('Output processors failed at the total deadline');
    });

    it('does not save the turn at the total deadline without write access when history has no Memory', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const store = new InMemoryStore();
      const storage = (await store.getStore('memory'))!;
      const hang = createTool({
        id: 'hang',
        description: 'never finishes',
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) =>
          new Promise(resolve => abortSignal?.addEventListener('abort', () => resolve({ done: true }))),
      });
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'tool-calls',
          usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
          content: [
            { type: 'tool-call', toolCallType: 'function', toolCallId: 'call_hang', toolName: 'hang', input: '{}' },
          ],
        }),
      });
      // No Memory instance: the turn is saved only by the MessageHistory output processor.
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        tools: { hang },
        outputProcessors: [new MessageHistory({ storage })],
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, storage: store, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await expect(
        agent.generate('test', {
          memory: { thread: 'thread-1', resource: 'resource-1' },
          requestContext: requestContext as any,
          modelSettings: { timeout: { totalMs: 300 } },
        } as any),
      ).rejects.toThrow();

      // Give a save that slipped through time to land.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      const { messages } = await storage.listMessages({ threadId: 'thread-1', perPage: false });
      expect(messages).toEqual([]);
      expect(vi.mocked(fgaProvider.require).mock.calls.map(([, input]) => input.permission)).toContain('memory:write');
    });

    it('does not save the turn at the total deadline without write access to the request context thread', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const store = new InMemoryStore();
      const storage = (await store.getStore('memory'))!;
      const saveMessages = vi.spyOn(storage, 'saveMessages');
      const hang = createTool({
        id: 'hang',
        description: 'never finishes',
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) =>
          new Promise(resolve => abortSignal?.addEventListener('abort', () => resolve({ done: true }))),
      });
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'tool-calls',
          usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
          content: [
            { type: 'tool-call', toolCallType: 'function', toolCallId: 'call_hang', toolName: 'hang', input: '{}' },
          ],
        }),
      });
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        tools: { hang },
        outputProcessors: [new MessageHistory({ storage })],
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, storage: store, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });
      // No thread option: MessageHistory takes the thread from the request context.
      requestContext.set('MastraMemory', { thread: { id: 'thread-ctx' }, resourceId: 'resource-1' });

      await expect(
        agent.generate('test', {
          requestContext: requestContext as any,
          modelSettings: { timeout: { totalMs: 300 } },
        } as any),
      ).rejects.toThrow();

      // Give a save that slipped through time to land.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(saveMessages).not.toHaveBeenCalled();
      expect(await storage.getThreadById({ threadId: 'thread-ctx' })).toBeNull();
      expect(
        vi
          .mocked(fgaProvider.require)
          .mock.calls.some(([, input]) => input.permission === 'memory:write' && input.resource.id === 'thread-ctx'),
      ).toBe(true);
    });

    it('does not save the turn at the total deadline without write access to the run thread when the request context names another', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write' && input.resource.id === 'thread-run') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const store = new InMemoryStore();
      const storage = (await store.getStore('memory'))!;
      const saveMessages = vi.spyOn(storage, 'saveMessages');
      const hang = createTool({
        id: 'hang',
        description: 'never finishes',
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) =>
          new Promise(resolve => abortSignal?.addEventListener('abort', () => resolve({ done: true }))),
      });
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'tool-calls',
          usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
          content: [
            { type: 'tool-call', toolCallType: 'function', toolCallId: 'call_hang', toolName: 'hang', input: '{}' },
          ],
        }),
      });
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        tools: { hang },
        outputProcessors: [new MessageHistory({ storage })],
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, storage: store, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });
      // MessageHistory creates the request context's thread, but the rows keep the run's thread.
      requestContext.set('MastraMemory', { thread: { id: 'thread-ctx' }, resourceId: 'resource-1' });

      await expect(
        agent.generate('test', {
          requestContext: requestContext as any,
          memory: { thread: 'thread-run', resource: 'resource-1' },
          modelSettings: { timeout: { totalMs: 300 } },
        } as any),
      ).rejects.toThrow();

      // Give a save that slipped through time to land.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(saveMessages).not.toHaveBeenCalled();
      expect(await storage.listMessages({ threadId: 'thread-run' })).toMatchObject({ messages: [] });
    });

    it('does not save a read-only run at the total deadline when history has no Memory', async () => {
      const fgaProvider = createMockFGAProvider(true);
      vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
        if (input.permission === 'memory:write') {
          throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
        }
      });
      const store = new InMemoryStore();
      const storage = (await store.getStore('memory'))!;
      const saveMessages = vi.spyOn(storage, 'saveMessages');
      const hang = createTool({
        id: 'hang',
        description: 'never finishes',
        inputSchema: z.object({}),
        execute: (_input, { abortSignal }) =>
          new Promise(resolve => abortSignal?.addEventListener('abort', () => resolve({ done: true }))),
      });
      const model = new MockLanguageModelV2({
        doGenerate: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'tool-calls',
          usage: { inputTokens: 5, outputTokens: 10, totalTokens: 15 },
          content: [
            { type: 'tool-call', toolCallType: 'function', toolCallId: 'call_hang', toolName: 'hang', input: '{}' },
          ],
        }),
      });
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        tools: { hang },
        outputProcessors: [new MessageHistory({ storage })],
      });
      new Mastra({ agents: { testAgent: agent }, logger: false, storage: store, server: { fga: fgaProvider } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await expect(
        agent.generate('test', {
          requestContext: requestContext as any,
          memory: { thread: 'thread-ro', resource: 'resource-1', options: { readOnly: true } },
          modelSettings: { timeout: { totalMs: 300 } },
        } as any),
      ).rejects.toThrow();

      // Give a save that slipped through time to land.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(saveMessages).not.toHaveBeenCalled();
      expect(await storage.getThreadById({ threadId: 'thread-ro' })).toBeNull();
    });
  });

  describe('stream()', () => {
    it('should call FGA provider check when FGA provider is configured', async () => {
      const fgaProvider = createMockFGAProvider(true);
      const mastra = createMockMastra(fgaProvider);

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: {} as any });
      (agent as any).__registerMastra(mastra);

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      try {
        await agent.stream('test', { requestContext: requestContext as any });
      } catch {
        // Expected to fail due to no real model
      }

      expect(fgaProvider.require).toHaveBeenCalledWith(
        { id: 'user-1', organizationMembershipId: 'om-1' },
        {
          resource: { type: 'agent', id: 'test-agent' },
          permission: 'agents:execute',
          context: expect.objectContaining({
            requestContext,
            metadata: expect.objectContaining({
              agentId: 'test-agent',
              agentName: 'test-agent',
            }),
          }),
        },
      );
    });

    it('should throw FGADeniedError when FGA check fails in stream', async () => {
      const fgaProvider = createMockFGAProvider(false);
      const mastra = createMockMastra(fgaProvider);

      const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: {} as any });
      (agent as any).__registerMastra(mastra);

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1' });

      await expect(agent.stream('test', { requestContext: requestContext as any })).rejects.toThrow(FGADeniedError);
    });
  });
});

describe('DurableAgent FGA checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // DurableAgent overrides stream()/generate() and runs a workflow; it must
  // still enforce agents:execute before execution (regression for the durable
  // bypass). Denial happens before the model runs.
  async function expectDurableDenial(method: 'generate' | 'stream') {
    const fgaProvider = createMockFGAProvider(false);
    const model = createMockModel();
    const pubsub = new EventEmitterPubSub();
    const base = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const mastra = new Mastra({ agents: {}, logger: false, pubsub, server: { fga: fgaProvider } });
    (durableAgent as any).__registerMastra(mastra);

    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'user-1' });
    requestContext.set('organizationId', 'org-1');

    try {
      await expect((durableAgent as any)[method]('test', { requestContext: requestContext as any })).rejects.toThrow(
        FGADeniedError,
      );
      expect(fgaProvider.require).toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(0);
    } finally {
      await mastra.stopWorkers?.();
      await pubsub.close();
    }
  }

  it('generate() denies before durable execution when agents:execute is denied', async () => {
    await expectDurableDenial('generate');
  });

  it('denies before durable memory reads when memory:read is denied', async () => {
    const fgaProvider = createMockFGAProvider(true);
    vi.mocked(fgaProvider.require).mockImplementation(async (_user, input) => {
      if (input.permission === 'memory:read') {
        throw new FGADeniedError({ id: 'user-1' }, input.resource, input.permission);
      }
    });
    const memory = new MockMemory();
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const pubsub = new EventEmitterPubSub();
    const base = new Agent({
      id: 'test-agent',
      name: 'test-agent',
      instructions: 'test',
      model: createMockModel(),
      memory,
    });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const mastra = new Mastra({ agents: {}, logger: false, pubsub, server: { fga: fgaProvider } });
    (durableAgent as any).__registerMastra(mastra);

    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'user-1' });
    requestContext.set('organizationId', 'org-1');

    try {
      await expect(
        durableAgent.generate('test', {
          memory: { thread: 'thread-1', resource: 'resource-1' },
          requestContext,
        }),
      ).rejects.toThrow('FGA authorization denied: user user-1 cannot memory:read on thread:thread-1');
      expect(getThreadById).not.toHaveBeenCalled();
      expect(fgaProvider.require).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        expect.objectContaining({
          permission: 'memory:read',
          resource: { type: 'thread', id: 'thread-1' },
          context: expect.objectContaining({ metadata: expect.objectContaining({ agentId: 'test-agent' }) }),
        }),
      );
    } finally {
      await mastra.stopWorkers?.();
      await pubsub.close();
    }
  });

  it('stream() denies before durable execution when agents:execute is denied', async () => {
    await expectDurableDenial('stream');
  });

  it('resume() uses only the current call actor for authorization and workflow execution', async () => {
    const requireActor = vi.fn().mockResolvedValue(undefined);
    const requireUser = vi.fn().mockResolvedValue(undefined);
    const fgaProvider = { ...createMockFGAProvider(true), require: requireUser, requireActor };
    const pubsub = new EventEmitterPubSub();
    let defaultActor: { actorKind: 'system'; agentId: string; sourceWorkflow?: string } | undefined = {
      actorKind: 'system',
      agentId: 'default-system-agent',
      sourceWorkflow: 'default-workflow',
    };
    const defaultOptions = vi.fn(() => (defaultActor ? { actor: defaultActor } : {}));
    const base = new Agent({
      id: 'test-agent',
      name: 'test-agent',
      instructions: 'test',
      model: createMockModel(),
      defaultOptions,
    });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const mastra = new Mastra({ agents: {}, logger: false, pubsub, server: { fga: fgaProvider } });
    (durableAgent as any).__registerMastra(mastra);

    const user = { id: 'resume-user', organizationMembershipId: 'membership-1' };
    const requestContext = new RequestContext();
    requestContext.set('organizationId', 'org-1');
    requestContext.set('user', user);
    const initialActor = { actorKind: 'system' as const, agentId: 'initial-system-agent' };
    const { runId } = await durableAgent.prepare('test', {
      requestContext,
      actor: initialActor,
    });
    // Like a real suspension, persist the suspended row so the next resume finds it.
    const resumeWorkflow = vi.fn(async (_params: any) => {
      const workflowsStore = await mastra.getStorage()?.getStore('workflows');
      await workflowsStore?.persistWorkflowSnapshot({
        workflowName: DurableStepIds.AGENTIC_LOOP,
        runId,
        snapshot: { runId, status: 'suspended', context: {} } as any,
      });
      return { status: 'suspended' };
    });
    vi.spyOn(durableAgent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn().mockResolvedValue({ resume: resumeWorkflow }),
    } as any);
    const results: Array<{ cleanup: () => void }> = [];

    try {
      const explicitActor = { actorKind: 'system' as const, agentId: 'resume-system-agent' };
      results.push(await durableAgent.resume(runId, { approved: true }, { actor: explicitActor }));
      await vi.waitFor(() => expect(resumeWorkflow).toHaveBeenCalledTimes(1));
      expect(requireActor).toHaveBeenNthCalledWith(
        1,
        explicitActor,
        expect.objectContaining({ resource: { type: 'agent', id: 'test-agent' } }),
      );
      expect(resumeWorkflow.mock.calls[0]?.[0].actor).toBe(explicitActor);

      const freshDefaultActor = { actorKind: 'system' as const, agentId: 'fresh-default-agent' };
      defaultActor = freshDefaultActor;
      results.push(await durableAgent.resume(runId, { approved: true }));
      await vi.waitFor(() => expect(resumeWorkflow).toHaveBeenCalledTimes(2));
      expect(requireActor).toHaveBeenNthCalledWith(
        2,
        freshDefaultActor,
        expect.objectContaining({ resource: { type: 'agent', id: 'test-agent' } }),
      );
      expect(resumeWorkflow.mock.calls[1]?.[0].actor).toEqual(freshDefaultActor);

      defaultActor = undefined;
      results.push(await durableAgent.resume(runId, { approved: true }));
      await vi.waitFor(() => expect(resumeWorkflow).toHaveBeenCalledTimes(3));
      expect(requireActor).toHaveBeenCalledTimes(2);
      expect(requireUser).toHaveBeenCalledWith(
        user,
        expect.objectContaining({
          resource: { type: 'agent', id: 'test-agent' },
          context: expect.objectContaining({ requestContext }),
        }),
      );
      expect(resumeWorkflow.mock.calls[2]?.[0].actor).toBeUndefined();
    } finally {
      results.forEach(result => result.cleanup());
      durableAgent.runRegistry.cleanup(runId);
      globalRunRegistry.delete(runId);
      await mastra.stopWorkers?.();
      await pubsub.close();
    }
  });

  it('cold resume fails closed instead of reusing the persisted actor', async () => {
    const requireActor = vi.fn();
    const fgaProvider = { ...createMockFGAProvider(true), requireActor };
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const base = new Agent({
      id: 'test-agent',
      name: 'test-agent',
      instructions: 'test',
      model: createMockModel(),
    });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const mastra = new Mastra({ agents: {}, logger: false, pubsub, storage, server: { fga: fgaProvider } });
    (durableAgent as any).__registerMastra(mastra);

    const runId = 'cold-resume-persisted-actor';
    const workflowsStore = await storage.getStore('workflows');
    await workflowsStore?.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId,
      snapshot: {
        runId,
        status: 'suspended',
        context: {
          input: {
            __workflowKind: 'durable-agent',
            runId,
            agentId: durableAgent.id,
            options: { actor: { actorKind: 'system', agentId: 'persisted-system-agent' } },
            state: {},
            requestContextEntries: { organizationId: 'org-1' },
          },
        },
      } as any,
    });

    try {
      await expect(durableAgent.resume(runId, { approved: true })).rejects.toThrow(FGADeniedError);
      expect(requireActor).not.toHaveBeenCalled();
      expect(fgaProvider.require).not.toHaveBeenCalled();
    } finally {
      durableAgent.runRegistry.cleanup(runId);
      globalRunRegistry.delete(runId);
      await mastra.stopWorkers?.();
      await pubsub.close();
    }
  });

  it.each(
    (['plain', 'durable'] as const).flatMap(engine => [
      { engine, name: 'generate()', method: 'generate' as const },
      { engine, name: 'stream()', method: 'stream' as const },
      { engine, name: 'stream({ untilIdle: true })', method: 'stream' as const, untilIdle: true },
    ]),
  )('$engine $name authorizes the effective default actor exactly once', async ({ engine, method, untilIdle }) => {
    const requireActor = vi
      .fn()
      .mockRejectedValue(new FGADeniedError(null, { type: 'agent', id: 'test-agent' }, 'agents:execute'));
    const fgaProvider = { ...createMockFGAProvider(true), requireActor };
    const model = createMockModel();
    const pubsub = new EventEmitterPubSub();
    const defaultOptions = vi.fn(() => ({
      actor: { actorKind: 'system' as const, agentId: 'default-system-agent' },
    }));
    const base = new Agent({
      id: 'test-agent',
      name: 'test-agent',
      instructions: 'test',
      model,
      defaultOptions,
    });
    const agent = engine === 'durable' ? createDurableAgent({ agent: base, pubsub }) : base;
    const mastra = new Mastra({ agents: {}, logger: false, pubsub, server: { fga: fgaProvider } });
    (agent as any).__registerMastra(mastra);

    const requestContext = new RequestContext();
    requestContext.set('organizationId', 'org-1');

    try {
      await expect((agent as any)[method]('test', { requestContext, untilIdle })).rejects.toThrow(FGADeniedError);
      expect(defaultOptions).toHaveBeenCalledTimes(1);
      expect(requireActor).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'default-system-agent' }),
        expect.objectContaining({ resource: { type: 'agent', id: 'test-agent' } }),
      );
      expect(model.doGenerateCalls).toHaveLength(0);
    } finally {
      await mastra.stopWorkers?.();
      await pubsub.close();
    }
  });

  it.each([
    { engine: 'plain' as const, method: 'generate' as const },
    { engine: 'plain' as const, method: 'stream' as const },
    { engine: 'durable' as const, method: 'generate' as const },
    { engine: 'durable' as const, method: 'stream' as const },
  ])(
    '$engine $method() authorizes the actor the call passed, not one merged with the default actor',
    async ({ engine, method }) => {
      const requireActor = vi
        .fn()
        .mockRejectedValue(new FGADeniedError(null, { type: 'agent', id: 'test-agent' }, 'agents:execute'));
      const fgaProvider = { ...createMockFGAProvider(true), requireActor };
      const pubsub = new EventEmitterPubSub();
      const base = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        defaultOptions: {
          actor: {
            actorKind: 'system',
            agentId: 'default-system-agent',
            propagate: true,
            scope: { tenant: 'all', region: 'all' },
          },
        },
      });
      const agent = engine === 'durable' ? createDurableAgent({ agent: base, pubsub }) : base;
      const mastra = new Mastra({ agents: {}, logger: false, pubsub, server: { fga: fgaProvider } });
      (agent as any).__registerMastra(mastra);
      // A narrower actor: it must not pick up the default's `propagate` or its other scope keys.
      const callActor = { actorKind: 'system' as const, agentId: 'narrow-agent', scope: { tenant: 'acme' } };
      const requestContext = new RequestContext();
      requestContext.set('organizationId', 'org-1');

      try {
        await expect((agent as any)[method]('test', { requestContext, actor: callActor })).rejects.toThrow(
          FGADeniedError,
        );
        expect(requireActor).toHaveBeenCalledWith(
          callActor,
          expect.objectContaining({ resource: { type: 'agent', id: 'test-agent' } }),
        );
      } finally {
        await mastra.stopWorkers?.();
        await pubsub.close();
      }
    },
  );

  it.each(['resumeStream', 'resumeGenerate'] as const)(
    'plain %s() authorizes the actor the call passed, not one merged with the default actor',
    async method => {
      const requireActor = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(new FGADeniedError(null, { type: 'agent', id: 'test-agent' }, 'agents:execute'));
      const fgaProvider = { ...createMockFGAProvider(true), requireActor };
      const lookup = createTool({
        id: 'lookup',
        description: 'Looks something up',
        inputSchema: z.object({ query: z.string() }),
        requireApproval: true,
        execute: async () => ({ found: true }),
      });
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{"query":"a"}' },
            { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] as any[]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        }),
      });
      const agent = new Agent({
        id: 'test-agent',
        name: 'test-agent',
        instructions: 'test',
        model,
        tools: { lookup },
        defaultOptions: {
          actor: {
            actorKind: 'system',
            agentId: 'default-system-agent',
            propagate: true,
            scope: { tenant: 'all', region: 'all' },
          },
        },
      });
      new Mastra({
        agents: { 'test-agent': agent },
        logger: false,
        storage: new InMemoryStore(),
        server: { fga: fgaProvider },
      });
      const requestContext = new RequestContext();
      requestContext.set('organizationId', 'org-1');
      const suspended = await agent.stream('test', { requestContext });
      await suspended.consumeStream();
      expect(await suspended.finishReason).toBe('suspended');

      const callActor = { actorKind: 'system' as const, agentId: 'narrow-agent', scope: { tenant: 'acme' } };
      await expect(
        agent[method](
          { approved: true },
          { runId: suspended.runId, toolCallId: 'call-1', requestContext, actor: callActor },
        ),
      ).rejects.toThrow(FGADeniedError);
      expect(requireActor).toHaveBeenLastCalledWith(
        callActor,
        expect.objectContaining({ resource: { type: 'agent', id: 'test-agent' } }),
      );
    },
  );

  it('forwards trusted resume context and the tool-call label', async () => {
    const pubsub = new EventEmitterPubSub();
    const base = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: createMockModel() });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const output = { fullStream: new ReadableStream() };
    const resume = vi.spyOn(durableAgent, 'resume').mockResolvedValue({ output } as any);
    const requestContext = new RequestContext();
    const actor = { actorKind: 'system' as const, agentId: 'approval-agent' };

    try {
      await expect(
        durableAgent.resumeStream({ approved: true }, {
          runId: 'run-1',
          toolCallId: 'tool-call-1',
          requestContext,
          memory: { resource: 'resource-1' },
          actor,
        } as any),
      ).resolves.toBe(output);
      expect(resume).toHaveBeenCalledWith(
        'run-1',
        { approved: true },
        expect.objectContaining({ toolCallId: 'tool-call-1', requestContext, actor }),
      );
    } finally {
      await pubsub.close();
    }
  });

  it.each([
    ['approveToolCallGenerate', true],
    ['declineToolCallGenerate', false],
  ] as const)('%s uses the durable generate resume signature', async (method, approved) => {
    const pubsub = new EventEmitterPubSub();
    const base = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: createMockModel() });
    const durableAgent = createDurableAgent({ agent: base, pubsub });
    const resumeGenerate = vi.spyOn(durableAgent, 'resumeGenerate').mockResolvedValue({ text: 'ok' } as any);

    try {
      await (durableAgent as any)[method]({ runId: 'run-1', toolCallId: 'tool-call-1' });
      expect(resumeGenerate).toHaveBeenCalledWith(
        { approved },
        expect.objectContaining({ runId: 'run-1', toolCallId: 'tool-call-1' }),
      );
    } finally {
      await pubsub.close();
    }
  });
});

describe('Agent FGA with a real Mastra instance', () => {
  // The agentic loop runs as internal workflows. Its nested iteration workflow
  // used to be FGA-checked as `workflow:executionWorkflow`, so a user granted
  // only `agents:execute` on the agent was denied on every call.
  it('lets a user with only agents:execute on the agent generate a response', async () => {
    const grants = new Set(['user-1:agent:test-agent:agents:execute']);
    const fgaProvider: IFGAProvider = {
      check: vi.fn(),
      require: vi.fn(async (user: any, { resource, permission }: any) => {
        if (!grants.has(`${user?.id}:${resource.type}:${resource.id}:${permission}`)) {
          throw new FGADeniedError(user, resource, permission);
        }
      }),
      filterAccessible: vi.fn(),
    };
    const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'test', model: createMockModel() });
    const mastra = new Mastra({
      logger: false,
      storage: new InMemoryStore(),
      agents: { agent },
      server: { fga: fgaProvider },
    });

    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'user-1' });
    const result = await mastra.getAgent('agent').generate('hi', { requestContext });

    expect(result.text).toBe('ok');
  });
});
