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

let testCount = 0;

/** Reads a value until it equals `want` or the time is up, and returns the last value read. */
async function settled<T>(read: () => T | Promise<T>, want: unknown, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (JSON.stringify(value) === JSON.stringify(want) || Date.now() >= deadline) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Fails fast when `promise` does not settle in 5 s, instead of hanging until the test timeout. */
async function within5s<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within 5 s`)), 5_000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A user deletes their session (Factory's "delete session") while its run is still working, or while one of its
 * tool calls waits for them (COR-1677). The run must stop with the session, and the thread must stay usable when
 * the session is opened on it again.
 */
describeForAllEngines(
  'Controller ends a run when its session is deleted',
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
        toolCategoryResolver: name => (name.startsWith('write') ? 'edit' : 'read'),
      });
      const thread = await session.thread.create();
      await session.permissions.setForCategory({ category: 'read', policy: 'allow' });
      await session.permissions.setForCategory({ category: 'edit', policy: 'ask' });
      await session.permissions.setForTool({ toolName: 'ask_user', policy: 'allow' });
      const events: AgentControllerEvent[] = [];
      session.subscribe(event => {
        events.push(event);
      });

      // A counter rather than randomUUID(), which the test setup stubs to the same value in every test.
      const id = ++testCount;
      const marker = (turn: string) => `[delete-session-${engine}-${id}-${turn}]`;
      const own = (turn: string) => (req: ChatCompletionRequest | null) => requestText(req).includes(marker(turn));
      const requests = (turn: string) => llm.getRequests().filter(entry => own(turn)(entry.body));
      /** Scripts the old turn: `first` until its tool call is in the history, then a final reply. */
      const scriptOldTurn = (first: Parameters<typeof llm.on>[1], opts?: Parameters<typeof llm.on>[2]) => {
        const answered = (req: ChatCompletionRequest | null) => JSON.stringify(req?.messages).includes('call-1');
        // The next turn runs on the same thread, so its request carries the old prompt too.
        const old = (req: ChatCompletionRequest | null) => own('old')(req) && !own('next')(req);
        llm.on({ endpoint: 'chat', predicate: req => old(req) && !answered(req) }, first, opts);
        llm.on(
          { endpoint: 'chat', predicate: req => old(req) && answered(req) },
          { content: 'The old run continued.' },
        );
      };
      const startOldTurn = () => void session.sendMessage({ content: `Start ${marker('old')}` }).catch(() => {});
      const deleteSession = () => controller.deleteSession({ sessionId: 'test-session' });
      /** Opens the session again, as Factory does on the next request, and returns to the thread. */
      const reopen = async () => {
        const reopened = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
        const reopenedEvents: AgentControllerEvent[] = [];
        reopened.subscribe(event => {
          reopenedEvents.push(event);
        });
        await reopened.thread.switch({ threadId: thread.id });
        return { reopened, reopenedEvents };
      };
      /** A new message on the reopened thread reaches the model and gets its reply. */
      const expectNextMessageAnswered = async ({ reopened, reopenedEvents }: Awaited<ReturnType<typeof reopen>>) => {
        llm.on({ endpoint: 'chat', predicate: own('next') }, { content: 'Reply to the next message.' });
        const from = reopenedEvents.length;
        void reopened.sendMessage({ content: `Next ${marker('next')}` }).catch(() => {});
        await vi.waitFor(
          () =>
            expect(reopenedEvents.slice(from)).toContainEqual(
              expect.objectContaining({ type: 'agent_end', reason: 'complete' }),
            ),
          { timeout: 8_000 },
        );
        expect.soft(requests('next')).toHaveLength(1);
      };
      return {
        llm,
        controller,
        session,
        thread,
        events,
        requests,
        scriptOldTurn,
        startOldTurn,
        deleteSession,
        reopen,
        expectNextMessageAnswered,
      };
    }

    it('stops a run waiting for approval without calling the model again, and the thread answers the next message', async () => {
      const calls: string[] = [];
      const env = await setup({
        write_value: createTool({
          id: 'write_value',
          description: 'Writes a value',
          inputSchema: z.object({ name: z.string() }),
          execute: async ({ name }) => {
            calls.push(name);
            return { name };
          },
        }),
      });
      env.scriptOldTurn({ toolCalls: [{ id: 'call-1', name: 'write_value', arguments: { name: 'a' } }] });

      try {
        env.startOldTurn();
        await vi.waitFor(
          () => expect(env.events).toContainEqual(expect.objectContaining({ type: 'tool_approval_required' })),
          { timeout: 10_000 },
        );
        await env.deleteSession();

        // Give a run that was not stopped time to call the model with the declined call.
        await sleep(1_500);
        expect.soft(env.requests('old')).toHaveLength(1);
        await env.expectNextMessageAnswered(await env.reopen());
        // Guard: the call was already declined, so the tool never ran, before COR-1677 too.
        expect.soft(calls).toEqual([]);
      } finally {
        await env.controller.destroy();
      }
    });

    it('after a question was pending, the reopened thread answers the next message', async () => {
      const env = await setup();
      env.scriptOldTurn({ toolCalls: [{ id: 'call-1', name: 'ask_user', arguments: { question: 'Which one?' } }] });

      try {
        env.startOldTurn();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'tool_suspended' })), {
          timeout: 10_000,
        });
        await env.deleteSession();

        const reopened = await env.reopen();
        expect.soft(env.requests('old')).toHaveLength(1);
        await env.expectNextMessageAnswered(reopened);
        // Guard: no stale question came back; this already held before COR-1677.
        const pendingQuestions = () => reopened.reopened.displayState.get().pendingSuspensions.size;
        expect.soft(await settled(pendingQuestions, 0, 1_000)).toBe(0);
        expect.soft(reopened.reopenedEvents.map(event => event.type)).not.toContain('tool_suspended');
      } finally {
        await env.controller.destroy();
      }
    });

    // Guard: already worked before COR-1677, because this stop is not deferred.
    it('stops a tool that is executing and calls the model no more', async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let toolSignal: AbortSignal | undefined;
      const env = await setup({
        read_wait: createTool({
          id: 'read_wait',
          description: 'Waits for external work',
          inputSchema: z.object({}),
          execute: async (_input, context) => {
            toolSignal = context?.abortSignal;
            started.resolve();
            await release.promise;
            return { done: true };
          },
        }),
      });
      env.scriptOldTurn({ toolCalls: [{ id: 'call-1', name: 'read_wait', arguments: {} }] });

      try {
        env.startOldTurn();
        await within5s(started.promise, 'the tool starting');
        const deleteStart = Date.now();
        await env.deleteSession();
        // Deleting an executing run must not wait out the stop timeout.
        expect.soft(Date.now() - deleteStart).toBeLessThan(2_000);

        expect.soft(await settled(() => toolSignal?.aborted, true)).toBe(true);
        // The tool ignores the stop and returns anyway: its result must not continue the run.
        release.resolve();
        await sleep(1_000);
        expect.soft(env.requests('old')).toHaveLength(1);
      } finally {
        release.resolve();
        await env.controller.destroy();
      }
    });

    // Guard: already worked before COR-1677, because this stop is not deferred.
    it('cancels the model request it is streaming', async () => {
      const env = await setup();
      // About 6 s of streaming, so the deletion lands mid-reply.
      env.scriptOldTurn(
        { content: `OLD_STARTED ${'waiting '.repeat(70)}OLD_COMPLETED` },
        { chunkSize: 8, streamingProfile: { ttft: 100, tps: 12 } },
      );

      try {
        env.startOldTurn();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'message_update' })), {
          timeout: 10_000,
        });
        await env.deleteSession();

        expect.soft(await settled(() => env.requests('old')[0]?.response.interrupted, true)).toBe(true);
      } finally {
        await env.controller.destroy();
      }
    });
  },
  // Skipped on Inngest: locally every controller scenario there, including controller-tool-errors (which does not
  // skip it), fails before its first model call with DURABLE_AGENT_TOOLSETS_UNAVAILABLE for the controller's
  // built-in tools. Not yet investigated, and not confirmed in CI, which does not run this project on PRs.
  { skip: ['inngest'] },
);
