import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { AnnotationCommentCard } from '../annotation-comment-card';
import { ChatAnnotationsProvider, useChatAnnotations } from '../chat-annotations';
import type { ChatAnnotation } from '../chat-annotations';
import { ComposerAnnotationList } from '../composer-annotation-list';
import { ComposerAnnotations } from '../composer-annotations';
import { formatAnnotatedMessage } from '../format-annotated-message';
import { TranscriptAnnotations } from '../transcript-annotations';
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

const REPLY = `I'd lean toward **Open rows** for that DataList-without-a-container feel.

Built two opt-in explorations:

- **Open rows:** no frame or lines; subtle rounded hover and selection.
- **Soft rows:** faint rounded backgrounds with small gaps.`;

const FOLLOW_UP = `Opened the pull request with the approved styling for Factory and Studio.

128 tests and browser checks passed. Existing dependency issues still block the full typecheck and lint.`;

function AnnotatingChat() {
  const { annotations, takeAnnotations } = useChatAnnotations();
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState<string>();
  const empty = !draft.trim() && annotations.length === 0;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <ChatShell className="h-[32rem]">
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Transcript className="flex-1">
                <TranscriptAnnotations />
                <div className="flex flex-col gap-4 py-4">
                  <Message from="user">Can we make the tables look more like a DataList without its container?</Message>
                  <Message from="assistant">
                    <MarkdownRenderer>{REPLY}</MarkdownRenderer>
                  </Message>
                  <Message from="user">Ok perfect, let's open up a PR for it please</Message>
                  <Message from="assistant">
                    <MarkdownRenderer>{FOLLOW_UP}</MarkdownRenderer>
                  </Message>
                  <Message from="user">Can you also check the dark theme?</Message>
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
                      <ComposerAnnotations />
                      <ComposerInput
                        aria-label="Message"
                        placeholder="Ask about the annotations"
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

const meta: Meta<typeof TranscriptAnnotations> = {
  title: 'AI/Annotations',
  component: TranscriptAnnotations,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Annotate parts of the transcript for the next message, the same way in Studio and Factory. Mount `ChatAnnotationsProvider` once per conversation, below whatever remounts when the thread changes. Inside a `ChatShell`, render `TranscriptAnnotations` in `ChatShell.Transcript` and `ComposerAnnotations` at the top of `ComposerBox`; adding an annotation focuses the `ComposerInput` in `ChatShell.Dock`. When sending, `takeAnnotations()` hands the waiting annotations to `formatAnnotatedMessage`, and `restoreAnnotations` puts them back if the message fails. In the transcript, Add to chat floats over text selected inside one message: a drag that runs past the message is trimmed back to it, and a selection that reaches a second message offers nothing. Each annotation gets a numbered comment bubble at the end of its passage and tints it; hovering a bubble deepens the tint, and clicking it opens a card to comment on the passage or remove it. The composer chip opens the numbered list, to find or remove each one. The agent receives a numbered Markdown list, each passage quoted with its comment, then the typed text.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof TranscriptAnnotations>;

export const SelectAndAdd: Story = {
  render: () => (
    <ChatAnnotationsProvider>
      <AnnotatingChat />
    </ChatAnnotationsProvider>
  ),
};

const PULL_REQUEST = 'Opened the pull request';
const CHECKS = '128 tests and browser checks passed.';

/** Selects a passage the way a drag over it does. */
const selectPassage = (canvasElement: HTMLElement, passage: string) => {
  const node = within(canvasElement).getByText(new RegExp(`^${passage}`)).firstChild;
  if (!node) throw new Error(`"${passage}" has no text node`);
  const { ownerDocument } = canvasElement;
  const range = ownerDocument.createRange();
  range.setStart(node, 0);
  range.setEnd(node, passage.length);
  const selection = ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
};

const addToChat = async (canvasElement: HTMLElement, passage: string) => {
  const body = within(canvasElement.ownerDocument.body);
  selectPassage(canvasElement, passage);
  await userEvent.click(await body.findByRole('button', { name: 'Add to chat' }));
  await waitFor(() => expect(body.queryByRole('button', { name: 'Add to chat' })).not.toBeInTheDocument());
};

/** Selecting text inside one message offers Add to chat over it. */
export const SelectedText: Story = {
  ...SelectAndAdd,
  play: async ({ canvasElement }) => {
    selectPassage(canvasElement, CHECKS);
    const toolbar = await within(canvasElement.ownerDocument.body).findByRole('toolbar', { name: 'Selected text' });
    await expect(within(toolbar).getByRole('button', { name: 'Add to chat' })).toBeInTheDocument();
  },
};

/** Each passage is tinted and numbered in the order it was added, and the composer counts them. */
export const AddedPassages: Story = {
  ...SelectAndAdd,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await addToChat(canvasElement, CHECKS);
    await addToChat(canvasElement, PULL_REQUEST);
    await expect(await canvas.findByRole('button', { name: 'Annotation 1' })).toBeVisible();
    await expect(canvas.getByRole('button', { name: 'Annotation 2' })).toBeVisible();
    await expect(canvas.getByRole('button', { name: '2 annotations' })).toBeVisible();
    await expect(canvas.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  },
};

/** A bubble opens its card. Once the passage has a comment, the bubble carries a dot. */
export const CommentOnPassage: Story = {
  ...SelectAndAdd,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await addToChat(canvasElement, CHECKS);
    await userEvent.click(await canvas.findByRole('button', { name: 'Annotation 1' }));
    const card = await within(canvasElement.ownerDocument.body).findByRole('dialog', { name: 'Annotation 1' });
    await userEvent.type(
      within(card).getByRole('textbox', { name: 'Comment on annotation 1' }),
      'Which browsers did you check?',
    );
    await expect(canvasElement.querySelector('[data-slot="annotation-marker"]')).toHaveAttribute(
      'aria-label',
      'Annotation 1, with a comment',
    );
  },
};

/** Sending hands the passages to the message as a numbered list ahead of what was typed, and clears them from the chat. */
export const SentWithMessage: Story = {
  ...SelectAndAdd,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await addToChat(canvasElement, CHECKS);
    await userEvent.type(canvas.getByRole('textbox', { name: 'Message' }), 'Did that include Safari?');
    await userEvent.click(canvas.getByRole('button', { name: 'Send' }));
    await expect((await canvas.findByText(/^1\. >/)).textContent).toBe(`1. > ${CHECKS}\n\nDid that include Safari?`);
    await expect(canvas.queryByRole('button', { name: /annotation/i })).not.toBeInTheDocument();
  },
};

