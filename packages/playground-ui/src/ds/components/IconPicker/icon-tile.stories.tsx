import { ICON_HUES, ICON_NAMES, parseIconAppearance } from '@internal/icons';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { iconHueLabel } from './icon-paint';
import { IconTile } from './icon-tile';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import type { IconSize } from '@/ds/icons/icon-size-classes';

const sizes: IconSize[] = ['xs', 'sm', 'md', 'lg'];

/** Neutral, then the presets the picker offers. */
const PRESETS = [undefined, ...Object.values(ICON_HUES)];

/** Every 30°, to check any stored hue reads on its tile, not only the presets. */
const WHEEL = Array.from({ length: 12 }, (_, step) => step * 30);

const meta = {
  title: 'Design System/Elements/IconTile',
  component: IconTile,
  parameters: { layout: 'centered' },
  args: { appearance: { name: 'rocket', hue: 44 }, fallback: <IconKanbanView />, size: 'md' },
  argTypes: { size: { control: 'select', options: sizes } },
} satisfies Meta<typeof IconTile>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const AllIcons: Story = {
  render: args => (
    <div className="grid grid-cols-10 gap-2 p-4">
      {ICON_NAMES.map(name => (
        <IconTile key={name} {...args} appearance={{ name, hue: ICON_HUES.blue }} label={name} />
      ))}
    </div>
  ),
};

export const AllHues: Story = {
  render: args => (
    <div className="flex gap-2 p-4">
      {PRESETS.map(hue => (
        <IconTile key={hue ?? 'neutral'} {...args} appearance={{ name: 'rocket', hue }} label={iconHueLabel(hue)} />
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
  args: { appearance: parseIconAppearance({ name: 'from-a-newer-release', hue: 356 }) },
};

const huesByIcon = (
  <div className="flex flex-col gap-2 p-4">
    {[...PRESETS, ...WHEEL].map((hue, row) => (
      <div key={row} className="flex gap-2">
        {ICON_NAMES.slice(0, 12).map(name => (
          <IconTile key={name} appearance={{ name, hue }} fallback={null} label={iconHueLabel(hue)} />
        ))}
      </div>
    ))}
  </div>
);

export const Dark: Story = {
  globals: { theme: 'dark' },
  render: () => huesByIcon,
};

export const Light: Story = {
  globals: { theme: 'light' },
  render: () => huesByIcon,
};
