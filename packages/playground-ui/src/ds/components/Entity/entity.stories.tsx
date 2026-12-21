import type { Meta, StoryObj } from '@storybook/react-vite';
import { Card, CardContent } from '../Card';
import { Entity, EntityIcon, EntityName, EntityDescription, EntityContent } from './Entity';
import { IconRobot } from '@/ds/icons/central/IconRobot';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';

const meta: Meta<typeof Entity> = {
  title: 'Design System/Composite/Entity',
  component: Entity,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Entity>;

export const Default: Story = {
  render: () => (
    <Entity className="w-75">
      <EntityIcon>
        <IconRobot />
      </EntityIcon>
      <EntityContent>
        <EntityName>My Agent</EntityName>
        <EntityDescription>A helpful AI assistant</EntityDescription>
      </EntityContent>
    </Entity>
  ),
};

export const Clickable: Story = {
  render: () => (
    <Entity className="w-75" onClick={() => console.log('Entity clicked')}>
      <EntityIcon>
        <WorkflowIcon />
      </EntityIcon>
      <EntityContent>
        <EntityName>Data Pipeline</EntityName>
        <EntityDescription>Click to view workflow details</EntityDescription>
      </EntityContent>
    </Entity>
  ),
};

export const WithCustomContent: Story = {
  render: () => (
    <Entity className="w-[350px]">
      <EntityIcon>
        <IconServer1 />
      </EntityIcon>
      <EntityContent>
        <EntityName>Production Database</EntityName>
        <EntityDescription>PostgreSQL • 2.5GB</EntityDescription>
        <div className="mt-2 flex gap-2">
          <span className="rounded bg-muted px-2 py-1 text-caption">Active</span>
          <span className="rounded bg-muted px-2 py-1 text-caption">Primary</span>
        </div>
      </EntityContent>
    </Entity>
  ),
};

/** `surface="nested"` for entities listed inside a card: the fill of a box in a card, kept on hover. */
export const NestedInCard: Story = {
  render: () => (
    <Card className="w-90">
      <CardContent>
        <div className="flex flex-col gap-1">
          <Entity surface="nested">
            <EntityContent>
              <EntityName variant="subheading">weather-lookup</EntityName>
              <EntityDescription>Gets the forecast for a city</EntityDescription>
            </EntityContent>
          </Entity>
          <Entity surface="nested" align="center" onClick={() => console.log('Entity clicked')}>
            <EntityIcon className="mt-0">
              <IconServer1 />
            </EntityIcon>
            <EntityContent>
              <EntityName>Filesystem MCP</EntityName>
              <EntityDescription>3 servers</EntityDescription>
            </EntityContent>
          </Entity>
        </div>
      </CardContent>
    </Card>
  ),
};

/** `interactive` shows the hover layer for an entity whose own stretched button takes the click. */
export const InteractiveRow: Story = {
  render: () => (
    <Entity align="center" interactive className="relative w-75">
      <EntityContent className="min-w-0">
        <button
          type="button"
          className="w-full text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-border-focus"
        >
          <EntityName truncate>A connection with a name too long for its row</EntityName>
        </button>
      </EntityContent>
    </Entity>
  ),
};

export const MinimalEntity: Story = {
  render: () => (
    <Entity className="w-50">
      <EntityContent>
        <EntityName>Simple Entity</EntityName>
      </EntityContent>
    </Entity>
  ),
};
