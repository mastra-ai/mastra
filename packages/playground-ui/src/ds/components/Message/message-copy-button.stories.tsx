import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';

import { Message, MessageActions } from './message';
import { MessageCopyButton } from './message-copy-button';
import { MessageTimestamp } from './message-timestamp';

const reply = 'The ledger page now has an Export button that downloads the rows as CSV.';

const meta = {
  title: 'Design System/Elements/Message/Copy Button',
  component: MessageCopyButton,
  args: { text: reply },
  render: args => (
    <Message
      from="assistant"
      footer={
        <MessageActions visibility="always">
          <MessageCopyButton {...args} />
          <MessageTimestamp value="2026-12-18T09:41:00.000Z" />
        </MessageActions>
      }
    >
      {args.text}
    </Message>
  ),
  parameters: { layout: 'padded' },
} satisfies Meta<typeof MessageCopyButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

/** Shows a check in place of the icon for a moment, with no toast. */
export const Copied: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Copy message' }));
    await expect(await canvas.findByRole('button', { name: 'Copied!' })).toBeVisible();
  },
};
