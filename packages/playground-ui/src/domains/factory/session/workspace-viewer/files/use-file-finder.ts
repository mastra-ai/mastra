import type { WorkspaceFileIndex } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';
import { useDeferredValue, useId, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { findFiles } from './find-files';
import type { FoundFiles } from './find-files';

const SHOWN_MATCHES = 50;
const NOTHING_FOUND: FoundFiles = { matches: [], total: 0 };

interface UseFileFinderOptions {
  query: string;
  /** Undefined closes the finder. */
  onQueryChange: (query: string | undefined) => void;
  index: WorkspaceRead<WorkspaceFileIndex>;
  /** Files to rank above otherwise equal matches. */
  boost: Pick<ReadonlySet<string>, 'has'>;
  onOpen: (path: string) => void;
}

export interface FileFinder {
  finding: boolean;
  searched: string;
  index: WorkspaceRead<WorkspaceFileIndex>;
  found: FoundFiles;
  showingResults: boolean;
  listboxId: string;
  optionId: (at: number) => string;
  active: number;
  setActive: (at: number) => void;
  open: (path: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}

export function useFileFinder({ query, onQueryChange, index, boost, onOpen }: UseFileFinderOptions): FileFinder {
  const listboxId = useId();
  const searched = useDeferredValue(query);
  const finding = searched.trim() !== '';
  const paths = finding && index.status === 'ready' && index.value.available ? index.value.paths : undefined;
  const found = useMemo(
    () => (paths ? findFiles(paths, searched, { limit: SHOWN_MATCHES, boost }) : NOTHING_FOUND),
    [paths, searched, boost],
  );
  const [cursor, setCursor] = useState({ query: searched, at: 0 });
  const count = found.matches.length;
  const showingResults = count > 0;
  const active = cursor.query === searched && cursor.at < count ? cursor.at : 0;
  const setActive = (at: number) => setCursor({ query: searched, at });

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count > 0) {
      event.preventDefault();
      setActive((active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count);
    } else if (event.key === 'Enter' && found.matches[active]) {
      event.preventDefault();
      onOpen(found.matches[active].path);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onQueryChange(undefined);
    }
  };

  return {
    finding,
    searched,
    index,
    found,
    showingResults,
    listboxId,
    optionId: at => `${listboxId}-${at}`,
    active,
    setActive,
    open: onOpen,
    onKeyDown,
  };
}
