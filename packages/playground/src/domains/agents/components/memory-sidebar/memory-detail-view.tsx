import { MemoryDetailPanel } from '@mastra/playground-ui/domains/memory/components/memory-detail-panel';
import { MemoryStudioPanel } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel';
import { MemoryDetailBody } from './memory-detail-body';
import { useMemoryTimeline } from '@/domains/agents/context';

export interface MemoryDetailViewProps {
  agentId: string;
  threadId: string;
}

/** The observational memory analysis, filling the Memory sidebar while the timeline panel is open. */
export function MemoryDetailView({ agentId, threadId }: MemoryDetailViewProps) {
  const { closePanel } = useMemoryTimeline();

  return (
    <MemoryDetailPanel>
      <MemoryStudioPanel onClose={closePanel}>
        <MemoryDetailBody agentId={agentId} threadId={threadId} />
      </MemoryStudioPanel>
    </MemoryDetailPanel>
  );
}
