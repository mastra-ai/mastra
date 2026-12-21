// @vitest-environment jsdom
import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';

import { PromptsList } from '../index';
import { expectArrowNavigation, expectRovingTabindex, interactiveRows } from '@/test/keyboard';
import { TestLinkProvider } from '@/test/link-provider';
import { renderWithProviders } from '@/test/render';

const promptBlock = (id: string, name: string, description: string): StoredPromptBlockResponse => ({
  id,
  status: 'published',
  activeVersionId: `${id}-v1`,
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-17T00:00:00.000Z',
  name,
  description,
  content: '',
});

const promptBlocks = [
  promptBlock('block-a', 'Greeting', 'Says hello'),
  promptBlock('block-b', 'Summary', 'Summarizes text'),
  promptBlock('block-c', 'Refusal', 'Politely declines'),
];

const renderList = () =>
  renderWithProviders(
    <TestLinkProvider>
      <PromptsList promptBlocks={promptBlocks} />
    </TestLinkProvider>,
  );

describe('PromptsList keyboard navigation', () => {
  it('applies a roving tabindex to prompt-block rows', () => {
    renderList();

    const rows = interactiveRows();
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.tagName === 'A')).toBe(true);
    expectRovingTabindex(rows);
  });

  it('moves focus with ArrowDown/ArrowUp and jumps with Home/End', () => {
    renderList();

    expectArrowNavigation(interactiveRows());
  });

  it('keeps row links navigable (href preserved on the focus target)', () => {
    renderList();

    expect(interactiveRows().map(row => row.getAttribute('href'))).toEqual([
      '/cms/prompt-blocks/block-a',
      '/cms/prompt-blocks/block-b',
      '/cms/prompt-blocks/block-c',
    ]);
  });
});
