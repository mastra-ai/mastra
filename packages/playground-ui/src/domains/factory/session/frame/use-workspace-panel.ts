import { useContext } from 'react';

import { WorkspacePanelContext } from './workspace-panel-context';
import type { WorkspacePanelApi } from './workspace-panel-context';

export function useWorkspacePanel(): WorkspacePanelApi {
  const context = useContext(WorkspacePanelContext);
  if (!context) throw new Error('useWorkspacePanel must be used within a WorkspacePanelContext');
  return context;
}
