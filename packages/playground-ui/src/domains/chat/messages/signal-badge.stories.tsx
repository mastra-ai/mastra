import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { SignalBadge } from './signal-badge';
import type { SignalData } from './signal-data';
import { AgentChatFeaturesProvider } from '@/domains/agents/chat/features';
import type { AgentChatFeatures } from '@/domains/agents/chat/features';
import { TooltipProvider } from '@/ds/components/Tooltip';

const reviewRequested: SignalData = {
  type: 'notification',
  tagName: 'notification',
  contents: 'A reviewer requested changes on pull request 128.',
  metadata: {
    notification: {
      signal: 'notification',
      source: 'github',
      kind: 'review.changes_requested',
      priority: 'urgent',
      status: 'delivered',
    },
  },
};

const scopes: SignalData = {
  type: 'state',
  tagName: 'knowledge-scopes',
  contents: 'Your session has access to:\n- org:org_01 (viewer)\n- thread:t_01 (owner)',
  metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
};

const meta = {
  title: 'AI/Messages/Signal Badge',
  component: SignalBadge,
  args: { signal: reviewRequested },
  argTypes: {
    signal: { description: 'The `data-signal` payload, as the stream or the memory carries it.' },
    defaultOpen: { description: 'Starts open, as traces draw it.', control: 'boolean' },
  },
  decorators: [
    (Story, { parameters }) => {
      const features: AgentChatFeatures = { contextSignals: parameters.contextSignals };
      return (
        <TooltipProvider>
          <AgentChatFeaturesProvider value={features}>
            <div className="w-full max-w-3xl p-4">
              <Story />
            </div>
          </AgentChatFeaturesProvider>
        </TooltipProvider>
      );
    },
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'What reached the agent besides messages, picked from the signal: a notification, a piece of state, a skill, or any other reactive signal. The task list draws docked above the composer, never as a line.',
      },
    },
  },
} satisfies Meta<typeof SignalBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Names its source and kind, with its priority and status beside them. */
export const Notification: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('github / review.changes_requested')).toBeVisible();
    await expect(canvas.getByText('urgent')).toBeVisible();
    await expect(canvas.getByText('delivered')).toBeVisible();
  },
};

/** Several notifications, batched into one. */
export const NotificationSummary: Story = {
  args: {
    signal: {
      type: 'notification',
      tagName: 'notification-summary',
      contents: '3 comments and 1 review on pull request 128.',
      metadata: { notification: { signal: 'summary', pending: 4 } },
    },
  },
};

/** An event from an MCP server, whose words are the server's and not to be trusted. The badge says some were missed. */
export const McpEvent: Story = {
  args: {
    signal: {
      type: 'notification',
      contents: 'Ticket 5120 was created by a customer.',
      attributes: {
        source: 'mcp-events',
        kind: 'mcp-event',
        server: 'tickets',
        event: 'ticket.created',
        truncated: true,
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Gap: events may have been skipped')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: /tickets: ticket\.created/ }));
    await waitFor(() => expect(canvas.getByText('Untrusted event data from the MCP server')).toBeVisible());
  },
};

export const McpSubscriptionEnded: Story = {
  args: {
    signal: {
      type: 'notification',
      contents: 'The server closed the subscription.',
      attributes: { kind: 'mcp-event-subscription-ended', server: 'tickets', event: 'ticket.created' },
    },
  },
};

/** A piece of state the agent keeps, as a snapshot or what changed in it. */
export const State: Story = { args: { signal: scopes, defaultOpen: true } };

/** Among the tool calls, as the managed-agents chat draws it, state can be copied. */
export const StateWithTools: Story = {
  args: State.args,
  parameters: { contextSignals: 'with-tools' },
  play: async ({ canvasElement }) => {
    await userEvent.setup().click(await within(canvasElement).findByRole('button', { name: /copy/i }));
    await expect(await navigator.clipboard.readText()).toBe(scopes.contents);
  },
};

/** A skill loaded for the agent, followed by the work item it is for. */
export const Skill: Story = {
  args: {
    signal: {
      type: 'reactive',
      tagName: 'skill',
      attributes: { name: 'factory-review' },
      contents:
        'Review the pull request at its current head.\n\nARGUMENTS: #128\n\n<work-item-description>\nQuote commas in the CSV export.\n</work-item-description>',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('group', { name: 'Skill: factory-review' })).toBeVisible();
    await expect(canvas.getByText('Work item description')).toBeVisible();
  },
};

export const Reactive: Story = {
  args: { signal: { type: 'reactive', tagName: 'factory-phase', contents: 'Phase: Building\nFrom: Planning' } },
};
