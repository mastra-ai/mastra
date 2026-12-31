/**
 * Queued input (`queueMessage`) waits for the thread's run to end (#32093). A run parked on a tool's suspend() with
 * `autoResumeSuspendedTools` on counts as ended: it waits for the user's next message and nothing else, so a message
 * queued on the thread is that message. It starts the reply turn, auto-resume answers the suspended tool, and the
 * parked run stays resumable (#30190). Every other run keeps queued input waiting: a run in flight, a run parked
 * without auto-resume, and a run parked on a tool approval.
 *
 * Each case runs for a message queued in the run's own process, queued from another process that sees the thread
 * through the public API, queued from another process that cannot see the run and asks the thread's claimed owner to
 * take it (as a channel or schedule does), and forwarded by a sender in another process that does not know where the
 * run keeps its signals.
 */
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';

import {
  createSharedAgent,
  describeForAllEngines,
  useLoopScenarioAimock,
} from '../../loop/test-utils/aimock/aimock-scenario';
import { MockMemory } from '../../memory';
import { createTool } from '../../tools';
import { createSignal } from '../signals';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamTopic } from '../thread-stream-topic';
import { itOnLease } from './on-thread-lease';

const QUEUED = 'My favourite colour is blue';
const SENDERS = [
  'this process',
  'another process',
  'another process through the claimed thread owner',
  'a forward from another process',
] as const;
type Sender = (typeof SENDERS)[number];
/** Another process only sees the run and its thread through the lease here: the storage of these tests isn't shared. */
const itFrom = (sender: Sender) => (sender.startsWith('another process') ? itOnLease : it);
type ThreadRun = 'parked with auto-resume' | 'parked without auto-resume' | 'parked on an approval' | 'in flight';

