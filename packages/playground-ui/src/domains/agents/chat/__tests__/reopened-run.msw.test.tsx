// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { SendAgentMessageParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentChat } from '../agent-chat';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const AGENT_URL = `${TEST_BASE_URL}/api/agents/support`;
const THREAD = { threadId: 't1', resourceId: 'support' };
/** The agent's first run loads what it needs, which takes a while on a busy machine. */
const FIRST_REPLY = { timeout: 10_000 };

/** What the model writes in one step: text, a pause until a promise settles, a tool to call. */
type Step = (string | Promise<unknown> | { call: 'lookup' | 'refund' })[];

function writeSteps(steps: Step[]) {
  let step = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const index = step++;
      const parts = steps[index] ?? [];
      const calls = parts.flatMap(part => (typeof part === 'object' && 'call' in part ? [part.call] : []));
      return {
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            const writes = parts.some(part => typeof part === 'string');
            if (writes) controller.enqueue({ type: 'text-start', id: 't' });
            for (const part of parts) {
              if (typeof part === 'string') controller.enqueue({ type: 'text-delta', id: 't', delta: part });
              else if (part instanceof Promise) await part;
            }
            if (writes) controller.enqueue({ type: 'text-end', id: 't' });
            for (const toolName of calls) {
              controller.enqueue({ type: 'tool-call', toolCallId: `${toolName}-${index}`, toolName, input: '{}' });
            }
            controller.enqueue({
              type: 'finish',
              finishReason: calls.length ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: [], rawSettings: {} },
      };
    },
  });
}

