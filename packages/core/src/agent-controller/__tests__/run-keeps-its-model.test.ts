import { EventEmitter } from 'node:events';

import { createOpenAI } from '@ai-sdk/openai-v5';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { LeasePubSub } from '../../agent/__tests__/thread-stream-test-utils';
import { createEventedAgent } from '../../agent/durable';
import type { ToolsInput } from '../../agent/types';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { anyToolResult, useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent, AgentControllerRequestContext } from '../types';

const getMock = useLoopScenarioAimock();

/** One bus for both servers. Every event is a JSON copy and reports cross-process delivery, as Redis Streams does. */
class SharedSerializingPubSub extends EventEmitterPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }

  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

// COR-1702: the server that starts a run resolves its model once. A server that runs a later step
// without the run in memory rebuilds it, and used to read the model, and anything the host resolved,
// from the thread as it was by then. A switch made after the run started gave that server's steps
// the new model, so one run answered with two.
//
// With a static model nothing reads the session's model before the run is saved, and a step on the
// other server still has to see the one the run started with.
it.each([
  ['an agent whose model function reads the selection', false],
  ['an agent with a static model', true],
])(
  'a run started before a model switch keeps its model on another server: %s',
  async (_agent, staticModel) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Done.' });
    const provider = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const storage = new InMemoryStore();
    const cache = new InMemoryServerCache();
    const bus = new EventEmitter();

    /** What the agent's model function read on each server, in call order. */
    const resolutions: Array<{ server: string; modelId: string; route: unknown }> = [];
    /** The session model each model step read, with the server that ran the step. */
    const stepsRead: string[] = [];
    let routesResolved = 0;
    let beforeTheWorkerRebuildsTheRun: (() => Promise<void>) | undefined;

    const createServer = (server: 'origin' | 'worker') => {
      const pubsub = new SharedSerializingPubSub(bus);
      const agent = new Agent({
        id: 'coder',
        name: 'Coder',
        instructions: 'Answer.',
        // Stands in for a host model function: it reads the session's selection, and resolves a
        // route once per run that the other server must reuse rather than resolve again.
        model: staticModel
          ? provider('static-model')
          : ({ requestContext }) => {
              const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
              if (!controller) return provider('no-session');
              if (controller.runPins && controller.runPins.get('route') === undefined) {
                controller.runPins.set('route', `route ${++routesResolved} resolved on ${server}`);
              }
              const { modelId } = controller.session;
              resolutions.push({ server, modelId, route: controller.runPins?.get('route') });
              return provider(modelId);
            },
        memory: new MockMemory({ storage }),
        durable: { executionEngine: 'evented' },
        inputProcessors: [
          {
            id: 'step-model',
            processInputStep: async ({ requestContext }) => {
              const controller = requestContext?.get('controller') as AgentControllerRequestContext | undefined;
              stepsRead.push(`${server} read ${controller?.session.modelId}`);
            },
          },
        ],
      });
      const controller = new AgentController({
        id: 'coding',
        workspace: createMockWorkspace(),
        modes: [{ id: 'build', name: 'Build', default: true, agent, defaultModelId: 'run-model' }],
      });
      // Runs when a server rebuilds a session for a run it does not hold, before it reads the thread.
      controller.onSessionCreated(
        async (_session, { restored }) => {
          if (restored) await beforeTheWorkerRebuildsTheRun?.();
        },
        { workerRestore: true },
      );
      const mastra = new Mastra({
        agents: { agent },
        agentControllers: { controller },
        storage,
        cache,
        pubsub,
        logger: false,
        ...(server === 'origin' ? { workers: false as const } : {}),
      });
      return { controller, mastra, pubsub };
    };

    // The origin accepts the request and runs no steps; the worker runs every step.
    const origin = createServer('origin');
    const worker = createServer('worker');
    /** The model each chat request of the last run was sent to. */
    let counted = 0;
    const modelsCalled = () => {
      const requests = llm.getRequests().slice(counted);
      counted += requests.length;
      return requests.map(request => (request.body as { model?: string }).model);
    };
    const readOn = (server: string) => [
      ...new Set(resolutions.filter(r => r.server === server).map(r => `${r.modelId} / ${r.route}`)),
    ];

    await origin.controller.init();
    await worker.controller.init();
    const session = await origin.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
    await session.thread.create();

    await worker.mastra.startWorkers();
    try {
      // The user picks another model once the run has started, before the worker takes its first step.
      beforeTheWorkerRebuildsTheRun = async () => {
        beforeTheWorkerRebuildsTheRun = undefined;
        await session.model.switch('switched-model');
      };
      await session.sendMessage({ content: 'Say done.' });

      expect(session.model.get()).toBe('switched-model');
      expect(stepsRead).toEqual(['worker read run-model']);
      if (!staticModel) {
        expect(modelsCalled()).toEqual(['run-model']);
        expect(readOn('origin')).toEqual(['run-model / route 1 resolved on origin']);
        // Not empty: the worker rebuilt the run and resolved the model itself.
        expect(readOn('worker')).toEqual(['run-model / route 1 resolved on origin']);
      }

      // The switch applies from the next run, on both servers, with a route of its own.
      resolutions.length = 0;
      stepsRead.length = 0;
      await session.sendMessage({ content: 'Again.' });

      expect(stepsRead).toEqual(['worker read switched-model']);
      if (!staticModel) {
        expect(modelsCalled()).toEqual(['switched-model']);
        expect(readOn('origin')).toEqual(['switched-model / route 2 resolved on origin']);
        expect(readOn('worker')).toEqual(['switched-model / route 2 resolved on origin']);
      }
    } finally {
      await worker.mastra.stopWorkers();
      await origin.mastra.shutdown();
      await worker.mastra.shutdown();
      await origin.pubsub.close();
      await worker.pubsub.close();
    }
  },
  30_000,
);

