import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { MessageFactoryPart } from '@mastra/react/ui';
import type { ComponentProps, ReactNode } from 'react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { AttachFileMenu } from './attachments/attach-file-menu';
import { ComposerAttachments as ChatComposerAttachments } from './attachments/attachment';
import { ComposerAttachmentsProvider, useComposerAttachments } from './attachments/composer-attachments';
import { ComposerFileDrop } from './attachments/composer-file-drop';
import { BracketOverlay } from './bracket-overlay';
import { FallbackThreadInputProvider, useAgentChatFeatures, useResolvedThreadInput } from './features';
import type { AgentChatFeatures, AgentChatSlots } from './features';
import { SuggestedPromptList } from './suggested-prompt-list';
import { TaskPanel } from './task-panel';
import { useComposerAutofocus } from './use-composer-autofocus';
import { startViewTransition } from './view-transition';
import { SaveFullConversationAction } from '@/domains/chat';
import {
  useChatMessages,
  useChatPromptSuggestion,
  useChatRunning,
  useChatSend,
} from '@/domains/chat/context/chat-context';
import { MessageRow } from '@/domains/chat/messages/message-row';
import { ActivityAppearanceProvider } from '@/ds/components/ai/activity';

import {
  ChatAnnotationsProvider,
  ComposerAnnotations,
  formatAnnotatedMessage,
  TranscriptAnnotations,
  useChatAnnotations,
} from '@/ds/components/ai/annotations';
import type { ChatAnnotation } from '@/ds/components/ai/annotations';
import { ArrivalScope } from '@/ds/components/Arrival';
import { Avatar } from '@/ds/components/Avatar';
import { Button } from '@/ds/components/Button';
import { ChatShell } from '@/ds/components/ChatShell';
import {
  Composer,
  ComposerActions,
  ComposerActionsDetail,
  ComposerActionsEnd,
  ComposerActionsStart,
  ComposerBox,
  ComposerInput,
  ComposerRing,
} from '@/ds/components/Composer';
import { MessageScrollerItem } from '@/ds/components/MessageScroller';
import { PendingIndicator } from '@/ds/components/PendingIndicator';
import { buildThreadRailTurns, getClientMessageKey, groupTurns, ThreadRail } from '@/ds/components/ThreadRail';
import type { ThreadRailTurn } from '@/ds/components/ThreadRail';
import { Txt } from '@/ds/components/Txt';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/lib/utils';

const EMPTY_SUGGESTED_PROMPTS: string[] = [];

/**
 * Detects whether the last assistant message has a part that is actively
 * streaming output. Completed tool calls are excluded so the pending indicator
 * stays visible during quiet moments (e.g. server-side retries).
 */
const hasStreamingPart = (message: MastraDBMessage | undefined) => {
  if (!message) return false;
  const parts: MessageFactoryPart[] = message.content.parts;
  return parts.some(part => {
    if (part.type === 'reasoning' || part.type === 'text') {
      return 'state' in part && part.state === 'streaming';
    }
    if (part.type === 'tool-invocation') {
      return 'toolInvocation' in part && part.toolInvocation.state !== 'result';
    }
    if (part.type === 'dynamic-tool' || part.type.startsWith('tool-')) {
      const state = 'state' in part ? part.state : undefined;
      return state !== 'output-available' && state !== 'output-error';
    }
    return false;
  });
};

const ThreadRailLayer = ({ turns }: { turns: ThreadRailTurn[] }) => {
  if (turns.length === 0) return null;

  return (
    // Shown once the viewport fits the 48rem column plus a rail-safe gutter on each side.
    <div
      data-testid="thread-rail-layer"
      className="pointer-events-none absolute inset-y-0 left-4 z-20 hidden @min-[58rem]:block"
    >
      <ThreadRail turns={turns} className="pointer-events-auto sticky top-1/2 -translate-y-1/2" />
    </div>
  );
};

