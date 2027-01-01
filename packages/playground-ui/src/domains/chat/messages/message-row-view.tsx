import type { MastraDBMessage, MastraErrorPart } from '@mastra/core/agent/message-list';
import type { McpAppToolInfo } from '@mastra/react/hooks/mcps';
import { MessageFactory } from '@mastra/react/ui';
import type { MessageRenderers } from '@mastra/react/ui';
import { Fragment, memo, useMemo } from 'react';
import type { ReactNode } from 'react';
import { MessageAttachments } from '../attachments/message-attachments';
import { splitMessageAttachments } from '../attachments/split-message-attachments';
import { useAgentChatFeatures } from '@/domains/agents/chat/features';
import { ChatRunningContext, useChatRunning } from '@/domains/chat/context/chat-context';
import { useDatasetSaveContext } from '@/domains/chat/context/dataset-save-context-value';
import { AssistantMessageActions } from '@/domains/chat/messages/assistant-message-actions';
import { DatasetSaveAction } from '@/domains/chat/messages/dataset-save-action';
import { ChatInterface } from '@/domains/chat/messages/gen-ui/chat-interface';
import { SPEC_PART_TYPE } from '@/domains/chat/messages/gen-ui/gen-ui-interface';
import { AssistantTextPartRenderer } from '@/domains/chat/messages/renderers/assistant-text-part-renderer';
import { DataPartRenderer } from '@/domains/chat/messages/renderers/data-part-renderer';
import { messageTextKind } from '@/domains/chat/messages/renderers/message-text-kind';
import { ReasoningPartRenderer } from '@/domains/chat/messages/renderers/reasoning-part-renderer';
import { messageStatusRenderers } from '@/domains/chat/messages/renderers/status-renderers';
import { isToolPart, readToolPart } from '@/domains/chat/messages/renderers/tool-part';
import type { ToolPart, ToolPartFields } from '@/domains/chat/messages/renderers/tool-part';
import { UserFilePartRenderer } from '@/domains/chat/messages/renderers/user-file-part-renderer';
import { UserTextPartRenderer } from '@/domains/chat/messages/renderers/user-text-part-renderer';
import { SignalBadge } from '@/domains/chat/messages/signal-badge';
import {
  getSignalType,
  isRecord,
  getTaskSignalData,
  isSignalData,
  isUserSignalType,
  toReactiveSignalData,
} from '@/domains/chat/messages/signal-data';
import { parseSkillActivation } from '@/domains/chat/messages/skill-activation';
import { SkillMessage } from '@/domains/chat/messages/skill-message';
import { ToolRunLine } from '@/domains/chat/messages/tool-run-line';
import type { DataMessagePart, ToolCardProps } from '@/domains/chat/tools/tool-card';
import { badgeStatus, isSettledState } from '@/domains/chat/tools/tool-card-kind';
import type { ToolCardContext } from '@/domains/chat/tools/tool-card-kind';
import { collectToolGroups, drawsNothing, isContextSignalPart, toolGroupKey } from '@/domains/chat/tools/tool-groups';
import type { ToolGroupMember } from '@/domains/chat/tools/tool-groups';
import { useRevealedParts } from '@/ds/components/ai/message-reveal';
import { isTaskTool, ToolCallGroup } from '@/ds/components/ai/tool-call';
import type { ConsecutiveGroups } from '@/ds/components/ai/tool-call';
import { Arriving } from '@/ds/components/Arrival';
import { Message, MessageActions } from '@/ds/components/Message';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface MessageRowViewProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  message: MastraDBMessage;
  hasModelList?: boolean;
  isSpeaking?: boolean;
  onReadAloud?: (text: string) => void;
  onStopSpeaking?: () => void;
  readOnly?: boolean;
  footer?: ReactNode;
  /** The agent's MCP app tools (`useMcpAppTools`), so their calls are grouped and drawn as apps. */
  mcpAppTools?: Record<string, McpAppToolInfo>;
  /**
   * Draws each tool call. A chat draws the live `ToolCard` (see `MessageRow`); a record read back elsewhere (a
   * trace) draws what its host passes, such as `RecordedToolCard`, drawn from what the call recorded.
   */
  renderToolCard: (props: ToolCardProps) => ReactNode;
  /**
   * What a live call does to the page besides drawing (`ToolCallEffects`), mounted per call so a card folded
   * away still does it. A call read back has nothing to do to the page: leave it out.
   */
  renderToolEffects?: (call: ToolPartFields) => ReactNode;
}

type MessagePart = MastraDBMessage['content']['parts'][number];

const readField = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

