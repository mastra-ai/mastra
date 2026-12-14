import { toolCallStatus } from '../../services/transcript';
import type { ToolCall } from '../../services/transcript';

import { ToolBody, toolHasBody, toolKnowledgeCard } from './ToolBody';
import { Activity, ActivityContent, ActivityHeadline, ActivityTrigger } from '@/ds/components/ai/activity';
import { presentTool, ToolCallExitStatus } from '@/ds/components/ai/tool-call';

export function ToolCard({
  tool,
  suspendPayload,
  open,
  onOpenChange,
}: {
  tool: ToolCall;
  /** The call's suspend payload, while it is suspended. */
  suspendPayload?: unknown;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const presented = presentTool(tool.toolName, tool.args);
  const { icon: ToolIcon, description, command } = presented;
  // A finished Knowledge call says what it did ("Read Refunds", "Pinned Escalation Process") like Studio's card.
  const knowledge = toolKnowledgeCard(tool);
  const label = knowledge?.title ?? presented.label;
  const detail = knowledge ? knowledge.detail : presented.detail;
  const foldable = toolHasBody(tool, command);

  return (
    <Activity
      appearance="inline"
      foldable={foldable}
      status={toolCallStatus(tool.status)}
      aria-label={`Tool: ${tool.toolName}`}
      aria-busy={tool.status === 'running'}
      open={open && foldable}
      onOpenChange={onOpenChange}
    >
      <div className="flex w-full min-w-0 items-center">
        <ActivityTrigger className="min-w-0 flex-1">
          <ActivityHeadline icon={<ToolIcon aria-hidden />} label={label} detail={detail} description={description} />
        </ActivityTrigger>
        {tool.exit && <ToolCallExitStatus exit={tool.exit} />}
      </div>
      <ActivityContent>
        <ToolBody tool={tool} command={command} suspendPayload={suspendPayload} />
      </ActivityContent>
    </Activity>
  );
}
