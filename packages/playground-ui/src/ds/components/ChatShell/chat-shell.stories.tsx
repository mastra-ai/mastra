import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { Button } from '../Button';
import { Message } from '../Message';
import { MessageScrollerItem } from '../MessageScroller';
import { Notice } from '../Notice';
import { SkeletonText } from '../Skeleton';
import { Txt } from '../Txt';
import { ChatShell } from './index';
import { chatHeaderStyle } from '@/domains/factory/session/frame/chat-page-header';
import { headerCapsuleClass } from '@/domains/factory/session/session-layout';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const meta: Meta<typeof ChatShell> = {
  title: 'Design System/Layout/ChatShell',
  component: ChatShell,
  parameters: {
    layout: 'fullscreen',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
  },
};

export default meta;
type Story = StoryObj<typeof ChatShell>;

const expectHorizontalNavigation: Story['play'] = async ({ canvasElement }) => {
  const viewport = canvasElement.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
  if (!viewport) throw new Error('Expected the chat scroll viewport');

  // No horizontal overflow: a sideways trackpad gesture must be allowed to
  // reach the browser, including when the conversation scrolls vertically.
  await expect(viewport.scrollWidth).toBe(viewport.clientWidth);
  const style = getComputedStyle(viewport);
  await expect(style.overscrollBehaviorX).toBe('auto');
  await expect(style.overscrollBehaviorY).toBe('none');
};

const gitRemoteFailure =
  "Failed to prepare the workspace: Failed to set git remote: error: could not lock config file .git/config: File exists fatal: could not set 'remote.origin.url' to 'https://x-access-token:ghs_EXAMPLEtokenaGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9eyJhdWQiOiJhdXRobiIsImRpZ2VzdCI6IlF2QzJWbmNsIjNkbFZtbFBNUXJleDhxdnl2d1RMZ0Z2N2FQbXVlTnJ1TGVn@github.com/mastra-ai/mastra.git'";

const SessionBar = () => (
  <header className="flex items-center gap-2 border-b border-border px-3 py-2 text-caption text-foreground md:px-4">
    Work / Issue #20383: Testing our webhooks
  </header>
);

const Composer = () => (
  <div className={`${raisedSurfaceStyle} rounded-[22px] px-4 py-3 text-muted-foreground`}>Ask Mastra Code…</div>
);

const Turn = ({ children }: { children: React.ReactNode }) => (
  <div className="py-3">
    <Txt as="p" variant="body-sm" tone="ink">
      {children}
    </Txt>
  </div>
);

const Shell = ({ children, appear = false }: { children: React.ReactNode; appear?: boolean }) => (
  <div className="flex h-dvh flex-col bg-background">
    <ChatShell appear={appear} className="flex-1 [--chat-column:44rem]" scroller={{ autoScroll: true }}>
      <ChatShell.Bar>
        <SessionBar />
      </ChatShell.Bar>
      <ChatShell.Stage>
        <ChatShell.Viewport>
          <ChatShell.Content flush headroom>
            <ChatShell.Column className="flex-1">{children}</ChatShell.Column>
          </ChatShell.Content>
          <ChatShell.Dock>
            <ChatShell.ScrollButton />
            <ChatShell.Column composer>
              <Composer />
            </ChatShell.Column>
          </ChatShell.Dock>
        </ChatShell.Viewport>
      </ChatShell.Stage>
    </ChatShell>
  </div>
);

export const ShortThread: Story = {
  play: expectHorizontalNavigation,
  render: () => (
    <Shell>
      <Turn>A thread short enough that nothing scrolls — the composer still sits at the bottom edge.</Turn>
    </Shell>
  ),
};

export const LongThread: Story = {
  play: async context => {
    await expectHorizontalNavigation(context);
    const viewport = context.canvasElement.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!viewport) throw new Error('Expected the chat scroll viewport');
    await expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  },
  render: () => (
    <Shell>
      {Array.from({ length: 30 }, (_, index) => (
        <Turn key={index}>
          Turn {index + 1}. Scroll to the bottom: the last turn passes under the composer instead of stopping short of
          it, and the jump-to-latest button clears the dock.
        </Turn>
      ))}
    </Shell>
  ),
};

