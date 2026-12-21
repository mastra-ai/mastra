import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button } from '../Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../Collapsible';
import { DropdownMenu } from '../DropdownMenu';
import { Txt } from '../Txt';
import { DisclosureChevron } from './disclosure-chevron';

const meta: Meta<typeof DisclosureChevron> = {
  title: 'Design System/Elements/DisclosureChevron',
  component: DisclosureChevron,
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    direction: {
      control: { type: 'select' },
      options: ['down', 'up', 'right'],
    },
  },
};

export default meta;
type Story = StoryObj<typeof DisclosureChevron>;

export const InMenuTrigger: Story = {
  args: { direction: 'down' },
  render: args => (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button>
            Options
            <DisclosureChevron {...args} />
          </Button>
        }
      />
      <DropdownMenu.Content>
        <DropdownMenu.Item>Rename</DropdownMenu.Item>
        <DropdownMenu.Item>Duplicate</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  ),
};

export const InCollapsibleTrigger: Story = {
  args: { direction: 'right' },
  render: args => (
    <Collapsible className="w-80">
      <CollapsibleTrigger variant="body-sm" tone="ink">
        <DisclosureChevron {...args} tone="muted" className="size-4" />
        Advanced settings
      </CollapsibleTrigger>
      <CollapsibleContent gap="field">
        <p className="py-2 text-body-sm text-muted-foreground">The chevron turns while the section is open.</p>
      </CollapsibleContent>
    </Collapsible>
  ),
};

export const Directions: Story = {
  render: function Render() {
    const [open, setOpen] = useState(false);

    return (
      <Button size="lg" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <DisclosureChevron direction="down" />
        <DisclosureChevron direction="up" />
        <DisclosureChevron direction="right" />
        Toggle
      </Button>
    );
  },
};

export const BesideItsTrigger: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'A row whose stretched button opens it, with the chevron at the other end. Marked `group/disclosure`, the row lets the muted chevron brighten while the button is hovered, as it would inside it.',
      },
    },
  },
  render: function Render() {
    const [open, setOpen] = useState(false);

    return (
      <div className="group/disclosure relative flex w-80 items-center justify-between">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
          className="after:absolute after:inset-0 after:content-['']"
        >
          <Txt as="span" variant="body-sm" tone="ink">
            12 shipped this week
          </Txt>
        </button>
        <DisclosureChevron open={open} tone="muted" className="size-icon-sm" />
      </div>
    );
  },
};

export const InDetails: Story = {
  render: () => (
    <details>
      <summary className="flex cursor-pointer list-none items-center gap-2 text-body-sm text-foreground">
        More details
        <DisclosureChevron tone="muted" className="size-icon-md" />
      </summary>
      <p className="py-2 text-body-sm text-muted-foreground">The chevron follows the details element.</p>
    </details>
  ),
};
