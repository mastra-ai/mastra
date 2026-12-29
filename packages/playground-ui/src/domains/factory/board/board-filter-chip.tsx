import type { ComponentProps } from 'react';

import { boardFilterOptions, isSearchableBoardFilter } from './board-filter-fields';
import type { BoardFilterField } from './board-filter-fields';
import { BoardFilterOptions } from './board-filter-options';
import { boardFilterChipContent, boardFilterText } from './board-filter-text';
import { BoardToolbarChip } from './board-toolbar-chip';
import { SearchableBoardFilterContent } from './searchable-board-filter-content';
import { DropdownMenu } from '@/ds/components/DropdownMenu';

/** A filter on the board: click it to change its values, or its × to drop it. */
export function BoardFilterChip({
  field,
  values,
  onChange,
  ...chip
}: Pick<ComponentProps<typeof BoardToolbarChip>, 'onRemove' | 'onMenuOpen' | 'onMenuClosed'> & {
  field: BoardFilterField;
  values: ReadonlySet<string>;
  onChange: (values: string[]) => void;
}) {
  const selected = [...values];
  const options = boardFilterOptions(field, selected);
  return (
    <BoardToolbarChip
      label={field.label}
      description={boardFilterText(field, values)}
      {...boardFilterChipContent(field, values)}
      {...chip}
    >
      {isSearchableBoardFilter(options) ? (
        <SearchableBoardFilterContent
          Content={DropdownMenu.Content}
          label={field.label}
          options={options}
          selected={selected}
          onChange={onChange}
        />
      ) : (
        <DropdownMenu.Content>
          <BoardFilterOptions options={options} selected={selected} onChange={onChange} />
        </DropdownMenu.Content>
      )}
    </BoardToolbarChip>
  );
}
