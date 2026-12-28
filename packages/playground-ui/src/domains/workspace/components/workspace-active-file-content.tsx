import type { ReactNode } from 'react';
import { useWorkspaceContext } from './use-workspace-context';
import { EmptyState } from '@/ds/components/EmptyState';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface WorkspaceActiveFileContentProps {
  /** The open file: its skeleton, error or preview, as the host has it. Shown only while a file is open. */
  children: ReactNode;
}

/** Scrolls the open file, or asks for one while none is open. */
export function WorkspaceActiveFileContent({ children }: WorkspaceActiveFileContentProps) {
  const { activeFilePath } = useWorkspaceContext();
  if (!activeFilePath) return <EmptyState variant="fill" titleSlot="Select a file" />;
  return <ScrollArea className="min-h-0 flex-1">{children}</ScrollArea>;
}
