import { PanelFrame } from '../panel-frame';
import { overviewClass } from '../thread/workspace-viewer/layout';
import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import { useWorkspacePanel } from './use-workspace-panel';

/** The session panel's body: the host's workspace viewer when the thread has a workspace, else the page overview. */
export function WorkspaceFilesContent({
  visible,
  onSizeChange,
}: {
  visible: boolean;
  onSizeChange: (size: WorkspacePanelSize) => void;
}) {
  const panel = useWorkspacePanel();
  const { workspacePath, threadId, page, renderViewer } = panel;

  if (workspacePath && threadId && renderViewer) {
    return (
      <div className="flex min-h-0 w-full min-w-0 grow flex-col overflow-hidden" data-testid="workspace-viewer-panel">
        {renderViewer({ panel, visible, onSizeChange })}
      </div>
    );
  }
  if (!page) return null;
  return (
    <PanelFrame subject={page.subject(undefined)} panels={page.panels?.(undefined)}>
      <div className={overviewClass}>{page.overview()}</div>
    </PanelFrame>
  );
}