// A server that resumes a parked run it does not hold in memory prepares the run again, and used to
// resolve the model from the session's current selection. With the run's own model saved in its
// binding, that server has to read it too: otherwise it would answer with the new model while a
// server rebuilding one of the run's steps answers with the old one.
it('a parked run resumed by another server after a model switch continues on its model', async () => {
  const llm = getMock();
  llm.on({ endpoint: 'chat', predicate: anyToolResult }, { content: 'Plan agent finished.' });
  llm.on(
    { endpoint: 'chat' },
    { toolCalls: [{ id: 'plan-call', name: 'submit_plan', arguments: { path: 'plan.md' } }] },
  );
  const provider = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  const cache = new InMemoryServerCache();
  // Keeps the thread's events, so the second server reads the parked run's suspension back.
  const firstPubSub = new LeasePubSub();
  firstPubSub.retain = true;
  firstPubSub.delayBacklog = true;

  /** The route each server's model function read from the run's pins, having pinned its own when none was there. */
  const routesRead: string[] = [];

  const createServer = (server: 'first' | 'second', pubsub: LeasePubSub) => {
    const plan = new Agent<'planner', ToolsInput, unknown>({
      id: 'planner',
      name: 'Planner',
      instructions: 'Create a plan.',
      model: ({ requestContext }) => {
        const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
        if (!controller) return provider('no-session');
        if (controller.runPins && controller.runPins.get('route') === undefined) {
          controller.runPins.set('route', `resolved on ${server}`);
        }
        routesRead.push(`${server} read ${controller.runPins?.get('route')}`);
        return provider(controller.session.modelId);
      },
      memory: new MockMemory({ storage }),
    });
    const build = new Agent({
      id: 'builder',
      name: 'Builder',
      instructions: 'Implement plans.',
      model: provider('build-model'),
      memory: new MockMemory({ storage }),
    });
    const planner = createEventedAgent({ agent: plan, cache, pubsub });
    const controller = new AgentController({
      id: 'parked-run-model',
      workspace: createMockWorkspace(),
      modes: [
        {
          id: 'plan',
          name: 'Plan',
          default: true,
          transitionsTo: 'build',
          agent: planner,
          defaultModelId: 'run-model',
        },
        { id: 'build', name: 'Build', agent: build },
      ],
    });
    const mastra = new Mastra({
      agents: { planner, builder: build },
      agentControllers: { controller },
      storage,
      cache,
      pubsub,
      logger: false,
    });
    return { controller, mastra };
  };

  const first = createServer('first', firstPubSub);
  await first.controller.init();
  const session = await first.controller.createSession({ id: 'planning', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  await session.permissions.setForTool({ toolName: 'submit_plan', policy: 'allow' });
  const events: AgentControllerEvent[] = [];
  const output = () =>
    events
      .flatMap(event =>
        event.type === 'message_update' && event.event.type === 'text-delta' ? [event.event.delta] : [],
      )
      .join('');

  await first.mastra.startWorkers();
  let second: ReturnType<typeof createServer> | undefined;
  try {
    await session.sendMessage({ content: 'Create a plan.' });
    const parked = session.suspensions.get({ toolCallId: 'plan-call' });
    if (!parked) throw new Error('Expected the run to park on the plan');

    // While the plan waits, the user picks another model. The answer then reaches a server that
    // never held the run: a fresh process on the same storage and stream backend.
    await session.model.switch('switched-model');
    const threadId = session.thread.requireId();
    session.thread.detachFromCurrent();

    second = createServer('second', firstPubSub.restart());
    expect(second.mastra.__getRunScope(parked.runId)).toBeUndefined();
    const observer = await second.controller.createSession({
      id: 'observer',
      ownerId: 'owner',
      resourceId: 'resource',
      createInitialThread: false,
    });
    const unsubscribe = observer.subscribe(event => events.push(event));
    try {
      await second.mastra.startWorkers();
      await observer.thread.switch({ threadId });
      expect(observer.model.get()).toBe('switched-model');
      await vi.waitFor(
        () => {
          expect(events).toContainEqual(expect.objectContaining({ type: 'tool_suspended', toolCallId: 'plan-call' }));
        },
        { timeout: 10_000 },
      );
      events.length = 0;
      await observer.respondToToolSuspension({ toolCallId: 'plan-call', resumeData: { action: 'approved' } });
      await vi.waitFor(
        () => {
          expect(events.filter(event => event.type === 'error').map(event => event.error.message)).toEqual([]);
          expect(output()).toBe('Plan agent finished.');
        },
        { timeout: 10_000 },
      );
    } finally {
      unsubscribe();
      observer.thread.detachFromCurrent();
    }

    // The call that parked the run and the one that continued it after the approval.
    expect(llm.getRequests().map(request => (request.body as { model?: string }).model)).toEqual([
      'run-model',
      'run-model',
    ]);
    // The second server resolved the model itself, with what the first one pinned for the run.
    expect([...new Set(routesRead)]).toEqual(['first read resolved on first', 'second read resolved on first']);
  } finally {
    await second?.mastra.stopWorkers();
    await first.mastra.stopWorkers();
    await second?.mastra.shutdown();
    await first.mastra.shutdown();
  }
}, 30_000);

// The run after the one that was switched away from is a new run and takes the switch, however it
// starts. Each of these starts it from something built for, or copied from, the earlier run:
// - a session follow-up has its options built while the earlier run is in progress;
// - a message queued on the agent with no options of its own inherits the active run's;
// - a finished background task wakes the thread with a copy of the request context of the run
//   that dispatched it.
// A model fixed when options were built, or kept in a request context that a later run reuses,
// would give that run the model selected before the switch.
describe.each(['default', 'evented'] as const)('the run after a model switch (%s engine)', engine => {
  it.each([
    'a follow-up queued by the session during the run',
    'a message queued on the agent during the run',
    'a background task of the run that finishes after it',
  ] as const)('takes the new model: %s', startedBy => runAfterSwitch(engine, startedBy), 30_000);
});

async function runAfterSwitch(
  engine: 'default' | 'evented',
  startedBy:
    | 'a follow-up queued by the session during the run'
    | 'a message queued on the agent during the run'
    | 'a background task of the run that finishes after it',
) {
  const llm = getMock();
  llm.on({ endpoint: 'chat' }, { content: 'Done.' });
  const provider = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  let whileTheFirstRunIsInItsStep: (() => Promise<void>) | undefined;
  let firstRunRequestContext: RequestContext | undefined;
  const agent = new Agent({
    id: 'coder',
    name: 'Coder',
    instructions: 'Answer.',
    model: ({ requestContext }) => {
      const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
      return provider(controller?.session.modelId || 'no-session');
    },
    memory: new MockMemory({ storage }),
    ...(engine === 'evented' && { durable: { executionEngine: 'evented' as const } }),
    inputProcessors: [
      {
        id: 'first-run-step',
        // Runs in each model step, once the run is registered as the thread's active run.
        processInputStep: async ({ requestContext }) => {
          firstRunRequestContext ??= requestContext;
          await whileTheFirstRunIsInItsStep?.();
        },
      },
    ],
  });
  const controller = new AgentController({
    id: 'coding',
    workspace: createMockWorkspace(),
    modes: [{ id: 'build', name: 'Build', default: true, agent, defaultModelId: 'run-model' }],
  });
  const mastra = new Mastra({
    agents: { agent },
    agentControllers: { controller },
    storage,
    ...(engine === 'evented' && { cache: new InMemoryServerCache(), pubsub: new EventEmitterPubSub() }),
    logger: false,
  });
  await controller.init();
  const session = await controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  const modelsCalled = () => llm.getRequests().map(request => (request.body as { model?: string }).model);

  const thread = { threadId: session.thread.requireId(), resourceId: 'resource' };

  if (engine === 'evented') await mastra.startWorkers();
  try {
    // With the first run under way, the next one is queued and then the user picks another model.
    whileTheFirstRunIsInItsStep = async () => {
      whileTheFirstRunIsInItsStep = undefined;
      if (startedBy === 'a follow-up queued by the session during the run') {
        await session.followUp({ content: 'And then?' });
      }
      if (startedBy === 'a message queued on the agent during the run') {
        await agent.queueMessage('And then?', thread).accepted;
      }
      await session.model.switch('switched-model');
    };
    await session.sendMessage({ content: 'Say done.' });

    if (startedBy === 'a background task of the run that finishes after it') {
      await agent.__notifyBackgroundTaskFinished({
        ...thread,
        taskId: 'task-1',
        toolCallId: 'call-1',
        toolName: 'research',
        status: 'completed',
        requestContext: firstRunRequestContext,
      });
    }

    await vi.waitFor(() => expect(modelsCalled()).toHaveLength(2), { timeout: 10_000 });
    expect(modelsCalled()).toEqual(['run-model', 'switched-model']);
  } finally {
    if (engine === 'evented') await mastra.stopWorkers();
    await mastra.shutdown();
  }
}

// Shipyard: a session the host started on its own default model (the user's pack) answered with the
// mode's built-in model once it opened a thread with no saved model. Binding the thread replaced the
// host's default with the mode's, and the run pinned that model on every server.
it("a run on a thread with no saved model uses the host's default model on every server", async () => {
  const llm = getMock();
  llm.on({ endpoint: 'chat' }, { content: 'Done.' });
  const provider = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  const cache = new InMemoryServerCache();
  const bus = new EventEmitter();

  const createServer = (server: 'origin' | 'worker') => {
    const pubsub = new SharedSerializingPubSub(bus);
    const agent = new Agent({
      id: 'coder',
      name: 'Coder',
      instructions: 'Answer.',
      model: ({ requestContext }) => {
        const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
        return provider(controller?.session.modelId ?? 'no-session');
      },
      memory: new MockMemory({ storage }),
      durable: { executionEngine: 'evented' },
    });
    const controller = new AgentController({
      id: 'coding',
      workspace: createMockWorkspace(),
      modes: [{ id: 'build', name: 'Build', default: true, agent, defaultModelId: 'mode-model' }],
    });
    // As Factory does with the user's default: create only, so a session rebuilt on the worker has no host default.
    controller.onSessionCreated(
      async session => {
        session.model.setDefault({ modelId: 'host-model' });
      },
      { blocking: true },
    );
    const mastra = new Mastra({
      agents: { agent },
      agentControllers: { controller },
      storage,
      cache,
      pubsub,
      logger: false,
      ...(server === 'origin' ? { workers: false as const } : {}),
    });
    return { controller, mastra, pubsub };
  };

  const origin = createServer('origin');
  const worker = createServer('worker');
  await origin.controller.init();
  await worker.controller.init();
  const session = await origin.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  const memory = await storage.getStore('memory');
  const now = new Date();
  await memory!.saveThread({
    thread: { id: 'unsaved', resourceId: 'resource', title: '', createdAt: now, updatedAt: now, metadata: {} },
  });

  await worker.mastra.startWorkers();
  try {
    await session.thread.switch({ threadId: 'unsaved' });
    expect(session.model.get()).toBe('host-model');

    await session.sendMessage({ content: 'Say done.' });

    expect(llm.getRequests().map(request => (request.body as { model?: string }).model)).toEqual(['host-model']);
  } finally {
    await worker.mastra.stopWorkers();
    await origin.mastra.shutdown();
    await worker.mastra.shutdown();
    await origin.pubsub.close();
    await worker.pubsub.close();
  }
}, 30_000);
