import type { BoardLayout } from './board-layout';
import { BOARD_LAYOUT_ICONS } from './board-layout-icons';
import type { BoardSortOption } from './board-view-state';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconArrowsUpDown } from '@/ds/icons/central/IconArrowsUpDown';

const LAYOUT_OPTIONS: { value: BoardLayout; label: string }[] = [
  { value: 'list', label: 'List' },
  { value: 'board', label: 'Board' },
];

/** How the cards are laid out and ordered, behind the icon of the layout in use. */
export function BoardLayoutMenu<Sort extends string>({
  layout,
  onLayoutChange,
  sort,
  sortOptions,
  onSortChange,
}: {
  layout: BoardLayout;
  onLayoutChange: (layout: BoardLayout) => void;
  sort: Sort;
  sortOptions: readonly BoardSortOption<Sort>[];
  onSortChange: (sort: Sort) => void;
}) {
  const LayoutIcon = BOARD_LAYOUT_ICONS[layout];
  const layoutLabel = LAYOUT_OPTIONS.find(option => option.value === layout)?.label;
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        variant="subtle"
        size="icon-sm"
        aria-label={`Layout: ${layoutLabel}`}
        tooltip="Layout and sort"
      >
        <LayoutIcon aria-hidden />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content>
        <DropdownMenu.RadioOptions
          options={LAYOUT_OPTIONS.map(option => {
            const Icon = BOARD_LAYOUT_ICONS[option.value];
            return { ...option, icon: <Icon aria-hidden /> };
          })}
          value={layout}
          onValueChange={onLayoutChange}
          closeOnSelect
        />
        <DropdownMenu.Separator />
        <DropdownMenu.RadioSub
          label="Sort"
          icon={<IconArrowsUpDown aria-hidden />}
          options={sortOptions}
          value={sort}
          onValueChange={onSortChange}
        />
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
