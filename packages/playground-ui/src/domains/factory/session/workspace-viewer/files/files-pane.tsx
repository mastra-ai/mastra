import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';
import { useMemo } from 'react';

import type { RepositoryProviders } from '../changes/tree/change-tree';
import type { UnavailableRenderer } from '../unavailable-renderer';
import type { WorkspaceViewerState } from '../use-workspace-viewer-state';
import { changeMarks, changeMarksNotice, NO_CHANGE_MARKS } from './change-marks';
import { FileSearch } from './file-search';
import { FileTree } from './file-tree';
import { Txt } from '@/ds/components/Txt';

/** Says why files that changed may go unmarked, once there are files to mark. */
function marksNotice({ patches, root }: WorkspaceViewerData): string | undefined {
  if (patches.status === 'failed') return 'Change marks unavailable';
  const hasFiles = root.status === 'ready' && root.value.available;
  return patches.status === 'ready' && hasFiles ? changeMarksNotice(patches.value) : undefined;
}

/** The workspace's files, and finding one by name. */
export function FilesPane({
  state,
  data,
  editedPath,
  repositoryProviders,
  onSearchClose,
  unavailable,
}: {
  state: WorkspaceViewerState;
  data: WorkspaceViewerData;
  /** The file the agent is editing. */
  editedPath?: string;
  repositoryProviders?: RepositoryProviders;
  onSearchClose: () => void;
  unavailable: UnavailableRenderer;
}) {
  const { filePath, openFolders, showHidden, query, actions } = state;
  const { patches } = data;
  const changes = patches.status === 'ready' ? patches.value : undefined;
  const marks = useMemo(() => (changes ? changeMarks(changes) : NO_CHANGE_MARKS), [changes]);
  const notice = marksNotice(data);

  const tree = (
    <FileTree
      root={data.root}
      folders={data.folders}
      openFolders={openFolders}
      onFolderOpenChange={actions.setFolderOpen}
      showHidden={showHidden}
      selectedPath={filePath}
      editedPath={editedPath}
      marks={marks}
      repositoryProviders={repositoryProviders}
      onOpenFile={actions.openFile}
      unavailable={unavailable}
    />
  );
  return (
    <aside aria-label="Workspace files" className="flex min-h-0 flex-1 flex-col">
      {notice ? (
        <div className="px-4 pb-1.5">
          <Txt variant="caption" tone="muted" wrap="anywhere">
            {notice}
          </Txt>
        </div>
      ) : null}
      {query === undefined ? (
        tree
      ) : (
        <FileSearch
          index={data.index}
          query={query}
          onQueryChange={actions.setQuery}
          onClose={onSearchClose}
          marks={marks}
          onOpenFile={actions.openFile}
          unavailable={unavailable}
        >
          {tree}
        </FileSearch>
      )}
    </aside>
  );
}
