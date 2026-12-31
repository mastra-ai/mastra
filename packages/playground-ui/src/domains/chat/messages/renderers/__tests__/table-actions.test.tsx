// @vitest-environment jsdom
import type { TextPart } from '@mastra/react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssistantTextPartRenderer } from '../assistant-text-part-renderer';
import { UserTextPartRenderer } from '../user-text-part-renderer';

const text = '| Name |\n| --- |\n| Tokyo |';
const part: TextPart = { type: 'text', text, state: 'done' };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Message table actions', () => {
  describe('when an assistant text segment is finished', () => {
    it('copies its table as markdown', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(<AssistantTextPartRenderer part={part} />);
      fireEvent.click(screen.getByRole('button', { name: 'Copy table as markdown' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
    });
  });

  describe('when an assistant text segment is streaming', () => {
    it('offers no action on the table being written', () => {
      render(<AssistantTextPartRenderer part={{ ...part, state: 'streaming' }} />);
      expect(screen.getByRole('table')).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
    });
  });

  describe('when finished text is still being revealed', () => {
    it('waits for the reveal to finish before offering table actions', () => {
      const { rerender } = render(<AssistantTextPartRenderer part={part} revealing />);
      expect(screen.queryByRole('button')).toBeNull();
      rerender(<AssistantTextPartRenderer part={part} revealing={false} />);
      expect(screen.getByRole('button', { name: 'Copy table as markdown' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Download CSV' })).toBeTruthy();
    });
  });

  describe('when a user message contains a table', () => {
    it('offers the same actions as in a reply', () => {
      render(<UserTextPartRenderer part={part} />);
      expect(screen.getByRole('table').textContent).toContain('Tokyo');
      expect(screen.getByRole('button', { name: 'Copy table as markdown' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Download CSV' })).toBeTruthy();
    });
  });
});
