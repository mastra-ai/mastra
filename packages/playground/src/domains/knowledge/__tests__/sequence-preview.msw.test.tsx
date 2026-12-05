import type { KnowledgeGraphResponse, KnowledgeSequenceResponse } from '@mastra/client-js';
import { KnowledgePageExplorer } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import type {
  KnowledgeExplorerSource,
  KnowledgeExplorerView,
} from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import { SEQUENCE_PREVIEW_LIMIT } from '@mastra/playground-ui/domains/knowledge/lib/sequencePreview';
import { useKnowledgeSequencePreviews } from '@mastra/react/hooks/knowledge';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { server } from '../../../test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../test/render';
import { useKnowledgePage, useKnowledgeSearch, useKnowledgeTreeLevels } from '../use-studio-knowledge';
import { emptySearch } from './fixtures/sequence-explorer-responses';
import {
  approveStep,
  previewGraph,
  previewPageResponse,
  releases,
  steps,
  treeResponse,
} from './fixtures/sequence-preview';

const base = `${TEST_BASE_URL}/api/knowledge/main`;

function setup({
  runbookItems = steps,
  runbookCursor = 'more',
}: { runbookItems?: KnowledgeSequenceResponse['items']; runbookCursor?: string | null } = {}) {
  const previews: URLSearchParams[] = [];
  const levelParents: Array<string | null> = [];
  server.use(
    http.get(`${base}/tree`, ({ request }) => {
      const parentId = new URL(request.url).searchParams.get('parentId');
      levelParents.push(parentId);
      return HttpResponse.json(treeResponse(parentId));
    }),
    http.get(`${base}/pages/:pageId/sequence`, ({ params, request }) => {
      previews.push(new URL(request.url).searchParams);
      const response: KnowledgeSequenceResponse =
        params.pageId === 'runbook'
          ? { items: runbookItems, nextCursor: runbookCursor }
          : { items: releases, nextCursor: null };
      return HttpResponse.json(response);
    }),
    http.get(`${base}/pages/:pageId`, ({ params }) => {
      const response = previewPageResponse(String(params.pageId));
      return response ? HttpResponse.json(response) : HttpResponse.json({ error: 'Not found' }, { status: 404 });
    }),
    http.get(`${base}/search`, () => HttpResponse.json(emptySearch)),
  );
  return { previews, levelParents };
}

function Explorer({
  selectedPageId,
  view,
  onSelect,
  onViewChange,
  previews,
  graph = previewGraph,
}: {
  graph?: KnowledgeGraphResponse;
  selectedPageId: string;
  view: KnowledgeExplorerView;
  onSelect: (id: string | null) => void;
  onViewChange: (view: KnowledgeExplorerView) => void;
  previews: boolean;
}) {
  const source: KnowledgeExplorerSource = {
    usePage: pageId => useKnowledgePage('main', false, pageId),
    useSearch: query => useKnowledgeSearch('main', query),
    useTreeLevels: requests => useKnowledgeTreeLevels('main', false, requests),
  };
  // As the Studio page does: the host reads the previews the explorer asks for and passes them back.
  const [previewIds, setPreviewIds] = useState<string[]>([]);
  const previewResults = useKnowledgeSequencePreviews({
    knowledgeKey: previews ? 'main' : undefined,
    pageIds: previewIds,
    limit: SEQUENCE_PREVIEW_LIMIT,
  });
  return (
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={selectedPageId}
      onSelect={onSelect}
      view={view}
      onViewChange={onViewChange}
      sequencePreviews={
        previews
          ? {
              states: new Map(previewIds.map((id, index) => [id, previewResults[index]])),
              onIdsChange: setPreviewIds,
            }
          : undefined
      }
    />
  );
}

function render({
  selectedPageId = 'plain',
  view = 'page',
  previews = true,
  graph = previewGraph,
}: {
  selectedPageId?: string;
  view?: KnowledgeExplorerView;
  previews?: boolean;
  graph?: KnowledgeGraphResponse;
} = {}) {
  const onSelect = vi.fn();
  const onViewChange = vi.fn();
  renderWithProviders(
    <Explorer
      selectedPageId={selectedPageId}
      view={view}
      onSelect={onSelect}
      onViewChange={onViewChange}
      previews={previews}
      graph={graph}
    />,
  );
  return { onSelect, onViewChange };
}