/** `appear` fades the whole shell in over 300ms as it mounts; reload the story to replay it. */
export const Appear: Story = {
  render: () => (
    <Shell appear>
      <Turn>The shell fades in once, as it mounts. Nothing inside it animates on its own.</Turn>
    </Shell>
  ),
};

export const UnbreakableTokenInColumn: Story = {
  render: () => (
    <Shell>
      <Notice variant="destructive">{gitRemoteFailure}</Notice>
      <Turn>The notice shares the composer&apos;s column and axis, whatever the message contains.</Turn>
    </Shell>
  ),
};

// The parts below in the arrangements their hosts use: Studio's agent thread (`domains/agents/chat/thread.tsx`)
// and the session surface Factory and managed agents share (`domains/chat/transcript`).

interface StoryTurn {
  id: string;
  prompt: string;
  reply?: string;
}

const conversation: StoryTurn[] = [
  {
    id: 'agent-files',
    prompt: 'Which files define the support agent?',
    reply: 'The agent lives in src/mastra/agents/support.ts and its tools in src/mastra/tools/.',
  },
  {
    id: 'tool-tests',
    prompt: 'Add tests for the refund tool.',
    reply: 'Added src/mastra/tools/refund.test.ts with cases for a full refund, a partial refund and an expired order.',
  },
  { id: 'build', prompt: 'Run the build and tell me what fails.' },
];

const liveTurnId = 'build';

const TurnMessages = ({ turn }: { turn: StoryTurn }) => (
  <div className="flex flex-col gap-4">
    <MessageScrollerItem messageId={turn.id} scrollAnchor className="ml-auto max-w-[85%]">
      <Message from="user">{turn.prompt}</Message>
    </MessageScrollerItem>
    {turn.reply && (
      <MessageScrollerItem messageId={`${turn.id}-reply`}>
        <Txt as="p" variant="body-sm" tone="ink">
          {turn.reply}
        </Txt>
      </MessageScrollerItem>
    )}
  </div>
);

const StandInComposer = ({ children }: { children?: ReactNode }) => (
  <div className={`${raisedSurfaceStyle} flex items-center justify-between gap-2 rounded-[22px] py-2 ps-4 pe-2`}>
    <Txt variant="body-sm" tone="muted">
      Ask Mastra Code
    </Txt>
    {children}
  </div>
);

const liveTurn = (canvasElement: HTMLElement) => {
  const turn = canvasElement.querySelector<HTMLElement>(`[data-slot="chat-shell-turn"][data-turn="${liveTurnId}"]`);
  if (!turn) throw new Error('Expected the live turn');
  return turn;
};

// `holdsRoom` keeps 70cqh open. The shell is an inline-size container, so the height resolves against the frame.
const roomHeight = () => Math.floor(window.innerHeight * 0.7);

/** Studio: no bar, one transcript column, the live turn holding room under the sent message while the run answers. */
function StudioThread({ initiallyRunning }: { initiallyRunning: boolean }) {
  const [running, setRunning] = useState(initiallyRunning);
  return (
    <div className="flex h-dvh flex-col bg-background">
      <ChatShell className="h-full" scroller={{ autoScroll: true, defaultScrollPosition: 'last-anchor' }}>
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Transcript className="flex-1">
                <div className="flex flex-1 flex-col gap-4 py-4">
                  {conversation.map((turn, index) => {
                    const isLiveTurn = index === conversation.length - 1;
                    return (
                      <ChatShell.Turn
                        key={turn.id}
                        data-turn={turn.id}
                        opensTurn
                        holdsRoom={isLiveTurn && running && index > 0}
                      >
                        <TurnMessages turn={turn} />
                      </ChatShell.Turn>
                    );
                  })}
                </div>
              </ChatShell.Transcript>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.ScrollButton busy={running} />
              <ChatShell.Column composer>
                <StandInComposer>
                  {running && (
                    <Button size="sm" onClick={() => setRunning(false)}>
                      Stop
                    </Button>
                  )}
                </StandInComposer>
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </div>
  );
}

/**
 * Studio while an agent answers: every user message opens a turn, and the last one holds 70% of the frame open
 * under it, so the sent message rests near the top and the reply streams into room that is already there.
 */
