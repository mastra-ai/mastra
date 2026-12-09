import { createOpenAI } from '@ai-sdk/openai-v5';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import { DurableStepIds } from '../../agent/durable/constants';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { anyToolResult, useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { requestText } from '../../loop/test-utils/aimock/network-fixtures';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

const getMock = useLoopScenarioAimock();

/**
 * Sends every event as JSON and reports cross-process delivery, as Redis Streams does. Two
 * `Mastra` instances on one bus then coordinate as two servers would: the run's steps reach the
 * worker only through the bus, and an abort reaches it only over the run's control topic.
 */
class SerializingPubSub extends EventEmitterPubSub {
  /** Reports what Redis Streams reports, so runs are fenced and their scope is held. */
  override get deliversAcrossProcesses(): boolean {
    return true;
  }

  /** Publishes a JSON copy of the event. */
  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

// COR-1718: a worker restoring a run's controller context reads the thread only when it first
// builds the session, so the thread row disappearing no longer fails the next step there. Deleting
// the session's current thread must still end a run that runs on another server: the delete aborts
// the run, and the abort crosses to the worker over the run's control topic (COR-1677, #32031).
// A thread row removed without that abort, such as by a direct `memory.deleteThread`, is not stopped
// on a worker that already built the session; that is accepted, so it has no case here.
it('stops a run executing on another server when the user deletes its thread', async () => {
  const llm = getMock();
  const prompt = '[delete-thread-remote]';
  llm.on({ endpoint: 'chat', predicate: anyToolResult }, { content: 'The deleted thread continued.' });
  llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'call-1', name: 'wait_for_work', arguments: {} }] });
  const model = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  const pubsub = new SerializingPubSub();
  const cache = new InMemoryServerCache();
  const started = Promise.withResolvers<string | undefined>();
  const release = Promise.withResolvers<void>();

  /** One server: an agent on the evented engine and its controller, on the shared storage and bus. */
  const server = (options: { workers?: false } = {}) => {
    const agent = new Agent({
      id: 'remote-agent',
      name: 'Remote',
      instructions: 'Wait for work.',
      model: model('gpt-4o-mini'),
      memory: new MockMemory({ storage }),
      durable: { executionEngine: 'evented' },
      tools: {
        // Ignores its abort signal, so only the run's own stop can keep its result from continuing the run.
        wait_for_work: createTool({
          id: 'wait_for_work',
          description: 'Waits for external work',
          inputSchema: z.object({}),
          execute: async (_input, context) => {
            started.resolve(context?.runId ?? context?.agent?.runId);
            await release.promise;
            return { done: true };
          },
        }),
      },
    });
    const controller = new AgentController({
      id: 'remote-controller',
      workspace: createMockWorkspace(),
      modes: [{ id: 'build', name: 'Build', default: true, agent }],
    });
    const mastra = new Mastra({
      agents: { agent },
      agentControllers: { controller },
      storage,
      pubsub,
      cache,
      logger: false,
      ...options,
    });
    return { controller, mastra };
  };

  // The API server takes the call and holds the live session; the worker runs every step.
  const api = server({ workers: false });
  const worker = server();
  try {
    await api.controller.init();
    await worker.mastra.startWorkers();
    const session = await api.controller.createSession({ id: 'remote-session', ownerId: 'owner', resourceId: 'user' });
    const thread = await session.thread.create();
    await session.permissions.setForTool({ toolName: 'wait_for_work', policy: 'allow' });
    const events: AgentControllerEvent[] = [];
    session.subscribe(event => void events.push(event));

    void session.sendMessage({ content: `Start ${prompt}` }).catch(() => {});
    const runId = await started.promise;
    if (!runId) throw new Error('The tool did not receive its run id');
    await session.thread.delete({ threadId: thread.id });
    release.resolve();

    // The stored run leaves `running` once the worker has stopped it or let it finish. A canceled run's settle
    // deletes its record, so a missing record also means it ended.
    const runs = (await storage.getStore('workflows'))!;
    const ended = await vi.waitFor(
      async () => {
        const status = await runs.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
        if (status === null) {
          const record = await runs.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
          expect(record).toBeNull();
          return 'deleted';
        }
        expect(['running', 'pending', 'waiting']).not.toContain(status);
        return status;
      },
      { timeout: 15_000, interval: 50 },
    );

    const modelCalls = llm.getRequests().filter(request => requestText(request.body).includes(prompt));
    expect(modelCalls).toHaveLength(1);
    expect(await (await storage.getStore('memory'))!.getThreadById({ threadId: thread.id })).toBeNull();
    expect(['canceled', 'deleted']).toContain(ended);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'agent_end' })), {
      timeout: 15_000,
    });
    expect(events.filter(event => event.type === 'agent_end')).toEqual([
      expect.objectContaining({ type: 'agent_end', reason: 'aborted' }),
    ]);
  } finally {
    release.resolve();
    await worker.mastra.stopWorkers();
    await worker.mastra.shutdown();
    await api.mastra.shutdown();
  }
}, 30_000);
