import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button } from '../Button';
import { Combobox } from '../Combobox';
import { DropdownMenu } from '../DropdownMenu';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../InputGroup';
import { Popover, PopoverContent, PopoverTrigger } from '../Popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../Select';
import { ButtonsGroup, ButtonsGroupText } from './buttons-group';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { IconScissors1 } from '@/ds/icons/central/IconScissors1';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';

const meta: Meta<typeof ButtonsGroup> = {
  title: 'Design System/Composite/ButtonsGroup',
  component: ButtonsGroup,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof ButtonsGroup>;

export const Default: Story = {
  render: () => (
    <ButtonsGroup>
      <Button>Button 1</Button>
      <Button>Button 2</Button>
      <Button>Button 3</Button>
    </ButtonsGroup>
  ),
};

/**
 * The rung lives on the group, not on the segments. Height, icon-mode width and glyph size all
 * come from `size`, and a segment cannot lift itself off it: every row below asks for an
 * `icon-lg` chevron and a `lg` trigger, and all three still come out flat. The field's inner
 * control follows too, inset by its own border.
 *
 * This is why a segment rarely needs a `size` of its own. `icon-*` stays on the button because
 * it also picks the square shape — the rung part of it is overridden here.
 */
export const Sizes: Story = {
  render: () => (
    <div className="flex flex-col items-start gap-4">
      {(['sm', 'md', 'lg'] as const).map(size => (
        <ButtonsGroup key={size} size={size} aria-label={`${size} group`}>
          <InputGroup className="w-50">
            <InputGroupAddon align="inline-start">
              <IconMagnifyingGlass />
            </InputGroupAddon>
            <InputGroupInput aria-label={`Search (${size})`} placeholder="Search" />
          </InputGroup>
          <Button icon={<IconSquareBehindSquare1 />}>Copy</Button>
          <ButtonsGroupText>{size}</ButtonsGroupText>
          <Select defaultValue="recent">
            <SelectTrigger size="lg" aria-label="Sort by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="recent">Most recent</SelectItem>
              <SelectItem value="oldest">Oldest</SelectItem>
            </SelectContent>
          </Select>
          <Button size="icon-lg" aria-label="More options">
            <IconChevronDownMedium />
          </Button>
        </ButtonsGroup>
      ))}
    </div>
  ),
};

/**
 * A split button: a primary action joined to a chevron that opens a real menu of related
 * actions. The chevron is a `DropdownMenu.Trigger asChild`, so it stays a real `Button` and
 * the group fuses the two into one pill with a single divider — no width or corner classes on
 * either segment. (`DropdownMenu` renders no DOM of its own, so the trigger is still a direct
 * child of the group; the menu content is portaled out.)
 */
export const AsSplitButton: Story = {
  render: () => (
    <ButtonsGroup>
      <Button>Save</Button>
      <DropdownMenu>
        <DropdownMenu.Trigger asChild>
          <Button size="icon-md" aria-label="More save options">
            <IconChevronDownMedium />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item>Save as draft</DropdownMenu.Item>
          <DropdownMenu.Item>Save and close</DropdownMenu.Item>
          <DropdownMenu.Item>Save a copy</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </ButtonsGroup>
  ),
};

export const PopoverFirstSegmentOpen: Story = {
  render: () => (
    <ButtonsGroup size="sm">
      <Popover defaultOpen>
        <PopoverTrigger variant="ghost" size="sm">
          Claude Opus 5.5
          <IconChevronDownMedium />
        </PopoverTrigger>
        <PopoverContent align="start">Model menu</PopoverContent>
      </Popover>
      <Button variant="ghost" size="sm">
        Thinking
      </Button>
    </ButtonsGroup>
  ),
};

export const Vertical: Story = {
  render: () => (
    <ButtonsGroup orientation="vertical">
      <Button>Top</Button>
      <Button>Middle</Button>
      <Button>Bottom</Button>
    </ButtonsGroup>
  ),
};

export const VerticalWithIcons: Story = {
  render: () => (
    <ButtonsGroup orientation="vertical">
      <Button icon={<IconSquareBehindSquare1 />}>Copy</Button>
      <Button icon={<IconScissors1 />}>Cut</Button>
      <Button icon={<IconClipboard2 />}>Paste</Button>
    </ButtonsGroup>
  ),
};

function ToggleSegments() {
  const [on, setOn] = useState({ copy: true, cut: false, paste: true });
  const toggle = (key: keyof typeof on) => setOn(current => ({ ...current, [key]: !current[key] }));

  return (
    <ButtonsGroup orientation="vertical" size="sm" aria-label="Clipboard options">
      <Button size="icon-sm" aria-label="Copy" aria-pressed={on.copy} onClick={() => toggle('copy')}>
        <IconSquareBehindSquare1 />
      </Button>
      <Button size="icon-sm" aria-label="Cut" aria-pressed={on.cut} onClick={() => toggle('cut')}>
        <IconScissors1 />
      </Button>
      <Button size="icon-sm" aria-label="Paste" aria-pressed={on.paste} onClick={() => toggle('paste')}>
        <IconClipboard2 />
      </Button>
    </ButtonsGroup>
  );
}

/** Raised toggles: a pressed segment (`aria-pressed`) holds the tint and a full-ink glyph. */
export const Toggles: Story = {
  render: () => <ToggleSegments />,
};

/**
 * A stepper: two buttons joined to a read-only value segment. The middle value
 * uses `ButtonsGroupText` (a filled chip). Because that segment is filled (opaque bg) the
 * group keeps its own border as the seam, so both dividers render as a single clean line.
 */
export const Stepper: Story = {
  render: () => (
    <ButtonsGroup>
      <Button aria-label="Decrement">−</Button>
      <ButtonsGroupText>42</ButtonsGroupText>
      <Button aria-label="Increment">+</Button>
    </ButtonsGroup>
  ),
};

/** `ButtonsGroupText` as an actual text label segment (e.g. a unit) next to a control. */
export const WithText: Story = {
  render: () => (
    <ButtonsGroup>
      <ButtonsGroupText>https://</ButtonsGroupText>
      <Button>example.com</Button>
    </ButtonsGroup>
  ),
};

/**
 * Search input + dropdown fused into a single pill — the recommended composition. The search
 * segment is an `InputGroup` (icon + input in one bordered box) nested inside the
 * `ButtonsGroup` merger; an interactive clear button would go in an `InputGroupAddon`
 * (`align="inline-end"`) with an `InputGroupButton`.
 *
 * No layout classes on the children (`flex-1`/`min-w-0`/`shrink-0`): the group owns sizing — the
 * InputGroup fills the row and the Select trigger sizes to its content. The group collapses the
 * touching borders into a divider and flattens the inner corners, leaving the outer pill rounded.
 *
 * Neither segment names a size. They cannot: the group puts every segment on its own rung, so
 * the pill is flat by construction (see `Sizes`).
 *
 * The `SelectTrigger` is a pill on its own, so its outer corner already matches the InputGroup
 * pill. The `w-105` on the group is just the demo container width.
 */
export const SearchWithDropdown: Story = {
  render: () => {
    const [search, setSearch] = useState('');
    const [sort, setSort] = useState('recent');
    return (
      <ButtonsGroup className="w-105">
        <InputGroup>
          <InputGroupAddon align="inline-start">
            <IconMagnifyingGlass />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label="Search projects"
            placeholder="Search projects"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </InputGroup>
        <Select value={sort} onValueChange={setSort}>
          <SelectTrigger aria-label="Sort by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="recent">Most recent</SelectItem>
            <SelectItem value="oldest">Oldest</SelectItem>
            <SelectItem value="name">Name</SelectItem>
          </SelectContent>
        </Select>
      </ButtonsGroup>
    );
  },
};

/**
 * Two field triggers joined — Studio's composer pairs a provider picker with a model picker
 * this way. A field's resting edge is its material's inset rim, which paints all four sides,
 * so the group flattens the material and gives both segments the border it can halve at the
 * seam. Hover and focus move that border instead of the rim.
 */
export const AsFieldPair: Story = {
  render: () => {
    const [provider, setProvider] = useState('openai');
    const [model, setModel] = useState('gpt-5');
    return (
      <ButtonsGroup>
        <Combobox
          value={provider}
          onValueChange={value => setProvider(String(value))}
          options={[
            { value: 'openai', label: 'OpenAI' },
            { value: 'anthropic', label: 'Anthropic' },
          ]}
          aria-label="Provider"
          className="w-auto"
        />
        <Combobox
          value={model}
          onValueChange={value => setModel(String(value))}
          options={[
            { value: 'gpt-5', label: 'gpt-5' },
            { value: 'gpt-5-mini', label: 'gpt-5-mini' },
          ]}
          aria-label="Model"
          className="w-auto"
        />
      </ButtonsGroup>
    );
  },
};
