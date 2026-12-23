// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type { KnowledgeExplorerSequenceItem } from '../KnowledgePageExplorer';
import { KnowledgeSequencePreviewCard } from '../KnowledgeSequencePreview';

function page(id: string, parentId: string | null, extra: Partial<KnowledgePagePayload> = {}): KnowledgePagePayload {
  return {
    id,
    scopeId: parentId === null ? id : 'org',
    parentId,
    isScope: parentId === null,
    position: 'a0',
    name: id,
    version: 1,
    createdBy: { author: 'host' },
    updatedBy: { author: 'host' },
    createdAt: '2026-10-28T00:00:00.000Z',
    updatedAt: '2026-10-28T00:00:00.000Z',
    ...extra,
  };
}

function item(id: string, extra: Partial<KnowledgeExplorerSequenceItem> = {}): KnowledgeExplorerSequenceItem {
  return {
    id,
    sequenceId: 'runbook',
    externalId: id,
    occurredAt: null,
    writtenAt: '2026-11-01T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    position: id,
    type: null,
    title: id,
    body: null,
    links: [],
    properties: null,
    pageId: null,
    version: 1,
    writtenBy: 'agent',
    ...extra,
  };
}

// The seed's refund runbook: 7 items in order, the child page placed as the 7th.
const runbook = page('runbook', 'org', {
  name: 'Refund runbook',
  childCount: 1,
  sequence: { orderBy: 'position', itemCount: 7 },
});

const steps = ['Check the order', 'Under 90 days', 'Issue it', 'Mark pending', 'Tell the customer'].map(
  (title, index) => item(`s${index + 1}`, { title }),
);

describe('KnowledgeSequencePreviewCard docked under the graph', () => {
  it('shows 3 rows so it fits a short window, counts the rest, and hides its rows on request', async () => {
    renderWithProviders(
      <KnowledgeSequencePreviewCard
        sequence={runbook}
        preview={{ orderBy: 'position', items: steps, itemCount: 7 }}
        onOpenItem={() => {}}
        onOpenList={() => {}}
      />,
    );
    const card = screen.getByTestId('knowledge-sequence-card');
    expect(within(card).getAllByTestId('knowledge-sequence-card-item')).toHaveLength(3);
    expect(within(card).getByTestId('knowledge-sequence-more-count').textContent).toBe('4 more');
    await userEvent.click(within(card).getByRole('button', { name: 'Hide items' }));
    expect(within(card).queryAllByTestId('knowledge-sequence-card-item')).toHaveLength(0);
    expect(within(card).getByText('7 items')).toBeTruthy();
    await userEvent.click(within(card).getByRole('button', { name: 'Show items' }));
    expect(within(card).getAllByTestId('knowledge-sequence-card-item')).toHaveLength(3);
  });
});
