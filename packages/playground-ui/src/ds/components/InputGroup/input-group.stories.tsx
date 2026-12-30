import type { Meta, StoryObj } from '@storybook/react-vite';
import { Field, FieldError, FieldLabel } from '../Field';
import { Kbd } from '../Kbd';
import { Txt } from '../Txt/Txt';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from './input-group';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconEmail2 } from '@/ds/icons/central/IconEmail2';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { IconSend } from '@/ds/icons/central/IconSend';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const meta: Meta<typeof InputGroup> = {
  title: 'Design System/Composite/InputGroup',
  component: InputGroup,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof InputGroup>;

export const Default: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupInput placeholder="Plain input" />
      </InputGroup>
    </div>
  ),
};

export const WithTextarea: Story = {
  render: () => (
    <div className="flex w-80 flex-col gap-3">
      <InputGroup>
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Search" />
      </InputGroup>
      <InputGroup>
        <InputGroupTextarea placeholder="Textarea" />
      </InputGroup>
    </div>
  ),
};

export const WithInlineStartIcon: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Search" />
      </InputGroup>
    </div>
  ),
};

export const WithInlineEndButton: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupInput placeholder="Email address" type="email" />
        <InputGroupAddon align="inline-end">
          <InputGroupButton aria-label="Submit">
            <IconSend />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  ),
};

export const WithAppliedFilter: Story = {
  render: () => (
    <div className="grid w-80 gap-3">
      <InputGroup size="sm">
        <InputGroupInput placeholder="Search threads" />
        <InputGroupAddon align="inline-end">
          <InputGroupButton aria-label="Filter threads">
            <IconFilter2 />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup size="sm">
        <InputGroupInput placeholder="Search threads" />
        <InputGroupAddon align="inline-end">
          <InputGroupButton size="sm" variant="subtle" aria-label="Filter threads, 2 applied">
            <IconFilter2 />
            <span aria-hidden="true" className="tabular-nums">
              2
            </span>
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  ),
  parameters: {
    docs: {
      description: {
        story:
          'A labelled button is the same chip as the icon one, so a filter that shows its count once applied keeps its height. `variant="subtle"` marks it applied.',
      },
    },
  },
};

export const WithLeadingAndTrailing: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon>
          <IconEmail2 />
        </InputGroupAddon>
        <InputGroupInput placeholder="you@example.com" />
        <InputGroupAddon align="inline-end">
          <InputGroupButton aria-label="Clear">
            <IconCrossMedium />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  ),
};

export const WithText: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon>
          <InputGroupText>https://</InputGroupText>
        </InputGroupAddon>
        <InputGroupInput placeholder="example.com" />
      </InputGroup>
    </div>
  ),
};

export const WithKbd: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Search" />
        <InputGroupAddon align="inline-end">
          <Kbd>⌘K</Kbd>
        </InputGroupAddon>
      </InputGroup>
    </div>
  ),
};

export const BlockStartAddon: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon align="block-start">
          <InputGroupText>Recipient</InputGroupText>
        </InputGroupAddon>
        <InputGroupInput placeholder="name@example.com" />
      </InputGroup>
    </div>
  ),
};

export const BlockEndAddon: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupTextarea placeholder="Type a message" />
        <InputGroupAddon align="block-end">
          <InputGroupButton aria-label="Submit">
            <IconCheckmark2Medium />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="flex w-80 flex-col gap-3">
      <InputGroup size="sm">
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Small" />
      </InputGroup>
      <InputGroup size="md">
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Medium" />
      </InputGroup>
      <InputGroup size="lg">
        <InputGroupAddon>
          <IconMagnifyingGlass />
        </InputGroupAddon>
        <InputGroupInput placeholder="Large" />
      </InputGroup>
    </div>
  ),
};

export const Disabled: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupAddon>
          <IconEmail2 />
        </InputGroupAddon>
        <InputGroupInput placeholder="Disabled" disabled value="locked@example.com" />
      </InputGroup>
    </div>
  ),
};

export const Invalid: Story = {
  render: () => (
    <Field invalid className="w-80">
      <FieldLabel>Email</FieldLabel>
      <InputGroup>
        <InputGroupAddon>
          <IconEmail2 />
        </InputGroupAddon>
        <InputGroupInput placeholder="Invalid" defaultValue="not an email" />
      </InputGroup>
      <FieldError>Enter a complete email address.</FieldError>
    </Field>
  ),
};

export const Textarea: Story = {
  render: () => (
    <div className="w-80">
      <InputGroup>
        <InputGroupTextarea placeholder="Write a comment" />
      </InputGroup>
    </div>
  ),
};

export const OnDifferentSurfaces: Story = {
  render: () => (
    <div className="flex w-[calc(100vw-2rem)] max-w-96 flex-col gap-4">
      <div className="rounded-lg border border-border bg-sidebar p-4">
        <Txt variant="caption" tone="muted" className="mb-2">
          Sidebar
        </Txt>
        <InputGroup>
          <InputGroupAddon>
            <IconMagnifyingGlass />
          </InputGroupAddon>
          <InputGroupInput aria-label="Search agents on the sidebar" placeholder="Search agents" />
        </InputGroup>
      </div>
      <div className="rounded-lg border border-border bg-background p-4">
        <Txt variant="caption" tone="muted" className="mb-2">
          Main canvas
        </Txt>
        <InputGroup>
          <InputGroupAddon>
            <IconMagnifyingGlass />
          </InputGroupAddon>
          <InputGroupInput aria-label="Search agents on the main canvas" placeholder="Search agents" />
        </InputGroup>
      </div>
      <div className={`${raisedSurfaceStyle} rounded-lg p-4`}>
        <Txt variant="caption" tone="muted" className="mb-2">
          Card
        </Txt>
        <InputGroup>
          <InputGroupAddon>
            <IconMagnifyingGlass />
          </InputGroupAddon>
          <InputGroupInput aria-label="Search agents on a card" placeholder="Search agents" />
        </InputGroup>
      </div>
      <div className="rounded-lg border border-border bg-popover p-4">
        <Txt variant="caption" tone="muted" className="mb-2">
          Popover
        </Txt>
        <InputGroup>
          <InputGroupAddon>
            <IconMagnifyingGlass />
          </InputGroupAddon>
          <InputGroupInput aria-label="Search agents in a popover" placeholder="Search agents" />
        </InputGroup>
      </div>
    </div>
  ),
};