export interface ThreadProps {
  mcpAppTools?: ComponentProps<typeof MessageRow>['mcpAppTools'];
  agentName?: string;
  agentAvatarUrl?: string;
  agentId?: string;
  threadId?: string;
  suggestedPrompts?: string[];
  hasModelList?: boolean;
  hideModelSwitcher?: boolean;
  /** Extra run-scoped controls (request context, tracing options) rendered in the composer action row */
  runOptionsSlot?: React.ReactNode;
  /**
   * Called when a voice call connects. On a brand-new chat the agent page passes its
   * thread-list refresh here so the page navigates from /new to the real thread URL.
   */
  refreshThreadList?: () => Promise<void> | void;
  /**
   * True while the thread history is being fetched for the first time. The skeleton
   * only replaces the welcome screen; live messages that arrive earlier take precedence.
   */
  isHistoryLoading?: boolean;
  onLoadPrevious?: () => void | Promise<void>;
  isLoadingPrevious?: boolean;
}

function landingDockClasses(landing: AgentChatFeatures['landing']) {
  // Eases with the side panels' slide, so opening one carries the landing down instead of snapping it there.
  const base =
    'static flex flex-1 flex-col justify-end pt-12 before:hidden transition-[padding] duration-slow ease-in-out-custom motion-reduce:transition-none';
  if (landing === 'bottom') return `${base} pb-(--chat-gutter)`;
  return `${base} pb-[max(--spacing(12),30dvh)]`;
}

