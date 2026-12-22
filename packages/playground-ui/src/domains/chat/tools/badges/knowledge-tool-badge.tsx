import type { KnowledgeCard } from './knowledge-card';
import type { MessageMetadata } from '@/domains/chat';
import type { ToolApprovalRequest } from '@/domains/chat/tools/badges/tool-approval-badge';
import { ToolApprovalBadge } from '@/domains/chat/tools/badges/tool-approval-badge';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { presentTool } from '@/ds/components/ai/tool-call';

export interface KnowledgeToolBadgeProps extends Omit<ToolApprovalRequest, 'toolCalled'> {
  card: KnowledgeCard;
  args: unknown;
  metadata?: MessageMetadata;
  status?: ActivityStatus;
}

export const KnowledgeToolBadge = ({
  card,
  args,
  toolName,
  metadata,
  toolCallId,
  toolApprovalMetadata,
  isNetwork,
  status = 'idle',
}: KnowledgeToolBadgeProps) => {
  const { icon: KnowledgeIcon } = presentTool(toolName, args);
  return (
    <ToolApprovalBadge
      approval={{
        toolCalled: true,
        toolCallId,
        toolApprovalMetadata,
        toolName,
        isNetwork,
        isGenerateMode: metadata?.mode === 'generate',
      }}
      data-testid="knowledge-tool-badge"
      icon={<KnowledgeIcon aria-hidden />}
      title={card.title}
      detail={card.detail}
      status={status}
    >
      {card.body}
    </ToolApprovalBadge>
  );
};
