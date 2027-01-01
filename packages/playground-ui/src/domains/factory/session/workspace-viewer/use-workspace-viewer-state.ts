import type { WorkspaceChangesScope } from '@mastra/client-js';
import type { WorkspaceViewerNeeds } from '@mastra/react/hooks/factory';
import { useMemo, useState } from 'react';

import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import { isHiddenPath, isOpenAndShown } from './files/browser-rows';
import { foldersAbove } from './files/folders-above';

/** The page's own cards, the workspace's files, or the diffs of what changed in it. */
export type WorkspaceView = 'overview' | 'files' | 'changes';

interface ViewerState {
  view: WorkspaceView;
  /** The reader came back to the overview, so focus returns to the button that left it. */
  returned: boolean;
  scope: WorkspaceChangesScope;
  /** The file last shown; it stays picked in the tree while the tree covers it. */
  filePath: string | undefined;
  /** Where the panel fits only one of them, the file covers the tree. */
  fileInFront: boolean;
  /** Folders by path, true when open. One the reader never touched is absent. */
  openFolders: Readonly<Record<string, boolean>>;
  showHidden: boolean;
  /** What "Go to file" looks for; undefined while it is closed. */
  query: string | undefined;
  /** The viewer shows whichever file the agent edits. */
  following: boolean;
  /** Asking for changes or opening the files wakes the sandbox, so the overview may then read changes freely. */
  wokeSandbox: boolean;
  /** The workspace covers the chat, where the panel is docked beside it. */
  expanded: boolean;
}

export interface WorkspaceViewerActions {
  /** Leaves the overview for the workspace, following the agent again. */
  openWorkspace: (view: Exclude<WorkspaceView, 'overview'>) => void;
  showOverview: () => void;
  showView: (view: Exclude<WorkspaceView, 'overview'>) => void;
  /** Lets the overview read changes, waking the sandbox. */
  readChanges: () => void;
  setScope: (scope: WorkspaceChangesScope) => void;
  /** Shows a file the reader picked, which stops following the agent. */
  openFile: (path: string) => void;
  /** Shows the file the agent edits. */
  followTo: (path: string) => void;
  showTree: () => void;
  setFolderOpen: (path: string, open: boolean) => void;
  setShowHidden: (showHidden: boolean) => void;
  setQuery: (query: string | undefined) => void;
  setFollowing: (following: boolean) => void;
  setExpanded: (expanded: boolean) => void;
}

/** What a workspace's viewer shows. A host passes `needs` to `useWorkspaceViewer` from `@mastra/react`, and the rest to `WorkspaceViewer`. */
export interface WorkspaceViewerState extends ViewerState {
  needs: WorkspaceViewerNeeds;
  actions: WorkspaceViewerActions;
}

const INITIAL: ViewerState = {
  view: 'overview',
  returned: false,
  scope: 'branch',
  filePath: undefined,
  fileInFront: false,
  openFolders: {},
  showHidden: false,
  query: undefined,
  following: true,
  wokeSandbox: false,
  expanded: false,
};

/** Brings a file up in the tree: its folders open, dotfiles shown when it sits among them. */
function revealed(state: ViewerState, path: string): ViewerState {
  const above = Object.fromEntries(foldersAbove(path).map(folder => [folder, true]));
  return {
    ...state,
    view: 'files',
    filePath: path,
    fileInFront: true,
    openFolders: { ...state.openFolders, ...above },
    showHidden: state.showHidden || isHiddenPath(path),
  };
}

export function useWorkspaceViewerState({
  visible,
  readsChanges,
  onSizeChange,
}: {
  /** The panel is open; nothing is read while it isn't. */
  visible: boolean;
  /** False keeps the overview from reading changes, which would wake an idle sandbox. */
  readsChanges: boolean;
  /** The panel's own size: compact for the overview, full or expanded for the workspace. */
  onSizeChange: (size: WorkspacePanelSize) => void;
}): WorkspaceViewerState {
  const [state, setState] = useState(INITIAL);

  const actions = useMemo<WorkspaceViewerActions>(() => {
    const patch = (next: Partial<ViewerState>) => setState(previous => ({ ...previous, ...next }));
    return {
      openWorkspace: view => {
        patch({ view, scope: 'branch', fileInFront: false, following: true, wokeSandbox: true });
        onSizeChange('full');
      },
      showOverview: () => {
        patch({ view: 'overview', returned: true, query: undefined, expanded: false });
        onSizeChange('compact');
      },
      showView: view =>
        setState(previous => ({
          ...previous,
          view,
          query: undefined,
          following: previous.following && view === 'files',
        })),
      readChanges: () => patch({ wokeSandbox: true }),
      setScope: scope => patch({ scope }),
      openFile: path => setState(previous => ({ ...revealed(previous, path), following: false, query: undefined })),
      followTo: path => setState(previous => revealed(previous, path)),
      showTree: () => patch({ fileInFront: false, following: false }),
      setFolderOpen: (path, open) =>
        setState(previous => ({ ...previous, openFolders: { ...previous.openFolders, [path]: open } })),
      setShowHidden: showHidden => patch({ showHidden }),
      setQuery: query =>
        setState(previous =>
          query === undefined || previous.query !== undefined
            ? { ...previous, query }
            : { ...previous, query, view: 'files', fileInFront: false },
        ),
      setFollowing: following => patch({ following }),
      setExpanded: expanded => {
        patch({ expanded });
        onSizeChange(expanded ? 'expanded' : 'full');
      },
    };
  }, [onSizeChange]);

  const { view, scope, filePath, openFolders, showHidden, query, wokeSandbox } = state;
  const folders = useMemo(
    () => Object.keys(openFolders).filter(path => isOpenAndShown(path, { open: openFolders, showHidden })),
    [openFolders, showHidden],
  );
  const inWorkspace = visible && view !== 'overview';
  const inFiles = visible && view === 'files';
  const needs: WorkspaceViewerNeeds = {
    changes: visible && view === 'overview' && (readsChanges || wokeSandbox),
    patches: inWorkspace ? (view === 'changes' ? scope : 'branch') : undefined,
    tree: inFiles,
    folders,
    index: inFiles && Boolean(query?.trim()),
    file: inFiles ? filePath : undefined,
  };
  return { ...state, needs, actions };
}