const tree = () => within(screen.getByRole('tree', { name: 'Knowledge pages' }));
const rowTexts = () =>
  tree()
    .getAllByRole('treeitem')
    .map(row => row.textContent ?? '');
async function expand(name: string) {
  const pages = await screen.findByRole('tree', { name: 'Knowledge pages' });
  fireEvent.click(await within(pages).findByRole('button', { name: `Expand ${name}` }));
}
const previewQuery = (query: URLSearchParams | undefined) => ({
  limit: query?.get('limit'),
  includeDeleted: query?.get('includeDeleted'),
});

describe('Knowledge sequence previews through the SDK', () => {
  describe('when an expanded childless sequence gains a child page', () => {
    it('loads the new child without collapsing and reopening the sequence', async () => {
      const { levelParents } = setup();
      let hasChild = false;
      server.use(
        http.get(`${base}/tree`, ({ request }) => {
          const parentId = new URL(request.url).searchParams.get('parentId');
          levelParents.push(parentId);
          const response = treeResponse(parentId);
          return HttpResponse.json({
            ...response,
            pages: response.pages.map(page =>
              page.id === 'runbook' ? { ...page, childCount: hasChild ? 1 : 0 } : page,
            ),
          });
        }),
      );
      const emptyGraph = {
        ...previewGraph,
        pages: previewGraph.pages
          .map(page => (page.id === 'runbook' ? { ...page, childCount: 0 } : page))
          .filter(page => page.id !== 'approve'),
      };
      const props = {
        selectedPageId: 'plain',
        view: 'page' as const,
        onSelect: vi.fn(),
        onViewChange: vi.fn(),
        previews: true,
      };
      const rendered = renderWithProviders(<Explorer {...props} graph={emptyGraph} />);
      await expand('Refund runbook');
      await tree().findAllByTestId('knowledge-tree-sequence-item');
      expect(levelParents.includes('runbook')).toBe(false);
      hasChild = true;
      await rendered.queryClient.invalidateQueries({ queryKey: ['knowledge', 'main'] });
      await waitFor(() => expect(levelParents.includes('runbook')).toBe(true));
      expect(await tree().findByText('Approve the refund')).toBeTruthy();
    });
  });
  describe('when a position sequence has more items than the preview', () => {
    it('lists the first 5 numbered items, then N more and its child page once', async () => {
      const { previews } = setup();
      render();
      await expand('Refund runbook');
      const items = await tree().findAllByTestId('knowledge-tree-sequence-item');
      expect(previewQuery(previews.at(-1))).toEqual({ limit: '5', includeDeleted: 'false' });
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
      await waitFor(() => expect(rowTexts().filter(text => text.includes('Approve the refund'))).toHaveLength(1));
      expect(rowTexts().findIndex(text => text.includes('Approve the refund'))).toBeGreaterThan(
        rowTexts().findIndex(text => text.includes('Open list')),
      );
    });

    it('opens the full list from N more and moves through item rows by keyboard', async () => {
      setup();
      const { onSelect, onViewChange } = render();
      await expand('Refund runbook');
      fireEvent.click(await tree().findByTestId('knowledge-tree-sequence-more'));
      expect(onSelect).toHaveBeenLastCalledWith('runbook');
      expect(onViewChange).toHaveBeenLastCalledWith('page');

      const [first, second] = tree().getAllByTestId('knowledge-tree-sequence-item');
      first?.focus();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(second);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowLeft' });
      expect(document.activeElement?.textContent).toContain('Refund runbook');
    });
  });

  describe('when a childless timeline is opened', () => {
    it('keeps the chevron and loads no empty level', async () => {
      const { levelParents } = setup();
      render();
      await expand('Release log');
      const items = await tree().findAllByTestId('knowledge-tree-sequence-item');
      expect(items).toHaveLength(2);
      const [latest] = items;
      if (!latest) throw new Error('expected a preview row');
      expect(latest.textContent).toContain('deploy');
      expect(latest.textContent).toContain('Deploy 1.84');
      expect(within(latest).getByTestId('knowledge-sequence-item-time')).toBeTruthy();
      expect(tree().queryByTestId('knowledge-sequence-item-slot')).toBeNull();
      expect(tree().queryByTestId('knowledge-tree-sequence-more')).toBeNull();
      expect(levelParents).not.toContain('log');
      expect(tree().getByRole('button', { name: 'Collapse Release log' })).toBeTruthy();
    });
  });

  describe('when a child page is one of the preview items', () => {
    it('shows it once, in its own numbered slot', async () => {
      setup({ runbookItems: [approveStep, ...steps.slice(0, 4)], runbookCursor: null });
      render();
      await expand('Refund runbook');
      await waitFor(() => expect(tree().getAllByTestId('knowledge-tree-sequence-item')).toHaveLength(4));
      const approveRows = tree()
        .getAllByRole('treeitem')
        .filter(row => row.textContent?.includes('Approve the refund'));
      expect(approveRows).toHaveLength(1);
      const [approveRow] = approveRows;
      if (!approveRow) throw new Error('expected the child page row');
      expect(within(approveRow).getByTestId('knowledge-sequence-item-slot').textContent).toBe('1');
    });
  });

  describe('when the host cannot list previews', () => {
    it('shows a plain sequence row and asks for no items', async () => {
      const { previews } = setup();
      render({ previews: false });
      await within(await screen.findByRole('tree', { name: 'Knowledge pages' })).findByText('Release log');
      expect(tree().queryByRole('button', { name: 'Expand Release log' })).toBeNull();
      expect(previews).toHaveLength(0);
    });
  });

  describe('when a sequence page is focused in the graph', () => {
    it('shows its first items in the page panel and opens its list', async () => {
      const { previews } = setup();
      const { onSelect, onViewChange } = render({ selectedPageId: 'runbook', view: 'graph' });
      const preview = await screen.findByTestId('knowledge-sequence-preview');
      await waitFor(() => expect(within(preview).getAllByTestId('knowledge-sequence-card-item')).toHaveLength(5));
      expect(previewQuery(previews.at(-1))).toEqual({ limit: '5', includeDeleted: 'false' });
      fireEvent.click(within(preview).getByTestId('knowledge-sequence-card-open-list'));
      expect(within(preview).getByTestId('knowledge-sequence-more-count').textContent).toBe('2 more');
      expect(onSelect).toHaveBeenLastCalledWith('runbook');
      expect(onViewChange).toHaveBeenLastCalledWith('page');
    });
  });

  describe('when the focused sequence is outside the loaded graph and tree', () => {
    it('still shows its first items from the page read', async () => {
      const { previews } = setup();
      // Its level has more pages than one chunk; the first chunk doesn't include it.
      server.use(
        http.get(`${base}/tree`, ({ request }) => {
          const parentId = new URL(request.url).searchParams.get('parentId');
          const level = treeResponse(parentId);
          return HttpResponse.json(
            parentId === 'org'
              ? { pages: level.pages.filter(page => page.id !== 'runbook'), nextCursor: 'later' }
              : level,
          );
        }),
      );
      render({
        selectedPageId: 'runbook',
        view: 'graph',
        graph: {
          ...previewGraph,
          pages: previewGraph.pages.filter(page => page.id !== 'runbook' && page.id !== 'approve'),
        },
      });
      const preview = await screen.findByTestId('knowledge-sequence-preview');
      await waitFor(() => expect(within(preview).getAllByTestId('knowledge-sequence-card-item')).toHaveLength(5));
      expect(previewQuery(previews.at(-1))).toEqual({ limit: '5', includeDeleted: 'false' });
    });
  });

  describe.each([
    ['runbook', 'Ordered'],
    ['log', 'Timeline'],
  ])('when the %s page is read', (pageId, label) => {
    it(`names its kind ${label} from the read's sequence`, async () => {
      setup();
      render({ selectedPageId: pageId });
      expect((await screen.findByTestId('knowledge-page-kind')).textContent).toBe(label);
    });
  });
});