const ThreadContent = ({
  agentName,
  agentAvatarUrl,
  agentId,
  threadId,
  suggestedPrompts,
  hasModelList,
  hideModelSwitcher,
  runOptionsSlot,
  refreshThreadList,
  isHistoryLoading,
  onLoadPrevious,
  isLoadingPrevious,
  mcpAppTools,
}: ThreadProps) => {
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const features = useAgentChatFeatures();
  const { draft, updateDraft } = useResolvedThreadInput();
  const LoadingSkeleton = features.slots?.LoadingSkeleton;

  const messages = useChatMessages();
  const { isRunning } = useChatRunning();
  const readAloud = features.readAloud;
  const browser = features.browser;
  const showThumbnailInChat = Boolean(
    browser?.hasSession && (browser.viewMode === 'collapsed' || browser.viewMode === 'expanded'),
  );

  const isEmpty = messages.length === 0;
  const lastMessage = messages[messages.length - 1];
  const showPending = isRunning && (lastMessage?.role !== 'assistant' || !hasStreamingPart(lastMessage));
  const threadRailTurns = useMemo(() => buildThreadRailTurns(messages), [messages]);
  const threadRailAnchorIds = useMemo(() => new Set(threadRailTurns.map(turn => turn.messageId)), [threadRailTurns]);
  // Keyed by the opening message's client key: `data-user-message` reconciliation
  // swaps `message.id` to the server signal id, and a changing key would remount
  // the whole turn.
  const turnGroups = groupTurns(messages, {
    key: getClientMessageKey,
    opensTurn: message => threadRailAnchorIds.has(message.id),
  });

  // Before the first message the dock is unpinned and centered so the greeting,
  // composer and prompts read as one landing. The composer keeps its tree position
  // in both modes so the first send doesn't remount it (focus and attachments stay).
  const showLanding = isEmpty && !isHistoryLoading;
  // The layout follows `showLanding` one commit late so leaving the landing can be
  // wrapped in a view transition: the named composer then glides to the dock
  // instead of snapping. Only the exit caused by a send is animated (the chat is
  // running then); a history load resolving on refresh or thread switch also flips
  // `showLanding` false and must snap, or the composer visibly slides on every load.
  const [landingShown, setLandingShown] = useState(showLanding);
  useEffect(() => {
    if (landingShown === showLanding) return;
    if (showLanding || !isRunning) {
      setLandingShown(showLanding);
      return;
    }
    startViewTransition(() => setLandingShown(false));
  }, [showLanding, landingShown, isRunning]);

  return (
    <ComposerAttachmentsProvider
      controlled={
        draft && updateDraft
          ? {
              value: draft.attachments,
              onChange: value =>
                updateDraft(previous => ({
                  ...previous,
                  attachments: typeof value === 'function' ? value(previous.attachments) : value,
                })),
            }
          : undefined
      }
    >
      <ChatShell
        className="h-full"
        scroller={{
          autoScroll: true,
          defaultScrollPosition: 'last-anchor',
          onReachStart: onLoadPrevious,
          preserveScrollOnPrepend: Boolean(onLoadPrevious),
        }}
        data-testid="thread-wrapper"
      >
        <ChatShell.Stage>
          <ChatShell.Viewport style={{ overflowAnchor: 'none' }}>
            <ThreadRailLayer turns={threadRailTurns} />
            <ChatShell.Content className={landingShown ? 'flex-none' : undefined}>
              {isLoadingPrevious && (
                <ChatShell.Column
                  data-testid="thread-history-older-skeleton"
                  aria-busy="true"
                  aria-label="Loading older messages"
                >
                  <div className="py-3">{LoadingSkeleton ? <LoadingSkeleton /> : null}</div>
                </ChatShell.Column>
              )}
              {isEmpty && isHistoryLoading ? (
                <ChatShell.Column data-testid="thread-history-skeleton" aria-busy="true" className="flex-1">
                  <div className="py-4">{LoadingSkeleton ? <LoadingSkeleton /> : null}</div>
                </ChatShell.Column>
              ) : landingShown ? null : (
                <ChatShell.Transcript ref={messagesContainerRef} data-testid="thread-message-column" className="flex-1">
                  <div className="flex flex-1 flex-col gap-4 py-4">
                    <BracketOverlay containerRef={messagesContainerRef} />
                    {features.slots?.transcriptAnnotations ?? <TranscriptAnnotations />}
                    {features.slots?.transcriptStart}
                    {/* Everything already here when the reader arrived is theirs; what lands after fades in. */}
                    <ActivityAppearanceProvider value={features.activityAppearance ?? 'row'}>
                      <ArrivalScope>
                        {turnGroups.map((group, index) => {
                          const isLiveTurn = index === turnGroups.length - 1;
                          // The first turn opens at the top already; room under it would only add empty scroll.
                          const holdsRoom = isLiveTurn && isRunning && group.opensTurn && index > 0;
                          return (
                            <ChatShell.Turn key={group.key} opensTurn={group.opensTurn} holdsRoom={holdsRoom}>
                              <div className="flex flex-col gap-4">
                                {group.entries.map(message => (
                                  <Fragment key={getClientMessageKey(message)}>
                                    <MessageScrollerItem
                                      messageId={message.id}
                                      scrollAnchor={threadRailAnchorIds.has(message.id)}
                                    >
                                      <MessageRow
                                        message={message}
                                        hasModelList={hasModelList}
                                        isSpeaking={readAloud?.isSpeaking ?? false}
                                        onReadAloud={readAloud?.readAloud}
                                        onStopSpeaking={readAloud?.stop}
                                        mcpAppTools={mcpAppTools ?? features.mcpAppTools}
                                        footer={features.slots?.messageFooter?.(message)}
                                      />
                                    </MessageScrollerItem>
                                    {features.slots?.afterMessage?.(message)}
                                  </Fragment>
                                ))}
                                {isLiveTurn && showPending && <PendingIndicator delayed />}
                              </div>
                            </ChatShell.Turn>
                          );
                        })}
                      </ArrivalScope>
                    </ActivityAppearanceProvider>
                    {!isRunning && <SaveFullConversationAction />}
                  </div>
                </ChatShell.Transcript>
              )}
            </ChatShell.Content>
            <ChatShell.Dock
              data-testid={landingShown ? 'thread-landing' : undefined}
              className={landingShown ? landingDockClasses(features.landing) : undefined}
            >
              {landingShown ? null : <ChatShell.ScrollButton busy={isRunning} />}
              <ChatShell.Column composer>
                <div className={cn('flex flex-col', landingShown ? 'gap-6' : 'gap-2')}>
                  {landingShown ? (
                    <>
                      <ThreadWelcome
                        agentName={agentName}
                        avatarUrl={agentAvatarUrl}
                        nameSlot={features.slots?.welcomeAgentName}
                      />
                      {agentId ? features.slots?.channelsCard?.(agentId) : null}
                    </>
                  ) : (
                    <>
                      {showThumbnailInChat && agentId && threadId
                        ? features.slots?.browserThumbnail?.(agentName)
                        : null}
                      <TaskPanel />
                    </>
                  )}
                  <div className={landingShown ? 'starter-prompt' : undefined}>
                    <AgentComposer
                      agentId={agentId}
                      threadId={threadId}
                      hasModelList={hasModelList}
                      hideModelSwitcher={hideModelSwitcher}
                      runOptionsSlot={runOptionsSlot}
                      refreshThreadList={refreshThreadList}
                    />
                  </div>
                  {landingShown ? <SuggestedPromptList prompts={suggestedPrompts ?? EMPTY_SUGGESTED_PROMPTS} /> : null}
                </div>
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </ComposerAttachmentsProvider>
  );
};

