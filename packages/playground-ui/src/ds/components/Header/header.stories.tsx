import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../Button';
import { Txt } from '../Txt';
import { Header, HeaderTitle, HeaderAction, HeaderGroup } from './Header';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';
import { MainCard } from '@/ds/new/layout/app-shell/main-card';

const meta: Meta<typeof Header> = {
  title: 'Design System/Layout/Header',
  component: Header,
  parameters: {
    layout: 'fullscreen',
  },
  argTypes: {
    border: {
      control: { type: 'boolean' },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Header>;

export const Default: Story = {
  args: { border: true },
  render: args => (
    <Header {...args}>
      <HeaderTitle>Dashboard</HeaderTitle>
    </Header>
  ),
};

export const InFrame: Story = {
  args: { border: true },
  render: args => (
    <div className="bg-sidebar p-4">
      <MainCard className="min-h-48">
        <Header {...args}>
          <HeaderTitle>App frame header</HeaderTitle>
        </Header>
        <div className="p-4">
          <Txt variant="body-sm" tone="muted">
            The header uses the same surface rim as the frame. MainCard reserves its inset pixel.
          </Txt>
        </div>
      </MainCard>
    </div>
  ),
};

export const WithActions: Story = {
  render: () => (
    <Header>
      <HeaderTitle>Agents</HeaderTitle>
      <HeaderAction>
        <Button variant="ghost" size="icon-md">
          <IconMagnifyingGlass className="size-4" />
        </Button>
        <Button icon={<IconPlusMedium />} size="md">
          New agent
        </Button>
      </HeaderAction>
    </Header>
  ),
};

export const WithGroup: Story = {
  render: () => (
    <Header>
      <HeaderGroup>
        <HeaderTitle>Workflows</HeaderTitle>
        <span className="text-body text-muted-foreground">12 total</span>
      </HeaderGroup>
      <HeaderAction>
        <Button size="icon-md">
          <IconSettingsGear5 className="size-4" />
        </Button>
      </HeaderAction>
    </Header>
  ),
};

export const NoBorder: Story = {
  render: () => (
    <Header border={false}>
      <HeaderTitle>Settings</HeaderTitle>
    </Header>
  ),
};

/** `clip` keeps a long title inside the bar. */
export const Clipped: Story = {
  render: () => (
    <Header clip className="w-80">
      <HeaderTitle>A workspace name long enough to run past the end of a narrow header bar</HeaderTitle>
    </Header>
  ),
};

/** `layout="subgrid"` puts the header's parts on the columns of the grid around it, unpadded. */
export const Subgrid: Story = {
  render: () => (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 ps-3">
      <Header border={false} layout="subgrid" className="col-span-full">
        <HeaderTitle>Session</HeaderTitle>
        <Button size="sm">Share</Button>
      </Header>
    </div>
  ),
};

export const ComplexHeader: Story = {
  render: () => (
    <Header>
      <HeaderGroup>
        <HeaderTitle>My Workspace</HeaderTitle>
      </HeaderGroup>
      <HeaderAction>
        <Button variant="ghost" size="icon-md">
          <IconBell2 className="size-4" />
        </Button>
        <Button variant="ghost" size="icon-md">
          <IconSettingsGear5 className="size-4" />
        </Button>
        <Button icon={<IconPlusMedium />} size="md">
          Create
        </Button>
      </HeaderAction>
    </Header>
  ),
};
