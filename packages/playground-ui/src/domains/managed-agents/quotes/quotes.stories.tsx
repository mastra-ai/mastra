import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { ComposerQuoteList } from './composer-quote-list';
import { ComposerQuotes, TranscriptQuotes } from './quotes';
import { ChatAnnotationsProvider, useChatAnnotations } from '@/ds/components/ai/annotations/chat-annotations';
import { formatAnnotatedMessage } from '@/ds/components/ai/annotations/format-annotated-message';
import { Button } from '@/ds/components/Button';
import { ChatShell } from '@/ds/components/ChatShell';
import {
  Composer,
  ComposerActions,
  ComposerActionsEnd,
  ComposerBox,
  ComposerInput,
  ComposerRing,
} from '@/ds/components/Composer';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { Message } from '@/ds/components/Message';
import { Txt } from '@/ds/components/Txt';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';

const REPLY = `Posted to **#random**: APPROVAL-SNAP-1.

The fix is in Platform's own code, so it doesn't depend on a bump.`;

function QuotingChat() {
  const { annotations, takeAnnotations } = useChatAnnotations();
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<string>();
  const empty = !draft.trim() && annotations.length === 0;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <ChatShell className="h-[28rem]">
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Transcript className="flex-1">
                <TranscriptQuotes />
                <div className="flex flex-col gap-4 py-4">
                  <Message from="user">Post this message: APPROVAL-SNAP-1</Message>
                  <Message from="assistant">
                    <MarkdownRenderer>{REPLY}</MarkdownRenderer>
                  </Message>
                </div>
              </ChatShell.Transcript>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.Column>
                <Composer
                  aria-label="Message composer"
                  onSubmit={event => {
                    event.preventDefault();
                    if (empty) return;
                    setSent(formatAnnotatedMessage(draft, takeAnnotations()));
                    setDraft('');
                  }}
                >
                  <ComposerRing>
                    <ComposerBox>
                      <ComposerQuotes />
                      <ComposerInput
                        aria-label="Message"
                        placeholder="Enter your message"
                        value={draft}
                        onChange={event => setDraft(event.target.value)}
                      />
                      <ComposerActions>
                        <ComposerActionsEnd>
                          <Button type="submit" size="icon-md" tooltip="Send" disabled={empty}>
                            <IconArrowUp />
                          </Button>
                        </ComposerActionsEnd>
                      </ComposerActions>
                    </ComposerBox>
                  </ComposerRing>
                </Composer>
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
        </ChatShell.Stage>
      </ChatShell>
      {sent && (
        <div className="flex flex-col gap-2">
          <Txt variant="caption" tone="muted">
            The agent receives
          </Txt>
          <pre className="whitespace-pre-wrap">{sent}</pre>
        </div>
      )}
    </div>
  );
}

const meta: Meta<typeof TranscriptQuotes> = {
  title: 'Managed Agents/Quotes',
  component: TranscriptQuotes,
  parameters: {
    layout: 'padded',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
    docs: {
      description: {
        component:
          "The managed-agents chat's take on `TranscriptAnnotations` and `ComposerAnnotations`, passed to the chat as its `transcriptAnnotations` and `composerAnnotations` slots. Selecting text in a reply offers Add to chat and Copy. Add to chat quotes the passage in the composer, one line per quote with its comment after it; clicking a quote scrolls to its passage, and its remove button shows on hover or focus. Copy puts the selected text on the clipboard. The numbered bubbles, their comment cards and the message the agent receives are the same as annotations, called quotes.",
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof TranscriptQuotes>;

/** Select part of a reply to quote it. */
export const SelectAndQuote: Story = {
  render: () => (
    <ChatAnnotationsProvider>
      <QuotingChat />
    </ChatAnnotationsProvider>
  ),
};

/** Quotes waiting to go with the next message. */
export const WaitingQuotes: Story = {
  render: () => {
    const offPage = { element: document.createElement('p'), start: 0, end: 0, text: '', textBefore: '', textAfter: '' };
    return (
      <Composer aria-label="Message composer" className="mx-auto w-full max-w-3xl">
        <ComposerRing>
          <ComposerBox>
            <ComposerQuoteList
              quotes={[
                { id: 'fix', text: 'That fix is in', source: offPage, comment: 'in where' },
                {
                  id: 'bump',
                  text: "so it doesn't depend on a bump, which keeps it out of the alpha that ships at 16:00 UTC today and every one after it",
                  source: offPage,
                  comment: 'which bump',
                },
                { id: 'plain', text: 'Posted to #random: APPROVAL-SNAP-1', source: offPage },
              ]}
              onRemove={() => {}}
            />
            <ComposerInput aria-label="Message" placeholder="Enter your message" />
            <ComposerActions />
          </ComposerBox>
        </ComposerRing>
      </Composer>
    );
  },
};
