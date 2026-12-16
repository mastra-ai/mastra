// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ChatProvider } from '../chat-provider';
import { AgentChatFeaturesProvider } from '../features';
import type { AgentChatFeatures } from '../features';
import { Thread } from '../thread';
import { emptyMcpServers } from './fixtures/mcp-servers';
import { useChatMessages, useChatRunning, useChatSend } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const TURN = { timeout: 10_000 };
const MANAGED: AgentChatFeatures = {
  hideMemoryActivity: true,
  contextSignals: 'with-tools',
  toolActivity: {
    collapseFrom: 2,
    summary: 'words',
    toolSource: toolName => (toolName.startsWith('slack_') ? 'Slack' : undefined),
  },
};
const SCOPES_TEXT = '\n  Your session has access to:\n  - org:org_1 (viewer)\n';

const writeText = vi.fn<(text: string) => Promise<void>>();
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(cleanup);

const at = new Date('2026-12-09T21:00:00.000Z');
const message = (
  id: string,
  role: MastraDBMessage['role'],
  parts: MastraMessagePart[],
  metadata: MastraDBMessage['content']['metadata'] = {},
): MastraDBMessage => ({
  id,
  role,
  createdAt: at,
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: { format: 2, parts, metadata },
});
const stateSignal = (id: string, stateId: string, text: string) =>
  message(id, 'signal', [{ type: 'text', text }], {
    signal: { id, type: 'state', tagName: stateId, metadata: { state: { id: stateId, mode: 'snapshot' } } },
  });

// The reviewed thread: context signals, then a reply with a failed call, a second call and the answer. A later
// turn's signal has no reply yet.
const history = [
  message('u1', 'user', [{ type: 'text', text: 'Post this message: APPROVAL-SNAP-1' }]),
  stateSignal('s1', 'knowledge-scopes', SCOPES_TEXT),
  stateSignal('s2', 'current-time', 'UTC: Wednesday, December 9, 2026'),
  message('a1', 'assistant', [
    {
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'call-slack',
        toolName: 'slack_send_message',
        args: { channel_id: 'C1', text: 'APPROVAL-SNAP-1' },
        result: { error: 'Tool not found' },
      },
    },
    {
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'call-ts',
        toolName: 'execute_typescript',
        args: { code: 'post()' },
        result: { ok: true },
      },
    },
    { type: 'text', text: 'Posted to #random: APPROVAL-SNAP-1' },
  ]),
  message('u2', 'user', [{ type: 'text', text: 'And again?' }]),
  stateSignal('s3', 'knowledge-scopes', SCOPES_TEXT),
];

function Transcript() {
  const messages = useChatMessages();
  return (
    <>
      {messages.map(shown => (
        <MessageRow key={shown.id} message={shown} />
      ))}
    </>
  );
}

function renderThread(features: AgentChatFeatures, children = <Transcript />, initialMessages = history) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChatFeaturesProvider value={features}>
            <ChatProvider
              agentId="support"
              threadId="thread-1"
              supportsMemory={false}
              initialMessages={initialMessages}
            >
              {children}
            </ChatProvider>
          </AgentChatFeaturesProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

const rowOf = (element: HTMLElement): HTMLElement => {
  const row = element.closest<HTMLElement>('[data-message-id]');
  if (!row) throw new Error('Not inside a message row');
  return row;
};
const scopesRow = (index = 0): HTMLElement => {
  const row = screen.getAllByRole('group', { name: 'Signal: knowledge-scopes' })[index];
  if (!row) throw new Error(`No knowledge-scopes row ${index}`);
  return row;
};

/** Opens the reply's "Used N tools" group, so its rows show. */
async function openToolGroup(name = 'Used Slack, ran code') {
  const group = await screen.findByRole('group', { name });
  fireEvent.click(within(group).getAllByRole('button')[0] ?? group);
  return group;
}

