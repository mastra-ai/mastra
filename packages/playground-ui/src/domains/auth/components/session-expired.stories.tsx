import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { SessionExpired } from './session-expired';

const meta: Meta<typeof SessionExpired> = {
  title: 'Domains/Auth/SessionExpired',
  component: SessionExpired,
  parameters: { layout: 'fullscreen' },
  // A login that succeeds leaves the page, so the story's never settles.
  args: { onLogIn: fn(() => new Promise<void>(() => {})) },
};

export default meta;
type Story = StoryObj<typeof SessionExpired>;

export const Default: Story = {};

/** A host that can't start a login, like an MCP app, leaves out `onLogIn`. */
export const WithoutLogIn: Story = {
  args: { onLogIn: undefined },
};

export const Fill: Story = {
  args: { variant: 'fill' },
  render: args => (
    <div className="h-120 border border-dashed border-border">
      <SessionExpired {...args} />
    </div>
  ),
};
