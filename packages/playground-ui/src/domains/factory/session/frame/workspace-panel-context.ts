import { createContext } from 'react';
import type { ReactNode } from 'react';

import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';

export interface WorkspaceSectionSlots {
  /** The slug of the repository the session works in. */
  repository?: string;
}

export type WorkspaceSlot = (slots?: WorkspaceSectionSlots) => ReactNode;

export interface WorkspacePanelPage {
  subject: (lead: ReactNode | undefined) => ReactNode;
  /** The body of the panel's first card. */
  overview: () => ReactNode;
  /** Who works in the thread, e.g. "Code agent". */
  agentName?: string;
  /** The cards under it. `workspace` draws the thread's branch and changes, where the host shows workspaces. */
  panels?: (workspace: WorkspaceSlot | undefined) => ReactNode;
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
  /** The docked card's size; undefined until its content first sets one. */
  cardSize?: WorkspacePanelSize;
  setCardSize: (size: WorkspacePanelSize) => void;
  /** Whether the overview may read changes without waking an idle sandbox nobody asked for. */
  readsChanges: boolean;
  page?: WorkspacePanelPage;
  /** Draws the thread's workspace (files, changes). Without one the panel shows only the page overview. */
  renderViewer?: WorkspaceViewerRenderer;
}

export type WorkspaceViewerRenderer = (props: {
  panel: WorkspacePanelApi;
  visible: boolean;
  /** Keeps its identity between renders. */
  onSizeChange: (size: WorkspacePanelSize) => void;
}) => ReactNode;

export const WorkspacePanelContext = createContext<WorkspacePanelApi | undefined>(undefined);

export function workspacePanelKey({ workspacePath, threadId }: Pick<WorkspacePanelApi, 'workspacePath' | 'threadId'>) {
  return `${workspacePath}|${threadId}`;
}
