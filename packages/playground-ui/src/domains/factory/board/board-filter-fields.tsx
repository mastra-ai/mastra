import type { FilterBarField, FilterBarOperator, FilterBarOption } from '@/ds/components/FilterBar';

export const BOARD_FILTER_OPERATORS: FilterBarOperator[] = [{ id: 'in', label: 'is any of', arity: 'many' }];

export type BoardFilterOption = FilterBarOption & { alsoMatches?: string };

export type BoardFilterField<Id extends string = string> = FilterBarField & {
  id: Id;
  suggestions: BoardFilterOption[];
  /** Options not offered now, such as a source that isn't connected: a view that picked one can still name it. */
  notOffered?: readonly BoardFilterOption[];
  /** Says how a value relates to the card where the value alone doesn't, e.g. "opened by". */
  relation?: string;
  /** Whether a card needs every picked value; any one of them will do when omitted. */
  matchesAll?: boolean;
};

const SEARCHABLE_OPTION_COUNT = 8;

/** Whether a filter has enough options to need a search field over them. */
export function isSearchableBoardFilter(options: readonly BoardFilterOption[]): boolean {
  return options.length > SEARCHABLE_OPTION_COUNT;
}

/** The field's options, plus any picked value no longer offered (a disconnected source, a person off the board). */
export function boardFilterOptions(field: BoardFilterField, selected: readonly string[]): BoardFilterOption[] {
  const offered = new Set(field.suggestions.map(option => option.value));
  const Icon = field.icon;
  const orphaned = selected
    .filter(value => !offered.has(value))
    .map(
      (value): BoardFilterOption =>
        field.notOffered?.find(option => option.value === value) ?? {
          value,
          start: Icon ? <Icon aria-hidden /> : undefined,
        },
    );
  return [...field.suggestions, ...orphaned];
}

export function boardFilterSummary(field: BoardFilterField, selected: readonly string[]): string {
  if (selected.length > 1) return `${selected.length} selected`;
  const only = boardFilterOptions(field, selected).find(option => option.value === selected[0]);
  return only?.label ?? selected[0] ?? '';
}
