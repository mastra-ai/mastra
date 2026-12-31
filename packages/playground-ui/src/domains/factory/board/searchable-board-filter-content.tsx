import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { BoardFilterOptions } from './board-filter-options';
import type { BoardFilterOptionsProps } from './board-filter-options';
import { DropdownMenu } from '@/ds/components/DropdownMenu';

import { rankBySearch } from '@/lib/search/search-score';

export function SearchableBoardFilterContent({
  Content,
  label,
  options,
  selected,
  onChange,
}: BoardFilterOptionsProps & {
  /** The popup the options sit in: a menu of their own, or a submenu. */
  Content: typeof DropdownMenu.Content | typeof DropdownMenu.SubContent;
  label: string;
}) {
  const [query, setQuery] = useState('');
  const [pickedOnOpen] = useState(() => new Set(selected));
  const searchRef = useRef<HTMLInputElement>(null);
  const matching = rankBySearch(
    options,
    query,
    option => option.label ?? option.value,
    option => (option.alsoMatches ? [option.alsoMatches] : []),
  );
  const ordered = [
    ...matching.filter(option => pickedOnOpen.has(option.value)),
    ...matching.filter(option => !pickedOnOpen.has(option.value)),
  ];

  // Base UI menu typeahead eats printable keys and keyboard-open focuses the first option, not the box.
  const keepTypingInSearch = (event: KeyboardEvent<HTMLDivElement>) => {
    // The search field keeps its own keys; a letter typed on an option goes back to it.
    if (event.target === searchRef.current) return;
    const typed = event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey;
    if (!typed) return;
    event.stopPropagation();
    searchRef.current?.focus();
  };

  return (
    <Content
      onKeyDownCapture={keepTypingInSearch}
      header={
        <DropdownMenu.Search
          ref={searchRef}
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="Search"
          aria-label={`Search ${label.toLowerCase()}`}
          autoFocus
        />
      }
    >
      {ordered.length === 0 ? (
        <DropdownMenu.Empty>No matches</DropdownMenu.Empty>
      ) : (
        <BoardFilterOptions options={ordered} selected={selected} onChange={onChange} />
      )}
    </Content>
  );
}
