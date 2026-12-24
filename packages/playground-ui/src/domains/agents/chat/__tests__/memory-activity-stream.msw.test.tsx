// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import type { DataOmBufferingEndPart, DataOmBufferingStartPart } from '@mastra/memory/processors';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ChatProvider } from '../chat-provider';
import { AgentChatFeaturesProvider } from '../features';
import { useChatMessages, useChatRunning, useChatSend } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const TURN = { timeout: 10_000 };

afterEach(cleanup);

const bufferingStart: DataOmBufferingStartPart = {
  type: 'data-om-buffering-start',
  data: {
    cycleId: 'buf-1',
    operationType: 'observation',
    startedAt: '2026-12-09T21:00:00.000Z',
    tokensToBuffer: 12100,
    recordId: 'record-1',
    threadId: 'thread-1',
    threadIds: ['thread-1'],
    config: { scope: 'thread', messageTokens: 30000, observationTokens: 40000 },
  },
};

const bufferingEnd: DataOmBufferingEndPart = {
  type: 'data-om-buffering-end',
  data: {
    cycleId: 'buf-1',
    operationType: 'observation',
    completedAt: '2026-12-09T21:00:04.000Z',
    durationMs: 4000,
    tokensBuffered: 12100,
    bufferedTokens: 900,
    recordId: 'record-1',
    threadId: 'thread-1',
  },
};

const finish = {
  type: 'finish' as const,
  finishReason: 'stop' as const,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

/** A model that calls the SQL tool once, then answers with what it returned. */
function sqlThenAnswer() {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      calls += 1;
      const chunks =
        calls === 1
          ? [
              { type: 'stream-start' as const, warnings: [] },
              {
                type: 'tool-call' as const,
                toolCallId: 'call-sql',
                toolName: 'warehouse_execute_sql',
                input: JSON.stringify({ query: 'select count(*) from orders' }),
              },
              { ...finish, finishReason: 'tool-calls' as const },
            ]
          : [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: '42 orders shipped last week.' },
              { type: 'text-end' as const, id: 't' },
              finish,
            ];
      return { stream: convertArrayToReadableStream(chunks), rawCall: { rawPrompt: [], rawSettings: {} } };
    },
  });
}

/**
 * Serves a real agent run, with memory markers written into its stream where Observational Memory writes them:
 * buffering starts before the tool call and ends after its result. `hold` keeps the stream open after the
 * tool result, so the test can look at the chat mid-run.
 */
function serveAgentWithMemoryMarkers(hold: Promise<void>) {
  const warehouse = createTool({
    id: 'warehouse_execute_sql',
    description: 'Runs SQL against the local test warehouse.',
    inputSchema: z.object({ query: z.string() }),
    execute: async () => ({ rows: [{ count: 42 }] }),
  });
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Answer.',
    model: sqlThenAnswer(),
    tools: { warehouse_execute_sql: warehouse },
    memory: new Memory({ storage: new InMemoryStore() }),
  });
  server.use(
    http.post(`${BASE_URL}/api/agents/support/stream`, async ({ request }) => {
      const body: StreamParams = await request.json();
      const stream = await agent.stream(body.messages, { memory: body.memory });
      const encoder = new TextEncoder();
      const sse = new ReadableStream({
        async start(controller) {
          type StreamedChunk =
            | (typeof stream.fullStream extends AsyncIterable<infer C> ? C : never)
            | ((DataOmBufferingStartPart | DataOmBufferingEndPart) & { runId: string });
          const send = (chunk: StreamedChunk) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          for await (const chunk of stream.fullStream) {
            if (chunk.type === 'tool-call') send({ ...bufferingStart, runId: chunk.runId });
            send(chunk);
            if (chunk.type === 'tool-result') {
              await hold;
              send({ ...bufferingEnd, runId: chunk.runId });
            }
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new HttpResponse(sse, { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
}

function Chat() {
  const send = useChatSend();
  const messages = useChatMessages();
  const { isRunning } = useChatRunning();
  return (
    <>
      <button disabled={isRunning} onClick={() => void send({ message: 'How many orders shipped last week?' })}>
        Ask
      </button>
      <div data-testid="transcript">
        {messages.map(message => (
          <MessageRow key={message.id} message={message} />
        ))}
      </div>
    </>
  );
}

function renderChat(hideMemoryActivity: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChatFeaturesProvider value={{ hideMemoryActivity }}>
            <ChatProvider agentId="support" threadId="thread-1" supportsMemory={false}>
              <Chat />
            </ChatProvider>
          </AgentChatFeaturesProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

async function askAndHoldAfterTheTool(hideMemoryActivity: boolean) {
  let release = () => {};
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  serveAgentWithMemoryMarkers(hold);
  const view = renderChat(hideMemoryActivity);
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await screen.findByText('Warehouse execute sql', undefined, TURN);
  return { ...view, release };
}

describe('memory markers streamed into a run', () => {
  it(
    'are left out while the run streams and after it ends, and the tool call beside them still draws',
    { timeout: 30_000 },
    async () => {
      const { container, release } = await askAndHoldAfterTheTool(true);

      expect(container.querySelector('[data-om-badge]')).toBeNull();
      expect(screen.queryByText(/buffering/i)).toBeNull();

      release();
      await screen.findByText('42 orders shipped last week.', undefined, TURN);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' }).hasAttribute('disabled')).toBe(false));

      expect(screen.getByText('Warehouse execute sql')).toBeTruthy();
      expect(container.querySelector('[data-om-badge]')).toBeNull();
      expect(screen.queryByText(/buffer/i)).toBeNull();
    },
  );

  it('still draw, buffering then buffered, in a chat that keeps memory activity', { timeout: 30_000 }, async () => {
    const { container, release } = await askAndHoldAfterTheTool(false);

    expect(await screen.findByText('Buffering observations', undefined, TURN)).toBeTruthy();

    release();
    expect(await screen.findByText('Buffered observations', undefined, TURN)).toBeTruthy();
    expect(container.querySelectorAll('[data-om-badge]')).toHaveLength(1);
  });
});
