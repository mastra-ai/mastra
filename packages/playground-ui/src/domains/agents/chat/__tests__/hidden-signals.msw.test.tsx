// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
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

const at = new Date('2026-12-15T09:30:00.000Z');
const message = (
  id: string,
  role: MastraDBMessage['role'],
  text: string,
  metadata: MastraDBMessage['content']['metadata'] = {},
): MastraDBMessage => ({
  id,
  role,
  createdAt: at,
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: { format: 2, parts: [{ type: 'text', text }], metadata },
});

// A new agent's first thread: the notification that woke it, its knowledge scopes, then its greeting.
const history = [
  message('n1', 'signal', 'Greet the person who just created you.', {
    signal: {
      id: 'n1',
      type: 'notification',
      tagName: 'notification',
      attributes: { source: 'Mastra', kind: 'agent.introduction', priority: 'urgent' },
      metadata: {
        notification: {
          signal: 'notification',
          source: 'Mastra',
          kind: 'agent.introduction',
          priority: 'urgent',
        },
      },
    },
  }),
  message('s1', 'signal', 'Your session has access to: org', {
    signal: {
      id: 's1',
      type: 'state',
      tagName: 'knowledge-scopes',
      metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
    },
  }),
  message('a1', 'assistant', "Hi, I'm Kit."),
];

const HIDDEN = ['knowledge-scopes', 'agent.introduction'];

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

function renderThread(hiddenSignals?: readonly string[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl="http://localhost:4111">
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChatFeaturesProvider value={{ hiddenSignals }}>
            <ChatProvider agentId="kit" threadId="thread-1" supportsMemory={false} initialMessages={history}>
              <Transcript />
            </ChatProvider>
          </AgentChatFeaturesProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

describe('a chat with hidden signals', () => {
  it('draws the greeting without the named notification and state rows', async () => {
    renderThread(HIDDEN);

    expect(await screen.findByText("Hi, I'm Kit.")).toBeTruthy();
    expect(screen.queryByText('knowledge-scopes')).toBeNull();
    expect(screen.queryByText(/agent\.introduction/)).toBeNull();
  });

  it('draws every row when the host hides none', async () => {
    renderThread();

    expect(await screen.findByText("Hi, I'm Kit.")).toBeTruthy();
    expect(screen.getByText('knowledge-scopes')).toBeTruthy();
    expect(screen.getByText(/agent\.introduction/)).toBeTruthy();
  });
});
