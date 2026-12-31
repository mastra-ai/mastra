import { useCallback, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChatTranscriptContext } from '../thread/chat/context/ChatTranscriptContext';
import { useSessionHost } from '../thread/chat/context/SessionHostContext';

import { useWiderThan } from '../thread/workspace-viewer/hooks/useWiderThan';
import {
  DOCK_MIN_REM,
  panelStateAttributes,
  threadGeometryClass,
  threadGeometryStyle,
} from '../thread/workspace-viewer/layout';
import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import { useScrollbarGutters } from './use-scrollbar-gutters';
import { WorkspacePanelContext, workspacePanelKey } from './workspace-panel-context';
import type { WorkspacePanelPage, WorkspaceViewerRenderer } from './workspace-panel-context';
import { useMaybeSidebarState } from '@/ds/components/Sidebar';
import { cn } from '@/lib/utils';

/** Owns the box the card measures itself against, and shares its state with the session header. */
export function WorkspaceFilesProvider({
  page,
  renderViewer,
  children,
}: {
  page?: WorkspacePanelPage;
  renderViewer?: WorkspaceViewerRenderer;
  children: ReactNode;
}) {
  const host = useSessionHost();
  // Only a host that draws workspaces has one to show.
  const workspacePath = renderViewer ? host.workspacePath : undefined;
  const { threadId } = host;
  const chatRef = useRef<HTMLDivElement>(null);
  const scrollbarGutters = useScrollbarGutters();
  const { wider: canDock, revision: layoutRevision } = useWiderThan(
    chatRef,
    DOCK_MIN_REM,
    scrollbarGutters,
    useMaybeSidebarState(),
  );
  const [toggled, setToggled] = useState<{ layoutRevision: number; open: boolean }>();

  const busy = useContext(ChatTranscriptContext)?.busy ?? false;
  const [awakeWorkspace, setAwakeWorkspace] = useState<string>();
  if (busy && workspacePath && awakeWorkspace !== workspacePath) setAwakeWorkspace(workspacePath);

  // Wide layouts reserve the panel from the first paint. Narrow layouts start
  // with a closed popover; an explicit toggle lasts until the layout changes.
  const panelToggle = toggled?.layoutRevision === layoutRevision ? toggled : undefined;
  const open = panelToggle?.open ?? canDock;
  // Reading changes runs git in the sandbox, which resumes a paused VM. A dock
  // that opened by default waits until the viewer opens it or a run here has
  // the sandbox awake.
  const readsChanges = panelToggle?.open === true || (Boolean(workspacePath) && awakeWorkspace === workspacePath);
  const setOpen = (next: boolean) => setToggled({ layoutRevision, open: next });

  // Kept here because the chat gives way to a larger card. Leaving a workspace forgets it, as its card starts over.
  const panelKey = workspacePanelKey({ workspacePath, threadId });
  const [sized, setSized] = useState<{ panelKey: string; size: WorkspacePanelSize }>();
  if (sized && sized.panelKey !== panelKey) setSized(undefined);
  const cardSize = sized?.panelKey === panelKey ? sized.size : undefined;
  const setCardSize = useCallback((size: WorkspacePanelSize) => setSized({ panelKey, size }), [panelKey]);

  const hasContent = Boolean(workspacePath && threadId) || page !== undefined;
  const docked = open && canDock && hasContent;
  const hasDocked = canDock || layoutRevision > 0;
  const moved = layoutRevision > 0 || toggled !== undefined || sized !== undefined;

  return (
    <WorkspacePanelContext.Provider
      value={{
        open,
        setOpen,
        hasContent,
        workspacePath,
        threadId,
        canDock,
        docked,
        hasDocked,
        cardSize,
        setCardSize,
        readsChanges,
        page,
        renderViewer,
      }}
    >
      <div
        ref={chatRef}
        {...panelStateAttributes({ docked, moved, size: cardSize })}
        style={threadGeometryStyle(scrollbarGutters)}
        className={cn('flex h-full min-h-0 min-w-0 flex-col', threadGeometryClass)}
      >
        {children}
      </div>
    </WorkspacePanelContext.Provider>
  );
}
