import type { ReactNode, Ref } from 'react';

import type { BoardLayout } from './board-layout';
import { BOARD_LAYOUT_ICONS } from './board-layout-icons';
import { BoardMenuItemText } from './board-menu-item-text';
import { TriggerChevron } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconInputForm } from '@/ds/icons/central/IconInputForm';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { TrashIcon } from '@/ds/icons/TrashIcon';

/** The menu's value for the board without a saved view. */
const ALL_CARDS = '';

export interface BoardViewMenuItem {
  id: string;
  name: string;
  layout: BoardLayout;
  /** A hint of what the view shows, two short items at most: the menu keeps its width. */
  summary: readonly BoardViewSummaryPart[];
}

export interface BoardViewSummaryPart {
  icon?: ReactNode;
  text: string;
}

/** The room a row leaves at its end for its actions, so every row's check sits in one column. */
function ActionsSpace() {
  return <span className="order-last w-6 shrink-0" aria-hidden />;
}

/** What a view shows, one filter after the other: the icons keep them apart. */
function ViewSummary({ parts }: { parts: readonly BoardViewSummaryPart[] }) {
  if (parts.length === 0) return 'Every card';
  return (
    <span className="flex min-w-0 items-center gap-2">
      {parts.map(({ icon, text }) => (
        <span key={text} className="flex min-w-0 items-center gap-1">
          {icon && (
            // Fits any option's picture (a glyph, a brand mark, an avatar) in one box.
            <span className="flex size-icon-xs shrink-0 *:size-full [&_svg]:size-full" aria-hidden>
              {icon}
            </span>
          )}
          <span className="truncate">{text}</span>
        </span>
      ))}
    </span>
  );
}

/** The open view's name, which opens the list of views. Each saved one carries its own actions. */
export function BoardViewMenu({
  ref,
  views,
  activeId,
  allCardsLayout,
  onSelect,
  onNew,
  onRename,
  onDuplicate,
  onDelete,
}: {
  ref?: Ref<HTMLButtonElement>;
  views: readonly BoardViewMenuItem[];
  activeId: string | undefined;
  /** The layout All cards has or goes back to. */
  allCardsLayout: BoardLayout;
  onSelect: (viewId: string | undefined) => void;
  onNew: () => void;
  onRename: (viewId: string) => void;
  onDuplicate: (viewId: string) => void;
  onDelete: (viewId: string) => void;
}) {
  const activeName = views.find(view => view.id === activeId)?.name ?? 'All cards';
  const AllCardsIcon = BOARD_LAYOUT_ICONS[allCardsLayout];
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        ref={ref}
        variant="ghost"
        size="sm"
        aria-label={`View: ${activeName}`}
        className="min-w-0 shrink"
      >
        <span className="max-w-56 truncate">
          <Txt as="span" variant="label" tone="ink">
            {activeName}
          </Txt>
        </span>
        <TriggerChevron />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content className="w-80">
        <DropdownMenu.RadioGroup
          value={activeId ?? ALL_CARDS}
          onValueChange={(viewId: string) => onSelect(viewId === ALL_CARDS ? undefined : viewId)}
        >
          <DropdownMenu.RadioItem value={ALL_CARDS} closeOnClick>
            <AllCardsIcon aria-hidden />
            <span>All cards</span>
            {views.length > 0 && <ActionsSpace />}
          </DropdownMenu.RadioItem>
          {views.map(view => {
            const LayoutIcon = BOARD_LAYOUT_ICONS[view.layout];
            return (
              <div key={view.id} className="group/view relative">
                <DropdownMenu.RadioItem value={view.id} closeOnClick multiline>
                  <LayoutIcon aria-hidden className="shrink-0" />
                  <BoardMenuItemText title={view.name} detail={<ViewSummary parts={view.summary} />} />
                  <ActionsSpace />
                </DropdownMenu.RadioItem>
                <DropdownMenu.Sub>
                  {/* Over the row, not inside it: a click on the actions must not open the view. */}
                  <span className="absolute inset-y-0 right-1 flex items-center has-data-popup-open:opacity-100 pointer-fine:opacity-0 pointer-fine:group-focus-within/view:opacity-100 pointer-fine:group-hover/view:opacity-100">
                    <DropdownMenu.SubTrigger
                      aria-label={`Actions for ${view.name}`}
                      indicator={<IconDotGrid1x3Horizontal />}
                      className="w-auto"
                    />
                  </span>
                  <DropdownMenu.SubContent>
                    <DropdownMenu.Item onClick={() => onRename(view.id)}>
                      <IconInputForm aria-hidden />
                      <span>Rename</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item onClick={() => onDuplicate(view.id)}>
                      <IconSquareBehindSquare1 aria-hidden />
                      <span>Duplicate</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item variant="destructive" onClick={() => onDelete(view.id)}>
                      <TrashIcon aria-hidden />
                      <span>Delete</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.SubContent>
                </DropdownMenu.Sub>
              </div>
            );
          })}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator />
        <DropdownMenu.Item multiline onClick={onNew}>
          <IconPlusMedium aria-hidden />
          <BoardMenuItemText title="New view" detail="Kept in this browser" />
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
