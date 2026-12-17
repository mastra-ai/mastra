// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { StreamParams } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ChatProvider } from '../chat-provider';
import { Thread } from '../thread';
import { emptyMcpServers } from './fixtures/mcp-servers';
import { useChatSend } from '@/domains/chat/context/chat-context';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const TURN = { timeout: 10_000 };

const finish = {
  type: 'finish' as const,
  finishReason: 'stop' as const,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

/** Calls a tool in its first step, then streams its answer in two pieces. */
function toolThenAnswer() {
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
              { type: 'text-delta' as const, id: 't', delta: '42 orders' },
              { type: 'text-delta' as const, id: 't', delta: ' shipped last week.' },
              { type: 'text-end' as const, id: 't' },
              finish,
            ];
      return { stream: convertArrayToReadableStream(chunks), rawCall: { rawPrompt: [], rawSettings: {} } };
    },
  });
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { open, opened };
}

/** Serves a real agent run that pauses before it starts, after the tool result, and in the middle of the answer. */
function serveHeldRun() {
  const beforeStart = gate();
  const afterTool = gate();
  const midAnswer = gate();
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Answer.',
    model: toolThenAnswer(),
    tools: {
      warehouse_execute_sql: createTool({
        id: 'warehouse_execute_sql',
        description: 'Runs SQL against the local test warehouse.',
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ rows: [{ count: 42 }] }),
      }),
    },
  });
  server.use(
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(emptyMcpServers)),
    http.post(`${BASE_URL}/api/agents/support/stream`, async ({ request }) => {
      const body: StreamParams = await request.json();
      await beforeStart.opened;
      const stream = await agent.stream(body.messages);
      const encoder = new TextEncoder();
      const sse = new ReadableStream({
        async start(controller) {
          let deltas = 0;
          for await (const chunk of stream.fullStream) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            if (chunk.type === 'tool-result') await afterTool.opened;
            if (chunk.type === 'text-delta' && ++deltas === 1) await midAnswer.opened;
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new HttpResponse(sse, { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
  return { beforeStart, afterTool, midAnswer };
}

function AskButton() {
  const send = useChatSend();
  return <button onClick={() => void send({ message: 'How many orders shipped last week?' })}>Ask</button>;
}

function renderThread() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChatProvider agentId="support" threadId="thread-1" supportsMemory={false}>
            <AskButton />
            <Thread agentId="support" agentName="support" threadId="thread-1" />
          </ChatProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

describe('the working indicator during a run', () => {
  it(
    'shows only until the reply draws its first output, and stays gone between steps',
    { timeout: 30_000 },
    async () => {
      const { beforeStart, afterTool, midAnswer } = serveHeldRun();
      renderThread();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

      await screen.findByTestId('pending-indicator', undefined, TURN);

      beforeStart.open();
      await screen.findByText('Warehouse execute sql', undefined, TURN);
      expect(screen.queryByTestId('pending-indicator')).toBeNull();

      afterTool.open();
      await screen.findByText(/42 orders/, undefined, TURN);
      expect(screen.queryByTestId('pending-indicator')).toBeNull();

      midAnswer.open();
      await screen.findByText('42 orders shipped last week.', undefined, TURN);
      expect(screen.queryByTestId('pending-indicator')).toBeNull();
    },
  );
});
