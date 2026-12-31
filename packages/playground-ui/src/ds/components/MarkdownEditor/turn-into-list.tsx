import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { MouseEvent } from 'react';
import { blockIcons } from './extensions/block-icons';
import { currentBlock, lineBlocks, turnInto } from './extensions/blocks';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { menuItemButtonClass, menuItemCheckClass } from '@/ds/primitives/menu-item';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

/** Above the toolbar, or this many pixels below its top edge. */
export type ListPlacement = { above: true } | { above: false; top: number };

const keepEditorFocus = (event: MouseEvent) => event.preventDefault();

/** The block types a selection can turn into, opened from the Formatting toolbar. */
export function TurnIntoList({
  view,
  state,
  placement,
  onDone,
}: {
  view: EditorView;
  state: EditorState;
  placement: ListPlacement;
  onDone: () => void;
}) {
  const current = currentBlock(state);
  return (
    <div
      role="toolbar"
      aria-label="Turn into"
      aria-orientation="vertical"
      className={cn(
        overlaySurfaceStyle,
        'absolute left-0 flex w-max flex-col rounded-xl p-1 font-body text-menu text-muted-foreground',
        // DropdownMenu's enter, since this opens from a click like one.
        'animate-in fade-in-0 zoom-in-95 motion-reduce:animate-none',
        placement.above ? 'bottom-full mb-1 origin-bottom-left' : 'origin-top-left',
      )}
      style={placement.above ? undefined : { top: placement.top }}
    >
      {lineBlocks.map(block => (
        <button
          key={block.id}
          type="button"
          aria-pressed={block === current}
          tabIndex={-1}
          className={menuItemButtonClass}
          onMouseDown={keepEditorFocus}
          onClick={() => {
            turnInto(block)(view);
            onDone();
          }}
        >
          {blockIcons[block.id]}
          <span className="min-w-0 flex-1 truncate">{block.label}</span>
          {block === current && (
            <span className={menuItemCheckClass}>
              <IconCheckmark2Medium />
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