describeForAllEngines('auto-resume: a message queued on a thread whose run is parked', engine => {
  const getMock = useLoopScenarioAimock();

  /**
   * A thread whose first message makes the model call `ask`. The tool waits on `releaseTool()`, then suspends, asks
   * for approval first (`parked on an approval`), or returns (`in flight`, so the run finishes).
   */
  async function createThread(run: ThreadRun) {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => (releaseTool = resolve));
    onTestFinished(() => releaseTool());
    const seen = { started: false, resumedWith: undefined as string | undefined, resumes: 0 };
    const askTool = createTool({
      id: 'ask',
      description: 'Asks the user a question',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ message: z.string() }),
      resumeSchema: z.object({ answer: z.string() }),
      ...(run === 'parked on an approval' ? { requireApproval: true } : {}),
      execute: async ({ question }, context) => {
        if (context?.agent?.resumeData) {
          seen.resumes++;
          seen.resumedWith = context.agent.resumeData.answer;
          return { answer: seen.resumedWith };
        }
        seen.started = true;
        await toolGate;
        if (run === 'in flight' || run === 'parked on an approval') return { answer: 'none' };
        return context?.agent?.suspend({ message: question });
      },
    });
    const llm = getMock();
    // Registered first: once the resumed tool answers, the model replies.
    llm.on({ endpoint: 'chat', toolCallId: 'call-2', hasToolResult: true }, { content: 'FINAL_REPLY blue' });
    if (run === 'parked with auto-resume') {
      // The reply turn re-calls the suspended tool with the answer read from the queued message.
      llm.onMessage(new RegExp(QUEUED), {
        toolCalls: [
          {
            id: 'call-2',
            name: 'ask',
            arguments: { question: 'Favourite colour?', suspendedToolCallId: 'call-1', resumeData: { answer: 'blue' } },
          },
        ],
      });
    } else {
      // Once the blocking run has ended, the queued message runs its own turn.
      llm.onMessage(new RegExp(QUEUED), { content: 'QUEUED_REPLY' });
    }
    llm.on({ endpoint: 'chat', toolCallId: 'call-1', hasToolResult: true }, { content: 'FIRST_RUN_DONE' });
    llm.onMessage(/Ask me a question/, {
      toolCalls: [{ id: 'call-1', name: 'ask', arguments: { question: 'Favourite colour?' } }],
    });
    const memory = new MockMemory();
    const shared = await createSharedAgent(llm, {
      tools: { askTool },
      memory,
      defaultOptions: { autoResumeSuspendedTools: run !== 'parked without auto-resume' },
      engine,
    });
    // The thread runtime publishes `run-suspended` once the run has parked.
    const published = vi.spyOn(shared.mastra.pubsub as { publish: (...args: unknown[]) => Promise<void> }, 'publish');
    onTestFinished(() => published.mockRestore());
    const waitForParked = () =>
      vi.waitFor(
        () =>
          expect(
            published.mock.calls.some(
              ([, event]) => (event as { data?: { type?: string } }).data?.type === 'run-suspended',
            ),
          ).toBe(true),
        { timeout: 5_000 },
      );
    const threadId = globalThis.crypto.randomUUID();
    const resourceId = globalThis.crypto.randomUUID();
    const view = await shared.agent.subscribeToThread({ resourceId, threadId });
    onTestFinished(() => view.unsubscribe());
    const otherRuntime = new AgentThreadStreamRuntime();
    const otherView = await otherRuntime.subscribeToThread(
      shared.agent,
      { resourceId, threadId },
      shared.mastra.pubsub,
    );
    onTestFinished(() => otherView.unsubscribe());

    const first = (await shared.agent.stream('Ask me a question', {
      memory: { thread: threadId, resource: resourceId },
    })) as unknown as { fullStream: AsyncIterable<{ type: string }> };
    const chunkTypes: string[] = [];
    const firstStreamEnded = (async () => {
      for await (const chunk of first.fullStream) {
        chunkTypes.push(chunk.type);
        if (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval') break;
      }
    })();
    if (run === 'parked on an approval') {
      await firstStreamEnded;
    } else {
      await vi.waitFor(() => expect(seen.started).toBe(true), { timeout: 5_000 });
    }
    const runId = view.activeRunId()!;
    expect(runId).toBeTruthy();

    const queue = async (sender: Sender) => {
      if (sender === 'this process') {
        expect((await shared.agent.queueMessage(QUEUED, { resourceId, threadId }).accepted).action).toBe('deliver');
        return;
      }
      if (sender === 'another process') {
        const accepted = await otherRuntime.queueMessage(
          shared.agent,
          QUEUED,
          { resourceId, threadId },
          shared.mastra.pubsub,
        ).accepted;
        expect(accepted.action).toBe('deliver');
        return;
      }
      if (sender === 'another process through the claimed thread owner') {
        const claim = await shared.agent.claimThreadOwnership({ resourceId, threadId });
        onTestFinished(() => claim.unsubscribe());
        const accepted = await new AgentThreadStreamRuntime().queueMessage(
          shared.agent,
          QUEUED,
          { resourceId, threadId, ifIdle: { requireClaimedOwner: true } },
          shared.mastra.pubsub,
        ).accepted;
        expect(accepted.action).toBe('deliver');
        return;
      }
      // What a sender in another process publishes for `queueMessage` (`#forwardToOwner`) when it doesn't know
      // whether the run keeps its signals in storage.
      const signal = createSignal({ type: 'user-message', contents: QUEUED });
      await shared.agent.getPubSub().publish(agentThreadStreamTopic(resourceId, threadId), {
        type: 'signal-enqueued',
        runId,
        data: {
          type: 'signal-enqueued',
          runId,
          signal: JSON.parse(JSON.stringify(signal)),
          sourceId: 'another-process',
          queued: true,
        },
      } as never);
    };
    const requestsWithQueued = () =>
      llm.getRequests().filter(request => JSON.stringify(request.body.messages).includes(QUEUED));
    const textOf = (message: { content: { parts?: Array<{ type: string; text?: string }> } }) =>
      (message.content.parts ?? []).map(part => (part.type === 'text' ? part.text : '')).join('');
    const storedTexts = async () =>
      (await memory.recall({ threadId, resourceId })).messages.map(message => ({
        role: message.role,
        text: textOf(message),
      }));
    const waitForIdle = () => vi.waitFor(() => expect(view.activeRunId()).toBeNull(), { timeout: 10_000 });
    /** Waits until the queued message ran its own turn once the blocking run ended, and checks it ran once. */
    const expectQueuedTurnOnce = async () => {
      await vi.waitFor(
        async () => expect(await storedTexts()).toContainEqual({ role: 'assistant', text: 'QUEUED_REPLY' }),
        { timeout: 10_000 },
      );
      await waitForIdle();
      expect(requestsWithQueued()).toHaveLength(1);
      const stored = await storedTexts();
      expect(stored.filter(message => message.text.includes(QUEUED))).toHaveLength(1);
      expect(stored.filter(message => message.text === 'QUEUED_REPLY')).toHaveLength(1);
    };
    return {
      shared,
      seen,
      llm,
      view,
      waitForParked,
      expectQueuedTurnOnce,
      runId,
      releaseTool,
      firstStreamEnded,
      chunkTypes,
      queue,
      requestsWithQueued,
      storedTexts,
      waitForIdle,
    };
  }

  /** Long enough for a turn that took the queued message to reach the model. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 1_000));

  for (const sender of SENDERS) {
    for (const when of ['while the tool runs', 'after the run parked'] as const) {
      // Technical: the parked-run release (`#startQueuedTurnAfterParkedRun`) counts queued work (the idle queue here,
      // a queued row in storage) as input for a parked auto-resume run, and every place queued input lands checks the
      // parked run. Before, engines that keep signals in the process held it on the parked run and the evented ones
      // ran it. (#30190, #32093)
      itFrom(sender)(
        `answers the suspended tool with a message queued from ${sender} ${when} (#30190, #32093)`,
        async () => {
          const thread = await createThread('parked with auto-resume');
          if (when === 'while the tool runs') await thread.queue(sender);
          thread.releaseTool();
          await thread.firstStreamEnded;
          expect(thread.chunkTypes).toContain('tool-call-suspended');
          await thread.waitForParked();
          if (when === 'after the run parked') await thread.queue(sender);

          await vi.waitFor(
            async () =>
              expect(await thread.storedTexts()).toContainEqual({ role: 'assistant', text: 'FINAL_REPLY blue' }),
            {
              timeout: 10_000,
            },
          );
          await thread.waitForIdle();
          // The queued message ran one reply turn: the re-call that resumed the tool, then the final answer.
          expect(thread.requestsWithQueued()).toHaveLength(2);
          expect(thread.seen.resumes).toBe(1);
          expect(thread.seen.resumedWith).toBe('blue');
          const stored = await thread.storedTexts();
          expect(stored.filter(message => message.text.includes(QUEUED))).toHaveLength(1);
          expect(stored.filter(message => message.text === 'FINAL_REPLY blue')).toHaveLength(1);
        },
        20_000,
      );
    }

    // Technical: a run in flight is the case #32093 is about; the release only looks at parked runs. (#32093)
    itFrom(sender)(
      `keeps a message queued from ${sender} waiting until the run in flight finishes (#32093)`,
      async () => {
        const thread = await createThread('in flight');
        await thread.queue(sender);
        await settle();
        expect(thread.requestsWithQueued()).toHaveLength(0);
        expect(thread.view.activeRunId()).toBe(thread.runId);

        thread.releaseTool();
        await vi.waitFor(() => expect(thread.requestsWithQueued().length).toBeGreaterThan(0), { timeout: 10_000 });
        // The queued message started its own turn after the run's last model request.
        const requests = thread.llm.getRequests();
        const firstQueued = requests.findIndex(request => JSON.stringify(request.body.messages).includes(QUEUED));
        expect(
          requests
            .slice(0, firstQueued)
            .some(request =>
              (request.body.messages as Array<{ role: string; tool_call_id?: string }>).some(
                message => message.role === 'tool' && message.tool_call_id === 'call-1',
              ),
            ),
        ).toBe(true);
        await thread.expectQueuedTurnOnce();
      },
      20_000,
    );

    for (const when of ['while the tool runs', 'after the run parked'] as const) {
      // Technical: without auto-resume the parked run waits for an explicit resume, so queued input stays behind it
      // (an AgentController prompt waits for its answer). (#30190, #32093)
      itFrom(sender)(
        `keeps a message queued from ${sender} ${when} waiting when the run parked without auto-resume (#30190, #32093)`,
        async () => {
          const thread = await createThread('parked without auto-resume');
          if (when === 'while the tool runs') await thread.queue(sender);
          thread.releaseTool();
          await thread.firstStreamEnded;
          expect(thread.chunkTypes).toContain('tool-call-suspended');
          await thread.waitForParked();
          if (when === 'after the run parked') await thread.queue(sender);
          await settle();
          expect(thread.requestsWithQueued()).toHaveLength(0);
          expect(thread.view.activeRunId()).toBe(thread.runId);

          // The explicit resume ends the run, and then the queued message runs once.
          const resumed = await thread.shared.agent.resumeStream(
            { answer: 'green' },
            { runId: thread.runId, toolCallId: 'call-1' },
          );
          for await (const _chunk of resumed.fullStream);
          expect(thread.seen.resumedWith).toBe('green');
          await thread.expectQueuedTurnOnce();
        },
        20_000,
      );
    }

    // Technical: consent arrives through the approval APIs, so with auto-resume on an approval still holds queued
    // input. (#30190, #32093)
    itFrom(sender)(
      `keeps a message queued from ${sender} waiting behind a pending tool approval, with auto-resume on (#30190, #32093)`,
      async () => {
        const thread = await createThread('parked on an approval');
        expect(thread.chunkTypes).toContain('tool-call-approval');
        await thread.waitForParked();
        await thread.queue(sender);
        await settle();
        expect(thread.requestsWithQueued()).toHaveLength(0);
        expect(thread.view.activeRunId()).toBe(thread.runId);

        // The approval ends the run, and then the queued message runs once.
        thread.releaseTool();
        const approved = (await thread.shared.agent.approveToolCall({
          runId: thread.runId,
          toolCallId: 'call-1',
        })) as unknown as { fullStream: AsyncIterable<unknown> };
        for await (const _chunk of approved.fullStream);
        await thread.expectQueuedTurnOnce();
      },
      20_000,
    );
  }
});
