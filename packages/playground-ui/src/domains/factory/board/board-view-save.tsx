import type { Ref } from 'react';

import { BoardMenuItemText } from './board-menu-item-text';
import { Button, TriggerChevron } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconArrowUndoUp } from '@/ds/icons/central/IconArrowUndoUp';
import { IconBookmarkPlus } from '@/ds/icons/central/IconBookmarkPlus';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';

/** Keeps what the board shows: as a new view from All cards, or by updating the open view, saving a copy or undoing. */
export function BoardViewSave({
  ref,
  viewName,
  pending,
  onUpdate,
  onSaveAsNew,
  onUndo,
}: {
  ref?: Ref<HTMLButtonElement>;
  /** The open view, when there is one. */
  viewName: string | undefined;
  pending?: boolean;
  onUpdate: () => void;
  onSaveAsNew: () => void;
  onUndo: () => void;
}) {
  if (viewName === undefined) {
    return (
      <Button
        ref={ref}
        type="button"
        variant="ghost"
        size="sm"
        icon={<IconBookmarkPlus />}
        tooltip="Save as a view"
        onClick={onSaveAsNew}
      >
        Save
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger ref={ref} variant="ghost" size="sm" disabled={pending}>
        <IconBookmarkPlus aria-hidden />
        <span>Save</span>
        <TriggerChevron />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content>
        <DropdownMenu.Item multiline onClick={onUpdate}>
          <IconCheckmark2Medium aria-hidden />
          <BoardMenuItemText title="Update this view" detail={`${viewName} keeps these changes`} />
        </DropdownMenu.Item>
        <DropdownMenu.Item multiline onClick={onSaveAsNew}>
          <IconBookmarkPlus aria-hidden />
          <BoardMenuItemText title="Save as a new view" detail={`${viewName} stays as it was`} />
        </DropdownMenu.Item>
        <DropdownMenu.Item multiline onClick={onUndo}>
          <IconArrowUndoUp aria-hidden />
          <BoardMenuItemText title="Undo changes" detail={`Back to ${viewName} as saved`} />
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
