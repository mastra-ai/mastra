import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';
import { useContext } from 'react';
import type { Ref } from 'react';

import { WorkspacePanelContext } from '../frame/workspace-panel-context';
import type { WorkspaceViewerState } from './use-workspace-viewer-state';
import { ViewerMenu } from './viewer-menu';
import { Button } from '@/ds/components/Button';
import { IconExpand45 } from '@/ds/icons/central/IconExpand45';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { IconMinimize45 } from '@/ds/icons/central/IconMinimize45';

/** Finding a file, what else the view can do, and its size where the panel has room to grow. */
export function ExplorerActions({
  state,
  data,
  searchButtonRef,
}: {
  state: WorkspaceViewerState;
  data: WorkspaceViewerData;
  searchButtonRef: Ref<HTMLButtonElement>;
}) {
  const { view, query, showHidden, expanded, actions } = state;
  const docked = useContext(WorkspacePanelContext)?.docked ?? false;
  const { file } = data;
  return (
    <>
      <Button
        ref={searchButtonRef}
        size="icon-sm"
        variant="ghost"
        tooltip="Go to file"
        aria-expanded={query !== undefined}
        onPointerEnter={data.prefetchIndex}
        onFocus={data.prefetchIndex}
        onClick={() => actions.setQuery(query === undefined ? '' : undefined)}
      >
        <IconMagnifyingGlass />
      </Button>
      <ViewerMenu
        view={view}
        showHidden={showHidden}
        onShowHiddenChange={actions.setShowHidden}
        fileContent={file.status === 'ready' ? file.value.content : undefined}
        refreshing={data.refreshing}
        onRefresh={data.refresh}
      />
      {docked ? (
        <Button
          size="icon-sm"
          variant="ghost"
          tooltip={expanded ? 'Collapse' : 'Expand'}
          aria-pressed={expanded}
          onClick={() => actions.setExpanded(!expanded)}
        >
          {expanded ? <IconMinimize45 /> : <IconExpand45 />}
        </Button>
      ) : null}
    </>
  );
}
