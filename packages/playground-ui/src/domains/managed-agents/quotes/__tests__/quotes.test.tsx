// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPLY, SECOND } from '@/ds/components/ai/annotations/__tests__/annotating-chat';
import {
  annotate,
  cleanUpAnnotationTests,
  dragSelect,
  markers,
  recordScrollIntoView,
  renderChat,
  textNode,
  typeAndSend,
} from '@/ds/components/ai/annotations/__tests__/annotations-test-fixture';
import type { RenderedChat } from '@/ds/components/ai/annotations/__tests__/annotations-test-fixture';

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
});
afterEach(cleanUpAnnotationTests);

const quoteRows = () => within(screen.getByRole('list', { name: 'Quotes' })).getAllByRole('listitem');

describe('quotes in the managed-agents chat', () => {
  let chat: RenderedChat;

  describe('when the person copies selected text', () => {
    beforeEach(async () => {
      chat = renderChat({ quotes: true });
      dragSelect([textNode(SECOND), 'Soft '.length], [textNode(SECOND), 'Soft rows'.length]);
      fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    });

    it('puts the text on the clipboard, says so, then closes the toolbar', async () => {
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('rows'));
      expect(await screen.findByRole('button', { name: 'Selection copied' })).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selected text' })).toBeNull(), {
        timeout: 3000,
      });
    });

    it('still copies when the page has lost its selection', async () => {
      // The toolbar can outlive the document's selection (focus moved, the page cleared it).
      document.getSelection()?.removeAllRanges();
      writeText.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /Copy|Selection copied/ }));

      await waitFor(() => expect(writeText).toHaveBeenCalledWith('rows'));
    });

    it('stays open for the same words selected somewhere else meanwhile', async () => {
      await screen.findByRole('button', { name: 'Selection copied' });
      // "rows" in another paragraph: the same text as a copy of "rows" here would be, in a different place.
      dragSelect([textNode(REPLY), 'Open '.length], [textNode(REPLY), 'Open rows'.length]);
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(screen.getByRole('toolbar', { name: 'Selected text' })).toBeTruthy();
      expect(document.getSelection()?.toString()).toBe('rows');
    });

    it('adds nothing to the chat', () => {
      expect(screen.queryByRole('list', { name: 'Quotes' })).toBeNull();
      typeAndSend('Just this');
      expect(chat.sent).toEqual(['Just this']);
    });
  });

  describe('when the person adds two passages to the chat', () => {
    beforeEach(async () => {
      chat = renderChat({ quotes: true });
      await annotate(SECOND, 'Soft rows'.length);
      await annotate(REPLY, 'Open rows'.length);
    });

    it('lists each on its own line in the composer, in the order added, with no count chip', () => {
      expect(quoteRows().map(row => row.textContent)).toEqual(['“Soft rows”', '“Open rows”']);
      expect(screen.queryByRole('button', { name: /annotation/ })).toBeNull();
    });

    it('calls the transcript bubbles quotes', () => {
      expect(markers().map(marker => marker.getAttribute('aria-label'))).toEqual(['Quote 1', 'Quote 2']);
    });

    it('shows a comment after its quote', async () => {
      const [first] = markers();
      if (!first) throw new Error('No quote bubble');
      fireEvent.click(first);
      fireEvent.change(await screen.findByRole('textbox', { name: 'Comment on quote 1' }), {
        target: { value: 'too faint?' },
      });

      expect(quoteRows()[0]?.textContent).toBe('“Soft rows”too faint?');
    });

    it('scrolls to a quote’s passage when the person clicks it', () => {
      const scrolled = recordScrollIntoView();
      fireEvent.click(screen.getByRole('button', { name: '“Open rows”' }));

      expect(scrolled.map(element => element.textContent)).toEqual([REPLY]);
    });

    it('sends them the way annotations are sent', () => {
      typeAndSend('Which?');
      expect(chat.sent).toEqual(['1. > Soft rows\n\n2. > Open rows\n\nWhich?']);
    });

    describe('when the person removes the first one', () => {
      beforeEach(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Remove quote 1' }));
      });

      it('keeps the other in the composer and drops this one from the message', () => {
        expect(quoteRows().map(row => row.textContent)).toEqual(['“Open rows”']);
        typeAndSend('Only this');
        expect(chat.sent).toEqual(['1. > Open rows\n\nOnly this']);
      });
    });
  });

  describe('when the person copies from the keyboard', () => {
    it('hands focus back to the conversation it came from', async () => {
      const user = userEvent.setup();
      renderChat({ quotes: true });
      const conversation = screen.getByRole('region', { name: 'Conversation' });
      conversation.focus();
      dragSelect([textNode(REPLY), 0], [textNode(REPLY), 'Open rows'.length]);
      await screen.findByRole('button', { name: 'Add to chat' });

      await user.tab();
      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' }));
      await user.keyboard('{Enter}');

      await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selected text' })).toBeNull(), {
        timeout: 3000,
      });
      expect(document.activeElement).toBe(conversation);
    });
  });
});