export const LiveTurnHoldsRoom: Story = {
  render: () => <StudioThread initiallyRunning />,
  play: async ({ canvasElement }) => {
    const turns = Array.from(canvasElement.querySelectorAll<HTMLElement>('[data-slot="chat-shell-turn"]'));
    await expect(turns).toHaveLength(conversation.length);
    for (const turn of turns) await expect(turn).toHaveAttribute('data-opens-turn', 'true');
    const live = liveTurn(canvasElement);
    await expect(live).toHaveAttribute('data-holds-room', 'true');
    for (const turn of turns.filter(turn => turn !== live)) await expect(turn).not.toHaveAttribute('data-holds-room');
    await waitFor(() => expect(live.getBoundingClientRect().height).toBeGreaterThanOrEqual(roomHeight()));
    await expect(canvasElement.querySelector('[data-slot="message-scroller-button"]')).toHaveAttribute(
      'data-busy',
      'true',
    );
  },
};

/** The run ends (here, Stop): the live turn lets its room go through a slow drift instead of snapping shut. */
export const RunEndsReleasesRoom: Story = {
  render: () => <StudioThread initiallyRunning />,
  play: async ({ canvasElement }) => {
    const live = liveTurn(canvasElement);
    await waitFor(() => expect(live.getBoundingClientRect().height).toBeGreaterThanOrEqual(roomHeight()));
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Stop' }));
    await expect(live).not.toHaveAttribute('data-holds-room');
    await expect(canvasElement.querySelector('[data-slot="message-scroller-button"]')).toHaveAttribute(
      'data-busy',
      'false',
    );
    // Still releasing a moment later: the drift outlasts the scroller's trip. With reduced motion it closes at once.
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const drift = live
        .getAnimations()
        .find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'min-height');
      if (!drift) throw new Error('Expected the room to close through a transition');
      drift.currentTime = 150;
      await expect(live.getBoundingClientRect().height).toBeGreaterThan(window.innerHeight * 0.35);
    }
    await waitFor(() => expect(live.getBoundingClientRect().height).toBeLessThan(window.innerHeight * 0.35), {
      timeout: 3000,
    });
  },
};

/**
 * Factory reopening a session mid-run: the restored live turn takes its room at once, with no transition, so the
 * transcript does not slide under the reader while history loads.
 */
export const RestoredMidRun: Story = {
  render: () => (
    <div className="flex h-dvh flex-col bg-background">
      <ChatShell appear className="flex-1 [--chat-gutter:0.25rem]" scroller={{ autoScroll: true }}>
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content role="region" aria-label="Conversation" flush headroom>
              <ChatShell.Transcript className="flex-1">
                {conversation.map((turn, index) => {
                  const isLiveTurn = index === conversation.length - 1;
                  return (
                    <ChatShell.Turn
                      key={turn.id}
                      data-turn={turn.id}
                      opensTurn
                      holdsRoom={isLiveTurn}
                      restored={isLiveTurn}
                    >
                      <div className="py-3">
                        <TurnMessages turn={turn} />
                      </div>
                    </ChatShell.Turn>
                  );
                })}
              </ChatShell.Transcript>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.ScrollButton aria-label="Jump to latest message" busy />
              <ChatShell.Column composer>
                <StandInComposer />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const live = liveTurn(canvasElement);
    await expect(live).toHaveAttribute('data-holds-room', 'true');
    await expect(getComputedStyle(live).transitionProperty).toBe('none');
    // No waiting: the room is there on the first frame.
    await expect(live.getBoundingClientRect().height).toBeGreaterThanOrEqual(roomHeight());
    await expect(within(canvasElement).getByRole('button', { name: 'Jump to latest message' })).toHaveAttribute(
      'data-busy',
      'true',
    );
  },
};

/**
 * Studio scrolled to the top of a long thread while older messages load: a busy `ChatShell.Column` stands in above
 * the transcript, on the same reading column.
 */