export const Thread = (props: ThreadProps) => (
  <ChatAnnotationsProvider>
    <FallbackThreadInputProvider>
      <ThreadContent {...props} />
    </FallbackThreadInputProvider>
  </ChatAnnotationsProvider>
);

const ThreadWelcome = ({
  agentName,
  avatarUrl,
  nameSlot,
}: {
  agentName?: string;
  avatarUrl?: string;
  nameSlot?: ReactNode;
}) => {
  return (
    <div data-testid="thread-welcome" className="flex w-full flex-col items-center gap-4">
      <div className="starter-heading">
        <Avatar src={avatarUrl} name={agentName || 'Agent'} size="lg" />
      </div>
      <div className="starter-heading">
        <Txt as="h1" variant="display" tone="muted" align="center" wrap="balance" className="mx-auto max-w-2xl">
          What can {nameSlot ?? <span className="font-medium text-foreground">{agentName || 'this agent'}</span>} do for
          you today?
        </Txt>
      </div>
    </div>
  );
};

interface AgentComposerProps {
  agentId?: string;
  threadId?: string;
  hasModelList?: boolean;
  hideModelSwitcher?: boolean;
  runOptionsSlot?: React.ReactNode;
  refreshThreadList?: () => Promise<void> | void;
}

const AgentComposer = ({ agentId, threadId, hasModelList, hideModelSwitcher, runOptionsSlot }: AgentComposerProps) => {
  const { threadInput: text, setThreadInput, updateDraft, draftStatus } = useResolvedThreadInput();
  const features = useAgentChatFeatures();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { annotations, takeAnnotations, restoreAnnotations } = useChatAnnotations();
  const preparing = useRef(false);
  const lifetime = useRef(0);
  useEffect(
    () => () => {
      lifetime.current++;
    },
    [],
  );
  const [submitError, setSubmitError] = useState<string>();
  const send = useChatSend();
  const { attachments, toCoreUserMessages, clear, restore, isAddingAttachments } = useComposerAttachments();
  const { isRunning, canSendWhileStreaming, cancelRun } = useChatRunning();
  const promptSuggestion = useChatPromptSuggestion();
  const [sendPulseKey, setSendPulseKey] = useState(0);
  const canExecuteAgent = features.canExecute !== false;
  const inputDisabled = !canExecuteAgent || Boolean(draftStatus?.restoring);
  useComposerAutofocus(textareaRef, { threadId, disabled: inputDisabled });

  const isEmpty = text.trim().length === 0 && attachments.length === 0 && annotations.length === 0;
  const sendBlocked = isRunning && !canSendWhileStreaming;
  const showModelSwitcher = Boolean(agentId && !hasModelList && !hideModelSwitcher);
  const shownError = submitError || draftStatus?.error;

  const submit = async () => {
    if (
      isEmpty ||
      sendBlocked ||
      !canExecuteAgent ||
      draftStatus?.restoring ||
      isAddingAttachments ||
      preparing.current
    )
      return;
    preparing.current = true;
    const currentLifetime = lifetime.current;
    const submittedAttachments = attachments;
    const submittedIds = new Set(submittedAttachments.map(attachment => attachment.id));
    // A message the server can't have stored goes back in the composer, before anything typed since.
    const withSubmittedText = (typed: string) => [text, typed].filter(Boolean).join('\n\n');
    const restoreSubmission = (sentAnnotations: readonly ChatAnnotation[]) => {
      if (lifetime.current !== currentLifetime) return;
      restoreAnnotations(sentAnnotations);
      if (updateDraft)
        updateDraft(previous => ({
          text: withSubmittedText(previous.text),
          attachments: [...submittedAttachments, ...previous.attachments],
        }));
      else {
        setThreadInput(withSubmittedText);
        restore(submittedAttachments);
      }
      setSubmitError('Your message could not be sent. Your draft has been restored.');
    };
    setSubmitError(undefined);
    try {
      const coreUserMessages = attachments.length > 0 ? await toCoreUserMessages() : undefined;
      if (lifetime.current !== currentLifetime) return;
      // Clear only the submitted snapshot; edits made during file conversion belong to the next draft.
      if (updateDraft)
        updateDraft(previous => ({
          text: previous.text === text ? '' : previous.text,
          attachments: previous.attachments.filter(attachment => !submittedIds.has(attachment.id)),
        }));
      else {
        setThreadInput('');
        clear();
      }
      const sentAnnotations = takeAnnotations();
      setSendPulseKey(k => k + 1);
      const message = formatAnnotatedMessage(text, sentAnnotations);
      void Promise.resolve(send({ message, attachments: coreUserMessages })).then(delivered => {
        if (delivered === false) restoreSubmission(sentAnnotations);
      });
    } catch {
      if (lifetime.current === currentLifetime)
        setSubmitError('Attachments could not be prepared. Your draft has been kept.');
    } finally {
      preparing.current = false;
    }
  };

  return (
    // Named so the chat/settings view transition can slide the composer toward
    // the bottom edge independently of the root crossfade.
    <div className="relative" style={{ viewTransitionName: 'agent-chat-composer' }}>
      {features.slots?.voiceCallPanel}
      {shownError && (
        <Txt variant="caption" role="alert">
          {shownError}
        </Txt>
      )}
      {draftStatus?.restoring && (
        <Txt variant="caption" role="status" className="sr-only">
          Restoring draft…
        </Txt>
      )}
      <ComposerFileDrop disabled={!canExecuteAgent || draftStatus?.restoring}>
        <Composer
          className="relative"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <ComposerRing busy={isRunning}>
            <ComposerBox sendingPulseKey={sendPulseKey}>
              {features.slots?.composerAnnotations ?? <ComposerAnnotations />}
              <ChatComposerAttachments />
              <ComposerInput
                ref={textareaRef}
                aria-label="Message"
                value={text}
                placeholder={canExecuteAgent ? 'Enter your message' : "You don't have permission to execute agents"}
                // Only an empty composer offers it: attachments or annotations already start a message.
                suggestion={isEmpty ? promptSuggestion : undefined}
                onAcceptSuggestion={setThreadInput}
                onChange={event => {
                  setThreadInput(event.target.value);
                }}
                onKeyDown={event => {
                  // Ignore Enter while an IME composition is active (e.g. committing a
                  // CJK/pinyin candidate). `isComposing` is the browser-owned flag; the
                  // `keyCode === 229` fallback covers browsers that fire keydown without it.
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter' && !event.shiftKey) {
                    if (sendBlocked) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void submit();
                  }
                }}
                disabled={inputDisabled}
              />
              {showModelSwitcher && features.slots?.modelWarning}
              <ComposerActions>
                <ComposerActionRow
                  canExecute={canExecuteAgent}
                  agentId={agentId}
                  runOptionsSlot={runOptionsSlot}
                  showModelSwitcher={showModelSwitcher}
                  isEmpty={isEmpty}
                  isRunning={isRunning}
                  canSendWhileStreaming={canSendWhileStreaming}
                  onCancel={() => void cancelRun()}
                  onSetText={value => {
                    setThreadInput(value);
                  }}
                  speechInput={features.slots?.speechInput}
                  modelSwitcher={features.slots?.modelSwitcher}
                  modelSettings={features.slots?.modelSettings}
                  voiceCallButton={features.slots?.voiceCallButton}
                />
              </ComposerActions>
            </ComposerBox>
          </ComposerRing>
        </Composer>
      </ComposerFileDrop>
      {features.slots?.composerStatus}
    </div>
  );
};

