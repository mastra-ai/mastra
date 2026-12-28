import type { Meta, StoryObj } from '@storybook/react-vite';
import { Skeleton } from './skeleton';
import { SkeletonText } from './skeleton-text';

const meta: Meta<typeof Skeleton> = {
  title: 'Design System/Elements/Skeleton',
  component: Skeleton,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Skeleton>;

export const Default: Story = {
  args: {
    className: 'h-4 w-[200px]',
  },
};

export const Circle: Story = {
  args: {
    shape: 'circle',
    className: 'size-12',
  },
};

/** A box inside a card (a chart, a code block) takes the nested corner. */
export const Box: Story = {
  args: {
    shape: 'box',
    className: 'h-24 w-75',
  },
};

/** A control or a badge is round-ended in this design system, so its skeleton is a pill. */
export const Pill: Story = {
  args: {
    shape: 'pill',
    className: 'h-control-sm w-24',
  },
};

/** A card, a message bubble or a logo tile takes the card's corner. */
export const CardShape: Story = {
  args: {
    shape: 'card',
    className: 'h-24 w-75',
  },
};

/** On a surface that is itself `muted`, such as the composer, the default fill would vanish: `subtle` stays visible. */
export const Subtle: Story = {
  render: () => (
    <div className="flex w-75 items-center justify-between rounded-xl bg-muted p-3">
      <Skeleton shape="pill" tone="subtle" className="h-control-sm w-32" />
      <Skeleton shape="circle" tone="subtle" className="size-control-sm" />
    </div>
  ),
};

export const Card: Story = {
  render: () => (
    <div className="flex w-75 flex-col gap-3 rounded-lg border border-border p-4">
      <Skeleton shape="box" className="h-32 w-full" />
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  ),
};

export const ListItem: Story = {
  render: () => (
    <div className="flex w-75 items-center gap-3 p-3">
      <Skeleton shape="circle" className="size-10" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </div>
  ),
};

export const TableRows: Story = {
  render: () => (
    <div className="flex w-100 flex-col gap-3">
      {[1, 2, 3].map(i => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-4 w-25" />
          <Skeleton className="h-4 w-[150px]" />
          <Skeleton className="h-4 w-20" />
        </div>
      ))}
    </div>
  ),
};

export const TextBlock: Story = {
  render: () => (
    <div className="flex w-75 flex-col gap-2">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  ),
};

/** Skeletons inside lines of text take the text's line height, so nothing moves when it arrives. */
export const InTextLines: Story = {
  render: () => (
    <div className="flex w-75 flex-col">
      <SkeletonText line="body" className="h-4 w-24" />
      <SkeletonText className="w-40" />
      <SkeletonText className="w-32" />
    </div>
  ),
};