export const LoadingOlderMessages: Story = {
  render: () => (
    <div className="flex h-dvh flex-col bg-background">
      <ChatShell className="h-full" scroller={{ autoScroll: true, preserveScrollOnPrepend: true }}>
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Column aria-busy="true" aria-label="Loading older messages">
                <div className="flex flex-col gap-2 py-3">
                  <SkeletonText className="w-2/3" />
                  <SkeletonText className="w-1/2" />
                  <SkeletonText className="w-3/5" />
                </div>
              </ChatShell.Column>
              <ChatShell.Transcript data-testid="transcript" className="flex-1">
                <div className="flex flex-1 flex-col gap-4 py-4">
                  {conversation.slice(0, 2).map(turn => (
                    <ChatShell.Turn key={turn.id} data-turn={turn.id} opensTurn>
                      <TurnMessages turn={turn} />
                    </ChatShell.Turn>
                  ))}
                </div>
              </ChatShell.Transcript>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.ScrollButton />
              <ChatShell.Column composer>
                <StandInComposer />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const loading = within(canvasElement).getByLabelText('Loading older messages');
    await expect(loading).toHaveAttribute('aria-busy', 'true');
    const transcript = within(canvasElement).getByTestId('transcript');
    // Both regions share the reading column.
    await expect(loading.getBoundingClientRect().left).toBe(transcript.getBoundingClientRect().left);
    await expect(loading.getBoundingClientRect().width).toBe(transcript.getBoundingClientRect().width);
  },
};

/** Factory's page header floats over the top of the shell; the host sets `--chat-header-room` to its height. */
function FloatingHeaderPage({ secondaryBar }: { secondaryBar?: ReactNode }) {
  return (
    <div className="relative flex h-dvh flex-col bg-background" style={chatHeaderStyle}>
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 ps-3 pt-(--chat-header-top)">
        <header data-testid="floating-header" className="flex h-header-default items-center">
          <div className={headerCapsuleClass}>
            <Txt as="h1" variant="label" tone="ink" className="mx-3">
              Fix the refund tool
            </Txt>
          </div>
        </header>
      </div>
      <ChatShell appear className="flex-1 [--chat-gutter:0.25rem]" scroller={{ autoScroll: true }}>
        {secondaryBar && <ChatShell.Bar className="not-empty:mt-(--chat-header-room)">{secondaryBar}</ChatShell.Bar>}
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content role="region" aria-label="Conversation" flush headroom>
              <ChatShell.Transcript className="flex-1">
                {conversation.slice(0, 1).map(turn => (
                  <ChatShell.Turn key={turn.id} data-turn={turn.id} opensTurn>
                    <div className="py-3">
                      <TurnMessages turn={turn} />
                    </div>
                  </ChatShell.Turn>
                ))}
              </ChatShell.Transcript>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.ScrollButton aria-label="Jump to latest message" />
              <ChatShell.Column composer>
                <StandInComposer />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
    </div>
  );
}

/** Where the first turn sits with the thread at its start: on a short screen it opens scrolled to its end. */
const firstTurnTop = (canvasElement: HTMLElement) => {
  const viewport = canvasElement.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
  const turn = canvasElement.querySelector<HTMLElement>('[data-slot="chat-shell-turn"]');
  if (!viewport || !turn) throw new Error('Expected a turn in the chat scroll viewport');
  return turn.getBoundingClientRect().top + viewport.scrollTop;
};

/** `headroom` clears the floating header, then leaves 24px of air above the first message. */
export const UnderFloatingHeader: Story = {
  render: () => <FloatingHeaderPage />,
  play: async ({ canvasElement }) => {
    const header = within(canvasElement).getByTestId('floating-header');
    const headerRoom = parseFloat(getComputedStyle(header).getPropertyValue('--chat-header-room'));
    await expect(headerRoom).toBeGreaterThan(0);
    await expect(firstTurnTop(canvasElement)).toBe(headerRoom + 24);
    await expect(firstTurnTop(canvasElement)).toBeGreaterThan(header.getBoundingClientRect().bottom);
  },
};

/**
 * A secondary bar (Factory's goal bar) sits below the floating header itself, so under a non-empty
 * `ChatShell.Bar` the content keeps only its 24px.
 */
export const UnderFloatingHeaderWithBar: Story = {
  render: () => (
    <FloatingHeaderPage
      secondaryBar={
        <ChatShell.Column>
          <div data-testid="secondary-bar" className="py-2">
            <Notice variant="info">Goal: refunds over $500 need a manager&apos;s approval.</Notice>
          </div>
        </ChatShell.Column>
      }
    />
  ),
  play: async ({ canvasElement }) => {
    const header = within(canvasElement).getByTestId('floating-header');
    const bar = within(canvasElement).getByTestId('secondary-bar');
    await expect(bar.getBoundingClientRect().top).toBeGreaterThanOrEqual(header.getBoundingClientRect().bottom);
    await expect(firstTurnTop(canvasElement) - bar.getBoundingClientRect().bottom).toBe(24);
  },
};
