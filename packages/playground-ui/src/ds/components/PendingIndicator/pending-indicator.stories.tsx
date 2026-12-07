import type { Meta, StoryObj } from '@storybook/react-vite';

import { PendingIndicator } from './pending-indicator';

const meta: Meta<typeof PendingIndicator> = {
  title: 'Design System/Feedback/PendingIndicator',
  component: PendingIndicator,
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj<typeof PendingIndicator>;

export const Default: Story = {};

/** In a live turn the dot waits 300ms before it fades in, so a reply that starts at once never flashes it. */
export const Delayed: Story = {
  args: { delayed: true },
};

export const InConversation: Story = {
  render: () => (
    <div className="flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-3 rounded-xl border border-border bg-background p-4">
      <p className="text-caption text-foreground">Find the latest failed workflow runs.</p>
      <PendingIndicator />
    </div>
  ),
};
