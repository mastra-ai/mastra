// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { SendAgentMessageParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentChat } from '../agent-chat';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { ARRIVING_CLASS } from '@/ds/tokens';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const MESSAGES_URL = `${TEST_BASE_URL}/api/memory/threads/:threadId/messages`;

const message = (id: string, role: 'user' | 'assistant', text: string, second = 0): MastraDBMessage => ({
  id,
  role,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const QUESTION = message('q1', 'user', 'Where is my order?', 1);
const ANSWER = message('a1', 'assistant', 'It ships tomorrow.', 2);

/** Answers the thread's history once `gate` settles, or right away without one. */
function serveHistory(read: () => MastraDBMessage[] | Promise<MastraDBMessage[]>, gate?: Promise<unknown>) {
  server.use(
    http.get(MESSAGES_URL, async () => {
      await gate;
      return HttpResponse.json({ messages: await read(), hasMore: false });
    }),
  );
}

const chat = (props: Partial<Parameters<typeof AgentChat>[0]> = {}) => (
  <MemoryRouter>
    <TooltipProvider>
      <AgentChat
        agentId="support"
        agentName="Support"
        modelVersion="v2"
        threadId="t1"
        memory
        supportsMemory={false}
        {...props}
      />
    </TooltipProvider>
  </MemoryRouter>
);

/** Opens the chat, and leaves it the way navigation does, once what that asks the server has come. */
async function openChat(props?: Parameters<typeof chat>[0]) {
  const { rerender, queryClient } = renderWithProviders(chat(props));
  return {
    show: (next?: Parameters<typeof chat>[0]) => rerender(chat(next)),
    leave: async () => {
      rerender(<></>);
      await waitFor(() => expect(queryClient.isFetching({ queryKey: ['memory', 'messages'] })).toBe(0));
    },
  };
}

/** The agent's first run loads what it needs, which takes a while on a busy machine. */
const FIRST_REPLY = { timeout: 10_000 };

/** What the model writes in one step: text, a pause until a promise settles, a tool to call. */
type Step = (string | Promise<unknown> | { call: 'lookup' | 'ask' | 'refund' })[];

/** A real agent behind the thread's routes. Its stream reaches the chat once `connected` settles. */
function serveAgent(steps: Step[], connected?: Promise<unknown>) {
  const memory = new Memory({ storage: new InMemoryStore() });
  let step = 0;
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Reply.',
    model: new MockLanguageModelV2({
      doStream: async () => {
        const parts = steps[step++] ?? [];
        return {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: 't' });
              for (const part of parts) {
                if (typeof part === 'string') controller.enqueue({ type: 'text-delta', id: 't', delta: part });
                else if (part instanceof Promise) await part;
              }
              controller.enqueue({ type: 'text-end', id: 't' });
              const calls = parts.flatMap(part => (typeof part === 'object' && 'call' in part ? [part.call] : []));
              for (const toolName of calls) {
                controller.enqueue({ type: 'tool-call', toolCallId: toolName, toolName, input: '{}' });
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
    }),
    memory,
    tools: {
      lookup: createTool({ id: 'lookup', description: 'Look up', execute: async () => 'found' }),
      ask: createTool({ id: 'ask', description: 'Ask', execute: async (_, { agent }) => agent?.suspend({}) }),
      refund: createTool({ id: 'refund', description: 'Refund', requireApproval: true, execute: async () => 'paid' }),
    },
    defaultOptions: { savePerStep: true },
  });
  new Mastra({ agents: { support: agent }, storage: new InMemoryStore(), logger: false });
  const send = (sent: SendAgentMessageParams['message']) =>
    agent.sendMessage(sent, { threadId: 't1', resourceId: 'support' });
  server.use(
    http.get(`${TEST_BASE_URL}/api/memory/config`, () => HttpResponse.json({ config: { lastMessages: 10 } })),
    http.post(`${TEST_BASE_URL}/api/agents/support/threads/subscribe`, async () => {
      await connected;
      const subscription = await agent.subscribeToThread({ threadId: 't1', resourceId: 'support' });
      const encoder = new TextEncoder();
      return new HttpResponse(
        new ReadableStream({
          async start(controller) {
            for await (const chunk of subscription.stream) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
          },
          cancel: () => subscription.unsubscribe(),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }),
    http.post(`${TEST_BASE_URL}/api/agents/support/send-message`, async ({ request }) => {
      const { message: sent } = (await request.json()) as SendAgentMessageParams;
      const { accepted, signal } = send(sent);
      const settled = await accepted;
      return HttpResponse.json({ accepted: true, runId: 'runId' in settled ? settled.runId : signal.id, signal });
    }),
  );
  return { send, stored: async () => (await memory.recall({ threadId: 't1' })).messages };
}

/** One per message: a row holds its message, and both carry its id. */
const rows = () => [...document.querySelectorAll('[data-message-id] [data-message-id]')];

const row = (text: string) => screen.getByText(text).closest('[data-message-id]');

const isOutOfReach = () => screen.getByTestId('thread-message-column').hasAttribute('inert');

describe('a thread opened again', () => {
  beforeEach(() => {
    server.use(http.all(`${TEST_BASE_URL}/api/*`, () => HttpResponse.json({}, { status: 404 })));
  });

  it('shows the messages it was left with, out of reach, until its history loads', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const history = Promise.withResolvers<void>();
    const NEWS = message('a2', 'assistant', 'It just shipped.', 3);
    serveHistory(() => [QUESTION, ANSWER, NEWS], history.promise);
    show();

    const kept = row('It ships tomorrow.');
    expect(isOutOfReach()).toBe(true);
    expect(screen.queryByTestId('thread-history-skeleton')).toBeNull();

    history.resolve();
    await screen.findByText('It just shipped.');
    expect(isOutOfReach()).toBe(false);
    expect(row('It ships tomorrow.')).toBe(kept);
  });

  it('keeps what was said during the last visit, as the same rows once history lands', async () => {
    const { stored } = serveAgent([['Refund sent.']]);
    serveHistory(() => []);
    const { show, leave } = await openChat({ supportsMemory: true });
    await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
    await screen.findByText('Refund sent.', undefined, FIRST_REPLY);
    await waitFor(async () => expect(await stored()).toHaveLength(2));
    serveHistory(stored);
    await leave();

    const history = Promise.withResolvers<void>();
    serveHistory(stored, history.promise);
    show({ supportsMemory: true });
    const question = row('Refund me');
    const answer = row('Refund sent.');
    expect(isOutOfReach()).toBe(true);

    history.resolve();
    await waitFor(() => expect(isOutOfReach()).toBe(false));
    expect(row('Refund sent.')).toBe(answer);
    expect(row('Refund me')).toBe(question);
  });

  it.each<[string, Step[], () => Promise<unknown>]>([
    ['was being written', [['Refunding.', new Promise(() => {})]], async () => {}],
    [
      'waited for an approval',
      [['Refunding.', { call: 'refund' }]],
      () => screen.findByRole('button', { name: /approve/i }),
    ],
    ['waited for an answer', [['Refunding.', { call: 'ask' }]], () => screen.findByText('Suspend payload')],
  ])('loads as usual when a reply %s, and draws it once', async (_, steps, untilThen) => {
    const { stored } = serveAgent(steps);
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat({ supportsMemory: true });
    await screen.findByText('It ships tomorrow.');
    await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
    await screen.findByText('Refunding.', undefined, FIRST_REPLY);
    await untilThen();
    await leave();

    const history = Promise.withResolvers<void>();
    serveHistory(async () => [QUESTION, ANSWER, ...(await stored())], history.promise);
    show({ supportsMemory: true });
    expect(screen.getByTestId('thread-history-skeleton')).toBeTruthy();
    await screen.findByText('Refunding.');
    await untilThen();
    history.resolve();
    await screen.findByText('It ships tomorrow.');
    expect(screen.getAllByText('Refunding.')).toHaveLength(1);
  });

  it('goes back on nothing while the live reply has only its latest part', async () => {
    const connected = Promise.withResolvers<void>();
    const { send, stored } = serveAgent(
      [
        ['Looking.', { call: 'lookup' }],
        ['Found', new Promise(() => {})],
      ],
      connected.promise,
    );
    send('Where is it?');
    await waitFor(async () => expect(await stored()).toHaveLength(2), FIRST_REPLY);
    serveHistory(stored);
    const { show, leave } = await openChat({ supportsMemory: true });
    await screen.findByText('Looking.');
    await leave();

    serveHistory(stored, new Promise(() => {}));
    show({ supportsMemory: true });
    connected.resolve();
    await screen.findByRole('button', { name: /cancel/i });
    expect(screen.getAllByText('Looking.')).toHaveLength(1);
    expect(rows()).toHaveLength(2);
  });

  it('ends on what the server has now, also for a message whose memory was still being processed', async () => {
    const buffering = (step: 'start' | 'end'): MastraDBMessage['content']['parts'][number] => ({
      type: `data-om-buffering-${step}`,
      data: { cycleId: 'c1', operationType: 'observation', recordId: 'r1', threadId: 't1' },
    });
    const reply = (...parts: MastraDBMessage['content']['parts']): MastraDBMessage => ({
      ...ANSWER,
      content: { format: 2, parts: [...ANSWER.content.parts, buffering('start'), ...parts] },
    });
    server.use(
      http.all(`${TEST_BASE_URL}/api/memory/observational-memory/*`, () => HttpResponse.json({ record: null })),
    );
    serveHistory(() => [QUESTION, reply()]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const history = Promise.withResolvers<void>();
    serveHistory(
      () => [QUESTION, reply(buffering('end'), { type: 'text', text: 'It just shipped.' })],
      history.promise,
    );
    show();
    await new Promise(resolve => setTimeout(resolve, 100));
    history.resolve();
    await screen.findByText('It just shipped.');
  });

  it('shows a message sent before its history is in', async () => {
    serveAgent([['Refund sent.']]);
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat({ supportsMemory: true });
    await screen.findByText('It ships tomorrow.');
    await leave();

    serveHistory(() => [QUESTION, ANSWER], new Promise(() => {}));
    show({ supportsMemory: true });
    await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
    await screen.findByText('Refund sent.', undefined, FIRST_REPLY);
    expect(rows().map(({ textContent }) => textContent)).toEqual([
      'Where is my order?',
      'It ships tomorrow.',
      'Refund me',
      'Refund sent.',
    ]);
  });

  it('shows them again under the same request context', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat({ requestContext: { tenant: 'b' } });
    await screen.findByText('It ships tomorrow.');
    await leave();

    serveHistory(() => [QUESTION, ANSWER], new Promise(() => {}));
    show({ requestContext: { tenant: 'b' } });
    expect(screen.getByText('It ships tomorrow.')).toBeTruthy();
  });

  it('hands over the messages it was missing without fading them in', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const LOOKUP: MastraDBMessage = {
      ...message('a2', 'assistant', 'It just shipped.', 3),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'result', toolCallId: 'c1', toolName: 'lookup', args: {}, result: 'shipped' },
          },
        ],
      },
    };
    serveHistory(() => [QUESTION, ANSWER, LOOKUP]);
    show();
    await screen.findByText(/lookup/i);
    expect(document.querySelector(`.${ARRIVING_CLASS}`)).toBeNull();
  });

  it('still holds them out of reach when the history came after the reader had left', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const history = Promise.withResolvers<void>();
    serveHistory(() => [QUESTION, ANSWER], history.promise);
    show();
    history.resolve();
    await leave();

    serveHistory(() => [QUESTION, ANSWER], new Promise(() => {}));
    show();
    await screen.findByText('It ships tomorrow.');
    expect(isOutOfReach()).toBe(true);
  });

  it('loads a thread that had no messages yet, instead of welcoming the reader', async () => {
    serveHistory(() => []);
    const { show, leave } = await openChat();
    await screen.findByTestId('thread-welcome');
    await leave();

    serveHistory(() => [QUESTION, ANSWER], new Promise(() => {}));
    show();
    await screen.findByTestId('thread-history-skeleton');
    expect(screen.queryByTestId('thread-welcome')).toBeNull();
  });

  it('goes to a linked message once, when the history is in', async () => {
    const scrollIntoView = vi.fn();
    // jsdom has no layout, so it leaves this out.
    Element.prototype.scrollIntoView = scrollIntoView;
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const history = Promise.withResolvers<void>();
    serveHistory(() => [QUESTION, ANSWER], history.promise);
    show({ messageId: 'q1' });
    await screen.findByText('It ships tomorrow.');
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(scrollIntoView).not.toHaveBeenCalled();
    history.resolve();
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledOnce());
  });

  it('shows an emptied thread as empty', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    serveHistory(() => []);
    show();
    expect(screen.getByText('It ships tomorrow.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('It ships tomorrow.')).toBeNull());
  });

  it('drops the messages once the thread can no longer be loaded', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    server.use(http.get(MESSAGES_URL, () => HttpResponse.json({ error: 'forbidden' }, { status: 403 })));
    show();
    await screen.findByRole('alert');
    expect(screen.queryByText('It ships tomorrow.')).toBeNull();
    await leave();

    show();
    expect(screen.queryByText('It ships tomorrow.')).toBeNull();
    await screen.findByRole('alert');
  });

  it.each([
    ['another thread', { threadId: 't2' }],
    ['another agent', { agentId: 'sales' }],
    ['another request context', { requestContext: { tenant: 'b' } }],
  ])('never shows them for %s', async (_, other) => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');

    const history = Promise.withResolvers<void>();
    serveHistory(() => [], history.promise);
    await leave();
    show(other);
    expect(screen.queryByText('It ships tomorrow.')).toBeNull();
    history.resolve();
  });

  it('follows the thread when the chat stays mounted', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show } = await openChat();
    await screen.findByText('It ships tomorrow.');
    serveHistory(() => [message('b1', 'assistant', 'Other thread.')]);
    show({ threadId: 't2' });
    await screen.findByText('Other thread.');

    const history = Promise.withResolvers<void>();
    serveHistory(() => [QUESTION, ANSWER], history.promise);
    show();
    await screen.findByText('It ships tomorrow.');
    await waitFor(() => expect(screen.queryByText('Other thread.')).toBeNull());
    history.resolve();
    await waitFor(() => expect(isOutOfReach()).toBe(false));
  });
});
