import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { RecordedToolCard } from '../recorded-tool-card';
import { AgentBadge } from './agent-badge';
import type { AgentMessage } from './agent-badge';

const actions = toolCallSpies();

const lookingUp: AgentMessage = { type: 'text', content: 'Looking up refunds requested this week.' };

const messages: AgentMessage[] = [
  lookingUp,
  {
    type: 'tool',
    toolName: 'list_refunds',
    toolCallId: 'call-child-1',
    args: { since: '2026-05-22' },
    toolOutput: { count: 2, refunds: ['ord_8812', 'ord_9120'] },
  },
  { type: 'text', content: 'Two refunds were requested: **ord_8812** and **ord_9120**.' },
];

const meta = {
  title: 'AI/Tools/Badges/Agent Badge',
  component: AgentBadge,
  args: {
    agentId: 'researcher',
    toolName: 'agent-researcher',
    toolCallId: 'call-agent',
    toolApprovalMetadata: undefined,
    isNetwork: false,
    metadata: { mode: 'stream' },
    messages,
    isComplete: true,
    // The host draws each nested call; a recorded card, as in a recorded transcript.
    renderToolCard: call => <RecordedToolCard {...call} />,
  },
  decorators: [
    Story => (
      <StudioToolCall actions={actions}>
        <Story />
      </StudioToolCall>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'A sub-agent call in Studio’s chat (`AgentBadgeWrapper`, `ToolCard`’s `agent` kind): the sub-agent’s own messages and tool calls, nested under its row.',
      },
    },
  },
} satisfies Meta<typeof AgentBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Finished: the row closes and opens on the sub-agent's transcript. */
export const Completed: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /researcher/, expanded: false }));
    await expect(canvas.getByText('Looking up refunds requested this week.')).toBeVisible();
    await expect(canvas.getByText('ord_9120')).toBeVisible();
  },
};

/** Still answering: the transcript stays open while its last call runs. */
export const Running: Story = {
  args: {
    status: 'running',
    isComplete: false,
    messages: [
      lookingUp,
      { type: 'tool', toolName: 'list_refunds', toolCallId: 'call-child-1', args: { since: '2026-05-22' } },
    ],
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Looking up refunds requested this week.')).toBeVisible();
  },
};

export const Failed: Story = {
  args: { status: 'error', errorText: 'The researcher agent ran out of steps.', messages: [lookingUp] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId('agent-error')).toHaveTextContent(
      'The researcher agent ran out of steps.',
    );
  },
};

/** A long sub-agent thread opened from history pages its earlier messages in. */
export const WithEarlierMessages: Story = {
  args: { onLoadPrevious: fn(), isComplete: false },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Load earlier messages' }));
    await expect(args.onLoadPrevious).toHaveBeenCalledOnce();
  },
};
