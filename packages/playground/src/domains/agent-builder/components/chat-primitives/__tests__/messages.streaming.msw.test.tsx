import type { ChunkType } from '@mastra/core/stream';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStreamMessages } from '../../../contexts/stream-chat-context';
import { StreamChatProvider } from '../../../contexts/stream-chat-provider';
import { MessageList } from '../message-list';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const AGENT_ID = 'builder-agent';

const MessageListConnector = () => <MessageList messages={useStreamMessages()} />;

const Providers = ({ children }: { children: ReactNode }) => (
  <MastraReactProvider baseUrl={BASE_URL}>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  </MastraReactProvider>
);

/** The builder's reply as the server sends it: each chunk lands when the test says so. */
const openReply = () => {
  const encoder = new TextEncoder();
  let connection: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      connection = controller;
    },
  });
  server.use(
    http.post(
      `${BASE_URL}/api/agents/${AGENT_ID}/stream`,
      () => new HttpResponse(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ),
  );
  const send = (chunk: { type: ChunkType['type']; payload: object }) =>
    connection?.enqueue(encoder.encode(`data: ${JSON.stringify({ runId: 'run-1', from: 'AGENT', ...chunk })}\n\n`));

  return {
    write: (text: string) => send({ type: 'text-delta', payload: { id: 'text-1', text } }),
    finish: () => {
      send({ type: 'finish', payload: {} });
      connection?.close();
    },
  };
};

const shownText = () => screen.getByTestId('agent-builder-message-list').textContent;

describe('agent-builder streamed reply', () => {
  beforeEach(() => {
    // The `stream` route answers in the request itself, so the test holds the whole reply.
    vi.stubGlobal('MASTRA_AGENT_SIGNALS', 'false');
    server.use(http.get(`${BASE_URL}/api/auth/me`, () => HttpResponse.json({ id: 'user-1' })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  describe('when a bold word is half written', () => {
    it('hides its marker until the reply ends without closing it', async () => {
      const reply = openReply();
      render(
        <StreamChatProvider
          agentId={AGENT_ID}
          threadId="thread-1"
          initialMessages={[]}
          initialUserMessage="Build a standup bot"
        >
          <MessageListConnector />
        </StreamChatProvider>,
        { wrapper: Providers },
      );

      reply.write('Your agent is **rea');
      await waitFor(() => expect(shownText()).toContain('Your agent is rea'));

      reply.finish();
      await waitFor(() => expect(shownText()).toContain('Your agent is **rea'));
    });
  });
});
