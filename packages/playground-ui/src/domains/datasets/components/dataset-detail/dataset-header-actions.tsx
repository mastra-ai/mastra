import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconDotGrid1x3Vertical } from '@/ds/icons/central/IconDotGrid1x3Vertical';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { TrashIcon } from '@/ds/icons/TrashIcon';

export interface DatasetHeaderActionsProps {
  onOpenSchema: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  /** The host's own actions, shown first (e.g. "New experiment"). */
  children?: ReactNode;
}

/** The dataset page's actions: the host's, then Schema and the edit / duplicate / delete menu. */
export function DatasetHeaderActions({
  onOpenSchema,
  onEdit,
  onDuplicate,
  onDelete,
  children,
}: DatasetHeaderActionsProps) {
  return (
    <>
      {children}
      <Button variant="ghost" size="sm" onClick={onOpenSchema} icon={<IconCodeBrackets />}>
        Schema
      </Button>
      <DropdownMenu>
        <DropdownMenu.Trigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label="Dataset actions menu">
            <IconDotGrid1x3Vertical />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" className="w-48">
          <DropdownMenu.Item onSelect={onEdit}>
            <IconPencil /> Edit dataset
          </DropdownMenu.Item>
          <DropdownMenu.Item onSelect={onDuplicate}>
            <IconSquareBehindSquare1 /> Duplicate dataset
          </DropdownMenu.Item>
          <DropdownMenu.Item onSelect={onDelete} variant="destructive">
            <TrashIcon /> Delete dataset
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </>
  );
}

/** The actions while the host loads the dataset: the same buttons in place, disabled. The host passes its own. */
export function DatasetHeaderActionsSkeleton({ children }: Pick<DatasetHeaderActionsProps, 'children'>) {
  return (
    <>
      {children}
      <Button variant="ghost" size="sm" disabled icon={<IconCodeBrackets />}>
        Schema
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Dataset actions menu" disabled>
        <IconDotGrid1x3Vertical />
      </Button>
    </>
  );
}
