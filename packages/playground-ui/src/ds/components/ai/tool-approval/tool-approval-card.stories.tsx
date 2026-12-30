import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { ToolApprovalCard } from './tool-approval-card';

const meta = {
  title: 'AI/Tools/Approval Card',
  component: ToolApprovalCard,
  args: {
    toolName: 'slack_send_message',
    args: { channel_id: 'C000000002', text: 'Deploy finished for billing-service.' },
    meta: 'Slack',
    labels: { approve: 'Allow', decline: 'Deny' },
    onApprove: fn(),
    onDecline: fn(),
  },
  argTypes: {
    meta: { description: 'Where the call goes, such as the app and account it acts as.', control: 'text' },
    onAlwaysAllow: { description: 'Adds Always allow; the consumer keeps the tool allowed, then approves the call.' },
    disabled: { description: 'Blocks every decision while the consumer is busy.', control: 'boolean' },
  },
  decorators: [
    Story => (
      <div className="mx-auto w-full max-w-xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'A waiting tool call as a card, for chats that set approvals apart from the transcript (Managed Agents). Its decisions sit together on the right: Always allow when the host offers it, then Deny, then Allow.',
      },
    },
  },
} satisfies Meta<typeof ToolApprovalCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Pending: Story = {
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: `Allow ${args.toolName}` }));
    await expect(args.onApprove).toHaveBeenCalledOnce();
  },
};

/** The app can offer to stop asking for this tool. */
export const WithAlwaysAllow: Story = {
  args: { onAlwaysAllow: fn() },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: `Always allow ${args.toolName}` }));
    await expect(args.onAlwaysAllow).toHaveBeenCalledOnce();
    await expect(args.onApprove).not.toHaveBeenCalled();
  },
};

/** The decision is on its way, so the buttons are off. */
export const Busy: Story = { args: { onAlwaysAllow: fn(), disabled: true } };

/** Long arguments scroll inside the card. */
export const LongInput: Story = {
  args: {
    toolName: 'github_create_issue',
    meta: 'GitHub',
    args: {
      owner: 'mastra-ai',
      repo: 'platform',
      title: 'Agent approvals should survive a refresh',
      body: 'Steps to reproduce: '.repeat(40),
    },
  },
};
