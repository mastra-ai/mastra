import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../Button';
import { Spinner } from './spinner';

const meta: Meta<typeof Spinner> = {
  title: 'Design System/Elements/Spinner',
  component: Spinner,
  parameters: {
    layout: 'centered',
    controls: {
      disable: true,
    },
  },
  argTypes: {
    size: {
      table: {
        disable: true,
      },
    },
    variant: {
      table: {
        disable: true,
      },
    },
    className: {
      table: {
        disable: true,
      },
    },
    'aria-label': {
      table: {
        disable: true,
      },
    },
    role: {
      table: {
        disable: true,
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Spinner>;

export const Default: Story = {
  args: {},
};

export const Pulse: Story = {
  args: {
    variant: 'pulse',
  },
};

export const ClassNameColor: Story = {
  args: {
    className: 'text-muted-foreground',
  },
};

export const Small: Story = {
  args: {
    size: 'sm',
  },
};

// A button draws its own loader: pass `loading` instead of a Spinner.
export const InButton: Story = {
  render: () => <Button loading>Save</Button>,
};

export const Sizes: Story = {
  render: () => (
    <div className="flex items-center gap-4">
      <Spinner size="sm" />
      <Spinner />
      <Spinner size="lg" />
    </div>
  ),
};

export const ClassNameSizeOverride: Story = {
  args: {
    className: 'size-3',
  },
};

export const AllVariants: Story = {
  render: () => (
    <div className="flex items-center gap-4">
      <Spinner />
      <Spinner variant="pulse" />
    </div>
  ),
};

export const Fill: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="h-120 border border-dashed border-border">
      <Spinner fill size="lg" />
    </div>
  ),
};
