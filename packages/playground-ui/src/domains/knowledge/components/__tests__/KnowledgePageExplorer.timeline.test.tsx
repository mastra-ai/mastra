// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSource,
  KnowledgeExplorerTimelinePage,
  KnowledgeExplorerTimelineRequest,
} from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';

const page = (
  id: string,
  parentId: string | null,
  name: string,
  extra: Partial<KnowledgePagePayload> = {},
): KnowledgePagePayload => ({
  id,
  scopeId: parentId === null ? id : 'org',
  parentId,
  isScope: parentId === null,
  position: 'a0',
  name,
  version: 1,
  createdBy: { author: 'host' },
  updatedBy: { author: 'host' },
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
  ...extra,
});

const log = page('log', 'org', 'Incident log', { childCount: 0, sequence: { orderBy: 'timeline', itemCount: 12 } });
const graph = { pages: [page('org', null, 'Acme'), log], edges: [], pinnedIds: [], truncated: false };

const source: KnowledgeExplorerSource = {
  usePage: pageId =>
    pageId === 'log'
      ? { data: { page: log, notes: [], ancestors: [], related: [] }, isPending: false, isError: false, error: null }
      : { isPending: false, isError: false, error: null },
  useSearch: () => ({ data: { results: [] } }),
};

// Three pages of five items: the host answers each cursor with the page it names.
const PAGES: Record<string, KnowledgeExplorerTimelinePage> = Object.fromEntries(
  [null, 'c1', 'c2'].map((cursor, index) => [
    String(cursor),
    {
      pageId: 'log',
      items: [0, 1, 2, 3, 4].map(n => ({
        id: `i${index * 5 + n}`,
        title: `Item ${index * 5 + n}`,
        type: null,
        occurredAt: null,
      })),
      nextCursor: index < 2 ? `c${index + 1}` : null,
      links: [],
    },
  ]),
);

function Host({
  onRequest,
  selectedPageId = 'log',
  graphData = graph,
  withTimeline = true,
}: {
  onRequest: (request: KnowledgeExplorerTimelineRequest | null) => void;
  selectedPageId?: string;
  graphData?: typeof graph;
  withTimeline?: boolean;
}) {
  const [request, setRequest] = useState<KnowledgeExplorerTimelineRequest | null>(null);
  const onRequestChange = useCallback(
    (next: KnowledgeExplorerTimelineRequest | null) => {
      onRequest(next);
      setRequest(next);
    },
    [onRequest],
  );
  const state: KnowledgeExplorerQueryState<KnowledgeExplorerTimelinePage> | undefined = request
    ? { data: PAGES[String(request.cursor)], isPending: false, isError: false, error: null }
    : undefined;
  return (
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageExplorer
        graph={graphData}
        source={source}
        selectedPageId={selectedPageId}
        onSelect={() => {}}
        view="graph"
        onViewChange={() => {}}
        sequencePreviews={{ states: new Map(), onIdsChange: () => {} }}
        timelineCard={withTimeline ? { state, onRequestChange } : undefined}
      />
    </div>
  );
}

const rowIds = () => screen.getAllByTestId('knowledge-timeline-row').map(row => row.getAttribute('data-item-id'));

const originalMatchMedia = window.matchMedia;
afterAll(() => {
  window.matchMedia = originalMatchMedia;
});
beforeAll(() => {
  window.matchMedia = query => ({ ...originalMatchMedia(query), matches: query.includes('max-width') });
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.DOMMatrixReadOnly ??= class {
    m22 = 1;
  } as unknown as typeof DOMMatrixReadOnly;
});

describe('KnowledgePageExplorer timeline card from the host', () => {
  it('asks the host for the newest items of the selected timeline, then pages older and back newer', async () => {
    const onRequest = vi.fn<(request: KnowledgeExplorerTimelineRequest | null) => void>();
    renderWithProviders(<Host onRequest={onRequest} />);

    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: null }));
    await waitFor(() => expect(rowIds()).toEqual(['i0', 'i1', 'i2', 'i3', 'i4']));
    expect(screen.getByText('5 of 12')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: 'c1' }));
    await waitFor(() => expect(rowIds()).toEqual(['i5', 'i6', 'i7', 'i8', 'i9']));

    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: 'c2' }));
    expect(screen.getByRole('button', { name: 'Older' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: 'c1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: null }));
    expect(screen.getByRole('button', { name: 'Newer' }).hasAttribute('disabled')).toBe(true);
  });

  it('starts a timeline again from its newest items after another page was selected', async () => {
    const onRequest = vi.fn<(request: KnowledgeExplorerTimelineRequest | null) => void>();
    const { rerender } = renderWithProviders(<Host onRequest={onRequest} />);
    await waitFor(() => expect(rowIds()).toEqual(['i0', 'i1', 'i2', 'i3', 'i4']));
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: 'c1' }));

    rerender(<Host onRequest={onRequest} selectedPageId="org" />);
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith(null));
    rerender(<Host onRequest={onRequest} />);
    await waitFor(() => expect(onRequest).toHaveBeenLastCalledWith({ pageId: 'log', cursor: null }));
    await waitFor(() => expect(rowIds()).toEqual(['i0', 'i1', 'i2', 'i3', 'i4']));
  });

  it('shows the card in the graph instead of the docked preview', async () => {
    renderWithProviders(<Host onRequest={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('knowledge-timeline-card')).toBeTruthy());
    expect(screen.queryByTestId('knowledge-sequence-card')).toBeNull();
  });
  it('keeps the docked preview when the host does not offer a timeline card', async () => {
    renderWithProviders(<Host onRequest={() => {}} withTimeline={false} />);
    expect(await screen.findByTestId('knowledge-sequence-card')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-timeline-card')).toBeNull();
  });

  it('keeps the docked preview when the selected timeline is outside the graph', async () => {
    renderWithProviders(<Host onRequest={() => {}} graphData={{ ...graph, pages: graph.pages.slice(0, 1) }} />);
    expect(await screen.findByTestId('knowledge-sequence-card')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-timeline-card')).toBeNull();
  });

  it('keeps position-ordered sequences in the preview instead of a timeline card', async () => {
    const positioned = { ...log, sequence: { orderBy: 'position' as const, itemCount: 12 } };
    renderWithProviders(
      <Host onRequest={() => {}} graphData={{ ...graph, pages: [...graph.pages.slice(0, 1), positioned] }} />,
    );
    expect(await screen.findByTestId('knowledge-sequence-card')).toBeTruthy();
    expect(screen.queryByTestId('knowledge-timeline-card')).toBeNull();
  });
});
