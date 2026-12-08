import type { Meta, StoryObj } from '@storybook/react-vite';
import { IconTile } from './icon-tile';
import { ICON_COLORS, ICON_NAMES, parseIconAppearance } from './lib/icon-appearance';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import type { IconSize } from '@/ds/icons/icon-size-classes';

const sizes: IconSize[] = ['xs', 'sm', 'md', 'lg'];

const meta = {
  title: 'Design System/Elements/IconTile',
  component: IconTile,
  parameters: { layout: 'centered' },
  args: { appearance: { name: 'rocket', color: 'orange' }, fallback: <IconKanbanView />, size: 'md' },
  argTypes: { size: { control: 'select', options: sizes } },
} satisfies Meta<typeof IconTile>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const AllIcons: Story = {
  render: args => (
    <div className="grid grid-cols-10 gap-2 p-4">
      {ICON_NAMES.map(name => (
        <IconTile key={name} {...args} appearance={{ name, color: 'blue' }} label={name} />
      ))}
    </div>
  ),
};

export const AllColors: Story = {
  render: args => (
    <div className="flex gap-2 p-4">
      {ICON_COLORS.map(color => (
        <IconTile key={color} {...args} appearance={{ name: 'rocket', color }} label={color} />
      ))}
    </div>
  ),
};

export const Sizes: Story = {
  render: args => (
    <div className="flex items-center gap-2 p-4">
      {sizes.map(size => (
        <IconTile key={size} {...args} size={size} />
      ))}
    </div>
  ),
};

/** No stored icon, or a stored name this build does not know: the host's default draws on a neutral tile. */
export const Fallback: Story = {
  args: { appearance: parseIconAppearance({ name: 'from-a-newer-release', color: 'pink' }) },
};

const colorsByIcon = (
  <div className="flex flex-col gap-2 p-4">
    {ICON_COLORS.map(color => (
      <div key={color} className="flex gap-2">
        {ICON_NAMES.slice(0, 12).map(name => (
          <IconTile key={name} appearance={{ name, color }} fallback={null} />
        ))}
      </div>
    ))}
  </div>
);

export const Dark: Story = {
  globals: { theme: 'dark' },
  render: () => colorsByIcon,
};

export const Light: Story = {
  globals: { theme: 'light' },
  render: () => colorsByIcon,
};
