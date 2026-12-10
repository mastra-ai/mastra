import type { ChatCompletionRequest } from '@copilotkit/aimock';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { createTestSession } from '../../../../agent-controller/test-utils';
import type { AgentControllerEvent } from '../../../../agent-controller/types';
import { MockMemory } from '../../../../memory/mock';
import { InMemoryStore } from '../../../../storage/mock';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';
import { requestText } from '../network-fixtures';
import { isDurableEngineVariant } from '../types';

let testCount = 0;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Reads a value until it equals `want` or the time is up, and returns the last value read. */
async function settled<T>(read: () => T, want: unknown, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (JSON.stringify(value) === JSON.stringify(want) || Date.now() >= deadline) return value;
    await sleep(25);
  }
}

/**
 * A run on the session's thread is started by something other than the session: Factory delivering a notification
 * with `agent.sendNotificationSignal`, a scheduler, or an agent connection waking the agent with `agent.sendSignal`.
 * The user watching the thread presses Stop. The run must stop like one the session started (COR-1742).
 */
describeForAllEngines(
  'Controller Stop ends a run woken at the agent level',
  engine => {
    const getMock = useLoopScenarioAimock();

    async function setup(tools: Record<string, ReturnType<typeof createTool>> = {}) {
      const llm = getMock();
      const { agent } = await createSharedAgent(llm, { engine, tools });
      const storage = new InMemoryStore();
      const { controller, session } = await createTestSession({
        agent,
        storage,
        memory: new MockMemory({ storage }),
        toolCategoryResolver: () => 'read',
      });
      const thread = await session.thread.create();
      await session.permissions.setForCategory({ category: 'read', policy: 'allow' });
      const events: AgentControllerEvent[] = [];
      session.subscribe(event => {
        events.push(event);
      });

      // A counter rather than randomUUID(), which the test setup stubs to the same value in every test.
      const marker = `[agent-woken-${engine}-${++testCount}]`;
      const own = (req: ChatCompletionRequest | null) => requestText(req).includes(marker);
      const requests = () => llm.getRequests().filter(entry => own(entry.body as ChatCompletionRequest | null));
      const target = { resourceId: session.identity.getResourceId(), threadId: thread.id };
      const wakeWithSignal = async () => {
        const result = agent.sendSignal(
          { type: 'user-message', contents: `Start ${marker}` },
          { ...target, ifIdle: { behavior: 'wake' } },
        );
        expect((await result.accepted).action).toBe('wake');
      };
      const wakeWithNotification = async () => {
        const sent = await agent.sendNotificationSignal(
          { source: 'factory', kind: 'task', summary: `Start ${marker}`, priority: 'high' },
          { ...target, ifIdle: { behavior: 'wake' } },
        );
        expect((await sent.accepted)?.action).toBe('wake');
      };
      return { llm, controller, session, events, marker, own, requests, wakeWithSignal, wakeWithNotification };
    }

    for (const wake of ['agent.sendSignal', 'agent.sendNotificationSignal'] as const) {
      it(`cancels the model request it is streaming (${wake})`, async () => {
        const env = await setup();
        // About 6 s of streaming, so Stop lands mid-reply.
        env.llm.on(
          { endpoint: 'chat', predicate: env.own },
          { content: `WOKEN_STARTED ${'waiting '.repeat(70)}WOKEN_COMPLETED` },
          { chunkSize: 8, streamingProfile: { ttft: 100, tps: 12 } },
        );

        try {
          await (wake === 'agent.sendSignal' ? env.wakeWithSignal() : env.wakeWithNotification());
          await vi.waitFor(
            () => expect(env.events).toContainEqual(expect.objectContaining({ type: 'message_update' })),
            { timeout: 10_000 },
          );
          await env.session.abort();

          expect(await settled(() => env.requests()[0]?.response.interrupted, true)).toBe(true);
        } finally {
          await env.controller.destroy();
        }
      });
    }

    it('stops after the executing tool and calls the model no more', async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const env = await setup({
        read_wait: createTool({
          id: 'read_wait',
          description: 'Waits for external work',
          inputSchema: z.object({}),
          execute: async () => {
            started.resolve();
            await release.promise;
            return { done: true };
          },
        }),
      });
      const answered = (req: ChatCompletionRequest | null) => JSON.stringify(req?.messages).includes('call-1');
      env.llm.on(
        { endpoint: 'chat', predicate: req => env.own(req) && !answered(req) },
        { toolCalls: [{ id: 'call-1', name: 'read_wait', arguments: {} }] },
      );
      env.llm.on(
        { endpoint: 'chat', predicate: req => env.own(req) && answered(req) },
        { content: 'The woken run continued.' },
      );

      try {
        await env.wakeWithSignal();
        await vi.waitFor(() => started.promise, { timeout: 10_000 });
        await env.session.abort();
        // The tool ignores the stop and returns anyway: its result must not continue the run.
        release.resolve();
        await sleep(1_500);
        expect(env.requests()).toHaveLength(1);
      } finally {
        release.resolve();
        await env.controller.destroy();
      }
    });

    // Guard: a local teardown (detach) is not a Stop. A durable run keeps going, so its reply is still produced; a plain
    // run lives in this process and stops with it, as before COR-1742.
    it('a local teardown leaves a durable woken run running', async () => {
      const env = await setup();
      env.llm.on(
        { endpoint: 'chat', predicate: env.own },
        { content: `WOKEN_STARTED ${'waiting '.repeat(20)}WOKEN_COMPLETED` },
        { chunkSize: 8, streamingProfile: { ttft: 100, tps: 40 } },
      );

      try {
        await env.wakeWithSignal();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'message_update' })), {
          timeout: 10_000,
        });
        await env.session.abort({ localOnly: true });

        const interrupted = await settled(() => env.requests()[0]?.response.interrupted, true, 5_000);
        expect(!!interrupted).toBe(!isDurableEngineVariant(engine));
      } finally {
        await env.controller.destroy();
      }
    });
  },
  // Skipped on Inngest: controller scenarios fail there before the first model call with
  // DURABLE_AGENT_TOOLSETS_UNAVAILABLE for the controller's built-in tools (see controller-delete-session-mid-run).
  { skip: ['inngest'] },
);
