import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import { ActivityBelt, ActivityWick } from './activity';
import type { ActivityStatus } from './activity';
import { Button } from '@/ds/components/Button';

const meta = {
  title: 'Design System/Feedback/Activity',
  component: ActivityWick,
  args: { status: 'working' },
  argTypes: { status: { control: 'select', options: ['initializing', 'working', 'ready'] } },
} satisfies Meta<typeof ActivityWick>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Wick: Story = {
  render: args => (
    <div className="relative w-64 rounded-xl border border-transparent bg-background p-6">
      <ActivityWick {...args} />
      <span className="text-caption text-foreground">Session activity</span>
    </div>
  ),
};

export const Belts: Story = {
  render: () => (
    <div className="flex w-64 flex-col gap-2">
      <div className="relative rounded-lg bg-background py-3 pl-6 text-caption text-foreground">
        <ActivityBelt status="initializing" label="Preparing workspace" />
        Preparing workspace
      </div>
      <div className="relative rounded-lg bg-background py-3 pl-6 text-caption text-foreground">
        <ActivityBelt status="working" label="Processing request" />
        Processing request
      </div>
      <div className="relative rounded-lg bg-background py-3 pl-6 text-caption text-foreground">
        <ActivityBelt status="ready" label="Waiting for approval" />
        Waiting for approval
      </div>
    </div>
  ),
};

export const StateTransitions: Story = {
  render: () => {
    const [status, setStatus] = useState<ActivityStatus>('initializing');
    return (
      <div className="flex flex-col items-start gap-4">
        <div className="relative w-64 rounded-xl border border-transparent bg-background p-6">
          <ActivityWick status={status} />
          <span className="text-caption text-foreground">Session activity</span>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => setStatus('initializing')}>Initialize</Button>
          <Button onClick={() => setStatus('working')}>Work</Button>
          <Button onClick={() => setStatus('ready')}>Wait for input</Button>
        </div>
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status', { name: 'Initializing' })).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Work' }));
    await expect(canvas.getByRole('status', { name: 'Working' })).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Wait for input' }));
    await expect(canvas.getByRole('status', { name: 'Waiting on you' })).toBeVisible();
  },
};
