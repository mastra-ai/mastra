import { describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../events';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage/mock';
import { createTestAgent, createTestController } from './test-utils';

describe('AgentController ↔ Mastra registration', () => {
  it('uses its own internal Mastra when standalone', async () => {
    const controller = createTestController({ storage: new InMemoryStore() });
    await controller.init();

    const mastra = controller.getMastra();
    expect(mastra).toBeInstanceOf(Mastra);
  });

  it('configures background tasks on its standalone internal Mastra', async () => {
    const controller = createTestController({
      storage: new InMemoryStore(),
      backgroundTasks: { enabled: true },
    });
    await controller.init();

    expect(controller.getMastra()?.backgroundTaskManager).toBeDefined();
  });

  it('uses the parent Mastra when registered on one', async () => {
    const controller = createTestController({ storage: new InMemoryStore() });

    const mastra = new Mastra({ agentControllers: { code: controller } });

    // Registered before init(): getMastra() resolves to the parent immediately.
    expect(controller.getMastra()).toBe(mastra);
    expect(mastra.getAgentController('code')).toBe(controller);

    // init() must not replace the parent Mastra with a fresh internal one.
    await controller.init();
    expect(controller.getMastra()).toBe(mastra);
  });

  it('hosts multiple independent controllers keyed by id', async () => {
    const code = createTestController({ id: 'code-controller', storage: new InMemoryStore() });
    const support = createTestController({
      id: 'support-controller',
      storage: new InMemoryStore(),
      agent: createTestAgent({ id: 'support-agent', name: 'support-agent' }),
    });

    const mastra = new Mastra({ agentControllers: { code, support } });

    expect(mastra.getAgentController('code')).toBe(code);
    expect(mastra.getAgentController('support')).toBe(support);
    expect(Object.keys(mastra.listAgentControllers())).toEqual(['code', 'support']);

    // getAgentControllerById resolves by the AgentController's own `id` (not the registration key).
    expect(mastra.getAgentControllerById('code-controller')).toBe(code);
    expect(mastra.getAgentControllerById('support-controller')).toBe(support);
    // The registration key is not a valid id lookup, but falls back to a key match.
    expect(mastra.getAgentControllerById('code')).toBe(code);

    // Each controller resolves to the same parent Mastra but stays independent.
    expect(code.getMastra()).toBe(mastra);
    expect(support.getMastra()).toBe(mastra);
    expect(code).not.toBe(support);
  });

  it('registers each controller backing agent on the parent Mastra', async () => {
    const controller = createTestController({ storage: new InMemoryStore() });
    const mastra = new Mastra({ agentControllers: { code: controller } });

    await controller.init();

    // The default mode's agent should be registered on the parent Mastra,
    // reachable by its id, so the parent owns the agent surface.
    const agent = mastra.getAgentById('test-agent');
    expect(agent).toBeDefined();
  });

  it('keeps backing agents off the parent Mastra when registerAgents is false', async () => {
    const storage = new InMemoryStore();
    const agent = createTestAgent();
    const controller = createTestController({ agent, storage, registerAgents: false });
    const mastra = new Mastra({ logger: false, storage, agentControllers: { code: controller } });

    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    await session.thread.create();

    expect(mastra.listAgents()).toEqual({});
    expect(() => mastra.getAgentById('test-agent')).toThrow();
    expect(agent.getMastraInstance()).toBe(mastra);
  });

  it("keeps an application's agent on the application's pubsub when a standalone controller takes it", async () => {
    const agent = createTestAgent();
    const app = new Mastra({ logger: false, agents: { agent }, pubsub: new EventEmitterPubSub() });
    const controller = createTestController({ agent });
    await controller.init();
    await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    expect(agent.getMastraInstance()).toBe(controller.getMastra());
    expect(agent.getPubSub()).toBe(app.pubsub);
  });

  it('keeps every backing agent on the application pubsub when one of them belongs to the application', async () => {
    const appAgent = createTestAgent({ id: 'app-agent', name: 'app-agent' });
    const freshAgent = createTestAgent({ id: 'fresh-agent', name: 'fresh-agent' });
    const app = new Mastra({ logger: false, agents: { appAgent }, pubsub: new EventEmitterPubSub() });
    const controller = createTestController({
      modes: [
        { id: 'fresh', name: 'Fresh', default: true, agent: freshAgent },
        { id: 'app', name: 'App', agent: appAgent },
      ],
    });
    await controller.init();

    expect(freshAgent.getMastraInstance()).toBe(controller.getMastra());
    expect(freshAgent.getPubSub()).toBe(app.pubsub);
    expect(appAgent.getPubSub()).toBe(app.pubsub);
  });

  it("keeps the controller's own pubsub on an application's agent it takes", async () => {
    const agent = createTestAgent();
    new Mastra({ logger: false, agents: { agent }, pubsub: new EventEmitterPubSub() });
    const pubsub = new EventEmitterPubSub();
    const controller = createTestController({ agent, pubsub });
    await controller.init();

    expect(agent.getPubSub()).toBe(pubsub);
  });

  it("moves its agent to the parent's pubsub when registered on a parent after a standalone init", async () => {
    const storage = new InMemoryStore();
    const agent = createTestAgent();
    const controller = createTestController({ agent, storage });
    await controller.init();
    const internal = controller.getMastra()!;
    expect(agent.getMastraInstance()).toBe(internal);

    const parent = new Mastra({
      logger: false,
      storage,
      pubsub: new EventEmitterPubSub(),
      agentControllers: { code: controller },
    });
    await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    expect(agent.getMastraInstance()).toBe(parent);
    expect(agent.getPubSub()).toBe(parent.pubsub);
  });

  it("moves its agent to the parent's pubsub when registered on a parent after starting on an application's bus", async () => {
    const storage = new InMemoryStore();
    const appAgent = createTestAgent({ id: 'app-agent', name: 'app-agent' });
    const freshAgent = createTestAgent({ id: 'fresh-agent', name: 'fresh-agent' });
    const app = new Mastra({ logger: false, agents: { appAgent }, pubsub: new EventEmitterPubSub() });
    const controller = createTestController({
      storage,
      modes: [
        { id: 'fresh', name: 'Fresh', default: true, agent: freshAgent },
        { id: 'app', name: 'App', agent: appAgent },
      ],
    });
    await controller.init();
    expect(freshAgent.getPubSub()).toBe(app.pubsub);

    const parent = new Mastra({
      logger: false,
      storage,
      pubsub: new EventEmitterPubSub(),
      agentControllers: { code: controller },
    });
    await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    expect(freshAgent.getMastraInstance()).toBe(parent);
    expect(freshAgent.getPubSub()).toBe(parent.pubsub);
  });

  it('returns undefined from getAgentController/getAgentControllerById when no controller is registered', () => {
    const mastra = new Mastra({});
    expect(mastra.getAgentController('code')).toBeUndefined();
    expect(mastra.getAgentControllerById('code-controller')).toBeUndefined();
    expect(mastra.listAgentControllers()).toEqual({});
  });

  it('does not resolve inherited Object.prototype names as controllers', () => {
    const controller = createTestController({ id: 'code-controller', storage: new InMemoryStore() });
    const mastra = new Mastra({ agentControllers: { code: controller } });

    for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(mastra.getAgentController(key)).toBeUndefined();
      expect(mastra.getAgentControllerById(key)).toBeUndefined();
      expect(mastra.getHarness(key)).toBeUndefined();
    }

    // Registered keys and ids keep resolving.
    expect(mastra.getAgentController('code')).toBe(controller);
    expect(mastra.getAgentControllerById('code-controller')).toBe(controller);
    expect(mastra.getAgentControllerById('code')).toBe(controller);
  });

  it.each(['toString', '__proto__'])('resolves a controller registered under the inherited name %s', key => {
    const controller = createTestController({ id: 'code-controller', storage: new InMemoryStore() });
    const mastra = new Mastra({ agentControllers: { [key]: controller } });

    expect(mastra.getAgentController(key)).toBe(controller);
    expect(mastra.getAgentControllerById(key)).toBe(controller);
    expect(Object.keys(mastra.listAgentControllers())).toEqual([key]);
  });

  it('inherits the parent Mastra storage when registered', async () => {
    const parentStore = new InMemoryStore();
    // The controller is given a *different* store in its own config; once
    // registered it must read/write through the parent Mastra's store instead.
    const controller = createTestController({ storage: new InMemoryStore() });
    // Registering the controller wires it to the parent Mastra's storage.
    new Mastra({ agentControllers: { code: controller }, storage: parentStore });

    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();

    // The thread was persisted through the parent Mastra's store, not the
    // controller's own config.storage.
    const memory = await parentStore.getStore('memory');
    const persisted = await memory!.getThreadById({ threadId: thread.id });
    expect(persisted?.id).toBe(thread.id);
  });

  it('falls back to its own storage when standalone', async () => {
    const ownStore = new InMemoryStore();
    const controller = createTestController({ storage: ownStore });

    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();

    const memory = await ownStore.getStore('memory');
    const persisted = await memory!.getThreadById({ threadId: thread.id });
    expect(persisted?.id).toBe(thread.id);
  });

  // Backwards-compatibility: the deprecated `harnesses` config key and
  // `getHarness`/`getHarnessById`/`listHarnesses` accessors must keep resolving
  // to the same AgentController instances as their canonical replacements.
  it('supports the deprecated harnesses config key and getHarness* accessors', () => {
    const controller = createTestController({ id: 'code-controller', storage: new InMemoryStore() });
    const mastra = new Mastra({ harnesses: { code: controller } });

    expect(mastra.getHarness('code')).toBe(controller);
    expect(mastra.getHarness('code')).toBe(mastra.getAgentController('code'));
    expect(mastra.getHarnessById('code-controller')).toBe(controller);
    expect(mastra.listHarnesses()).toEqual(mastra.listAgentControllers());
  });
});
