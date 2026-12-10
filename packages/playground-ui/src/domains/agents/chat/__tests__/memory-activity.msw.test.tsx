// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import { ChatProvider } from '../chat-provider';
import { AgentChatFeaturesProvider } from '../features';
import { useChatMessages } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';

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
type OmMarkerData = {
  cycleId: string;
  operationType: 'observation' | 'reflection';
  tokensToObserve?: number;
  tokensObserved?: number;
  tokensToBuffer?: number;
  tokensBuffered?: number;
};
const om = (name: string, data: OmMarkerData): MastraMessagePart => ({ type: `data-om-${name}`, data });
const stateSignal = (id: string, stateId: string, text: string) =>
  message(id, 'signal', [{ type: 'text', text }], {
    signal: { id, type: 'state', tagName: stateId, metadata: { state: { id: stateId, mode: 'snapshot' } } },
  });

// A reloaded thread shaped like the ticket: clock and scopes signals, a memory-only step, then a buffering marker
// directly above an ordinary tool call.
const history = [
  message('u1', 'user', [{ type: 'text', text: 'How many orders shipped last week?' }]),
  stateSignal('s1', 'knowledge-scopes', 'Your session has access to: org'),
  stateSignal('s2', 'current-time', 'UTC: Wednesday, December 9, 2026'),
  message('a1', 'assistant', [
    om('observation-start', { cycleId: 'obs-1', operationType: 'observation', tokensToObserve: 31000 }),
    om('observation-end', { cycleId: 'obs-1', operationType: 'observation', tokensObserved: 31000 }),
  ]),
  message('a2', 'assistant', [
    { type: 'step-start' },
    om('buffering-start', { cycleId: 'buf-1', operationType: 'observation', tokensToBuffer: 12100 }),
    om('buffering-end', { cycleId: 'buf-1', operationType: 'observation', tokensBuffered: 12100 }),
    {
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'call-sql',
        toolName: 'warehouse_execute_sql',
        args: { query: 'select count(*) from orders' },
        result: { rows: [{ count: 42 }] },
      },
    },
    { type: 'text', text: '42 orders shipped last week.' },
  ]),
];

function Transcript() {
  const messages = useChatMessages();
  return (
    <div data-testid="transcript">
      {messages.map(message => (
        <MessageRow key={message.id} message={message} />
      ))}
    </div>
  );
}

function renderThread(hideMemoryActivity: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl="http://localhost:4111">
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChatFeaturesProvider value={{ hideMemoryActivity }}>
            <ChatProvider agentId="support" threadId="thread-1" supportsMemory={false} initialMessages={history}>
              <Transcript />
            </ChatProvider>
          </AgentChatFeaturesProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

describe('a chat with memory activity hidden', () => {
  it('draws the tool call and reply, the scopes signal, and no memory markers or clock', async () => {
    const before = structuredClone(history);
    const { container } = renderThread(true);

    expect(await screen.findByText('Warehouse execute sql')).toBeTruthy();
    expect(screen.getByText('42 orders shipped last week.')).toBeTruthy();
    expect(screen.getByText('knowledge-scopes')).toBeTruthy();
    expect(screen.queryByText('current-time')).toBeNull();
    expect(screen.queryByText(/observ/i)).toBeNull();
    expect(container.querySelector('[data-om-badge]')).toBeNull();
    expect(history).toEqual(before);
  });

  it('still draws them when the host keeps memory activity', async () => {
    const { container } = renderThread(false);

    expect(await screen.findByText('Warehouse execute sql')).toBeTruthy();
    expect(screen.getByText('current-time')).toBeTruthy();
    expect(container.querySelectorAll('[data-om-badge]')).toHaveLength(2);
  });
});
