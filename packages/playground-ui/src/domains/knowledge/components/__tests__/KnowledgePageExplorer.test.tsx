// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type { KnowledgeExplorerSource, KnowledgeExplorerView } from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';

function page(id: string, parentId: string | null, extra: Partial<KnowledgePagePayload> = {}) {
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
  } satisfies KnowledgePagePayload;
}

const org = page('org', null, { name: 'Acme' });
const refunds = page('refunds', 'org', { name: 'Refunds', body: 'Refunds take 5 days' });
const archived = page('archived', 'outside', { name: 'Archived' });
const graph = { pages: [org, refunds], edges: [], pinnedIds: [], truncated: true };

type SearchAnswer = NonNullable<ReturnType<KnowledgeExplorerSource['useSearch']>['data']>;

const source: KnowledgeExplorerSource = {
  usePage: pageId =>
    pageId === null
      ? { isPending: false, isError: false, error: null }
      : pageId === 'missing'
        ? { isPending: false, isError: true, error: Object.assign(new Error('gone'), { status: 404 }) }
        : {
            isPending: false,
            isError: false,
            error: null,
            data: { page: pageId === 'archived' ? archived : refunds, notes: [], ancestors: [org], related: [] },
          },
  useSearch: query => ({
    data: { results: query.includes('arch') ? [{ page: archived }, { page: archived }] : [] },
  }),
};

function Host({
  initial = null,
  initialView = 'tree',
}: {
  initial?: string | null;
  initialView?: KnowledgeExplorerView;
}) {
  const [selected, setSelected] = useState<string | null>(initial);
  const [view, setView] = useState<KnowledgeExplorerView>(initialView);
  return (
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={selected}
      onSelect={setSelected}
      view={view}
      onViewChange={setView}
    />
  );
}

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('KnowledgePageExplorer', () => {
  it('selects a search hit outside the loaded graph, listing each page once', () => {
    renderWithProviders(<Host />);
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'arch' } });
    const results = within(screen.getByRole('listbox', { name: 'Search results' }));
    expect(results.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(results.getByRole('button', { name: 'Archived' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(
      within(screen.getByRole('region', { name: 'Selected page' })).getByRole('heading', { name: 'Archived' }),
    ).toBeTruthy();
  });

  it('shows the host note under search results and says when nothing matches', () => {
    const answers: Record<string, SearchAnswer> = {
      arch: { results: [{ page: archived }], note: 'Ranked by meaning' },
      zzz: { results: [], note: 'Ranked by meaning' },
      qq: { results: [] },
    };
    renderWithProviders(
      <KnowledgePageExplorer
        graph={graph}
        source={{ ...source, useSearch: query => ({ data: answers[query] }) }}
        selectedPageId={null}
        onSelect={() => {}}
        view="tree"
        onViewChange={() => {}}
      />,
    );
    const input = screen.getByLabelText('Search knowledge');

    fireEvent.change(input, { target: { value: 'arch' } });
    const dropdown = screen.getByRole('listbox', { name: 'Search results' }).closest<HTMLElement>('div.absolute');
    expect(dropdown && within(dropdown).getByText('Ranked by meaning')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('No pages match')).toBeTruthy();
    expect(screen.getByText('Ranked by meaning')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'qq' } });
    expect(screen.getByText('No pages match')).toBeTruthy();
    expect(screen.queryByText('Ranked by meaning')).toBeNull();

    fireEvent.change(input, { target: { value: 'pending' } });
    expect(screen.queryByText('No pages match')).toBeNull();

    fireEvent.change(input, { target: { value: 'z' } });
    expect(screen.queryByText('No pages match')).toBeNull();
    expect(screen.queryByText('Ranked by meaning')).toBeNull();
  });

  it('waits for the current query before saying nothing matches', () => {
    const answers: Record<string, SearchAnswer> = { zzz: { results: [], note: 'Ranked by meaning' } };
    let last: SearchAnswer | undefined;
    // Like a host that keeps the previous answer while the next query loads.
    const useSearch: KnowledgeExplorerSource['useSearch'] = query => {
      const answer = answers[query];
      if (answer) last = answer;
      return answer ? { data: answer } : { data: last, isPlaceholderData: last !== undefined };
    };
    renderWithProviders(
      <KnowledgePageExplorer
        graph={graph}
        source={{ ...source, useSearch }}
        selectedPageId={null}
        onSelect={() => {}}
        view="tree"
        onViewChange={() => {}}
      />,
    );
    const input = screen.getByLabelText('Search knowledge');
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText('No pages match')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'loading' } });
    expect(screen.queryByText('No pages match')).toBeNull();
    expect(screen.queryByText('Ranked by meaning')).toBeNull();
  });

  it('says when a selected page is gone', () => {
    renderWithProviders(<Host initial="missing" initialView="page" />);
    expect(screen.getByText('Page not found')).toBeTruthy();
  });

  it('says a linked page is gone while the graph is showing', () => {
    renderWithProviders(<Host initial="missing" initialView="graph" />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Page not found');
    // `text-destructive` isn't a theme colour and renders as plain ink; the error colour is this one.
    expect(alert.classList.contains('text-destructive-foreground')).toBe(true);
  });

  it('marks pinned pages in the tree', () => {
    renderWithProviders(
      <KnowledgePageExplorer
        graph={{ ...graph, pinnedIds: ['refunds'] }}
        source={source}
        selectedPageId={null}
        onSelect={() => {}}
        view="tree"
        onViewChange={() => {}}
      />,
    );
    const tree = screen.getByRole('tree', { name: 'Knowledge pages' });
    fireEvent.click(within(tree).getByRole('button', { name: 'Expand Acme' }));
    const pinned = within(tree)
      .getAllByRole('treeitem')
      .filter(row => within(row).queryByLabelText('Pinned'));
    expect(pinned.map(row => row.textContent)).toEqual(['Refunds']);
  });

  describe('on a narrow screen', () => {
    const wideMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = query => ({ ...wideMatchMedia(query), matches: query.includes('max-width') });
    });
    afterEach(() => {
      window.matchMedia = wideMatchMedia;
    });

    it('opens the page selected in the tree', () => {
      renderWithProviders(<Host />);
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
      const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
      fireEvent.click(tree.getByRole('button', { name: 'Expand Acme' }));
      fireEvent.click(tree.getByText('Refunds'));
      const detail = screen.getByRole('region', { name: 'Selected page' });
      expect(within(detail).getByText('Refunds take 5 days')).toBeTruthy();
    });

    it('toggles between tree and graph and notes a truncated graph', () => {
      renderWithProviders(<Host />);
      expect(
        screen.getByText('The graph shows the first 2 pages. Open the tree or search to reach the rest.'),
      ).toBeTruthy();
      const graphButton = screen.getByRole('tab', { name: 'Graph' });
      const container = screen.getByTestId('knowledge-graph-container');
      expect(graphButton.getAttribute('aria-selected')).toBe('false');
      expect(container.classList.contains('hidden')).toBe(true);
      fireEvent.click(graphButton);
      expect(graphButton.getAttribute('aria-selected')).toBe('true');
      expect(container.classList.contains('block')).toBe(true);
      expect(container.classList.contains('hidden')).toBe(false);
    });
  });
});
