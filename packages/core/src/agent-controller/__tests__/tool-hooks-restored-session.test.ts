import { createOpenAI } from '@ai-sdk/openai-v5';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { anyToolResult, useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerRequestContext } from '../types';

type State = { marker?: string };

const getMock = useLoopScenarioAimock();

/** Sends every event as JSON, like Redis Streams, so the step's `controller` entry loses its methods. */
class SerializingPubSub extends EventEmitterPubSub {
  /**
   * Reports cross-process delivery, as Redis Streams does. The event processor
   * then holds the run's scope for the whole run, so the rebuilt session is
   * reused across its steps as in production.
   */
  override get deliversAcrossProcesses(): boolean {
    return true;
  }

  /** Publishes a JSON copy of the event. */
  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/** Reads the marker through the controller entry a tool hook received. */
const markerSeenBy = (context: unknown) => {
  const { requestContext } = context as { requestContext: RequestContext };
  return (requestContext.get('controller') as AgentControllerRequestContext<State>).getState().marker;
};

// COR-1718: on the evented engine with a pubsub that JSON-copies events, a tool step runs under
// the nested workflow's run id, which the run registry does not know. The step executor then
// rebuilds the controller entry with `__restoreWorkerRequestContext`, which creates a new Session
// from `initialState` the first time in each process. Agent-level tool hooks receive that session,
// so state the app set after `createSession` is missing unless a `workerRestore` listener puts it back.
it('tool hooks see session state the app restores for a rebuilt session', async () => {
  const llm = getMock();
  llm.on({ endpoint: 'chat', predicate: anyToolResult }, { content: 'Done.' });
  llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'lookup-call', name: 'lookup', arguments: {} }] });
  const model = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  const seen: Array<[string, string | undefined]> = [];
  const agent = new Agent({
    id: 'worker-agent',
    name: 'Worker',
    instructions: 'Look things up.',
    model: model('gpt-4o-mini'),
    memory: new MockMemory({ storage }),
    durable: { executionEngine: 'evented' },
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'Look something up',
        inputSchema: z.object({}),
        execute: async () => ({ found: true }),
      }),
    },
    hooks: {
      beforeToolCall: ({ context }) => void seen.push(['before', markerSeenBy(context)]),
      afterToolCall: ({ context }) => void seen.push(['after', markerSeenBy(context)]),
    },
  });
  const controller = new AgentController<State>({
    id: 'tool-hooks',
    workspace: createMockWorkspace(),
    modes: [{ id: 'build', name: 'Build', default: true, agent }],
  });
  const mastra = new Mastra({
    agents: { agent },
    agentControllers: { controller },
    storage,
    cache: new InMemoryServerCache(),
    pubsub: new SerializingPubSub(),
    logger: false,
  });

  // Stands in for the session row an app would read the marker back from.
  const rows = new Map<string, string>();
  const restoreListenerCalls: boolean[] = [];
  controller.onSessionCreated(
    async (session, { restored }) => {
      restoreListenerCalls.push(restored);
      const marker = rows.get(session.identity.getId());
      // The hooks only see the marker if the rebuilt session is reported as restored.
      if (marker && restored) await session.state.set({ marker });
    },
    { workerRestore: true },
  );
  const plainListenerSessions: Array<[Session<State>, boolean]> = [];
  controller.onSessionCreated((session, { restored }) => void plainListenerSessions.push([session, restored]), {
    blocking: true,
  });

  await controller.init();
  const session = await controller.createSession({ id: 'hooks-session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  await session.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });
  // Set after createSession: a value in initialState would reach the rebuilt session anyway.
  await session.state.set({ marker: 'project-1' });
  rows.set('hooks-session', 'project-1');

  await mastra.startWorkers();
  try {
    await session.sendMessage({ content: 'Look it up.' });
  } finally {
    await mastra.stopWorkers();
  }

  expect(seen).toEqual([
    ['before', 'project-1'],
    ['after', 'project-1'],
  ]);
  // Listeners without the option keep their create-only behavior, such as tracking live sessions.
  expect(plainListenerSessions).toEqual([[session, false]]);
  // Once for `createSession`, then once for the run: the held run scope keeps the rebuilt session.
  // Exact because the run has one tool call. Parallel tool calls could restore at the same time,
  // before either stores its session, and run the listener more than once.
  expect(restoreListenerCalls).toEqual([false, true]);
}, 30_000);
