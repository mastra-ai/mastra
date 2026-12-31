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
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentChat } from '../agent-chat';
import { TooltipProvider } from '@/ds/components/Tooltip';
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

/** What the model writes in one step: text, or a tool to call. */
type Step = (string | { call: 'refund' })[];

/** A real agent behind the thread's routes. */
function serveAgent(steps: Step[]) {
  const memory = new Memory({ storage: new InMemoryStore() });
  const runIds: string[] = [];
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
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: 't' });
              for (const part of parts) {
                if (typeof part === 'string') controller.enqueue({ type: 'text-delta', id: 't', delta: part });
              }
              controller.enqueue({ type: 'text-end', id: 't' });
              const calls = parts.flatMap(part => (typeof part === 'object' ? [part.call] : []));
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
    http.post<never, SendAgentMessageParams>(
      `${TEST_BASE_URL}/api/agents/support/send-message`,
      async ({ request }) => {
        const { message: sent } = await request.json();
        const { accepted, signal } = send(sent);
        const settled = await accepted;
        const runId = 'runId' in settled && settled.runId ? settled.runId : signal.id;
        runIds.push(runId);
        return HttpResponse.json({ accepted: true, runId, signal });
      },
    ),
  );
  return { agent, runIds, stored: async () => (await memory.recall({ threadId: 't1' })).messages };
}

const row = (text: string) => screen.getByText(text).closest('[data-message-id]');

describe('a thread opened again', () => {
  beforeEach(() => {
    server.use(http.all(`${TEST_BASE_URL}/api/*`, () => HttpResponse.json({}, { status: 404 })));
  });

  it('shows the messages it was left with while its history loads, then what is new', async () => {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();

    const history = Promise.withResolvers<void>();
    const NEWS = message('a2', 'assistant', 'It just shipped.', 3);
    serveHistory(() => [QUESTION, ANSWER, NEWS], history.promise);
    show();

    const kept = row('It ships tomorrow.');
    expect(screen.queryByTestId('thread-history-skeleton')).toBeNull();

    history.resolve();
    await screen.findByText('It just shipped.');
    expect(row('It ships tomorrow.')).toBe(kept);
  });

  it('shows what was said during the last visit', async () => {
    const { stored } = serveAgent([['Refund sent.']]);
    serveHistory(stored);
    const { show, leave } = await openChat({ supportsMemory: true });
    await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
    await screen.findByText('Refund sent.', undefined, FIRST_REPLY);
    await screen.findByRole('button', { name: /send/i });
    await leave();

    serveHistory(stored, new Promise(() => {}));
    show({ supportsMemory: true });
    expect(screen.getByText('Refund me')).toBeTruthy();
    expect(screen.getByText('Refund sent.')).toBeTruthy();
  });

  it('asks for no approval that was given elsewhere in the meantime', async () => {
    const { agent, runIds, stored } = serveAgent([['Refunding.', { call: 'refund' }], ['Refund done.']]);
    serveHistory(stored);
    const { show, leave } = await openChat({ supportsMemory: true });
    await userEvent.type(await screen.findByRole('textbox'), 'Refund me{Enter}');
    await screen.findByRole('button', { name: /approve/i }, FIRST_REPLY);
    await leave();

    const [runId = ''] = runIds;
    const resumed = await agent.approveToolCall({ runId, toolCallId: 'refund' });
    await resumed.consumeStream();
    await waitFor(async () => expect(JSON.stringify(await stored())).toContain('Refund done.'));
    show({ supportsMemory: true });
    await screen.findByText('Refund done.');
    await waitFor(() => expect(screen.queryByRole('button', { name: /approve/i })).toBeNull());
    expect(screen.getAllByText('Refund done.')).toHaveLength(1);
  });

  it('ends on what the server has now for a message whose memory was still being processed', async () => {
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
    let answered = false;
    server.use(
      http.post(`${TEST_BASE_URL}/api/memory/observational-memory/buffer-status`, () => {
        answered = true;
        return HttpResponse.json({ record: null });
      }),
    );
    show();
    // How the processing ended comes first, for the messages of the last visit.
    await waitFor(() => expect(answered).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 100));
    history.resolve();
    await screen.findByText('It just shipped.');
  });

  async function reopenWhileHistoryAnswers(status: number) {
    serveHistory(() => [QUESTION, ANSWER]);
    const { show, leave } = await openChat();
    await screen.findByText('It ships tomorrow.');
    await leave();
    let answered = false;
    server.use(
      http.get(MESSAGES_URL, () => {
        answered = true;
        return HttpResponse.json({ error: 'no' }, { status });
      }),
    );
    show();
    await waitFor(() => expect(answered).toBe(true));
  }

  it('says it could not be loaded once access to it was lost', async () => {
    await reopenWhileHistoryAnswers(403);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load conversation.');
    expect(screen.queryByText('It ships tomorrow.')).toBeNull();
  });

  it('is empty once it was deleted', async () => {
    await reopenWhileHistoryAnswers(404);
    await waitFor(() => expect(screen.queryByText('It ships tomorrow.')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('keeps its messages when the server only fails for a moment', async () => {
    await reopenWhileHistoryAnswers(500);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(screen.getByText('It ships tomorrow.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
