import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect } from 'storybook/test';

import { Notice } from '../Notice';
import { Txt } from '../Txt';
import { ChatShell } from './index';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const meta: Meta<typeof ChatShell> = {
  title: 'Design System/Layout/ChatShell',
  component: ChatShell,
  parameters: { layout: 'fullscreen' },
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
