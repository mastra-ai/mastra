import { useState } from 'react';
import { ConversationComposer } from './composer';
import type { Scenario } from './data';
import { ConversationResponse } from './response';
import { useStoryConversation } from './use-conversation';
import { MessageAttachments } from '@/domains/chat/attachments/message-attachments';
import { UserTextPartRenderer } from '@/domains/chat/messages/renderers/user-text-part-renderer';
import type { TaskListItem } from '@/ds/components/ai/task-list';
import { TaskList } from '@/ds/components/ai/task-list';
import { Avatar } from '@/ds/components/Avatar';
import { Button } from '@/ds/components/Button';
import { ChatShell } from '@/ds/components/ChatShell';
import { EmptyState } from '@/ds/components/EmptyState';
import { Message } from '@/ds/components/Message';
import { MessageScrollerItem } from '@/ds/components/MessageScroller';
import { ThreadRail } from '@/ds/components/ThreadRail';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';

function Conversation({ scenario, onReset }: { scenario: Scenario; onReset: () => void }) {
  const { turns, phase, busy, sendMessage, transitionTurn } = useStoryConversation(scenario);
  const activeTurn = turns.at(-1);
  let verificationStatus: TaskListItem['status'] = 'pending';
  if (phase === 'complete') verificationStatus = 'completed';
  if (phase === 'streaming') verificationStatus = 'in_progress';
  return (
    <TooltipProvider>
      <ChatShell className="h-dvh" scroller={{ autoScroll: true, defaultScrollPosition: 'end' }}>
        <ChatShell.Bar>
          <ChatShell.Column>
            <div className="flex items-center justify-between gap-3 py-3">
              <Txt as="h1" variant="body">
                Composer review
              </Txt>
              <Button icon={<IconArrowRotateCounterClockwise />} size="sm" variant="ghost" onClick={onReset}>
                Reset conversation
              </Button>
            </div>
          </ChatShell.Column>
        </ChatShell.Bar>
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Column>
                <div className="flex flex-col gap-8 py-6">
                  {turns.length === 0 && (
                    <EmptyState
                      iconSlot={<IconChatBubble7 />}
                      titleSlot="Start a conversation"
                      descriptionSlot="Add a file or send a message to try the composer."
                    />
                  )}
                  {turns.map((turn, index) => (
                    <ChatShell.Turn
                      key={turn.id}
                      role="region"
                      aria-label={`Turn ${index + 1}`}
                      opensTurn
                      holdsRoom={turn.phase === 'streaming'}
                      restored={turn.id === 'review'}
                    >
                      <div className="flex flex-col gap-6">
                        <MessageScrollerItem messageId={turn.id} scrollAnchor className="ml-auto max-w-[85%] min-w-0">
                          <div className="flex flex-col items-end gap-2">
                            <div className="flex items-center gap-2">
                              <Txt variant="caption">You</Txt>
                              <Avatar name="You" size="sm" />
                            </div>
                            <Message
                              from="user"
                              className="max-w-full"
                              attachments={turn.files.length > 0 && <MessageAttachments parts={turn.files} />}
                            >
                              {turn.prompt && <UserTextPartRenderer part={{ type: 'text', text: turn.prompt }} />}
                            </Message>
                          </div>
                        </MessageScrollerItem>
                        <MessageScrollerItem messageId={`${turn.id}-reply`} className="min-w-0">
                          <div className="flex flex-col gap-3">
                            <div className="flex items-center gap-2">
                              <Avatar name="Assistant" size="sm" />
                              <Txt variant="caption">Assistant</Txt>
                            </div>
                            <ConversationResponse turn={turn} transitionTurn={transitionTurn} />
                          </div>
                        </MessageScrollerItem>
                      </div>
                    </ChatShell.Turn>
                  ))}
                </div>
              </ChatShell.Column>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.ScrollButton aria-label="Jump to latest message" />
              <ChatShell.Column>
                <div className="flex flex-col gap-2">
                  {activeTurn?.review && (
                    <TaskList
                      defaultOpen={false}
                      hideWhenComplete={false}
                      scrollActiveIntoView={false}
                      tasks={[
                        {
                          id: 'inspect',
                          content: 'Inspect the composer',
                          activeForm: 'Inspecting the composer',
                          status: 'completed',
                        },
                        {
                          id: 'plan',
                          content: 'Review the plan',
                          activeForm: 'Reviewing the plan',
                          status: 'completed',
                        },
                        {
                          id: 'verify',
                          content: 'Verify the interaction',
                          activeForm: 'Verifying the interaction',
                          status: verificationStatus,
                        },
                      ]}
                    />
                  )}
                  <ConversationComposer
                    phase={phase}
                    busy={busy}
                    onSend={sendMessage}
                    onStop={() => {
                      if (activeTurn) transitionTurn(activeTurn.id, 'streaming', 'stopped');
                    }}
                  />
                </div>
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
          <ThreadRail
            turns={turns.map(turn => ({
              key: turn.id,
              messageId: turn.id,
              prompt: turn.prompt || 'Attachments',
              reply: turn.text,
              files: turn.files.map(file => file.filename),
              hiddenFileCount: 0,
            }))}
          />
        </ChatShell.Stage>
      </ChatShell>
    </TooltipProvider>
  );
}

export function ChatConversation({ scenario }: { scenario: Scenario }) {
  const [revision, setRevision] = useState(0);
  return (
    <Conversation
      key={`${scenario}-${revision}`}
      scenario={scenario}
      onReset={() => setRevision(current => current + 1)}
    />
  );
}