describe('context signals in a managed-agents reply', () => {
  it('fold with the reply’s tool calls into one row that says what they did', async () => {
    renderThread(MANAGED);
    const group = await openToolGroup();
    const reply = rowOf(group);

    expect(reply.dataset.messageId).toBe('a1');
    expect(within(group).getByRole('group', { name: 'slack_send_message' })).toBeTruthy();
    expect(within(group).getByRole('group', { name: 'execute_typescript' })).toBeTruthy();
    expect(group.contains(scopesRow())).toBe(true);
    expect(screen.queryByText('current-time')).toBeNull();
  });

  it('copies a signal’s text from inside its opened row', async () => {
    renderThread(MANAGED);
    await openToolGroup();
    const scopes = scopesRow();

    fireEvent.click(within(scopes).getByRole('button', { name: /knowledge-scopes/ }));
    fireEvent.click(await within(scopes).findByRole('button', { name: 'Copy to clipboard' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SCOPES_TEXT.trim()));
  });

  it('draws a signal with no reply yet as a row alone', async () => {
    renderThread(MANAGED);
    await openToolGroup();
    const waiting = rowOf(scopesRow(1));

    expect(waiting.dataset.messageId).toBe('s3');
  });

  it('keeps each signal a message of its own, and no "Used" group, where the host does not group them', async () => {
    renderThread({});
    const slack = await screen.findByText('Slack send message');
    const scopes = rowOf(scopesRow());

    expect(scopes.dataset.messageId).toBe('s1');
    expect(scopes).not.toBe(rowOf(slack));
    expect(screen.queryByRole('group', { name: /^Tool group:/ })).toBeNull();
  });
});

/** Serves a real run: core echoes the context signal before model output, then a tool call, held before its result. */
/** `afterSignal` holds the stream between the signal and the reply's first output. */
function serveRunWithContextSignal(hold: Promise<void>, afterSignal: Promise<void> = Promise.resolve()) {
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => {
      calls += 1;
      const finish = {
        type: 'finish' as const,
        finishReason: calls === 1 ? ('tool-calls' as const) : ('stop' as const),
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
      const chunks =
        calls === 1
          ? [
              { type: 'stream-start' as const, warnings: [] },
              {
                type: 'tool-call' as const,
                toolCallId: 'call-slack',
                toolName: 'slack_send_message',
                input: JSON.stringify({ text: 'APPROVAL-SNAP-1' }),
              },
              finish,
            ]
          : [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: 'Posted.' },
              { type: 'text-end' as const, id: 't' },
              finish,
            ];
      return { stream: convertArrayToReadableStream(chunks), rawCall: { rawPrompt: [], rawSettings: {} } };
    },
  });
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Answer.',
    model,
    tools: {
      slack_send_message: createTool({
        id: 'slack_send_message',
        description: 'Posts to the local test Slack.',
        inputSchema: z.object({ text: z.string() }),
        execute: async () => ({ ok: true }),
      }),
    },
    memory: new Memory({ storage: new InMemoryStore() }),
  });
  server.use(
    http.post(`${BASE_URL}/api/agents/support/stream`, async ({ request }) => {
      const body: StreamParams = await request.json();
      const stream = await agent.stream(body.messages, { memory: body.memory });
      const encoder = new TextEncoder();
      type DataSignalChunk = {
        type: 'data-signal';
        runId: string;
        data: {
          id: string;
          type: 'state';
          tagName: string;
          contents: string;
          metadata: { state: { id: string; mode: 'snapshot' } };
        };
      };
      type StreamedChunk = (typeof stream.fullStream extends AsyncIterable<infer C> ? C : never) | DataSignalChunk;
      const write = (controller: ReadableStreamDefaultController, chunk: StreamedChunk) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      const sse = new ReadableStream({
        async start(controller) {
          for await (const chunk of stream.fullStream) {
            if (chunk.type === 'tool-result') await hold;
            if (chunk.type === 'start') {
              write(controller, {
                type: 'data-signal',
                runId: chunk.runId,
                data: {
                  id: 'live-scopes',
                  type: 'state',
                  tagName: 'knowledge-scopes',
                  contents: SCOPES_TEXT,
                  metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
                },
              });
              await afterSignal;
            }
            write(controller, chunk);
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new HttpResponse(sse, { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
}

function Ask() {
  const send = useChatSend();
  const { isRunning } = useChatRunning();
  return (
    <>
      <button disabled={isRunning} onClick={() => void send({ message: 'Post this message: APPROVAL-SNAP-1' })}>
        Ask
      </button>
      <Transcript />
    </>
  );
}

describe('a context signal streamed into a run', () => {
  it(
    'joins the reply beside its call while it streams, and stays there once it ends',
    { timeout: 30_000 },
    async () => {
      let release = () => {};
      serveRunWithContextSignal(
        new Promise<void>(resolve => {
          release = resolve;
        }),
      );
      renderThread(MANAGED, <Ask />, []);
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

      const slack = await screen.findByText('Slack send message', undefined, TURN);
      expect(rowOf(scopesRow())).toBe(rowOf(slack));

      release();
      await screen.findByText('Posted.', undefined, TURN);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' }).hasAttribute('disabled')).toBe(false));

      const reply = rowOf(screen.getByText('Slack send message'));
      expect(rowOf(scopesRow())).toBe(reply);
      expect(within(reply).getByText('Posted.')).toBeTruthy();
    },
  );
});

describe('a context signal the reply then takes in', () => {
  it('keeps its row on screen, as the same element, when the reply starts', { timeout: 30_000 }, async () => {
    server.use(http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(emptyMcpServers)));
    let replyStarts = () => {};
    serveRunWithContextSignal(
      Promise.resolve(),
      new Promise<void>(resolve => {
        replyStarts = resolve;
      }),
    );
    renderThread(
      MANAGED,
      <>
        <Ask />
        <Thread agentId="support" agentName="support" threadId="thread-1" />
      </>,
      [],
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const thread = screen.getByTestId('thread-message-column');
    const scopes = await within(thread).findByRole('group', { name: 'Signal: knowledge-scopes' }, TURN);

    replyStarts();
    await within(thread).findByText('Posted.', undefined, TURN);
    expect(within(thread).getByRole('group', { name: 'Signal: knowledge-scopes' })).toBe(scopes);
  });
});
