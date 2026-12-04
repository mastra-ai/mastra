import type { PullRequestStatus } from '@mastra/client-js';
import { createContext } from 'react';
import type { ReactNode } from 'react';

import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import type { RepositoryProvider } from '@/ds/components/RepositoryList/repository-list';

/** The pull request the branch opened: drawn on the line where the branch meets its base. */
export interface WorkspaceChangeRequest {
  badge: ReactNode;
  status: PullRequestStatus | undefined;
}

export interface WorkspaceSectionSlots {
  repository?: { slug: string; provider: RepositoryProvider };
  changeRequest?: WorkspaceChangeRequest;
}

export type WorkspaceSlot = (slots?: WorkspaceSectionSlots) => ReactNode;

export interface WorkspacePanelPage {
  subject: (lead: ReactNode | undefined) => ReactNode;
  overview: (workspace: WorkspaceSlot | undefined) => ReactNode;
}

export interface WorkspacePanelApi {
  open: boolean;
  setOpen: (open: boolean) => void;
  hasContent: boolean;
  workspacePath?: string;
  threadId?: string;
  canDock: boolean;
  docked: boolean;
  hasDocked: boolean;
  /** Whether the overview may read changes without waking an idle sandbox nobody asked for. */
  readsChanges: boolean;
  page?: WorkspacePanelPage;
  /** Draws the thread's workspace (files, changes). Without one the panel shows only the page overview. */
  renderViewer?: WorkspaceViewerRenderer;
}

export type WorkspaceViewerRenderer = (props: {
  panel: WorkspacePanelApi;
  visible: boolean;
  onSizeChange: (size: WorkspacePanelSize) => void;
}) => ReactNode;

export const WorkspacePanelContext = createContext<WorkspacePanelApi | undefined>(undefined);

export function workspacePanelKey({ workspacePath, threadId }: Pick<WorkspacePanelApi, 'workspacePath' | 'threadId'>) {
  return `${workspacePath}|${threadId}`;
}
