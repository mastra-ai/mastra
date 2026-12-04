import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../Button';
import { HoverCard, HoverCardTrigger, HoverCardContent } from './hover-card';

const meta: Meta<typeof HoverCard> = {
  title: 'Design System/Elements/HoverCard',
  component: HoverCard,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof HoverCard>;

export const Default: Story = {
  render: () => (
    <HoverCard>
      <HoverCardTrigger>Hover me</HoverCardTrigger>
      <HoverCardContent>This content appears when the trigger is hovered or focused.</HoverCardContent>
    </HoverCard>
  ),
};

export const WithButtonTrigger: Story = {
  render: () => (
    <HoverCard>
      <HoverCardTrigger
        render={
          <Button variant="ghost" size="sm">
            Agent details
          </Button>
        }
      />
      <HoverCardContent>Details are available on hover or keyboard focus.</HoverCardContent>
    </HoverCard>
  ),
};

export const WithRichContent: Story = {
  render: () => (
    <HoverCard>
      <HoverCardTrigger>Weather Agent</HoverCardTrigger>
      <HoverCardContent className="text-left">
        <div className="text-caption text-foreground">Weather Agent</div>
        <p className="mt-1 text-meta text-muted-foreground">
          Answers questions about current conditions and forecasts using a weather tool.
        </p>
      </HoverCardContent>
    </HoverCard>
  ),
};

export const BottomNoArrow: Story = {
  render: () => (
    <HoverCard>
      <HoverCardTrigger>Open below</HoverCardTrigger>
      <HoverCardContent side="bottom" showArrow={false}>
        Positioned below the trigger, without an arrow.
      </HoverCardContent>
    </HoverCard>
  ),
};