interface ComposerActionRowProps {
  canExecute?: boolean;
  agentId?: string;
  showModelSwitcher?: boolean;
  runOptionsSlot?: React.ReactNode;
  isEmpty: boolean;
  isRunning: boolean;
  canSendWhileStreaming: boolean;
  onCancel: () => void;
  onSetText: (text: string) => void;
  speechInput?: AgentChatSlots['speechInput'];
  modelSwitcher?: React.ReactNode;
  modelSettings?: AgentChatSlots['modelSettings'];
  voiceCallButton?: React.ReactNode;
}

const ComposerActionRow = ({
  canExecute = true,
  agentId,
  showModelSwitcher,
  runOptionsSlot,
  isEmpty,
  isRunning,
  canSendWhileStreaming,
  onCancel,
  onSetText,
  speechInput,
  modelSwitcher,
  modelSettings,
  voiceCallButton,
}: ComposerActionRowProps) => {
  return (
    <>
      <ComposerActionsStart>
        {canExecute && <AttachFileMenu />}
        <ComposerActionsDetail>{runOptionsSlot}</ComposerActionsDetail>
      </ComposerActionsStart>
      <ComposerActionsEnd>
        {showModelSwitcher && agentId && (
          <>
            {modelSwitcher}
            <ComposerActionsDetail>{modelSettings?.(agentId)}</ComposerActionsDetail>
          </>
        )}
        {canExecute && speechInput?.({ agentId, onTranscript: onSetText })}
        {canExecute && agentId && <ComposerActionsDetail>{voiceCallButton}</ComposerActionsDetail>}
        <ComposerSendButton
          canExecute={canExecute}
          isEmpty={isEmpty}
          isRunning={isRunning}
          canSendWhileStreaming={canSendWhileStreaming}
          onCancel={onCancel}
        />
      </ComposerActionsEnd>
    </>
  );
};