const getMessageDisplayRole = (message: MastraDBMessage): MastraDBMessage['role'] | null => {
  if (message.role === 'assistant' || message.role === 'user' || message.role === 'system') return message.role;
  if (message.role === 'signal') return isUserSignalType(getSignalType(message)) ? 'user' : 'assistant';
  return null;
};

const toReactiveSignalMessage = (message: MastraDBMessage): MastraDBMessage | null => {
  const data = toReactiveSignalData(message);
  if (!isSignalData(data) || (data.type === 'state' && getTaskSignalData(data))) return null;
  const parts: MastraDBMessage['content']['parts'] = [{ type: 'data-signal', data }];
  return {
    ...message,
    role: 'assistant',
    content: { ...message.content, parts },
  };
};

const toDisplayMessage = (message: MastraDBMessage): MastraDBMessage | null => {
  const displayRole = getMessageDisplayRole(message);
  if (displayRole === null) return null;
  if (message.role === 'signal' && displayRole === 'assistant') return toReactiveSignalMessage(message);
  if (displayRole === message.role) return message;
  return { ...message, role: displayRole };
};

const NO_PARTS: MessagePart[] = [];

const NO_TOOL_GROUPS: ConsecutiveGroups<ToolGroupMember> = { byFirstKey: new Map(), memberKeys: new Set() };

const ACTIVITY_CALL_STATUS = { running: 'running', idle: 'done', error: 'error' } as const;

const isStreaming = (parts: MessagePart[]): boolean => parts.some(part => readField(part, 'state') === 'streaming');

const isProse = (parts: MessagePart[], metadata: Record<string, unknown> | undefined): boolean =>
  parts.every(part => {
    if (part.type !== 'text') return true;
    const text = readField(part, 'text');
    return typeof text !== 'string' || messageTextKind(text, metadata) === 'prose';
  });

const getMessageMetadata = (message: MastraDBMessage): Record<string, unknown> | undefined =>
  isRecord(message.content.metadata) ? message.content.metadata : undefined;

const getDataParts = (message: MastraDBMessage): DataMessagePart[] =>
  message.content.parts
    .filter(
      (part): part is Extract<MessagePart, { type: string }> =>
        typeof part.type === 'string' && part.type.startsWith('data-'),
    )
    .map(part => ({
      type: 'data',
      name: part.type.slice('data-'.length),
      data: readField(part, 'data'),
    }));

const getTextFromParts = (message: MastraDBMessage): string =>
  message.content.parts
    .filter(
      (part): part is Extract<MessagePart, { type: 'text'; text: string }> =>
        part.type === 'text' && typeof readField(part, 'text') === 'string',
    )
    .map(part => part.text)
    .join('\n');

// Task tools draw in the docked TaskPanel, so a reply of only task calls has nothing to show.
const onlyTaskTools = (parts: MessagePart[]): boolean =>
  parts.some(part => part.type === 'tool-invocation') &&
  parts.every(
    part => part.type === 'step-start' || (part.type === 'tool-invocation' && isTaskTool(part.toolInvocation.toolName)),
  );

const hasVisibleAssistantText = (message: MastraDBMessage, metadata: Record<string, unknown> | undefined): boolean =>
  message.content.parts.some(part => {
    if (part.type !== 'text') return false;
    const text = readField(part, 'text');
    if (typeof text !== 'string' || text.trim().length === 0) return false;
    if (readField(metadata, 'completionResult') || readField(metadata, 'isTaskCompleteResult')) return false;
    return true;
  });

const getModelMetadata = (metadata: Record<string, unknown> | undefined) => {
  const custom = readField(metadata, 'custom');
  const modelMetadata = readField(custom, 'modelMetadata');
  const modelId = readField(modelMetadata, 'modelId');
  const modelProvider = readField(modelMetadata, 'modelProvider');
  if (typeof modelId !== 'string' || typeof modelProvider !== 'string') return undefined;
  return { modelId, modelProvider };
};

const isPendingMessage = (message: MastraDBMessage): boolean => {
  if (message.content.metadata?.status === 'pending') return true;
  return message.content.parts.some(part => readField(readField(part, 'metadata'), 'status') === 'pending');
};

/**
 * One message, drawn with the tool cards and the call effects its caller passes. It loads nothing itself:
 * a chat uses `MessageRow`, which passes the live cards; a trace passes what its host draws.
 */
