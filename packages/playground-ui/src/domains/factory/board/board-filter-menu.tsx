import type { Ref } from 'react';

import type { BoardFilterField } from './board-filter-fields';
import { BoardFilterSubmenu } from './board-filter-submenu';
import { boardFilterValuesText } from './board-filter-text';
import type { BoardFilterValues } from './board-view-state';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconFilter1 } from '@/ds/icons/central/IconFilter1';

export interface BoardFilterMenuProps<FieldId extends string = string> {
  ref?: Ref<HTMLButtonElement>;
  fields: readonly BoardFilterField<FieldId>[];
  filters: BoardFilterValues;
  /** The open view's own filters: counted here, since only the ones added to it get a chip. */
  viewFields: readonly BoardFilterField<FieldId>[];
  onFilterChange: (fieldId: FieldId, values: string[]) => void;
  onReset: () => void;
}

export function BoardFilterMenu<FieldId extends string = string>({
  ref,
  fields,
  filters,
  viewFields,
  onFilterChange,
  onReset,
}: BoardFilterMenuProps<FieldId>) {
  const valuesOf = (field: BoardFilterField): ReadonlySet<string> => filters[field.id] ?? new Set();
  const count = viewFields.length;

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        ref={ref}
        variant="ghost"
        size={count === 0 ? 'icon-sm' : 'sm'}
        aria-label={count === 0 ? 'Filter' : `Filter, ${count} in this view`}
        tooltip={
          count === 0 ? (
            'Filter'
          ) : (
            <span className="flex flex-col">
              {viewFields.map(field => (
                <span key={field.id}>
                  {field.label}: {boardFilterValuesText(field, valuesOf(field))}
                </span>
              ))}
            </span>
          )
        }
      >
        <IconFilter1 aria-hidden />
        {count > 0 && <span className="tabular-nums">{count}</span>}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content>
        {fields
          .filter(field => !field.hidden)
          .map(field => (
            <BoardFilterSubmenu
              key={field.id}
              field={field}
              selected={[...valuesOf(field)]}
              onChange={values => onFilterChange(field.id, values)}
            />
          ))}
        <DropdownMenu.Separator />
        <DropdownMenu.Item disabled={fields.every(field => valuesOf(field).size === 0)} onClick={onReset}>
          <IconArrowRotateCounterClockwise aria-hidden />
          <span>Clear filters</span>
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
