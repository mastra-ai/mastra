import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';

import { ChatProvider } from './chat-provider';
import { AgentChatFeaturesProvider } from './features';
import { useChatMessages } from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';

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
        notification: { signal: 'notification', source: 'Mastra', kind: 'agent.introduction', priority: 'urgent' },
      },
    },
  }),
  message('s1', 'signal', 'Your session has access to:\n- org:org_01 (viewer)\n- thread:t_01 (owner)', {
    signal: {
      id: 's1',
      type: 'state',
      tagName: 'knowledge-scopes',
      metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
    },
  }),
  message(
    'a1',
    'assistant',
    "Hi, I'm Kit, a support agent. You can ask me to change my instructions, create other agents, or draw my profile picture.",
  ),
];

const HIDE_BOTH = ['knowledge-scopes', 'agent.introduction'];
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Transcript() {
  const messages = useChatMessages();
  return (
    <div className="flex flex-col gap-2">
      {messages.map(message => (
        <MessageRow key={message.id} message={message} />
      ))}
    </div>
  );
}

/** A transcript with the signal rows named in `hiddenSignals` left out. */
function HiddenSignalsTranscript({ hiddenSignals }: { hiddenSignals: readonly string[] }) {
  return (
    <AgentChatFeaturesProvider value={{ hiddenSignals }}>
      <ChatProvider agentId="kit" threadId="thread-1" supportsMemory={false} initialMessages={history}>
        <div className="mx-auto w-full max-w-3xl">
          <Transcript />
        </div>
      </ChatProvider>
    </AgentChatFeaturesProvider>
  );
}

const meta = {
  title: 'AI/Messages/Hidden Signals',
  component: HiddenSignalsTranscript,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          "`AgentChatFeatures.hiddenSignals` leaves signal rows out of the transcript by name: a signal's tag, the id of the state it writes, or a notification's kind. The agent still receives them and they are still stored. The managed-agents chat hides `knowledge-scopes` and the `agent.introduction` notification that wakes a new agent to greet its creator.",
      },
    },
  },
  args: { hiddenSignals: HIDE_BOTH },
  argTypes: { hiddenSignals: { control: 'object' } },
  decorators: [
    Story => (
      <MastraReactProvider baseUrl="http://localhost:4111">
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <Story />
          </MemoryRouter>
        </QueryClientProvider>
      </MastraReactProvider>
    ),
  ],
} satisfies Meta<typeof HiddenSignalsTranscript>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The managed-agents chat: the greeting starts the conversation. */
export const ManagedAgents: Story = {};

/** Every signal row drawn, as Studio and Factory do by default. */
export const NoneHidden: Story = { args: { hiddenSignals: [] } };
