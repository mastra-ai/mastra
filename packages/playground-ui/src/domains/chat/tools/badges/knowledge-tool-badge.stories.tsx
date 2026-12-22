import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { StudioToolCall, toolCallSpies } from '../../../../../.storybook/fixtures/chat/tool-call';
import { knowledgeCard } from './knowledge-card';
import type { KnowledgeCard } from './knowledge-card';
import { KnowledgeToolBadge } from './knowledge-tool-badge';

const actions = toolCallSpies();

// `ToolCard` builds the card from the call with `knowledgeCard`, then hands it to the badge.
function cardFor(toolName: string, input: unknown, output: unknown, errorText?: string): KnowledgeCard {
  const card = knowledgeCard(toolName, input, output, errorText);
  if (!card) throw new Error(`No Knowledge card for ${toolName}`);
  return card;
}

const refundPolicy = { id: 'page-refunds', name: 'Refund policy', ref: 'docs:support#policies/refunds' };
const searchInput = { query: 'refunds over $500' };

const meta = {
  title: 'AI/Tools/Badges/Knowledge Tool Badge',
  component: KnowledgeToolBadge,
  args: {
    toolName: 'knowledge_search',
    toolCallId: 'call-knowledge',
    args: searchInput,
    toolApprovalMetadata: undefined,
    isNetwork: false,
    card: cardFor('knowledge_search', searchInput, {
      results: [
        {
          page: refundPolicy,
          note: { id: 'note-1', text: 'Refunds over $500 need a manager’s approval.' },
        },
        { page: { id: 'page-escalations', name: 'Escalations' } },
      ],
    }),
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
          'Studio’s row for a Knowledge tool call (`ToolCard`’s `knowledge` kind): what the call found or changed, from its settled result, or what it tried and the error it got.',
      },
    },
  },
} satisfies Meta<typeof KnowledgeToolBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Searched: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('knowledge-tool-badge')).toHaveTextContent('Searched Knowledge');
    await userEvent.click(canvas.getByRole('button', { expanded: false }));
    await expect(canvas.getByText('Refund policy')).toBeVisible();
    await expect(canvas.getByText(/need a manager/)).toBeVisible();
  },
};

export const NoMatches: Story = {
  args: { card: cardFor('knowledge_search', searchInput, { results: [] }) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { expanded: false }));
    await expect(within(canvasElement).getByText('No matches')).toBeVisible();
  },
};

export const ReadFailed: Story = {
  args: {
    toolName: 'knowledge_read',
    args: { page: 'docs:support#policies/returns' },
    status: 'error',
    card: cardFor('knowledge_read', { page: 'docs:support#policies/returns' }, undefined, 'Page not found'),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('knowledge-tool-badge')).toHaveTextContent("Couldn't read");
    await userEvent.click(canvas.getByRole('button', { expanded: false }));
    await expect(canvas.getByTestId('knowledge-tool-error')).toHaveTextContent('Page not found');
  },
};
