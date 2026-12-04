// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSequence,
  KnowledgeExplorerSequenceItem,
  KnowledgeExplorerSource,
  KnowledgeExplorerView,
} from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';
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

const org = page('org', null, { name: 'Acme', address: 'org:acme', childCount: 3 });
// The seed's refund runbook: 7 items in order, the child page placed as the 7th.
const runbook = page('runbook', 'org', {
  name: 'Refund runbook',
  childCount: 1,
  sequence: { orderBy: 'position', itemCount: 7 },
});
const approve = page('approve', 'runbook', { name: 'Approve the refund', childCount: 0 });
// A timeline with no child pages: opening it has no level to load.
const log = page('log', 'org', { name: 'Release log', childCount: 0, sequence: { orderBy: 'timeline', itemCount: 2 } });
const plain = page('plain', 'org', { name: 'Plain', body: 'Just a page', childCount: 0 });

const steps = ['Check the order', 'Under 90 days', 'Issue it', 'Mark pending', 'Tell the customer'].map(
  (title, index) => item(`s${index + 1}`, { title }),
);
const releases = [
  item('r2', { sequenceId: 'log', occurredAt: '2026-11-02T12:00:00.000Z', type: 'deploy', title: 'Deploy 1.84' }),
  item('r1', { sequenceId: 'log', occurredAt: '2026-11-01T12:00:00.000Z', title: 'Deploy 1.83' }),
];

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const idle: KnowledgeExplorerQueryState<never> = { isPending: false, isError: false, error: null };

function setup() {
  const previewCalls: Array<{ pageIds: string[]; limit: number }> = [];
  const levelParents = new Set<string | null>();
  const children: Record<string, KnowledgePagePayload[]> = { org: [runbook, log, plain], runbook: [approve] };
  const source: KnowledgeExplorerSource = {
    usePage: pageId => {
      if (!pageId) return idle;
      const target = [runbook, log, plain, approve].find(candidate => candidate.id === pageId);
      if (!target) return idle;
      // Like the server's page read: the sequence comes beside the page, not on it.
      const { sequence: _sequence, ...bare } = target;
      return ok({
        page: bare,
        notes: [],
        ancestors: [org],
        related: [],
        ...(target.sequence ? { sequence: { orderBy: target.sequence.orderBy } } : {}),
      });
    },
    useSearch: () => ({ data: { results: [] } }),
    useTreeLevels: requests =>
      requests.map(request => {
        levelParents.add(request.parentId);
        return ok({ pages: request.parentId === null ? [org] : (children[request.parentId] ?? []) });
      }),
    useSequence: () => [ok<KnowledgeExplorerSequence>({ items: [], nextCursor: null })],
    useSequencePreviews: (pageIds, limit) => {
      previewCalls.push({ pageIds, limit });
      return pageIds.map(id =>
        ok<KnowledgeExplorerSequence>(
          id === 'runbook' ? { items: steps, nextCursor: 'more' } : { items: releases, nextCursor: null },
        ),
      );
    },
  };
  return { source, previewCalls, levelParents };
}

const graph = { pages: [org, runbook, log, plain, approve], edges: [], pinnedIds: [], truncated: true };

function render(
  source: KnowledgeExplorerSource,
  options: {
    selectedPageId?: string | null;
    view?: KnowledgeExplorerView;
    onSelect?: (id: string | null) => void;
  } = {},
) {
  const onViewChange = vi.fn();
  renderWithProviders(
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={options.selectedPageId ?? 'plain'}
      onSelect={options.onSelect ?? (() => {})}
      view={options.view ?? 'page'}
      onViewChange={onViewChange}
    />,
  );
  return { onViewChange };
}

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const tree = () => within(screen.getByRole('tree', { name: 'Knowledge pages' }));
const rowTexts = () =>
  tree()
    .getAllByRole('treeitem')
    .map(row => row.textContent ?? '');

