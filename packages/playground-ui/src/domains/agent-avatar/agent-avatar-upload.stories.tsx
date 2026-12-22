import type { Meta, StoryObj } from '@storybook/react-vite';
import { AgentAvatarUpload } from './agent-avatar-upload';

const meta: Meta<typeof AgentAvatarUpload> = {
  title: 'Domains/Agents/AgentAvatarUpload',
  component: AgentAvatarUpload,
  parameters: {
    layout: 'centered',
  },
  args: {
    name: 'Support agent',
    onChange: () => {},
  },
};

export default meta;
type Story = StoryObj<typeof AgentAvatarUpload>;

export const Default: Story = {};

export const ReadOnly: Story = {
  args: {
    onChange: undefined,
  },
};

/** The profile's hero avatar: a 64px `Avatar`, laid out at its real size. */
export const Large: Story = {
  args: {
    size: 'lg',
  },
};
