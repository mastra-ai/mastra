import React from 'react';
import type { ReactNode } from 'react';
import type { ToolCardProps } from '../tool-card';
import { BackgroundTaskMetadataDialogTrigger } from './background-task-metadata-dialog';
import type { MessageMetadata } from '@/domains/chat';
import { NetworkChoiceMetadataDialogTrigger } from '@/domains/chat/components/network-choice-metadata-dialog';
import { SectionLabel } from '@/domains/chat/components/section-label';
import { awaitsToolApproval } from '@/domains/chat/tools/badges/awaits-tool-approval';
import type { ToolApprovalRequest } from '@/domains/chat/tools/badges/tool-approval-badge';
import { ToolApprovalBadge } from '@/domains/chat/tools/badges/tool-approval-badge';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { ToolCallMono } from '@/ds/components/ai/tool-call';
import { Button } from '@/ds/components/Button';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';

type TextMessage = {
  type: 'text';
  content: string;
};

type ToolMessage = {
  type: 'tool';
  toolName: string;
  toolOutput?: any;
  args?: any;
  toolCallId: string;
  result?: any;
};

export type AgentMessage = TextMessage | ToolMessage;

const DelegationIcon = agentGlyph('delegating');

/** Only the last message grows, and only while the call runs: a chat waiting for its user counts as running too. */
function messageBeingWritten(
  messages: AgentMessage[],
  { status, waitsForUser }: { status: ActivityStatus; waitsForUser: boolean },
): AgentMessage | undefined {
  return status === 'running' && !waitsForUser ? messages.at(-1) : undefined;
}

export interface AgentBadgeProps extends Omit<ToolApprovalRequest, 'toolCalled'> {
  agentId: string;
  messages: AgentMessage[];
  metadata?: MessageMetadata;
  suspendPayload?: any;
  toolCalled?: boolean;
  isComplete?: boolean;
  keepOpenForStreamingChildMessages?: boolean;
  status?: ActivityStatus;
  errorText?: string;
  onLoadPrevious?: () => void;
  isLoadingPrevious?: boolean;
  /**
   * Draws each tool call the sub-agent made. Required so this badge never imports the live
   * `ToolCard` itself: a recorded card can draw it without pulling in the live chat.
   */
  renderToolCard: (props: ToolCardProps) => ReactNode;
}

export const AgentBadge = ({
  agentId,
  messages = [],
  metadata,
  toolCallId,
  toolApprovalMetadata,
  toolName,
  isNetwork,
  suspendPayload,
  toolCalled: toolCalledProp,
  isComplete = false,
  keepOpenForStreamingChildMessages = false,
  status = 'idle',
  errorText,
  onLoadPrevious,
  isLoadingPrevious = false,
  renderToolCard,
}: AgentBadgeProps) => {
  const routingDecision = metadata?.mode === 'network' ? metadata.routingDecision : undefined;
  const selectionReason =
    metadata?.mode === 'network' ? (routingDecision?.selectionReason ?? metadata.selectionReason) : undefined;
  const agentNetworkInput = metadata?.mode === 'network' ? (routingDecision ?? metadata.agentInput) : undefined;

  const parentSuspendedTools =
    metadata?.mode === 'stream' || metadata?.mode === 'network' || metadata?.mode === 'generate'
      ? metadata?.suspendedTools
      : undefined;

  const bgEntry =
    (metadata?.mode === 'stream' || metadata?.mode === 'generate') && metadata?.backgroundTasks
      ? metadata.backgroundTasks[toolCallId]
      : undefined;

  const allChildToolsComplete =
    messages.length > 0 &&
    messages.every(message => {
      if (message.type === 'text') {
        return true;
      }
      return message.toolOutput !== undefined;
    });

  let toolCalled = isComplete && allChildToolsComplete;

  if (isNetwork) {
    toolCalled = toolCalledProp ?? allChildToolsComplete;
  }

  const isError = status === 'error';
  const shouldCollapseContent = isComplete && !isError && !toolApprovalMetadata && !keepOpenForStreamingChildMessages;
  const shownError = isError ? errorText : undefined;
  const waitsForUser = Boolean(suspendPayload) || awaitsToolApproval({ toolApprovalMetadata, toolCalled });
  const hasBody = Boolean(onLoadPrevious) || messages.length > 0 || Boolean(shownError) || waitsForUser;
  const writing = messageBeingWritten(messages, { status, waitsForUser });

  let suspendPayloadSlot =
    typeof suspendPayload === 'string' ? (
      <ToolCallMono copyText={suspendPayload}>{suspendPayload}</ToolCallMono>
    ) : (
      <CodeEditor data={suspendPayload} data-testid="tool-suspend-payload" />
    );

  return (
    <ToolApprovalBadge
      approval={{
        toolCalled,
        toolCallId,
        toolApprovalMetadata,
        toolName,
        isNetwork,
        isGenerateMode: metadata?.mode === 'generate',
      }}
      data-testid="agent-badge"
      icon={<DelegationIcon className="text-span-agent" />}
      title={agentId}
      status={status}
      initialCollapsed={shouldCollapseContent}
      extraInfo={
        metadata?.mode === 'network' ? (
          <NetworkChoiceMetadataDialogTrigger
            selectionReason={selectionReason ?? ''}
            input={agentNetworkInput as string | Record<string, unknown> | undefined}
          />
        ) : bgEntry?.taskId && bgEntry?.startedAt ? (
          <BackgroundTaskMetadataDialogTrigger backgroundTask={bgEntry} />
        ) : null
      }
    >
      {hasBody && (
        <>
          {onLoadPrevious && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onLoadPrevious}
              data-testid="agent-badge-load-previous"
              loading={isLoadingPrevious}
            >
              Load earlier messages
            </Button>
          )}

          {messages.map((message, index) => {
            if (message.type === 'text') {
              return (
                <MarkdownRenderer key={index} size="caption" streaming={message === writing}>
                  {message.content}
                </MarkdownRenderer>
              );
            }

            let result;

            try {
              result = typeof message.toolOutput === 'string' ? JSON.parse(message.toolOutput) : message.toolOutput;
            } catch {
              result = message.toolOutput;
            }

            return (
              <React.Fragment key={index}>
                {renderToolCard({
                  toolName: message.toolName,
                  input: message.args,
                  output: result,
                  state: 'output-available',
                  toolCallId: message.toolCallId,
                  metadata: {
                    mode: 'stream',
                    requireApprovalMetadata: isNetwork ? metadata?.requireApprovalMetadata : undefined,
                    suspendedTools: parentSuspendedTools,
                  },
                })}
              </React.Fragment>
            );
          })}

          {shownError && (
            <ToolCallMono copyText={shownError} data-testid="agent-error" tone="destructive">
              {shownError}
            </ToolCallMono>
          )}

          {suspendPayloadSlot !== undefined && suspendPayload && (
            <div>
              <SectionLabel>Agent suspend payload</SectionLabel>
              {suspendPayloadSlot}
            </div>
          )}
        </>
      )}
    </ToolApprovalBadge>
  );
};
