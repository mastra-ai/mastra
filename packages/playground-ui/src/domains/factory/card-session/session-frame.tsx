import type { DraftCard } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import { NO_SESSION_CARD, SessionCardContext } from '../card-panel/session-card-context';
import { ChatPageLayout } from '../session/frame/chat-page-layout';
import { WorkspaceFilesProvider } from '../session/frame/workspace-files-provider';
import { WorkspaceFilesToggle } from '../session/frame/workspace-files-toggle';
import type { WorkspacePanelPage, WorkspaceViewerRenderer } from '../session/frame/workspace-panel-context';
import { WorkspacePanelDock } from '../session/frame/workspace-panel-dock';
import { useCardDraftFrame } from './use-card-draft-frame';
import type { CardDraftFrameValues } from './use-card-draft-frame';
import { useCardSessionFrame } from './use-card-session-frame';
import type { CardSessionFrameOptions } from './use-card-session-frame';

/** What a session page draws around its transcript. */
export interface SessionFrameSlots {
  panel: WorkspacePanelPage | undefined;
  title?: ReactNode;
  titleMenu?: ReactNode;
  headerCenter?: ReactNode;
}

/** The session page's header and side panel around `children`. */
export function SessionFrame({
  slots: { panel, title, titleMenu, headerCenter },
  renderViewer,
  children,
}: {
  slots: SessionFrameSlots;
  /** Draws the thread's workspace in the panel; without one the panel shows only its page. */
  renderViewer?: WorkspaceViewerRenderer;
  children: ReactNode;
}) {
  return (
    <WorkspaceFilesProvider page={panel} renderViewer={renderViewer}>
      <ChatPageLayout
        title={title}
        titleMenu={titleMenu}
        headerCenter={headerCenter}
        headerActions={<WorkspaceFilesToggle />}
        dockActions={actions => <WorkspacePanelDock>{actions}</WorkspacePanelDock>}
      >
        {children}
      </ChatPageLayout>
    </WorkspaceFilesProvider>
  );
}

/**
 * One frame for a card's draft and the thread it starts, so a Start keeps the header and panel
 * mounted. The host reads the data (`useSessionCard`, `useDraftCard`) and passes the results in;
 * the frame hands `sessionCard` to the thread below it through `SessionCardContext`. Needs a
 * `CardPanelHostContext` above it.
 */
export function CardSessionFrame({
  draft,
  draftRepository,
  renderViewer,
  children,
  ...options
}: CardSessionFrameOptions & {
  /** The card the route drafts a session for, from `useDraftCard`; absent off a card's draft. */
  draft?: DraftCard;
  /** The repository the draft's session would start in. */
  draftRepository?: CardDraftFrameValues['repository'];
  renderViewer?: WorkspaceViewerRenderer;
  children: ReactNode;
}) {
  const thread = useCardSessionFrame(options);
  const slots = useCardDraftFrame(draft, { repository: draftRepository, viewerId: options.viewerId }) ?? thread;
  return (
    <SessionCardContext.Provider value={options.sessionCard ?? NO_SESSION_CARD}>
      <SessionFrame slots={slots} renderViewer={renderViewer}>
        {children}
      </SessionFrame>
    </SessionCardContext.Provider>
  );
}
