import type { BoardFilterField } from './board-filter-fields';
import type { BoardFilterValues, BoardViewContent } from './board-view-state';

export interface BoardViewChanges<FieldId extends string = string> {
  /** Filters on the board that the open view doesn't have as they are: each one gets a chip. */
  added: BoardFilterField<FieldId>[];
  /** Filters the board has straight from the open view: the filter button counts them. */
  kept: BoardFilterField<FieldId>[];
  sorted: boolean;
  /** Whether the board shows something the open view doesn't, down to a filter taken off it. */
  changed: boolean;
}

function sameValues(filters: BoardFilterValues, saved: BoardFilterValues, fieldId: string): boolean {
  const values = filters[fieldId] ?? new Set();
  const savedValues = saved[fieldId] ?? new Set();
  return values.size === savedValues.size && [...values].every(value => savedValues.has(value));
}

/** What the board shows, compared to `saved`: the open view as it is stored, or every card in the default order. */
export function boardViewChanges<Sort extends string, FieldId extends string>(
  fields: readonly BoardFilterField<FieldId>[],
  current: BoardViewContent<Sort>,
  saved: BoardViewContent<Sort>,
): BoardViewChanges<FieldId> {
  const active = fields.filter(field => (current.filters[field.id]?.size ?? 0) > 0);
  const kept = active.filter(field => sameValues(current.filters, saved.filters, field.id));
  const sorted = current.sort !== saved.sort;
  return {
    added: active.filter(field => !kept.includes(field)),
    kept,
    sorted,
    changed:
      sorted ||
      current.layout !== saved.layout ||
      fields.some(field => !sameValues(current.filters, saved.filters, field.id)),
  };
}
