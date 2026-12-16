import type { Meta, StoryObj } from '@storybook/react-vite';
import { LoadingMore } from './loading-more';

const meta: Meta<typeof LoadingMore> = {
  title: 'Design System/Elements/LoadingMore',
  component: LoadingMore,
  parameters: {
    layout: 'padded',
  },
};

export default meta;
type Story = StoryObj<typeof LoadingMore>;

export const Default: Story = {
  args: {
    loading: true,
    label: 'Loading more traces',
  },
};