interface ComposerSendButtonProps {
  canExecute?: boolean;
  isEmpty: boolean;
  isRunning: boolean;
  canSendWhileStreaming: boolean;
  onCancel: () => void;
}

const ComposerSendButton = ({
  canExecute = true,
  isEmpty,
  isRunning,
  canSendWhileStreaming,
  onCancel,
}: ComposerSendButtonProps) => {
  const { isAddingAttachments } = useComposerAttachments();
  const draftCanSteerRun = canSendWhileStreaming && !isEmpty;
  if (isRunning && !draftCanSteerRun) {
    return (
      <Button
        variant="primary"
        size="icon-md"
        type="button"
        tooltip="Cancel"
        onClick={event => {
          // Send turns into Cancel under the pointer: a double-click on Send must not cancel.
          if (event.detail > 1) return;
          onCancel();
        }}
      >
        <CircleStopIcon />
      </Button>
    );
  }

  return (
    <Button
      type="submit"
      variant="primary"
      size="icon-md"
      tooltip={canExecute ? 'Send' : 'No permission to execute'}
      disabled={!canExecute || isEmpty || isAddingAttachments}
    >
      <IconArrowUp />
    </Button>
  );
};

const CircleStopIcon = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={quietTextHover}
    >
      <circle cx="12" cy="12" r="10" />
      <rect width="6" height="6" x="9" y="9" rx="1" />
    </svg>
  );
};
