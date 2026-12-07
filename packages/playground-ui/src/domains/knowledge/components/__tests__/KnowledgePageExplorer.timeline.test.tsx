// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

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
}: {
  onRequest: (request: KnowledgeExplorerTimelineRequest | null) => void;
  selectedPageId?: string;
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
        graph={graph}
        source={source}
        selectedPageId={selectedPageId}
        onSelect={() => {}}
        view="graph"
        onViewChange={() => {}}
        timelineCard={{ state, onRequestChange }}
      />
    </div>
  );
}

const rowIds = () => screen.getAllByTestId('knowledge-timeline-row').map(row => row.getAttribute('data-item-id'));

beforeAll(() => {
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
  });
});