/** A real agent with a real memory behind the thread's routes. Its history and its stream can each be held back. */
function serveAgent(steps: Step[], { savePerStep }: { savePerStep: boolean }) {
  const memory = new Memory({ storage: new InMemoryStore() });
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Reply.',
    model: writeSteps(steps),
    memory,
    tools: {
      lookup: createTool({ id: 'lookup', description: 'Look up', execute: async () => 'found' }),
      refund: createTool({ id: 'refund', description: 'Refund', requireApproval: true, execute: async () => 'paid' }),
    },
    defaultOptions: { savePerStep },
  });
  new Mastra({ agents: { support: agent }, storage: new InMemoryStore(), logger: false });

  let history: Promise<unknown> = Promise.resolve();
  let stream: Promise<unknown> = Promise.resolve();
  let sent: string[] = [];
  server.use(
    http.get(`${TEST_BASE_URL}/api/memory/config`, () => HttpResponse.json({ config: { lastMessages: 10 } })),
    http.get(`${TEST_BASE_URL}/api/memory/threads/:threadId/messages`, async () => {
      await history;
      const { messages } = await memory.recall({ threadId: 't1' }).catch(() => ({ messages: [] }));
      return HttpResponse.json({ messages, hasMore: false });
    }),
    http.post(`${AGENT_URL}/threads/subscribe`, async ({ request }) => {
      const { withInitialHistory } = (await request.json()) as { withInitialHistory?: boolean };
      await stream;
      const subscription = await agent.subscribeToThread({ ...THREAD, withInitialHistory });
      const encoder = new TextEncoder();
      return new HttpResponse(
        new ReadableStream({
          async start(controller) {
            for await (const chunk of subscription.stream) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              sent.push(chunk.type);
            }
          },
          cancel: () => subscription.unsubscribe(),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }),
    http.post(`${AGENT_URL}/send-message`, async ({ request }) => {
      const { message } = (await request.json()) as SendAgentMessageParams;
      const { accepted, signal } = agent.sendMessage(message, THREAD);
      const settled = await accepted;
      return HttpResponse.json({ accepted: true, runId: 'runId' in settled ? settled.runId : signal.id, signal });
    }),
    http.post(`${AGENT_URL}/send-tool-approval`, async ({ request }) => {
      const { toolCallId, approved } = (await request.json()) as { toolCallId: string; approved: boolean };
      return HttpResponse.json(await agent.sendToolApproval({ ...THREAD, toolCallId, approved }));
    }),
  );
  return {
    /** Holds back what the next visit asks for. */
    hold: () => {
      const gates = { history: Promise.withResolvers<void>(), stream: Promise.withResolvers<void>() };
      history = gates.history.promise;
      stream = gates.stream.promise;
      sent = [];
      return { history: gates.history.resolve, stream: gates.stream.resolve };
    },
    /** Waits until the page got a chunk of this type since `hold`, and had the time to draw it. */
    streamed: async (type: string) => {
      await waitFor(() => expect(sent).toContain(type), FIRST_REPLY);
      await new Promise(resolve => setTimeout(resolve, 100));
    },
  };
}

const chat = (
  <MemoryRouter>
    <TooltipProvider>
      <AgentChat
        agentId="support"
        agentName="Support"
        modelVersion="v2"
        threadId="t1"
        memory
        supportsMemory
        refreshThreadList={() => {}}
      />
    </TooltipProvider>
  </MemoryRouter>
);

type ServedAgent = ReturnType<typeof serveAgent>;
type Order = 'history' | 'stream';

/** What the transcript shows, in order. `Lookup` and `Refund` are the tool cards. */
const drawn = () =>
  within(screen.getByTestId('thread-message-column'))
    .queryAllByText(/^(Refund me|Looking\.|Refunding\.|Refund sent\.|Found.*|Lookup|Refund)$/)
    .map(({ textContent }) => textContent);

/** Asks for a refund, leaves once `reply` is drawn, and opens the thread again with one of its two sources first. */
async function askLeaveAndReopen(agent: ServedAgent, reply: string[], first: Order, lastSent: string) {
  const { rerender, queryClient } = renderWithProviders(chat);
  await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
  await waitFor(() => expect(drawn()).toEqual(reply), FIRST_REPLY);
  await agent.streamed(lastSent);
  rerender(<></>);
  await waitFor(() => expect(queryClient.isFetching({ queryKey: ['memory', 'messages'] })).toBe(0));

  const release = agent.hold();
  rerender(chat);
  if (first === 'history') {
    release.history();
    await screen.findByText('Refund me');
    release.stream();
    await agent.streamed(lastSent);
  } else {
    release.stream();
    await agent.streamed(lastSent);
    release.history();
  }
  await waitFor(() => expect(drawn()).toEqual(reply));
}

describe('a thread opened again while its reply is under way', () => {
  beforeEach(() => {
    server.use(http.all(`${TEST_BASE_URL}/api/*`, () => HttpResponse.json({}, { status: 404 })));
  });

  describe.each<Order>(['history', 'stream'])('when its %s comes first', first => {
    it.each<[string, Step[], boolean, string[]]>([
      ['in its first step', [['Refunding.', { call: 'refund' }]], false, ['Refunding.', 'Refund']],
      [
        'after a step saved with it',
        [
          ['Looking.', { call: 'lookup' }],
          ['Refunding.', { call: 'refund' }],
        ],
        false,
        ['Looking.', 'Lookup', 'Refunding.', 'Refund'],
      ],
      [
        'after a step saved before it',
        [
          ['Looking.', { call: 'lookup' }],
          ['Refunding.', { call: 'refund' }],
        ],
        true,
        ['Looking.', 'Lookup', 'Refunding.', 'Refund'],
      ],
      [
        'without a word',
        [['Looking.', { call: 'lookup' }], [{ call: 'refund' }]],
        true,
        ['Looking.', 'Lookup', 'Refund'],
      ],
    ])(
      'draws a reply that waits for approval %s once, and goes on when approved',
      async (_, steps, savePerStep, reply) => {
        const agent = serveAgent([...steps, ['Refund sent.']], { savePerStep });
        await askLeaveAndReopen(agent, ['Refund me', ...reply], first, 'tool-call-approval');

        await userEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
        await screen.findByText('Refund sent.', undefined, FIRST_REPLY);
        expect(drawn()).toEqual(['Refund me', ...reply, 'Refund sent.']);
        expect(screen.queryByText('Approved')).not.toBeNull();
        expect(screen.queryByRole('button', { name: 'Approve refund' })).toBeNull();
      },
    );

    it.each([
      ['its own words', 'Looking.', 'Found'],
      ['the words of the first', 'Found', 'Found'],
    ])('draws every step of a reply whose second step has %s', async (_, step1, step2) => {
      const rest = Promise.withResolvers<void>();
      const agent = serveAgent(
        [
          [step1, { call: 'lookup' }],
          [step2, rest.promise, ' it.'],
        ],
        { savePerStep: true },
      );
      await askLeaveAndReopen(agent, ['Refund me', step1, 'Lookup', step2], first, 'text-delta');

      rest.resolve();
      await waitFor(() => expect(drawn()).toEqual(['Refund me', step1, 'Lookup', `${step2} it.`]));
    });
  });
});
