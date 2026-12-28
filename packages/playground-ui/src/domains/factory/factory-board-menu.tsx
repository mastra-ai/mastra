import type { IconAppearance } from '@internal/icons';
import { useRef, useState } from 'react';

import { BoardIcon } from './board/board-icons';
import { MAX_BOARD_NAME_LENGTH } from './board/phase-heading';
import { StoredIconPicker } from './board/stored-icon-picker';
import type { FactoryBoardsNavBoard } from './factory-boards-nav';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { RenamePopover } from '@/ds/components/RenamePopover';
import { Sidebar, useMaybeSidebar } from '@/ds/components/Sidebar';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconSettingsSliderHor } from '@/ds/icons/central/IconSettingsSliderHor';
import type { LinkComponent } from '@/ds/types/link-component';

export interface FactoryBoardMenuProps {
  board: FactoryBoardsNavBoard;
  /** Saves the new name; a rejection shows its message beside the name being typed. */
  onRename: (name: string) => Promise<unknown>;
  /** Saves the picked icon; `null` goes back to the default. */
  onIconChange: (icon: IconAppearance | null) => void;
  /** The board's settings. */
  configureHref: string;
  /** Called when the settings link is followed, e.g. to close a mobile sidebar. */
  onNavigate?: () => void;
  /** Router link; defaults to the Sidebar's. */
  LinkComponent?: LinkComponent;
}

/**
 * The actions of a board someone may edit, for `FactoryBoardsNav`'s `boardAction`: rename it, with its icon, in a
 * popover on its row, or open its settings.
 */
export function FactoryBoardMenu({
  board,
  onRename,
  onIconChange,
  configureHref,
  onNavigate,
  LinkComponent,
}: FactoryBoardMenuProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [renaming, setRenaming] = useState(false);
  const sidebarLink = useMaybeSidebar()?.LinkComponent;
  const Link = LinkComponent ?? sidebarLink ?? 'a';

  return (
    <>
      {/* The row box: the menu's own button hides once the pointer leaves the row. */}
      <span ref={anchor} aria-hidden className="pointer-events-none absolute inset-0" />
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <Sidebar.NavAction aria-label={`Board actions for ${board.title}`} revealOnHover>
              <IconDotGrid1x3Horizontal />
            </Sidebar.NavAction>
          }
        />
        <DropdownMenu.Content anchor={anchor} align="end">
          <DropdownMenu.Item onClick={() => setRenaming(true)}>
            <IconPencil />
            Rename
          </DropdownMenu.Item>
          <DropdownMenu.Item render={<Link href={configureHref} onClick={onNavigate} />}>
            <IconSettingsSliderHor />
            Configure board
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <RenamePopover
        name={board.title}
        label="Board name"
        maxLength={MAX_BOARD_NAME_LENGTH}
        anchor={anchor}
        open={renaming}
        onOpenChange={setRenaming}
        onRename={onRename}
        icon={
          <StoredIconPicker
            label="Board icon"
            icon={board.icon}
            fallback={<BoardIcon />}
            size="sm"
            onChange={onIconChange}
          />
        }
      />
    </>
  );
}
