import { parseIconAppearance } from '@internal/icons';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';

import { RenamePopover, RenamePopoverTrigger } from './rename-popover';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import {
  IconPicker,
  IconPickerColors,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerSearch,
  IconPickerTrigger,
} from '@/ds/components/IconPicker';
import { Txt } from '@/ds/components/Txt';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';

const meta: Meta<typeof RenamePopover> = {
  title: 'Design System/Composite/RenamePopover',
  component: RenamePopover,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component: [
          'Renames something where it is shown: click its name, or pick "Rename" in its menu, type, and press Enter or Done.',
          'Done waits for a new name. Escape or a click elsewhere drops the typed one.',
          'A refused save keeps the popover open with the reason.',
        ].join(' '),
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof RenamePopover>;

const save = () => new Promise(resolve => setTimeout(resolve, 600));

/** The name itself opens the popover. It takes the typography around it, a column header here. */
export const FromTheName: Story = {
  render: function FromTheName() {
    const [name, setName] = useState('Planning');
    return (
      <Txt as="h2" variant="label" tone="muted">
        <RenamePopover
          name={name}
          label="Phase name"
          onRename={async next => {
            await save();
            setName(next);
          }}
        >
          <RenamePopoverTrigger>{name}</RenamePopoverTrigger>
        </RenamePopover>
      </Txt>
    );
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Planning' }));
    await expect(await within(document.body).findByRole('textbox', { name: 'Phase name' })).toHaveValue('Planning');
  },
};

/** Opened by a "Rename" menu item, against the row. The icon goes before the name and saves on its own. */
export const FromAMenuWithAnIcon: Story = {
  render: function FromAMenuWithAnIcon() {
    const row = useRef<HTMLDivElement>(null);
    const [name, setName] = useState('Open source');
    const [icon, setIcon] = useState(() => parseIconAppearance({ name: 'code', hue: 256 }));
    const [renaming, setRenaming] = useState(false);
    return (
      <div ref={row} className="flex w-60 items-center justify-between">
        <Txt variant="label">{name}</Txt>
        <DropdownMenu>
          <DropdownMenu.Trigger variant="ghost" size="icon-sm" tooltip="Board actions">
            <IconDotGrid1x3Horizontal />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item onClick={() => setRenaming(true)}>Rename</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
        <RenamePopover
          name={name}
          label="Board name"
          anchor={row}
          open={renaming}
          onOpenChange={setRenaming}
          onRename={setName}
          icon={
            <IconPicker value={icon} onValueChange={setIcon} fallback={<IconKanbanView />}>
              <IconPickerTrigger label="Board icon" size="sm" />
              <IconPickerContent>
                <IconPickerHeader>
                  <IconPickerSearch />
                  <IconPickerColors />
                </IconPickerHeader>
                <IconPickerGrid />
              </IconPickerContent>
            </IconPicker>
          }
        />
      </div>
    );
  },
};

/** The server refused the name: the popover stays open with the reason and what was typed. */
export const Refused: Story = {
  render: () => (
    <Txt as="h2" variant="label" tone="muted">
      <RenamePopover
        name="Planning"
        label="Phase name"
        onRename={() => Promise.reject(new Error('Someone else changed this board. Try again.'))}
      >
        <RenamePopoverTrigger>Planning</RenamePopoverTrigger>
      </RenamePopover>
    </Txt>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Planning' }));
    await userEvent.type(await within(document.body).findByRole('textbox', { name: 'Phase name' }), 'Design{Enter}');
    await expect(await within(document.body).findByRole('alert')).toBeVisible();
  },
};
