import { useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { BoardFilterChip } from './board-filter-chip';
import type { BoardFilterField } from './board-filter-fields';
import { BoardFilterMenu } from './board-filter-menu';
import { boardFilterChipContent, boardFilterHint, boardFilterText } from './board-filter-text';
import { BoardLayoutMenu } from './board-layout-menu';
import { BoardToolbarChip } from './board-toolbar-chip';
import { boardViewChanges } from './board-view-changes';
import { BoardViewControlsLayout } from './board-view-controls-layout';
import { BoardViewMenu } from './board-view-menu';
import type { BoardViewSummaryPart } from './board-view-menu';
import { BoardViewSave } from './board-view-save';
import type { BoardSortOption, BoardViewContent, BoardViewState } from './board-view-state';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { RenamePopover } from '@/ds/components/RenamePopover';
import { MAX_SAVED_VIEW_NAME_CHARS } from '@/ds/components/SavedViews/saved-view-schema';
import { SearchInput } from '@/ds/components/SearchInput';
import { Txt } from '@/ds/components/Txt';
import { IconArrowsUpDown } from '@/ds/icons/central/IconArrowsUpDown';
import { IconFilter1 } from '@/ds/icons/central/IconFilter1';

export interface BoardViewControlsProps<Sort extends string, FieldId extends string = string> {
  view: BoardViewState<Sort>;
  fields: readonly BoardFilterField<FieldId>[];
  sortOptions: readonly BoardSortOption<Sort>[];
  sortLabels: Readonly<Record<Sort, string>>;
  defaultSort: Sort;
  /** The host applies field rules (e.g. clearing a dependent filter) when one field's values change. */
  onFilterChange: (fieldId: FieldId, values: string[]) => void;
  aside?: ReactNode;
}

/** The Sort chip's place among the filters' ids in `openChip`. */
const SORT_CHIP = '$sort';

const MAX_SUMMARY_PARTS = 2;
const SUGGESTED_NAME_CHARS = 48;

/** Names a view after its filters, as many as a short name holds. */
function suggestedViewName(filters: readonly { field: BoardFilterField; values: ReadonlySet<string> }[]): string {
  const [first = 'New view', ...others] = filters.map(({ field, values }) => boardFilterText(field, values));
  let name = first.slice(0, MAX_SAVED_VIEW_NAME_CHARS);
  for (const text of others) {
    if (`${name}, ${text}`.length > SUGGESTED_NAME_CHARS) break;
    name = `${name}, ${text}`;
  }
  return name;
}

/** A view being named: `viewId` for a saved one, none for the one about to be saved. */
type Naming = { open: boolean; anchor: RefObject<HTMLButtonElement | null>; viewId?: string };

export function BoardViewControls<Sort extends string, FieldId extends string = string>({
  view,
  fields,
  sortOptions,
  sortLabels,
  defaultSort,
  onFilterChange,
  aside,
}: BoardViewControlsProps<Sort, FieldId>) {
  const { savedViews } = view;
  const { activeView } = savedViews;
  const viewRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [openChip, setOpenChip] = useState<string>();
  const [naming, setNaming] = useState<Naming>({ open: false, anchor: viewRef });

  const allCards: BoardViewContent<Sort> = { filters: {}, sort: defaultSort, layout: view.layout };
  const saved = activeView ? view.contentOf(activeView) : allCards;
  const { added, kept, sorted, changed } = boardViewChanges(fields, view, saved);

  const activeFilters = (content: BoardViewContent<Sort>) =>
    fields.flatMap(field => {
      const values = content.filters[field.id];
      return values?.size ? [{ field, values }] : [];
    });
  // A hint under the view's name: past two items it only counts the filters, so a view with ten reads as easily.
  const viewSummary = (content: BoardViewContent<Sort>): BoardViewSummaryPart[] => {
    const filters = activeFilters(content);
    const sort: BoardViewSummaryPart[] =
      content.sort === defaultSort ? [] : [{ icon: <IconArrowsUpDown />, text: sortLabels[content.sort] }];
    if (filters.length + sort.length > MAX_SUMMARY_PARTS) {
      return [{ icon: <IconFilter1 />, text: `${filters.length} filters` }, ...sort];
    }
    return [
      ...filters.map(({ field, values }) => ({
        icon: boardFilterChipContent(field, values).icon,
        text: boardFilterHint(field, values),
      })),
      ...sort,
    ];
  };
  // A chip stays while its menu is open, even once nothing is picked in it, so values can be swapped in any order.
  const sortChip = sorted || openChip === SORT_CHIP;
  const chips = fields.filter(field => added.includes(field) || field.id === openChip);
  // A chip that goes away hands its focus to the filter button.
  const removeChip = (remove: () => void) => {
    remove();
    filterRef.current?.focus();
  };
  const closeChip = (chip: string, staying: boolean) => {
    // This comes after the menu has faded out: another chip may be open by then.
    if (chip !== openChip) return;
    setOpenChip(undefined);
    // The menu gives the focus back only after this, to a chip already gone: unless a click took it elsewhere, move it.
    const focused = document.activeElement;
    if (!staying && (!focused || focused === document.body || focused.closest('[role=menu]'))) {
      filterRef.current?.focus();
    }
  };
  const nameView = (anchor: Naming['anchor'], viewId?: string) => setNaming({ open: true, anchor, viewId });
  const namedView = savedViews.views.find(candidate => candidate.id === naming.viewId);
  // Another tab may delete the view being renamed: the name typed for it must not save a new one.
  const namingOpen = naming.open && (naming.viewId === undefined || namedView !== undefined);

  return (
    <>
      <BoardViewControlsLayout
        view={
          <>
            <BoardLayoutMenu
              layout={view.layout}
              onLayoutChange={view.setLayout}
              sort={view.sort}
              sortOptions={sortOptions}
              onSortChange={view.setSort}
            />
            <BoardViewMenu
              ref={viewRef}
              views={savedViews.views.map(savedView => {
                const content = view.contentOf(savedView);
                return {
                  id: savedView.id,
                  name: savedView.name,
                  layout: content.layout,
                  summary: viewSummary(content),
                };
              })}
              activeId={activeView?.id}
              allCardsLayout={view.allCardsLayout}
              onSelect={savedViews.select}
              onNew={() => nameView(viewRef)}
              onRename={viewId => nameView(viewRef, viewId)}
              onDuplicate={savedViews.duplicate}
              onDelete={savedViews.remove}
            />
            <BoardFilterMenu
              ref={filterRef}
              fields={fields}
              filters={view.filters}
              viewFields={kept}
              onFilterChange={onFilterChange}
              onReset={view.resetFilters}
            />
          </>
        }
        changes={
          (chips.length > 0 || sortChip) && (
            <>
              {chips.map(field => (
                <BoardFilterChip
                  key={field.id}
                  field={field}
                  values={view.filters[field.id] ?? new Set()}
                  onChange={values => onFilterChange(field.id, values)}
                  onRemove={() => removeChip(() => onFilterChange(field.id, []))}
                  onMenuOpen={() => setOpenChip(field.id)}
                  onMenuClosed={() => closeChip(field.id, added.includes(field))}
                />
              ))}
              {sortChip && (
                <BoardToolbarChip
                  label="Sort"
                  description={sortLabels[view.sort]}
                  icon={<IconArrowsUpDown aria-hidden />}
                  content={sortLabels[view.sort]}
                  onRemove={() => removeChip(() => view.setSort(saved.sort))}
                  onMenuOpen={() => setOpenChip(SORT_CHIP)}
                  onMenuClosed={() => closeChip(SORT_CHIP, sorted)}
                >
                  <DropdownMenu.Content>
                    <DropdownMenu.RadioOptions
                      options={sortOptions}
                      value={view.sort}
                      onValueChange={view.setSort}
                      closeOnSelect
                    />
                  </DropdownMenu.Content>
                </BoardToolbarChip>
              )}
            </>
          )
        }
        save={
          changed && (
            <BoardViewSave
              ref={saveRef}
              viewName={activeView?.name}
              pending={savedViews.pending}
              onUpdate={savedViews.save}
              onSaveAsNew={() => nameView(saveRef)}
              onUndo={savedViews.discard}
            />
          )
        }
        search={
          <SearchInput
            label="Search cards"
            placeholder={activeView ? 'Search this view' : 'Search cards'}
            value={view.search}
            onValueChange={view.setSearch}
            size="sm"
            collapsible
          />
        }
        aside={aside}
      />
      {savedViews.error && !namingOpen && (
        <Txt role="alert" variant="caption" tone="destructive">
          {savedViews.error}
        </Txt>
      )}
      <RenamePopover
        open={namingOpen}
        onOpenChange={open => setNaming(current => ({ ...current, open }))}
        anchor={naming.anchor}
        label="View name"
        name={namedView?.name ?? ''}
        suggestion={naming.viewId === undefined ? suggestedViewName(activeFilters(view)) : undefined}
        maxLength={MAX_SAVED_VIEW_NAME_CHARS}
        onRename={async name => {
          const stored = await (naming.viewId === undefined
            ? view.saveAsView(name)
            : savedViews.rename(naming.viewId, name));
          if (!stored) throw new Error('This browser couldn’t save the view');
        }}
      />
    </>
  );
}
