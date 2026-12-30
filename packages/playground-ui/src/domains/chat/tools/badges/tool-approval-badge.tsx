import { useState } from 'react';
import { BadgeWrapper } from '../../components/badge-wrapper';
import type { BadgeWrapperProps } from '../../components/badge-wrapper';
import { useOptionalToolCall } from '../../context/tool-call-context';
import { awaitsToolApproval } from './awaits-tool-approval';
import { ToolApprovalActions, ToolApprovalCard, ToolApprovalStatus } from '@/ds/components/ai/tool-approval';

export interface ToolApprovalRequest {
  toolCallId: string;
  toolName: string;
  toolCalled: boolean;
  toolApprovalMetadata:
    | {
        toolCallId: string;
        toolName: string;
        args: Record<string, any>;
        runId?: string;
      }
    | undefined;
  isNetwork: boolean;
  isGenerateMode?: boolean;
}

function useToolApproval(request: ToolApprovalRequest) {
  const { toolCallId, toolApprovalMetadata, toolName, isNetwork, isGenerateMode } = request;
  const toolCall = useOptionalToolCall();
  const [savingAlwaysAllow, setSavingAlwaysAllow] = useState(false);
  if (!toolCall) return undefined;

  const {
    approveToolcall,
    declineToolcall,
    approveToolcallGenerate,
    declineToolcallGenerate,
    isRunning,
    toolCallApprovals,
    approveNetworkToolcall,
    declineNetworkToolcall,
    networkToolCallApprovals,
    approvalOptions,
  } = toolCall;
  const alwaysAllow = approvalOptions?.alwaysAllow;

  const handleApprove = () => {
    if (isNetwork) {
      approveNetworkToolcall(toolName, toolApprovalMetadata?.runId);
    } else if (isGenerateMode) {
      approveToolcallGenerate(toolCallId);
    } else {
      void approveToolcall(toolCallId);
    }
  };

  const handleDecline = () => {
    if (isNetwork) {
      declineNetworkToolcall(toolName, toolApprovalMetadata?.runId);
    } else if (isGenerateMode) {
      declineToolcallGenerate(toolCallId);
    } else {
      declineToolcall(toolCallId);
    }
  };

  // The tool waiting for permission: a Code Mode program's nested call, or the call itself.
  const permissionTool = toolApprovalMetadata?.toolName ?? toolName;
  // Always allow approves through the streamed path; network and generate prompts keep two choices.
  const offersAlwaysAllow = !isNetwork && !isGenerateMode && !!alwaysAllow?.canAlwaysAllow(permissionTool);
  const handleAlwaysAllow = async () => {
    if (!alwaysAllow) return;
    setSavingAlwaysAllow(true);
    try {
      await alwaysAllow.alwaysAllow(permissionTool);
      await approveToolcall(toolCallId);
    } catch {
      // The host reports a failed save, and a failed approval rolls its status back: the call stays pending.
    } finally {
      setSavingAlwaysAllow(false);
    }
  };

  const status = isNetwork
    ? networkToolCallApprovals?.[toolApprovalMetadata?.runId ? `${toolApprovalMetadata.runId}-${toolName}` : toolName]
        ?.status
    : toolCallApprovals?.[toolCallId]?.status;

  if (!awaitsToolApproval(request) && !status) return undefined;

  return {
    status,
    options: approvalOptions,
    permissionTool,
    actions: {
      onApprove: handleApprove,
      onDecline: handleDecline,
      onAlwaysAllow: offersAlwaysAllow ? () => void handleAlwaysAllow() : undefined,
      disabled: isRunning || savingAlwaysAllow,
      toolName,
      labels: approvalOptions?.labels,
    },
  };
}

type ToolApprovalBadgeProps = BadgeWrapperProps & { approval: ToolApprovalRequest };

export function ToolApprovalBadge({
  approval: request,
  children,
  collapsible,
  badges,
  ...props
}: ToolApprovalBadgeProps) {
  const approval = useToolApproval(request);
  const pendingActions = approval && !approval.status ? approval.actions : undefined;

  if (pendingActions && approval?.options?.variant === 'card') {
    return (
      <ToolApprovalCard
        {...pendingActions}
        toolName={approval.permissionTool}
        args={request.toolApprovalMetadata?.args}
        title={props.title}
        icon={props.icon}
        meta={approval.options.describe?.(approval.permissionTool) ?? props.description}
        extraInfo={props.extraInfo}
      >
        {children}
      </ToolApprovalCard>
    );
  }

  return (
    <BadgeWrapper
      {...props}
      collapsible={pendingActions ? false : collapsible}
      badges={approval ? <ToolApprovalStatus status={approval.status} labels={approval.actions.labels} /> : badges}
    >
      {pendingActions ? (
        <>
          {children}
          <ToolApprovalActions {...pendingActions} />
        </>
      ) : (
        children
      )}
    </BadgeWrapper>
  );
}
