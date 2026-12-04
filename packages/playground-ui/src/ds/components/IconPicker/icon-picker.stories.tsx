import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import {
  IconPicker,
  IconPickerClear,
  IconPickerColors,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerSearch,
  IconPickerTrigger,
} from './icon-picker';
import type { IconAppearance } from './lib/icon-appearance';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';

const meta = {
  title: 'Design System/Elements/IconPicker',
  parameters: { layout: 'centered' },
} satisfies Meta<typeof IconPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

/** What a host stores: the picker's value, as JSON. */
function StoredValue({ value }: { value: IconAppearance | undefined }) {
  return (
    <Txt as="span" variant="body-sm" tone="muted" font="mono" data-testid="stored-value">
      {JSON.stringify(value ?? null)}
    </Txt>
  );
}

function Picker({ initial, clear }: { initial: IconAppearance | undefined; clear?: boolean }) {
  const [value, setValue] = useState(initial);
  return (
    <div className="flex items-center gap-3">
      <IconPicker value={value} onValueChange={setValue}>
        <IconPickerTrigger label="Board icon" fallback={<IconKanbanView />} />
        <IconPickerContent>
          <IconPickerHeader>
            <IconPickerSearch />
            <IconPickerColors />
          </IconPickerHeader>
          <IconPickerGrid />
          {clear ? <IconPickerClear /> : null}
        </IconPickerContent>
      </IconPicker>
      <StoredValue value={value} />
    </div>
  );
}

export const Default: Story = {
  render: () => <Picker initial={{ name: 'rocket', color: 'orange' }} />,
};

export const WithClear: Story = {
  render: () => <Picker initial={{ name: 'bot', color: 'blue' }} clear />,
};

export const EmptyWithFallback: Story = {
  render: () => <Picker initial={undefined} clear />,
};

export const InFormRow: Story = {
  render: function InFormRow() {
    const [value, setValue] = useState<IconAppearance | undefined>({ name: 'kanban', color: 'purple' });
    return (
      <Field className="w-80">
        <FieldLabel>Board</FieldLabel>
        <div className="flex items-center gap-2">
          <IconPicker value={value} onValueChange={setValue}>
            <IconPickerTrigger label="Board icon" fallback={<IconKanbanView />} size="md" />
            <IconPickerContent>
              <IconPickerHeader>
                <IconPickerSearch />
                <IconPickerColors />
              </IconPickerHeader>
              <IconPickerGrid />
              <IconPickerClear />
            </IconPickerContent>
          </IconPicker>
          <Input defaultValue="Release train" className="flex-1" />
        </div>
      </Field>
    );
  },
};
