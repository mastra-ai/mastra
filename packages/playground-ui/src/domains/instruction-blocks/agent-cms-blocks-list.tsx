import type { ReactNode } from 'react';
import { useAgentCMSBlocksContext } from './agent-cms-blocks-context';
import { ContentBlocks } from '@/ds/components/ContentBlocks';

export interface AgentCMSBlocksListProps {
  /** One part per block, in the order of `items`: `AgentCMSBlocks.Text`, or the host's component for a reference. */
  children: ReactNode;
}

/** The blocks, reordered by dragging. */
export function AgentCMSBlocksList({ children }: AgentCMSBlocksListProps) {
  const { items, onChange } = useAgentCMSBlocksContext();

  return (
    <ContentBlocks items={items} onChange={onChange} className="w-full">
      {children}
    </ContentBlocks>
  );
}
