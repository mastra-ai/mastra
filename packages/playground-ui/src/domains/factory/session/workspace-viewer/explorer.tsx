import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { PanelFrame } from '../panel-frame';
import { useWiderThan } from '../thread/workspace-viewer/hooks/useWiderThan';
import { ChangesBody } from './changes/changes-body';
import type { StackedDiffsHandle } from './changes/diffs/stacked-diffs';
import { JumpToFile } from './changes/header/jump-to-file';
import type { RepositoryProviders } from './changes/tree/change-tree';
import { ChangeTree } from './changes/tree/change-tree-view';
import { useDiffLayout } from './changes/use-diff-layout';
import { ExplorerActions } from './explorer-actions';
import { ExplorerSummary } from './explorer-summary';
import { ChangesTitle, FileTitle } from './explorer-title';
import { FilePane } from './file/file-pane';
import { FilesPane } from './files/files-pane';
import { useAgentEdit } from './live-edit/use-agent-edit';
import type { UnavailableRenderer } from './unavailable-renderer';
import type { WorkspaceViewerState } from './use-workspace-viewer-state';
import { Button } from '@/ds/components/Button';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { cn } from '@/lib/utils';

/** From here on the tree and the file fit side by side; under it one covers the other. */
const TWO_PANES_MIN_REM = 38;

const treeColumnClass = 'w-66 shrink-0';

export interface ExplorerProps {
  state: WorkspaceViewerState;
  data: WorkspaceViewerData;
  /** The panel's heading, with a way back in front. */
  subject: (lead: ReactNode) => ReactNode;
  agentName?: string;
  repositoryProviders?: RepositoryProviders;
  unavailable: UnavailableRenderer;
}

/** The workspace in the whole panel: what is in it on one side, the file or the diffs on the other. */
export function Explorer({ state, data, subject, agentName, repositoryProviders, unavailable }: ExplorerProps) {
  const { scope, filePath, fileInFront, following, actions } = state;
  const { patches, root } = data;
  const inChanges = state.view === 'changes';

  const boxRef = useRef<HTMLDivElement>(null);
  const { wider: twoPanes } = useWiderThan(boxRef, TWO_PANES_MIN_REM);
  const fileCoversTree = !twoPanes && !inChanges && fileInFront && filePath !== undefined;

  const agent = useAgentEdit(root.status === 'ready' ? root.value.rootPath : undefined);
  const editedPath = agent.busy ? agent.path : undefined;
  // Another file coming up would take the search away from under the reader.
  const searching = state.query !== undefined;
  const followedPath = following && !inChanges && !searching ? editedPath : undefined;
  useEffect(() => {
    if (followedPath !== undefined) actions.followTo(followedPath);
  }, [followedPath, actions]);

  const diffLayout = useDiffLayout();
  const diffsRef = useRef<StackedDiffsHandle>(null);
  const [changeFolders, setChangeFolders] = useState<Record<string, boolean>>({});
  const [jumpedTo, setJumpedTo] = useState<string>();
  const jump = useCallback((path: string) => {
    setJumpedTo(path);
    diffsRef.current?.scrollToFile(path);
  }, []);
  const setChangeFolderOpen = useCallback((path: string, open: boolean) => {
    setChangeFolders(previous => ({ ...previous, [path]: open }));
  }, []);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const closeSearch = () => {
    actions.setQuery(undefined);
    searchButtonRef.current?.focus();
  };
  const changes = patches.status === 'ready' && patches.value.changes.length > 0 ? patches.value : undefined;

  const back = (
    <Button
      autoFocus
      size="icon-sm"
      variant="ghost"
      tooltip={fileCoversTree ? 'Back to files' : 'Back to overview'}
      onClick={fileCoversTree ? actions.showTree : actions.showOverview}
    >
      <IconChevronLeftMedium />
    </Button>
  );
  const summary = (
    <ExplorerSummary view={inChanges ? 'changes' : 'files'} patches={patches} onViewChange={actions.showView} />
  );
  const title = inChanges ? (
    <ChangesTitle scope={scope} onScopeChange={actions.setScope} patches={patches} counted={!twoPanes} />
  ) : filePath === undefined ? null : (
    <FileTitle path={filePath} />
  );
  const actionButtons = (
    <div className="flex shrink-0 items-center gap-0.5">
      {!twoPanes && inChanges && changes ? (
        <JumpToFile changes={changes} repositoryProviders={repositoryProviders} onJump={jump} />
      ) : null}
      <ExplorerActions state={state} data={data} searchButtonRef={searchButtonRef} />
    </div>
  );

  const tree = inChanges ? (
    changes ? (
      <ScrollArea className="min-h-0 flex-1">
        <ChangeTree
          changes={changes}
          repositoryProviders={repositoryProviders}
          openFolders={changeFolders}
          onFolderOpenChange={setChangeFolderOpen}
          selectedPath={jumpedTo}
          onSelect={jump}
        />
      </ScrollArea>
    ) : null
  ) : (
    <FilesPane
      state={state}
      data={data}
      editedPath={editedPath}
      repositoryProviders={repositoryProviders}
      onSearchClose={closeSearch}
      unavailable={unavailable}
    />
  );
  const content = inChanges ? (
    <section
      aria-label="Workspace changes"
      data-testid="workspace-changes-panel"
      className="flex min-h-0 flex-1 flex-col"
    >
      <ChangesBody patches={patches} layout={diffLayout} diffsRef={diffsRef} unavailable={unavailable} />
    </section>
  ) : (
    <FilePane state={state} data={data} agent={agent} agentName={agentName} />
  );

  // One shape for both layouts: a panel resized across the two keeps its panes, and what has focus, in place.
  const showsTree = twoPanes || (!inChanges && !fileCoversTree);
  const showsContent = twoPanes || !showsTree;
  return (
    <PanelFrame
      subject={
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <div className={cn('flex min-w-0', twoPanes ? treeColumnClass : 'flex-1')}>{subject(back)}</div>
          {twoPanes ? <div className="flex min-w-0 flex-1">{title}</div> : null}
          {twoPanes ? actionButtons : null}
        </div>
      }
    >
      <div ref={boxRef} className={cn('flex min-h-0 flex-1', !twoPanes && 'flex-col')}>
        {twoPanes ? null : (
          <div className="flex shrink-0 items-center gap-1 px-1.5 pb-1.5">
            {showsTree ? summary : <div className="flex min-w-0 flex-1 ps-2">{title}</div>}
            {inChanges ? (
              <Button variant="ghost" size="sm" className="shrink-0" onClick={() => actions.showView('files')}>
                Show files
              </Button>
            ) : null}
            {actionButtons}
          </div>
        )}
        {showsTree ? (
          <div className={cn('flex min-h-0 flex-col', twoPanes ? treeColumnClass : 'flex-1')}>
            {twoPanes ? <div className="flex shrink-0 px-1.5 pb-1.5">{summary}</div> : null}
            {tree}
          </div>
        ) : null}
        {showsContent ? <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{content}</div> : null}
      </div>
    </PanelFrame>
  );
}
