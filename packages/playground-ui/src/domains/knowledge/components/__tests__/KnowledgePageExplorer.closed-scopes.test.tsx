// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type { KnowledgeExplorerSource, KnowledgeExplorerView } from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';

const scopeOf = (id: string) => id.replace(/-.*/, '');

function page(id: string, parentId: string | null, name: string, childCount = 0): KnowledgePagePayload {
  return {
    id,
    scopeId: scopeOf(id),
    parentId,
    isScope: parentId === null,
    position: id,
    name,
    childCount,
    version: 1,
    createdBy: { author: 'host' },
    updatedBy: { author: 'host' },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
}

// Every scope holds one folder, and every folder one page.
const scopes = Array.from({ length: 90 }, (_, i) => page(`s${100 + i}`, null, `Scope ${100 + i}`, 1));
const folder = (scope: string) => page(`${scope}-folder`, scope, `Folder ${scope}`, 1);
const leaf = (scope: string) => page(`${scope}-leaf`, `${scope}-folder`, `Leaf ${scope}`);

let requested: Set<string | null>;
const source: KnowledgeExplorerSource = {
  usePage: pageId => {
    if (!pageId) return { isPending: false, isError: false, error: null };
    const scope = scopeOf(pageId);
    const path = [...scopes.filter(({ id }) => id === scope), folder(scope), leaf(scope)];
    const found = path.find(({ id }) => id === pageId);
    if (!found) throw new Error(`no page ${pageId}`);
    return {
      data: { page: found, notes: [], ancestors: path.slice(0, path.indexOf(found)), related: [] },
      isPending: false,
      isError: false,
      error: null,
    };
  },
  useSearch: () => ({ data: { results: [] } }),
  useTreeLevels: requests =>
    requests.map(({ parentId }) => {
      requested.add(parentId);
      const pages =
        parentId === null
          ? scopes
          : parentId.endsWith('-folder')
            ? [leaf(scopeOf(parentId))]
            : parentId.endsWith('-leaf')
              ? []
              : [folder(parentId)];
      return { data: { pages }, isPending: false, isError: false, error: null };
    }),
};

function Host({
  initialPage = null,
  initialView,
}: {
  initialPage?: string | null;
  initialView: KnowledgeExplorerView;
}) {
  const [selected, setSelected] = useState<string | null>(initialPage);
  const [view, setView] = useState(initialView);
  return (
    <>
      <button type="button" onClick={() => setSelected('s150-leaf')}>
        Follow a link
      </button>
      <KnowledgePageExplorer
        graph={{ pages: scopes, edges: [], pinnedIds: [], truncated: true }}
        source={source}
        selectedPageId={selected}
        onSelect={setSelected}
        view={view}
        onViewChange={setView}
      />
    </>
  );
}

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  requested = new Set();
});

const tree = () => within(screen.getByRole('tree', { name: 'Knowledge pages' }));
const row = (name: string) => tree().getByRole('treeitem', { name: new RegExp(`^${name}`) });
const open = () =>
  tree()
    .getAllByRole('treeitem', { expanded: true })
    .map(item => item.textContent?.replace(/1$/, ''));

describe('a Knowledge with many scopes', () => {
  it('loads no scope for the sidebar until someone opens it, and still counts its pages', () => {
    renderWithProviders(<Host initialView="page" />);
    expect([...requested]).toEqual([null]);
    expect(tree().queryAllByRole('treeitem', { expanded: true })).toEqual([]);
    expect(row('Scope 100').getAttribute('aria-expanded')).toBe('false');
    expect(within(row('Scope 100')).getByTestId('knowledge-tree-count').textContent).toBe('1');

    fireEvent.click(tree().getByRole('button', { name: 'Expand Scope 101' }));
    expect([...requested]).toEqual([null, 's101']);
    expect(row('Folder s101')).toBeTruthy();
  });

  it('loads only what the graph draws when it opens on the graph', () => {
    renderWithProviders(<Host initialView="graph" />);
    // The root level, and the scopes the graph draws with their pages: never all 90.
    expect(requested.size).toBeLessThanOrEqual(60);
    expect(tree().queryAllByRole('treeitem', { expanded: true })).toEqual([]);
  });

  it('opens only the path to a page reached by its address or a link', () => {
    renderWithProviders(<Host initialView="page" initialPage="s120-leaf" />);
    expect(open()).toEqual(['Scope 120', 'Folder s120']);
    expect(row('Leaf s120').getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Follow a link' }));
    expect(open()).toEqual(['Scope 120', 'Folder s120', 'Scope 150', 'Folder s150']);
    expect([...requested].filter(id => scopes.some(scope => scope.id === id)).sort()).toEqual(['s120', 's150']);
  });

  it('keeps opened scopes and folders open after looking at one scope alone', () => {
    renderWithProviders(<Host initialView="page" />);
    fireEvent.click(tree().getByRole('button', { name: 'Expand Scope 100' }));
    fireEvent.click(tree().getByRole('button', { name: 'Expand Folder s100' }));
    fireEvent.click(row('Scope 102'));
    expect(tree().queryByText('Scope 100')).toBeNull();
    expect(open()).toEqual(['Scope 102']);
    fireEvent.click(screen.getByRole('button', { name: 'All scopes' }));
    expect(open()).toEqual(['Scope 100', 'Folder s100', 'Scope 102']);
  });
});
