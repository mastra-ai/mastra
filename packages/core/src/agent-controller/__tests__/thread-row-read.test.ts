import { describe, expect, it } from 'vitest';
import { Agent } from '../../agent';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';

function createController(memory: () => MockMemory) {
  const agent = new Agent({
    id: 'thread-row-agent',
    name: 'Thread row agent',
    instructions: 'Answer directly.',
    model: new MastraLanguageModelV2Mock({}),
  });
  return new AgentController({
    workspace: createMockWorkspace(),
    id: 'thread-row-controller',
    storage: new InMemoryStore(),
    memory,
    modes: [{ id: 'default', name: 'Default', default: true, defaultModelId: 'openai/gpt-5.5', agent }],
  });
}

describe('AgentController thread row reads', () => {
  it('reads a controller thread row without resolving a memory factory that needs a caller', async () => {
    // The host's factory resolves fine while a run has bound its caller and
    // throws without one, like a tenant credential policy.
    let callerBound = true;
    let factoryCallsWithoutCaller = 0;
    const memory = new MockMemory();
    const controller = createController(() => {
      if (callerBound) return memory;
      factoryCallsWithoutCaller++;
      throw new Error('Tenant model credential policy could not be resolved: the request has no authenticated user.');
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-a', ownerId: 'owner-a' });
    const threadId = session.thread.getId()!;
    callerBound = false;

    const row = await session.thread.getById({ threadId });

    expect(row?.id).toBe(threadId);
    expect(factoryCallsWithoutCaller).toBe(0);
  });

  it('treats a controller storage miss as a miss without resolving a memory factory that needs a caller', async () => {
    let callerBound = true;
    let factoryCallsWithoutCaller = 0;
    const memory = new MockMemory();
    const controller = createController(() => {
      if (callerBound) return memory;
      factoryCallsWithoutCaller++;
      throw new Error('Tenant model credential policy could not be resolved: the request has no authenticated user.');
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-a', ownerId: 'owner-a' });
    callerBound = false;

    await expect(session.thread.getById({ threadId: 'not-created-yet' })).resolves.toBeNull();
    expect(factoryCallsWithoutCaller).toBe(0);
  });

  it('lists a controller thread messages without resolving a memory factory that needs a caller', async () => {
    let callerBound = true;
    let factoryCallsWithoutCaller = 0;
    const memory = new MockMemory();
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: 'thread-row-agent',
      name: 'Thread row agent',
      instructions: 'Answer directly.',
      model: new MastraLanguageModelV2Mock({}),
    });
    const controller = new AgentController({
      workspace: createMockWorkspace(),
      id: 'thread-row-controller',
      storage,
      memory: () => {
        if (callerBound) return memory;
        factoryCallsWithoutCaller++;
        throw new Error('Tenant model credential policy could not be resolved: the request has no authenticated user.');
      },
      modes: [{ id: 'default', name: 'Default', default: true, defaultModelId: 'openai/gpt-5.5', agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-a', ownerId: 'owner-a' });
    const threadId = session.thread.getId()!;
    const thread = await session.thread.getById({ threadId });
    const memoryStore = await storage.getStore('memory');
    await memoryStore!.saveMessages({
      messages: [1, 2, 3].map(n => ({
        id: `m${n}`,
        threadId,
        resourceId: thread!.resourceId,
        role: 'user' as const,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: `message ${n}` }] },
      })),
    });
    callerBound = false;

    const all = await session.thread.listMessages({ threadId });
    const latest = await session.thread.listMessages({ threadId, limit: 2 });

    expect(all.map(message => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(latest.map(message => message.id)).toEqual(['m2', 'm3']);
    expect(factoryCallsWithoutCaller).toBe(0);
  });

  it('renames a thread whose stored metadata carries the memory token limiter boundary', async () => {
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: 'thread-row-agent',
      name: 'Thread row agent',
      instructions: 'Answer directly.',
      model: new MastraLanguageModelV2Mock({}),
    });
    const controller = new AgentController({
      workspace: createMockWorkspace(),
      id: 'thread-row-controller',
      storage,
      memory: () => new MockMemory(),
      modes: [{ id: 'default', name: 'Default', default: true, defaultModelId: 'openai/gpt-5.5', agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-a', ownerId: 'owner-a' });
    const threadId = session.thread.getId()!;
    const limiter = { createdAt: '2026-12-01T00:00:00.000Z', messageIds: ['m1'], maxTokens: 300 };
    const memoryStore = await storage.getStore('memory');
    const stored = await memoryStore!.getThreadById({ threadId });
    await memoryStore!.saveThread({
      thread: { ...stored!, metadata: { ...stored!.metadata, memoryTokenLimiter: limiter } },
    });

    await session.thread.rename({ title: 'Renamed' });

    const renamed = await memoryStore!.getThreadById({ threadId });
    expect(renamed?.title).toBe('Renamed');
    expect(renamed?.metadata?.memoryTokenLimiter).toEqual(limiter);
  });
});
