import type { ReactNode } from 'react';
import { useWorkspaceContext } from './use-workspace-context';

export interface WorkspaceAsideHeaderProps {
  children: ReactNode;
  /** Icon buttons (search, new folder…) rendered after the children. The search hides them while it is open. */
  actions?: ReactNode;
}

export function WorkspaceAsideHeader({ children, actions }: WorkspaceAsideHeaderProps) {
  const { isSearching } = useWorkspaceContext();
  return (
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
      <div className="min-w-0 flex-1">{children}</div>
      {actions && !isSearching ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}