export const MessageRowView = memo(function MessageRowView({
  message,
  hasModelList,
  isSpeaking,
  onReadAloud,
  onStopSpeaking,
  readOnly,
  footer,
  mcpAppTools,
  renderToolCard,
  renderToolEffects,
  className,
  ...rootProps
}: MessageRowViewProps) {
  const dbMessage = toDisplayMessage(message);
  const metadata = getMessageMetadata(message);
  const modelMetadata = hasModelList ? getModelMetadata(metadata) : undefined;
  const dataParts = useMemo(() => getDataParts(message), [message]);
  const running = useChatRunning();
  const canSaveToDataset = Boolean(useDatasetSaveContext());
  const isRunning = running.isRunning && running.activeRunId !== undefined && metadata?.runId === running.activeRunId;
  const parts = dbMessage?.content.parts ?? NO_PARTS;
  const revealed = useRevealedParts(parts, isStreaming(parts));
  const shownParts = isProse(parts, metadata) ? revealed : parts;
  const revealing = shownParts !== parts;

  const toolContext = useMemo<ToolCardContext>(() => ({ metadata, mcpAppTools }), [metadata, mcpAppTools]);
  const { contextSignals, toolActivity } = useAgentChatFeatures();
  const contextWithTools = contextSignals === 'with-tools';
  const collapses = toolActivity?.collapses ?? true;
  const collapseFrom = toolActivity?.collapseFrom;
  const summary = toolActivity?.summary ?? 'count';
  const toolSource = toolActivity?.toolSource;
  const toolGroups = useMemo(
    () =>
      collapses
        ? collectToolGroups(shownParts, toolContext, { withContextSignals: contextWithTools, min: collapseFrom })
        : NO_TOOL_GROUPS,
    [shownParts, toolContext, contextWithTools, collapses, collapseFrom],
  );

  const sharedRenderers = useMemo<MessageRenderers>(() => {
    const renderGroup = (group: ToolGroupMember[]) => {
      const calls = group.filter(isToolPart).map(readToolPart);
      const steps = calls.map(call => ({
        toolName: call.toolName,
        args: call.input,
        status: badgeStatus(call, dataParts, isRunning),
        hasResult: isSettledState(call.state),
      }));
      // Live while the run is still on these calls: nothing the reader sees, such as the answer, has come after them.
      const lastMember = group.at(-1);
      const lastIndex = shownParts.findIndex(part => part === lastMember);
      const after = lastIndex === -1 ? [] : shownParts.slice(lastIndex + 1);
      const live = isRunning && after.every(part => drawsNothing(part, toolContext));
      const rows = group.map(member => {
        if (isContextSignalPart(member)) {
          return <SignalBadge key={toolGroupKey(member)} signal={member.data} />;
        }
        const call = readToolPart(member);
        const incomplete = !isRunning && !isSettledState(call.state) && call.state !== 'output-error';
        return (
          <div key={call.toolCallId} role="group" aria-label={call.toolName} className="flex items-start gap-2">
            <div className="min-w-0 flex-1">{renderToolCard({ ...call, metadata, dataParts, readOnly })}</div>
            {incomplete && (
              <Txt as="span" variant="meta" className="mt-1 shrink-0">
                Incomplete
              </Txt>
            )}
          </div>
        );
      });
      return (
        <>
          {renderToolEffects && calls.map(call => <Fragment key={call.toolCallId}>{renderToolEffects(call)}</Fragment>)}
          {summary === 'words' ? (
            <ToolRunLine
              calls={steps.map(step => ({ ...step, status: ACTIVITY_CALL_STATUS[step.status] }))}
              live={live}
              source={toolSource}
            >
              {rows}
            </ToolRunLine>
          ) : (
            <Arriving>
              <ToolCallGroup steps={steps}>{rows}</ToolCallGroup>
            </Arriving>
          )}
        </>
      );
    };
    const renderTool = (part: ToolPart) => {
      const fields = readToolPart(part);
      const group = toolGroups.byFirstKey.get(fields.toolCallId);
      if (group) return renderGroup(group);
      if (toolGroups.memberKeys.has(fields.toolCallId)) return null;
      return (
        <>
          {renderToolEffects?.(fields)}
          <Arriving>{renderToolCard({ ...fields, metadata, dataParts, readOnly })}</Arriving>
        </>
      );
    };
    return {
      Reasoning: part => <ReasoningPartRenderer part={part} />,
      Data: part => {
        if (part.type === SPEC_PART_TYPE) {
          // An interface is built from all of the reply's spec parts, drawn where the first one sits.
          const specParts = shownParts.filter(shown => shown.type === SPEC_PART_TYPE);
          if (part !== specParts[0]) return null;
          return (
            <Arriving>
              <ChatInterface
                messageId={message.id}
                parts={specParts}
                chatRunning={running.isRunning}
                revealing={revealing}
                readOnly={readOnly}
              />
            </Arriving>
          );
        }
        if (isContextSignalPart(part)) {
          const group = toolGroups.byFirstKey.get(toolGroupKey(part));
          if (group) return renderGroup(group);
          if (toolGroups.memberKeys.has(toolGroupKey(part))) return null;
        }
        return (
          <Arriving>
            <DataPartRenderer part={part} />
          </Arriving>
        );
      },
      ToolInvocation: renderTool,
      DynamicTool: renderTool,
      Error: (part: MastraErrorPart) => (
        <Notice variant="destructive" title={part.error.name ?? 'Error'}>
          <Notice.Message>{part.error.message}</Notice.Message>
        </Notice>
      ),
    };
  }, [
    metadata,
    dataParts,
    readOnly,
    toolGroups,
    isRunning,
    renderToolCard,
    renderToolEffects,
    summary,
    toolSource,
    toolContext,
    shownParts,
    message.id,
    running.isRunning,
    revealing,
  ]);

  const userRenderers = useMemo<MessageRenderers>(
    () => ({
      ...sharedRenderers,
      Text: part => <UserTextPartRenderer part={part} metadata={metadata} />,
      File: part => <UserFilePartRenderer part={part} />,
    }),
    [sharedRenderers, metadata],
  );

  const assistantRenderers = useMemo<MessageRenderers>(
    () => ({
      ...sharedRenderers,
      Text: part => <AssistantTextPartRenderer part={part} metadata={metadata} revealing={revealing} />,
    }),
    [sharedRenderers, metadata, revealing],
  );

  if (dbMessage === null) return null;
  const shownMessage = revealing ? { ...dbMessage, content: { ...dbMessage.content, parts: shownParts } } : dbMessage;
  const displayRole = dbMessage.role;

  if (displayRole === 'user') {
    const soleText = parts.length === 1 && parts[0]?.type === 'text' ? readField(parts[0], 'text') : undefined;
    const skillActivation = typeof soleText === 'string' ? parseSkillActivation(soleText) : undefined;
    if (skillActivation) {
      return (
        <Message
          {...rootProps}
          from="assistant"
          className={className}
          data-message-id={message.id}
          footer={footer && <MessageActions visibility={readOnly ? 'hover' : 'always'}>{footer}</MessageActions>}
        >
          <SkillMessage activation={skillActivation} />
        </Message>
      );
    }

    const { attachments, content } = splitMessageAttachments(shownMessage.content.parts ?? []);
    const contentMessage = { ...shownMessage, content: { ...shownMessage.content, parts: content } };
    const isPending = isPendingMessage(message);
    const text = getTextFromParts(contentMessage);

    return (
      <Message
        {...rootProps}
        from="user"
        className={className}
        data-message-id={message.id}
        pending={isPending}
        attachments={attachments.length > 0 && <MessageAttachments parts={attachments} />}
        footer={
          (canSaveToDataset || footer) && (
            <MessageActions>
              <DatasetSaveAction messageText={text} />
              {footer}
            </MessageActions>
          )
        }
      >
        {(attachments.length === 0 || content.length > 0) && (
          <MessageFactory message={contentMessage} {...userRenderers} status={messageStatusRenderers} />
        )}
      </Message>
    );
  }

  if (onlyTaskTools(parts)) return null;
  const showActionBar =
    hasVisibleAssistantText(dbMessage, metadata) && Boolean(modelMetadata || onReadAloud || onStopSpeaking);

  const hasFooter = showActionBar || Boolean(footer);

  return (
    <Message
      {...rootProps}
      from="assistant"
      // The thread's gap places the reply, so its first and last text sit flush with it.
      flush
      className={cn(hasFooter && 'mb-3', className)}
      data-message-id={message.id}
      footer={
        hasFooter && (
          <MessageActions visibility={readOnly ? 'hover' : 'always'}>
            {showActionBar && (
              <AssistantMessageActions
                text={getTextFromParts(message)}
                modelMetadata={modelMetadata}
                isSpeaking={isSpeaking}
                onReadAloud={onReadAloud}
                onStopSpeaking={onStopSpeaking}
              />
            )}
            {footer && <MessageActions>{footer}</MessageActions>}
          </MessageActions>
        )
      }
    >
      <ChatRunningContext.Provider value={{ ...running, isRunning }}>
        <MessageFactory message={shownMessage} {...assistantRenderers} status={messageStatusRenderers} />
      </ChatRunningContext.Provider>
    </Message>
  );
});
