import type { Meta, StoryObj } from '@storybook/react-vite';

import { ThinkingLevelBrain } from './thinking-level-brain';

const meta = {
  title: 'Design System/Elements/ThinkingLevel/Brain',
  component: ThinkingLevelBrain,
  args: { fill: 0.5 },
  argTypes: { fill: { control: { type: 'range', min: 0, max: 1, step: 0.05 } } },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'The mark the thinking level picker, ramp and button share. It fills from the bottom as the level goes up. It is decorative: the control around it names the level.',
      },
    },
  },
} satisfies Meta<typeof ThinkingLevelBrain>;

export default meta;
type Story = StoryObj<typeof meta>;

export const HalfFull: Story = {};

/** The lowest level is empty and the highest is full, however many levels the model has. */
export const Fills: Story = {
  render: () => (
    <div className="flex items-center gap-4">
      {[0, 0.25, 0.5, 0.75, 1].map(fill => (
        <ThinkingLevelBrain key={fill} fill={fill} />
      ))}
    </div>
  ),
};

/** The level that costs the most turns the mark to the warning color. */
export const Costly: Story = { args: { fill: 1, className: 'text-warning-foreground' } };
