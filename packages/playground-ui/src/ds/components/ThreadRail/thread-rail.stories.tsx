import type { Meta, StoryObj } from '@storybook/react-vite';

import { ThreadRail } from './thread-rail';
import type { ThreadRailTurn } from './thread-rail-turns';

const turns: ThreadRailTurn[] = [
  {
    key: 'turn-1',
    messageId: 'message-1',
    prompt: 'Compare vector databases for semantic search',
    reply: 'Here is a comparison of latency, filtering, and operational tradeoffs.',
    files: [],
    hiddenFileCount: 0,
  },
  {
    key: 'turn-2',
    messageId: 'message-2',
    prompt: 'Use the production requirements from the attached brief',
    reply: 'The brief favors regional availability and predictable filtering performance.',
    files: ['requirements.md', 'architecture.pdf'],
    hiddenFileCount: 2,
  },
  {
    key: 'turn-3',
    messageId: 'message-3',
    prompt: 'Turn that into a recommendation for the platform team',
    reply: 'Start with the managed option and keep the storage adapter boundary explicit.',
    files: [],
    hiddenFileCount: 0,
  },
  {
    key: 'turn-4',
    messageId: 'message-4',
    prompt: 'What would change at ten times the current traffic?',
    reply: 'Index build time and cross-region replication become the main constraints.',
    files: [],
    hiddenFileCount: 0,
  },
];

const meta: Meta<typeof ThreadRail> = {
  title: 'Design System/Navigation/ThreadRail',
  component: ThreadRail,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'The turns of a conversation as stops along its side. Hovering or focusing a stop previews that turn, and picking it scrolls there when the rail sits in a `MessageScrollerProvider`.',
      },
    },
  },
  args: {
    turns,
  },
};

export default meta;
type Story = StoryObj<typeof ThreadRail>;

export const ConversationTimeline: Story = {
  render: args => (
    <div className="flex h-80 w-112 items-center rounded-xl border border-border bg-background px-8">
      <ThreadRail {...args} />
      <p className="ml-8 text-caption text-muted-foreground">Hover or focus a rail stop to preview that turn.</p>
    </div>
  ),
};

/** With no turns, nothing is drawn. */
export const Empty: Story = {
  args: { turns: [] },
  render: args => (
    <div className="h-40 w-80 rounded-xl border border-dashed border-border">
      <ThreadRail {...args} />
    </div>
  ),
};