describe('KnowledgePageExplorer sequence previews in the tree', () => {
  it('lists the first 5 items of an opened position sequence, numbered, then N more and its child page once', async () => {
    const { source, previewCalls } = setup();
    render(source);
    await userEvent.click(tree().getByRole('button', { name: 'Expand Refund runbook' }));

    expect(previewCalls.at(-1)).toEqual({ pageIds: ['runbook'], limit: 5 });
    const items = tree().getAllByTestId('knowledge-tree-sequence-item');
    expect(items.map(row => row.textContent)).toEqual([
      '1Check the order',
      '2Under 90 days',
      '3Issue it',
      '4Mark pending',
      '5Tell the customer',
    ]);
    expect(
      within(tree().getByTestId('knowledge-tree-sequence-more')).getByTestId('knowledge-sequence-more-count')
        .textContent,
    ).toBe('2 more');
    // The child page is the 7th item: past the preview, so it renders below it as its normal row, once.
    expect(rowTexts().filter(text => text.includes('Approve the refund'))).toHaveLength(1);
    expect(rowTexts().findIndex(text => text.includes('Approve the refund'))).toBeGreaterThan(
      rowTexts().findIndex(text => text.includes('Open list')),
    );
  });

  it('keeps the chevron on a childless timeline and opens it without loading an empty level', async () => {
    const { source, levelParents } = setup();
    render(source);
    await userEvent.click(tree().getByRole('button', { name: 'Expand Release log' }));

    const items = tree().getAllByTestId('knowledge-tree-sequence-item');
    expect(items).toHaveLength(2);
    const [latest] = items;
    expect(latest?.textContent).toContain('deploy');
    expect(latest?.textContent).toContain('Deploy 1.84');
    expect(within(latest).getByTestId('knowledge-sequence-item-time')).toBeTruthy();
    expect(tree().queryByTestId('knowledge-sequence-item-slot')).toBeNull();
    // All of it is shown: no "more" row; the sequence's own row opens the list.
    expect(tree().queryByTestId('knowledge-tree-sequence-more')).toBeNull();
    expect(levelParents.has('log')).toBe(false);
    expect(tree().getByRole('button', { name: 'Collapse Release log' })).toBeTruthy();
  });

  it('opens the full list on the Page tab from an item or from N more, and moves through item rows by keyboard', async () => {
    const onSelect = vi.fn();
    const { source } = setup();
    const { onViewChange } = render(source, { onSelect });
    await userEvent.click(tree().getByRole('button', { name: 'Expand Refund runbook' }));

    await userEvent.click(tree().getByTestId('knowledge-tree-sequence-more'));
    expect(onSelect).toHaveBeenLastCalledWith('runbook');
    expect(onViewChange).toHaveBeenLastCalledWith('page');

    const [first, second] = tree().getAllByTestId('knowledge-tree-sequence-item');
    first?.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(second);
    await userEvent.keyboard('{ArrowLeft}');
    expect(document.activeElement?.textContent).toContain('Refund runbook');
  });

  it('opens a child page item as that page', async () => {
    const onSelect = vi.fn();
    const { source } = setup();
    source.useSequencePreviews = pageIds =>
      pageIds.map(() =>
        ok<KnowledgeExplorerSequence>({
          items: [item('page:approve', { title: 'Approve the refund', pageId: 'approve' }), ...steps.slice(0, 4)],
          nextCursor: null,
        }),
      );
    render(source, { onSelect });
    await userEvent.click(tree().getByRole('button', { name: 'Expand Refund runbook' }));
    // A loaded child page stands in its own slot as its normal row, numbered, and is not repeated below.
    const approveRows = tree()
      .getAllByRole('treeitem')
      .filter(row => row.textContent?.includes('Approve the refund'));
    expect(approveRows).toHaveLength(1);
    expect(within(approveRows[0]).getByTestId('knowledge-sequence-item-slot').textContent).toBe('1');
    expect(tree().getAllByTestId('knowledge-tree-sequence-item')).toHaveLength(4);
  });

  it('asks for no previews from a host that cannot list them, and shows a plain sequence row', () => {
    const { source } = setup();
    delete source.useSequencePreviews;
    render(source);
    expect(tree().queryByRole('button', { name: 'Expand Release log' })).toBeNull();
  });
});

describe('KnowledgePageExplorer sequence preview beside the graph', () => {
  it("shows a focused sequence's first items in the page panel, and opens its list", async () => {
    const onSelect = vi.fn();
    const { source, previewCalls } = setup();
    const { onViewChange } = render(source, { selectedPageId: 'runbook', view: 'graph', onSelect });

    expect(previewCalls.at(-1)).toEqual({ pageIds: ['runbook'], limit: 5 });
    const preview = await screen.findByTestId('knowledge-sequence-preview');
    expect(within(preview).getAllByTestId('knowledge-sequence-card-item')).toHaveLength(5);
    await userEvent.click(within(preview).getByTestId('knowledge-sequence-card-open-list'));
    expect(within(preview).getByTestId('knowledge-sequence-more-count').textContent).toBe('2 more');
    expect(onSelect).toHaveBeenLastCalledWith('runbook');
    expect(onViewChange).toHaveBeenLastCalledWith('page');
  });

  it.each([
    ['runbook', 'Ordered'],
    ['log', 'Timeline'],
  ])("names a %s page's kind in the panel from the read's sequence", async (pageId, label) => {
    const { source } = setup();
    render(source, { selectedPageId: pageId, view: 'page' });
    expect((await screen.findByTestId('knowledge-page-kind')).textContent).toBe(label);
  });
});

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
