import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, within } from 'storybook/test';

import { Button } from '../Button';
import { Card, CardContent } from '../Card';
import { Message } from '../Message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from './message-scroller';

type DemoMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
};

const initialMessages: DemoMessage[] = [
  { id: 'user-1', role: 'user', text: 'Summarize the latest production traces.' },
  { id: 'assistant-1', role: 'assistant', text: 'I found 126 traces. Three failed during tool execution.' },
  { id: 'user-2', role: 'user', text: 'Which tool caused those failures?' },
  {
    id: 'assistant-2',
    role: 'assistant',
    text: 'All three came from web-search after the provider returned rate limits.',
  },
  { id: 'user-3', role: 'user', text: 'Show me the affected run IDs.' },
  { id: 'assistant-3', role: 'assistant', text: 'The affected runs are run_8f3a, run_9c12, and run_b772.' },
];

const meta: Meta<typeof MessageScroller> = {
  title: 'Design System/Layout/MessageScroller',
  component: MessageScroller,
  parameters: {
    layout: 'centered',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
    docs: {
      description: {
        component:
          'The scrolling area of a conversation. It keeps your place when older messages load above, and its button takes you back to the latest one.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof MessageScroller>;

function MessageScrollerDemo({ autoScroll = false }: { autoScroll?: boolean }) {
  const [messages, setMessages] = useState(initialMessages);
  const [busy, setBusy] = useState(false);

  const addTurn = () => {
    const turn = messages.filter(message => message.role === 'user').length + 1;
    setMessages(current => [
      ...current,
      { id: `user-${turn}`, role: 'user', text: `Follow-up question ${turn}` },
      { id: `assistant-${turn}`, role: 'assistant', text: 'A new answer arrived and extended the conversation.' },
    ]);
  };

  const prependHistory = () => {
    setMessages(current => [
      {
        id: `user-older-${current.length}`,
        role: 'user',
        text: 'An older question loaded above the current reading position.',
      },
      { id: `assistant-older-${current.length}`, role: 'assistant', text: 'Its earlier answer stays paired with it.' },
      ...current,
    ]);
  };

  return (
    <div className="grid w-[min(34rem,calc(100vw-3rem))] gap-3">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={addTurn}>
          Add turn
        </Button>
        <Button size="sm" variant="ghost" onClick={prependHistory}>
          Load older history
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={busy} onClick={() => setBusy(current => !current)}>
          {busy ? 'Stop reply' : 'Stream reply'}
        </Button>
      </div>
      <MessageScrollerProvider autoScroll={autoScroll} defaultScrollPosition="end" preserveScrollOnPrepend>
        <Card className="h-96">
          <CardContent className="h-full">
            <MessageScroller>
              <MessageScrollerViewport aria-label="Conversation messages">
                <MessageScrollerContent>
                  {messages.map(message => (
                    <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === 'user'}>
                      <Message from={message.role} flush>
                        {message.text}
                      </Message>
                    </MessageScrollerItem>
                  ))}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton busy={busy} />
            </MessageScroller>
          </CardContent>
        </Card>
      </MessageScrollerProvider>
    </div>
  );
}

/** A new turn scrolls into view, and loading older history keeps your place. */
export const Conversation: Story = {
  render: () => <MessageScrollerDemo />,
  play: async ({ canvasElement }) => {
    const viewport = canvasElement.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!viewport) throw new Error('Expected the conversation scroll viewport');
    const style = getComputedStyle(viewport);
    await expect(style.overscrollBehaviorX).toBe('auto');
    await expect(style.overscrollBehaviorY).toBe('contain');
  },
};

/** With `autoScroll`, the view also stays at the end while a reply grows. */
export const AutoFollow: Story = {
  render: () => <MessageScrollerDemo autoScroll />,
};

/** Nothing to scroll, so both buttons stay hidden. */
export const InactiveControls: Story = {
  render: () => (
    <MessageScrollerProvider>
      <MessageScroller className="h-80 w-64">
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <p className="p-4 text-body">A short conversation fits without scrolling.</p>
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton direction="start" />
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  ),
  play: async ({ canvasElement }) => {
    const stage = canvasElement.querySelector('[data-slot="message-scroller"]');
    if (!stage) throw new Error('Conversation must render inside a stage');
    const bounds = stage.getBoundingClientRect();
    await expect(getComputedStyle(stage).overflow).toBe('visible');
    for (const name of ['Scroll to start', 'Scroll to end']) {
      const button = within(canvasElement).getByRole('button', { name });
      const buttonBounds = button.getBoundingClientRect();
      await expect(button).toHaveAttribute('data-active', 'false');
      await expect(buttonBounds.top).toBeGreaterThanOrEqual(bounds.top);
      await expect(buttonBounds.bottom).toBeLessThanOrEqual(bounds.bottom);
      await expect(buttonBounds.left).toBeGreaterThanOrEqual(bounds.left);
      await expect(buttonBounds.right).toBeLessThanOrEqual(bounds.right);
    }
  },
};
