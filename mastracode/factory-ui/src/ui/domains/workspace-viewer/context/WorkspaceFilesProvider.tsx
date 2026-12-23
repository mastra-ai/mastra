import {
  useRouteSessionId,
  useSessionHost,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import {
  WorkspaceFilesProvider as SharedWorkspaceFilesProvider,
  workspacePanelKey,
} from '@mastra/playground-ui/domains/factory';
import type { WorkspacePanelPage, WorkspaceViewerRenderer } from '@mastra/playground-ui/domains/factory';
import type { ReactNode } from 'react';

import { WorkspaceViewerPanel } from '../components/WorkspaceViewerPanel';

function FactoryWorkspaceViewer({ panel, visible, onSizeChange }: Parameters<WorkspaceViewerRenderer>[0]) {
  const { factoryProjectId } = useSessionHost();
  const sessionId = useRouteSessionId();
  if (!panel.workspacePath) return null;
  return (
    <WorkspaceViewerPanel
      key={workspacePanelKey(panel)}
      workspacePath={panel.workspacePath}
      onSizeChange={onSizeChange}
      visible={visible}
      readsChanges={panel.readsChanges}
      factoryProjectId={factoryProjectId}
      sessionId={sessionId}
      page={panel.page}
    />
  );
}

/** Draws Factory's workspace viewer in the session panel. */
export const renderFactoryWorkspaceViewer: WorkspaceViewerRenderer = props => <FactoryWorkspaceViewer {...props} />;

/** The shared session panel with Factory's workspace viewer for threads that have a workspace. */
export function WorkspaceFilesProvider({ page, children }: { page?: WorkspacePanelPage; children: ReactNode }) {
  return (
    <SharedWorkspaceFilesProvider page={page} renderViewer={renderFactoryWorkspaceViewer}>
      {children}
    </SharedWorkspaceFilesProvider>
  );
}
