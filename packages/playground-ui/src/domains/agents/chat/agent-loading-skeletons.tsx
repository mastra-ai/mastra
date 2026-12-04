import { AgentThreadContent } from './agent-thread-content';
import { ThreadWelcomeSkeleton } from './thread-landing';
import { dockedColumnClassName, landingColumnClassName, landingDockClasses } from './thread-landing-styles';
import { ModelPickerSkeleton } from '@/domains/llm/model-picker-skeleton';
import { Button } from '@/ds/components/Button';
import { ChatShell } from '@/ds/components/ChatShell';
import {
  Composer,
  ComposerActions,
  ComposerActionsEnd,
  ComposerActionsStart,
  ComposerAttachMenu,
  ComposerBox,
  ComposerInput,
  ComposerRing,
} from '@/ds/components/Composer';
import { Skeleton } from '@/ds/components/Skeleton';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';
import { IconMicrophone } from '@/ds/icons/central/IconMicrophone';

export function ChatMessagesLoadingSkeleton() {
  return (
    <div className="min-h-0 space-y-4 overflow-hidden pt-4">
      <div className="flex justify-start">
        <Skeleton className="h-10 w-2/3 rounded-2xl" />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-12 w-3/5 rounded-2xl" />
      </div>
      <div className="flex justify-start">
        <div className="w-4/5 space-y-2">
          <Skeleton className="h-4 w-full rounded-full" />
          <Skeleton className="h-4 w-5/6 rounded-full" />
          <Skeleton className="h-4 w-2/3 rounded-full" />
        </div>
      </div>
    </div>
  );
}

const noop = () => {};

/**
 * The agent composer before the chat can take input: the real composer frame, its empty one-line input and its
 * action row (attach, model pill, dictation, send), inert. The model pill is the picker's own skeleton.
 */
export function ComposerLoadingSkeleton() {
  return (
    <div aria-hidden inert className="relative">
      <Composer className="relative" onSubmit={event => event.preventDefault()}>
        <ComposerRing>
          <ComposerBox>
            <ComposerInput readOnly tabIndex={-1} value="" placeholder="Enter your message" />
            <ComposerActions>
              <ComposerActionsStart>
                <ComposerAttachMenu size="icon-md" onFiles={noop} />
              </ComposerActionsStart>
              <ComposerActionsEnd>
                <ModelPickerSkeleton />
                <Button variant="ghost" size="icon-md" type="button" aria-label="Start dictation">
                  <IconMicrophone />
                </Button>
                <Button type="submit" variant="primary" size="icon-md" aria-label="Send" disabled>
                  <IconArrowUp />
                </Button>
              </ComposerActionsEnd>
            </ComposerActions>
          </ComposerBox>
        </ComposerRing>
      </Composer>
    </div>
  );
}

/**
 * An open thread while the agent loads: the same chat shell, column and dock the thread renders while its history
 * loads, so the page resolves into it without moving.
 */
export function AgentChatLoadingSkeleton({ threadId = 'loading' }: { threadId?: string }) {
  return (
    <AgentThreadContent threadId={threadId}>
      <ChatShell className="h-full" data-testid="agent-thread-skeleton" aria-busy="true">
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Column className="flex-1 py-4">
                <ChatMessagesLoadingSkeleton />
              </ChatShell.Column>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.Column className={dockedColumnClassName}>
                <ComposerLoadingSkeleton />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </AgentThreadContent>
  );
}

/**
 * A new thread while the agent loads: the landing's own dock (greeting above the centred composer), so the page
 * resolves in place. Suggested prompts come from the agent and are usually absent, so none are drawn.
 */
export function AgentLandingLoadingSkeleton({ threadId = 'new' }: { threadId?: string }) {
  return (
    <AgentThreadContent threadId={threadId}>
      <ChatShell className="h-full" data-testid="agent-landing-skeleton" aria-busy="true">
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content className="flex-none" />
            <ChatShell.Dock className={landingDockClasses(undefined)}>
              <ChatShell.Column className={landingColumnClassName}>
                <ThreadWelcomeSkeleton />
                <ComposerLoadingSkeleton />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </AgentThreadContent>
  );
}