const offPage = { element: document.createElement('p'), start: 0, end: 0, text: '', textBefore: '', textAfter: '' };

const openRows: ChatAnnotation = {
  id: 'open',
  text: 'Open rows: no frame or lines; subtle rounded hover and selection.',
  source: offPage,
  comment: 'Make this the default for chat tables.',
};

const softRows: ChatAnnotation = {
  id: 'soft',
  text: 'Soft rows: faint rounded backgrounds with small gaps, a quieter surface that still separates each record from the next one when the list grows long.\n\nA second paragraph that stays hidden behind the clamp.',
  source: offPage,
};

const onRemove = fn();

function WaitingComposer() {
  return (
    <Composer aria-label="Message composer" className="mx-auto w-full max-w-3xl">
      <ComposerRing>
        <ComposerBox>
          <ComposerAnnotationList annotations={[openRows, softRows]} onRemove={onRemove} />
          <ComposerInput aria-label="Message" placeholder="Ask about the annotations" />
          <ComposerActions />
        </ComposerBox>
      </ComposerRing>
    </Composer>
  );
}

export const WaitingAnnotations: Story = { render: () => <WaitingComposer /> };

/** The chip opens every waiting passage with its comment, each removable on its own or all at once. */
export const WaitingAnnotationsOpen: Story = {
  render: () => (
    <div className="flex h-[24rem] items-end">
      <WaitingComposer />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: '2 annotations' }));
    const body = within(canvasElement.ownerDocument.body);
    const list = await body.findByRole('list', { name: 'Annotations' });
    await expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await expect(within(list).getByText('Make this the default for chat tables.')).toBeInTheDocument();

    await userEvent.click(within(list).getByRole('button', { name: 'Remove annotation 2' }));
    await expect(onRemove).toHaveBeenLastCalledWith('soft');
    await userEvent.click(body.getByRole('button', { name: 'Remove all' }));
    await expect(onRemove.mock.calls.slice(1)).toEqual([['open'], ['soft']]);
  },
};

function EditableCard({ number, noun, annotation }: { number: number; noun?: string; annotation: ChatAnnotation }) {
  const [comment, setComment] = useState(annotation.comment ?? '');
  return (
    <AnnotationCommentCard
      annotation={{ ...annotation, comment }}
      number={number}
      noun={noun}
      onCommentChange={setComment}
      onRemove={onRemove}
      onDone={onDone}
    />
  );
}

const onDone = fn();

/** The card a bubble opens, before and after a comment. Managed agents call the passage a quote. */
export const CommentCards: Story = {
  render: () => (
    <div className="flex flex-wrap items-start gap-8">
      <div className="w-80">
        <EditableCard number={1} annotation={softRows} />
      </div>
      <div className="w-80">
        <EditableCard number={2} annotation={openRows} noun="Quote" />
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('textbox', { name: 'Comment on annotation 1' })).toHaveValue('');
    const comment = canvas.getByRole('textbox', { name: 'Comment on quote 2' });
    await expect(comment).toHaveValue('Make this the default for chat tables.');
    await userEvent.type(comment, '{Control>}{Enter}{/Control}');
    await expect(onDone).toHaveBeenCalledOnce();
  },
};
