import { Button } from '@/ds/components/Button';
import { Kbd } from '@/ds/components/Kbd/kbd';
import { IconArrowUndoUp } from '@/ds/icons/central/IconArrowUndoUp';
import { RedoIcon } from '@/ds/icons/RedoIcon';
import { isMacPlatform } from '@/lib/platform';

/**
 * Undo and Redo, with their shortcuts in the tooltips. Out of steps they are `aria-disabled`, not `disabled`, so the
 * one holding focus after the last step keeps it, and keyboard users aren't dropped to the page.
 */
export function HistoryButtons({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  const mac = isMacPlatform();
  return (
    <div className="ml-auto flex items-center gap-1">
      <Button
        type="button"
        data-rule-action="undo"
        size="icon-sm"
        variant="ghost"
        aria-label="Undo"
        aria-keyshortcuts="Meta+Z Control+Z"
        tooltip={
          <span className="flex items-center gap-2">
            Undo <Kbd>{mac ? '⌘Z' : 'Ctrl+Z'}</Kbd>
          </span>
        }
        aria-disabled={!canUndo || undefined}
        onClick={onUndo}
      >
        <IconArrowUndoUp />
      </Button>
      <Button
        type="button"
        data-rule-action="redo"
        size="icon-sm"
        variant="ghost"
        aria-label="Redo"
        aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z Control+Y"
        tooltip={
          <span className="flex items-center gap-2">
            Redo <Kbd>{mac ? '⇧⌘Z' : 'Ctrl+Shift+Z'}</Kbd>
          </span>
        }
        aria-disabled={!canRedo || undefined}
        onClick={onRedo}
      >
        <RedoIcon />
      </Button>
    </div>
  );
}
