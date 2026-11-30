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
 * A user deletes the conversation they are in while the agent is still working on it, or
 * while one of its tool calls waits for them (COR-1677). The run must end with the thread:
 * nothing of it may run, be answered or be saved afterwards.
 */
describeForAllEngines(
  'Controller ends a run when its thread is deleted',
  engine => {
    const getMock = useLoopScenarioAimock();
    // On the plain loop the stopped run saves once more after the delete has waited for it, which re-creates the
    // thread. Only "saves nothing of the run to the deleted thread" checks that there.
    const plain = engine === 'normal' || engine === 'fs';
    const itFailsOnPlain = plain ? it.fails : it;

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
      const marker = (turn: string) => `[delete-thread-${engine}-${id}-${turn}]`;
      const own = (turn: string) => (req: ChatCompletionRequest | null) => requestText(req).includes(marker(turn));
      const requests = (turn: string) => llm.getRequests().filter(entry => own(turn)(entry.body));
      /** Scripts the deleted thread's turn: `first` until its tool call is in the history, then a final reply. */
      const scriptDeletedTurn = (first: Parameters<typeof llm.on>[1], opts?: Parameters<typeof llm.on>[2]) => {
        const answered = (req: ChatCompletionRequest | null) => JSON.stringify(req?.messages).includes('call-1');
        llm.on({ endpoint: 'chat', predicate: req => own('deleted')(req) && !answered(req) }, first, opts);
        llm.on(
          { endpoint: 'chat', predicate: req => own('deleted')(req) && answered(req) },
          { content: 'The deleted thread continued.' },
        );
      };
      const startDeletedTurn = () =>
        void session.sendMessage({ content: `Start ${marker('deleted')}` }).catch(() => {});
      const threadSurvives = async () => {
        const memory = await storage.getStore('memory');
        const rows = await memory!.listMessages({ threadId: thread.id, perPage: false });
        return {
          thread: (await session.thread.getById({ threadId: thread.id })) !== null,
          messages: rows.messages.length,
        };
      };
      /** Skipped on plain, where the thread comes back; see "saves nothing of the run to the deleted thread". */
      const expectNothingSaved = async () => {
        if (!plain) expect.soft(await threadSurvives()).toEqual({ thread: false, messages: 0 });
      };
      const parkedRuns = async () =>
        (await agent.listSuspendedRuns({ threadId: thread.id, resourceId: session.identity.getResourceId() })).runs
          .length;
      /** The session reports the deleted thread's run as over, and a new message gets its reply. */
      const expectSessionUsable = async () => {
        expect.soft(await settled(() => session.displayState.get().isRunning === true, false)).toBe(false);
        llm.on({ endpoint: 'chat', predicate: own('next') }, { content: 'Reply on a new thread.' });
        const from = events.length;
        await session.sendMessage({ content: `Next ${marker('next')}` });
        await vi.waitFor(
          () =>
            expect(events.slice(from)).toContainEqual(
              expect.objectContaining({ type: 'agent_end', reason: 'complete' }),
            ),
          { timeout: 15_000 },
        );
        expect.soft(session.thread.getId()).not.toBe(thread.id);
      };
      return {
        llm,
        agent,
        controller,
        session,
        thread,
        events,
        requests,
        scriptDeletedTurn,
        startDeletedTurn,
        threadSurvives,
        expectNothingSaved,
        parkedRuns,
        expectSessionUsable,
      };
    }

    /** A run whose tool is executing when its thread is deleted. The tool ignores the stop and returns when let go. */
    async function setupExecutingTool() {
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
      env.scriptDeletedTurn({ toolCalls: [{ id: 'call-1', name: 'read_wait', arguments: {} }] });
      const deleteWhileExecuting = async () => {
        env.startDeletedTurn();
        await within5s(started.promise, 'the tool starting');
        await env.session.thread.delete({ threadId: env.thread.id });
      };
      /** Lets the tool return, then gives a run that was not stopped time to continue. */
      const releaseTool = async () => {
        release.resolve();
        await new Promise(resolve => setTimeout(resolve, 1_000));
      };
      return { env, deleteWhileExecuting, releaseTool, toolAborted: () => toolSignal?.aborted, release };
    }

    it('stops a tool that is executing and calls the model no more', async () => {
      const { env, deleteWhileExecuting, releaseTool, toolAborted, release } = await setupExecutingTool();

      try {
        await deleteWhileExecuting();

        expect.soft(await settled(toolAborted, true)).toBe(true);
        // Its result must not continue the run.
        await releaseTool();
        expect.soft(env.requests('deleted')).toHaveLength(1);
        await env.expectNothingSaved();
        expect.soft(env.controller.listActiveThreadRuns()).toEqual([]);
        await env.expectSessionUsable();
      } finally {
        release.resolve();
        await env.controller.destroy();
      }
    });

    // Fails on plain: the stopped run's last save lands after the delete and re-creates the thread (COR-1677).
    itFailsOnPlain('saves nothing of the run to the deleted thread', async () => {
      const { env, deleteWhileExecuting, releaseTool, release } = await setupExecutingTool();

      try {
        await deleteWhileExecuting();
        await releaseTool();
        expect(await env.threadSurvives()).toEqual({ thread: false, messages: 0 });
      } finally {
        release.resolve();
        await env.controller.destroy();
      }
    });

    it('cancels the model request it is streaming', async () => {
      const env = await setup();
      // About 6 s of streaming, so the deletion lands mid-reply.
      env.scriptDeletedTurn(
        { content: `OLD_STARTED ${'waiting '.repeat(70)}OLD_COMPLETED` },
        { chunkSize: 8, streamingProfile: { ttft: 100, tps: 12 } },
      );

      try {
        env.startDeletedTurn();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'message_update' })), {
          timeout: 10_000,
        });
        await env.session.thread.delete({ threadId: env.thread.id });

        expect.soft(await settled(() => env.requests('deleted')[0]?.response.interrupted, true)).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 1_000));
        await env.expectNothingSaved();
        expect.soft(env.controller.listActiveThreadRuns()).toEqual([]);
        await env.expectSessionUsable();
      } finally {
        await env.controller.destroy();
      }
    });

    it('never runs a tool call that waited for approval, even when the approval arrives afterwards', async () => {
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
      env.scriptDeletedTurn({ toolCalls: [{ id: 'call-1', name: 'write_value', arguments: { name: 'a' } }] });

      try {
        env.startDeletedTurn();
        await vi.waitFor(
          () => expect(env.events).toContainEqual(expect.objectContaining({ type: 'tool_approval_required' })),
          { timeout: 10_000 },
        );
        await vi.waitFor(async () => expect(await env.parkedRuns()).toBe(1), { timeout: 5_000 });
        await env.session.thread.delete({ threadId: env.thread.id });

        expect.soft(await settled(() => env.parkedRuns(), 0)).toBe(0);
        // A card still on screen is clicked after the thread is gone.
        const late = env.session.respondToToolApproval({ decision: 'approve', toolCallId: 'call-1' });
        expect.soft(late).toMatchObject({ accepted: false });
        await new Promise(resolve => setTimeout(resolve, 1_500));
        expect.soft(calls).toEqual([]);
        expect.soft(env.requests('deleted')).toHaveLength(1);
        await env.expectNothingSaved();
        expect.soft(env.controller.listActiveThreadRuns()).toEqual([]);
        await env.expectSessionUsable();
      } finally {
        await env.controller.destroy();
      }
    });

    it('leaves no parked run behind for a question the user was never going to answer', async () => {
      const env = await setup();
      env.scriptDeletedTurn({
        toolCalls: [{ id: 'call-1', name: 'ask_user', arguments: { question: 'Which one?' } }],
      });

      try {
        env.startDeletedTurn();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'tool_suspended' })), {
          timeout: 10_000,
        });
        await vi.waitFor(async () => expect(await env.parkedRuns()).toBe(1), { timeout: 5_000 });
        await env.session.thread.delete({ threadId: env.thread.id });

        expect.soft(await settled(() => env.parkedRuns(), 0)).toBe(0);
        expect.soft(await settled(() => env.controller.listActiveThreadRuns(), [])).toEqual([]);
        expect.soft(env.requests('deleted')).toHaveLength(1);
        await env.expectNothingSaved();
        await env.expectSessionUsable();
      } finally {
        await env.controller.destroy();
      }
    });

    // Deleting from a thread list: the session has moved on, and the question stayed parked behind it. Known bug,
    // out of scope for COR-1677: deleting a thread the session is not on does not stop its run. Waits are short
    // because a timeout would also satisfy `it.fails`.
    it.fails('leaves no parked run behind on a thread the session had already left', async () => {
      const env = await setup();
      env.scriptDeletedTurn({
        toolCalls: [{ id: 'call-1', name: 'ask_user', arguments: { question: 'Which one?' } }],
      });

      try {
        env.startDeletedTurn();
        await vi.waitFor(() => expect(env.events).toContainEqual(expect.objectContaining({ type: 'tool_suspended' })), {
          timeout: 10_000,
        });
        await vi.waitFor(async () => expect(await env.parkedRuns()).toBe(1), { timeout: 5_000 });
        await env.session.thread.create();
        expect(await env.parkedRuns()).toBe(1);
        await env.session.thread.delete({ threadId: env.thread.id });

        expect.soft(await settled(() => env.parkedRuns(), 0, 500)).toBe(0);
        expect.soft(await settled(() => env.controller.listActiveThreadRuns(), [], 500)).toEqual([]);
        expect.soft(await env.threadSurvives()).toEqual({ thread: false, messages: 0 });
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
