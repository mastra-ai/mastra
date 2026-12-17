import { EventEmitter } from 'node:events';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { onTestFinished, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import { DurableStepIds } from '../../agent/durable/constants';
import { InMemoryServerCache } from '../../cache';
import type { Event, EventCallback, SubscribeOptions } from '../../events/types';
import { ConsoleLogger } from '../../logger';
import { anyToolResult, useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { BrokerConnection } from '../../mastra/test-utils/shared-broker';
import { MockMemory } from '../../memory/mock';
import type { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';

const getMock = useLoopScenarioAimock();

/** The event that makes the agentic loop check its condition: its iteration's nested workflow ended. */
const endsIteration = (event: Event) =>
  event.type === 'workflow.end' &&
  (event.data as { parentWorkflow?: { workflowId?: string } } | undefined)?.parentWorkflow?.workflowId ===
    DurableStepIds.AGENTIC_LOOP;

/**
 * One process's connection to a shared broker. It sends every event as JSON, like Redis Streams, so a
 * `controller` entry loses its methods, and takes only the `workflows` events `takes` accepts, so a test
 * decides which replica handles each one.
 */
class ReplicaConnection extends BrokerConnection {
  readonly #takes: (event: Event) => boolean;

  constructor(emitter: EventEmitter, takes: (event: Event) => boolean) {
    super(emitter, false);
    this.#takes = takes;
  }

  override publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)), options);
  }

  override subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    if (topic !== 'workflows') return super.subscribe(topic, cb, options);
    return super.subscribe(topic, (event, ack, nack) => (this.#takes(event) ? cb(event, ack, nack) : ack?.()), options);
  }
}

// COR-1753: the evented step executor restores a Mastra Code-style controller for agentic steps that run on a
// process where the run's `controller` entry arrived as JSON. The agentic loop's condition drains the run's stored
// signals, and resolving the run's memory there calls the agent's memory function with the condition's request
// context. On a replica that ran no step of the run, nothing restored that controller, so a memory function that
// reads session state through it threw and the condition skipped the stored signals for that turn.
it("resolves the run's memory with a restored controller when the loop condition runs on a replica that ran no step", async () => {
  const llm = getMock();
  llm.on({ endpoint: 'chat', predicate: anyToolResult }, { content: 'Done.' });
  llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'lookup-call', name: 'lookup', arguments: {} }] });
  const model = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const storage = new InMemoryStore();
  // Like PG: step guards let internal workflow events reach other replicas.
  vi.spyOn((await storage.getStore('workflows'))!, 'supportsWorkflowStepGuards').mockReturnValue(true);
  const broker = new EventEmitter();
  broker.setMaxListeners(0);
  const controllerSeenByMemory: string[] = [];

  /** One process: its own agent, controller, and Mastra over the shared storage and broker. */
  const replica = (name: string, takes?: (event: Event) => boolean) => {
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'worker-agent',
      name: 'Worker',
      instructions: 'Look things up.',
      model: model('gpt-4o-mini'),
      // Like Mastra Code's resolveMemory, which reads session state through the controller entry.
      memory: ({ requestContext }: { requestContext: RequestContext }) => {
        const controller = requestContext.get('controller') as { getState?: unknown } | undefined;
        controllerSeenByMemory.push(`${name}:${typeof controller?.getState}`);
        (controller as { getState(): unknown } | undefined)?.getState();
        return memory;
      },
      durable: { executionEngine: 'evented' },
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up',
          inputSchema: z.object({}),
          execute: async () => ({ found: true }),
        }),
      },
    });
    const controller = new AgentController({
      id: 'loop-condition',
      workspace: createMockWorkspace(),
      modes: [{ id: 'build', name: 'Build', default: true, agent }],
    });
    const pubsub = new ReplicaConnection(broker, takes ?? (() => false));
    const mastra = new Mastra({
      agents: { agent },
      agentControllers: { controller },
      storage,
      cache: new InMemoryServerCache(),
      pubsub,
      logger: new ConsoleLogger({ name, level: 'error' }),
      ...(takes ? {} : { workers: false as const }),
    });
    onTestFinished(async () => {
      await mastra.shutdown();
      await pubsub.close();
    });
    return { mastra, controller };
  };

  const api = replica('api');
  // Runs every step of the run.
  const stepper = replica('stepper', event => !endsIteration(event));
  // Only checks the loop condition after each iteration, so it never holds the run.
  const checker = replica('checker', endsIteration);
  const errors = [api, stepper, checker].map(({ mastra }) => vi.spyOn(mastra.getLogger(), 'error'));

  await Promise.all([api, stepper, checker].map(({ controller }) => controller.init()));
  const session = await api.controller.createSession({ id: 'loop-session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  await session.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

  await Promise.all([stepper.mastra.startWorkers(), checker.mastra.startWorkers()]);
  await session.sendMessage({ content: 'Look it up.' });

  // The checker resolved the run's memory itself, from the run's input.
  expect(controllerSeenByMemory.filter(seen => seen.startsWith('checker:'))).not.toHaveLength(0);
  expect(controllerSeenByMemory.filter(seen => seen.startsWith('checker:'))).not.toContain('checker:undefined');
  expect(errors.flatMap(error => error.mock.calls.map(call => call[0]))).not.toContain(
    'Could not resolve the memory storage that keeps the signals of this run',
  );
}, 8_000);
