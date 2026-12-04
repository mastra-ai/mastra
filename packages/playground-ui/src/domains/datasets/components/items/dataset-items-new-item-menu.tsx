'use client';

import { Button, CreateButton } from '@/ds/components/Button';
import { ButtonsGroup } from '@/ds/components/ButtonsGroup';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconArrowOutOfBox } from '@/ds/icons/central/IconArrowOutOfBox';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconFileText } from '@/ds/icons/central/IconFileText';

export interface DatasetItemsAddActions {
  onAdd: () => void;
  onImportCsv: () => void;
  onImportJson: () => void;
}

/** "New item", with the CSV and JSON imports in its menu. Pressing C adds an item. */
export function DatasetItemsNewItemMenu({ onAdd, onImportCsv, onImportJson }: DatasetItemsAddActions) {
  return (
    <ButtonsGroup>
      <CreateButton onClick={onAdd} tooltip="Add an item">
        New item
      </CreateButton>
      <DropdownMenu>
        <DropdownMenu.Trigger asChild>
          <Button size="icon-md" aria-label="Dataset actions menu">
            <IconChevronDownMedium />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item onSelect={onImportCsv}>
            <IconArrowOutOfBox /> Import CSV
          </DropdownMenu.Item>
          <DropdownMenu.Item onSelect={onImportJson}>
            <IconFileText /> Import JSON
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </ButtonsGroup>
  );
}

/** "New item" while the host loads the dataset: the same buttons in place, disabled. */
export function DatasetItemsNewItemMenuSkeleton() {
  return (
    <ButtonsGroup>
      <CreateButton tooltip="Add an item" disabled>
        New item
      </CreateButton>
      <Button size="icon-md" aria-label="Dataset actions menu" disabled>
        <IconChevronDownMedium />
      </Button>
    </ButtonsGroup>
  );
}
