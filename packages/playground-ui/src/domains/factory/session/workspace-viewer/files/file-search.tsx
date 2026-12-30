import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import type { UnavailableRenderer } from '../unavailable-renderer';
import type { ChangeMarks } from './change-marks';
import { FileFinderResults } from './file-finder-results';
import { useFileFinder } from './use-file-finder';
import { SearchInput } from '@/ds/components/SearchInput';

interface FileSearchProps {
  index: WorkspaceViewerData['index'];
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  marks: ChangeMarks;
  onOpenFile: (path: string) => void;
  unavailable: UnavailableRenderer;
  /** What shows until something is typed. */
  children: ReactNode;
}

/** Finds a file by name: a field, then what matches in place of the tree. */
export function FileSearch({
  index,
  query,
  onQueryChange,
  onClose,
  marks,
  onOpenFile,
  unavailable,
  children,
}: FileSearchProps) {
  const open = (path: string) => {
    onOpenFile(path);
    onClose();
  };
  const finder = useFileFinder({ query, onClose, index, boost: marks.files, onOpen: open });
  return (
    <>
      <div className="shrink-0 px-2 pb-1.5">
        <SearchInput
          autoFocus
          size="sm"
          label="Go to file"
          placeholder="Go to file"
          value={query}
          onValueChange={onQueryChange}
          onClose={onClose}
          onKeyDown={finder.onKeyDown}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={finder.showingResults}
          aria-controls={finder.showingResults ? finder.listboxId : undefined}
          aria-activedescendant={finder.showingResults ? finder.optionId(finder.active) : undefined}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {finder.finding ? (
        <FileFinderResults finder={finder} changes={marks.files} unavailable={unavailable} />
      ) : (
        children
      )}
    </>
  );
}
