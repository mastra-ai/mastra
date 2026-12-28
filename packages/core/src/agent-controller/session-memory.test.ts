import { createOpenAI } from '@ai-sdk/openai-v5';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../agent';
import { useLoopScenarioAimock } from '../loop/test-utils/aimock/aimock-scenario';
import type { MastraMemory } from '../memory';
import { MockMemory } from '../memory/mock';
import { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage/mock';
import { AgentController } from './agent-controller';
import type { AgentControllerRequestContext } from './types';

// Resolve memory before an actor turn without losing the destination's dynamic settings.
describe('Session.getMemory', () => {
  const getMock = useLoopScenarioAimock();
  const controllers: AgentController<{ lastMessages: number }>[] = [];
  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.destroy();
  });

  function setup(disabled = false) {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Remembered the destination.' });
    const storage = new InMemoryStore();
    const resolved: { memory: MastraMemory; resourceId: string; threadId: string | undefined; caller: unknown }[] = [];
    const cached = new Map<string, MockMemory>();
    const factory = async ({ requestContext }: { requestContext: RequestContext }) => {
      const context = requestContext.get('controller') as AgentControllerRequestContext<{ lastMessages: number }>;
      const lastMessages = context.getState().lastMessages;
      const key = `${context.resourceId}:${context.threadId}:${lastMessages}`;
      let memory = cached.get(key);
      if (!memory) {
        memory = new MockMemory({ storage, options: { lastMessages, semanticRecall: false } });
        cached.set(key, memory);
      }
      resolved.push({
        memory,
        resourceId: context.resourceId,
        threadId: context.threadId,
        caller: requestContext.get('caller'),
      });
      return memory;
    };
    const agent = new Agent({
      id: 'effective-memory-agent',
      name: 'effective-memory-agent',
      instructions: 'Answer the destination.',
      model: createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` })('gpt-4o-mini'),
    });
    const controller = new AgentController({
      id: 'effective-memory-controller',
      storage,
      memory: disabled ? undefined : factory,
      initialState: { lastMessages: 7 },
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    controllers.push(controller);
    return { controller, resolved, llm, factory };
  }

  it('returns the same destination-configured Memory as the next turn without calling a provider', async () => {
    const { controller, resolved, llm } = setup();
    await controller.init();
    const session = await controller.createSession({
      id: 'destination',
      ownerId: 'owner',
      resourceId: 'destination-resource',
    });
    const requestContext = new RequestContext();
    requestContext.set('caller', 'destination-caller');
    await session.state.set({ lastMessages: 23 });
    const memory = await session.getMemory({ requestContext });
    expect(memory?.getMergedThreadConfig().lastMessages).toBe(23);
    expect(llm.getRequests()).toHaveLength(0);
    expect(session.run.isRunning()).toBe(false);
    resolved.length = 0;
    await session.sendMessage({ content: 'Use my destination memory.', requestContext });
    expect(llm.getRequests()).toHaveLength(1);
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.every(entry => entry.memory === memory && entry.caller === 'destination-caller')).toBe(true);
    expect(
      resolved.every(entry => entry.resourceId === 'destination-resource' && entry.threadId === session.thread.getId()),
    ).toBe(true);
  });

  it('keeps two resources and their effective settings separate on one controller', async () => {
    const { controller, llm, resolved } = setup();
    await controller.init();
    const source = await controller.createSession({ id: 'source', ownerId: 'owner', resourceId: 'source-resource' });
    const target = await controller.createSession({ id: 'target', ownerId: 'owner', resourceId: 'other-resource' });
    await source.state.set({ lastMessages: 3 });
    await target.state.set({ lastMessages: 31 });
    const sourceMemory = await source.getMemory();
    const targetMemory = await target.getMemory();
    expect(sourceMemory).not.toBe(targetMemory);
    expect(sourceMemory?.getMergedThreadConfig().lastMessages).toBe(3);
    expect(targetMemory?.getMergedThreadConfig().lastMessages).toBe(31);
    expect(await source.getMemory()).toBe(sourceMemory);
    expect(llm.getRequests()).toHaveLength(0);
    resolved.length = 0;
    await target.sendMessage({ content: 'Use only this resource memory.' });
    expect(llm.getRequests()).toHaveLength(1);
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.every(entry => entry.memory === targetMemory && entry.resourceId === 'other-resource')).toBe(true);
  });

  it('returns undefined when memory is disabled without a provider call', async () => {
    const { controller, llm } = setup(true);
    await controller.init();
    const session = await controller.createSession({ id: 'disabled', ownerId: 'owner' });
    expect(await session.getMemory()).toBeUndefined();
    expect(llm.getRequests()).toHaveLength(0);
  });

  it('uses a mode agent own memory when it overrides controller memory', async () => {
    const { factory, llm } = setup();
    const own = new MockMemory({ storage: new InMemoryStore(), options: { lastMessages: 41 } });
    const agent = new Agent({
      id: 'own-agent',
      name: 'own-agent',
      instructions: 'Answer.',
      model: 'openai/gpt-4o-mini',
      memory: own,
    });
    const other = new AgentController({
      id: 'own-controller',
      memory: factory,
      initialState: { lastMessages: 2 },
      modes: [{ id: 'own', name: 'Own', default: true, agent }],
    });
    controllers.push(other);
    await other.init();
    const session = await other.createSession({ id: 'own-session', ownerId: 'owner' });
    expect(await session.getMemory()).toBe(own);
    expect(llm.getRequests()).toHaveLength(0);
  });
});

describe('AgentController.resolveSessionMemory', () => {
  const controllers: AgentController[] = [];
  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.destroy();
  });

  /** Builds a controller with the given memory and one default mode. */
  function makeController(memory: ConstructorParameters<typeof AgentController>[0]['memory']) {
    const agent = new Agent({ id: 'memory-agent', name: 'memory-agent', instructions: 'Answer.', model: {} as any });
    const controller = new AgentController({
      id: 'session-memory-controller',
      storage: new InMemoryStore(),
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    controllers.push(controller);
    return controller;
  }

  it("hands a dynamic factory the caller's user without changing the caller's context", async () => {
    const memory = new MockMemory();
    const seen: RequestContext[] = [];
    const controller = makeController(({ requestContext }) => {
      seen.push(requestContext);
      return memory;
    });
    await controller.init();
    const session = await controller.createSession({ id: 'caller', ownerId: 'owner', resourceId: 'caller-resource' });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'user-1' });
    seen.length = 0;

    expect(await controller.resolveSessionMemory(session, requestContext)).toBe(memory);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(requestContext);
    expect(seen[0]!.get('user')).toEqual({ id: 'user-1' });
    expect(requestContext.get('controller')).toBeUndefined();
  });
});
