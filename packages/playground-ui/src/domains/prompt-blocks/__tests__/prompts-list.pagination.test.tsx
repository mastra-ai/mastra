// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PromptsList } from '..';
import { TestLinkProvider } from '@/test/link-provider';
import { renderWithProviders } from '@/test/render';

const renderList = (page: number, pageCount: number, onPageChange = vi.fn()) =>
  renderWithProviders(
    <TestLinkProvider>
      <PromptsList promptBlocks={[]} isLoading={false} page={page} pageCount={pageCount} onPageChange={onPageChange} />
    </TestLinkProvider>,
  );

describe('PromptsList pagination', () => {
  it('shows no pager when everything fits on the first page', () => {
    renderList(0, 1);

    expect(screen.queryByRole('navigation', { name: 'Prompt pages' })).toBeNull();
  });

  it('keeps a way back when the total shrinks while a later page is open', () => {
    const onPageChange = vi.fn();
    renderList(1, 1, onPageChange);

    fireEvent.click(screen.getByRole('button', { name: 'Prev' }));

    expect(onPageChange).toHaveBeenCalledWith(0);
  });
});
