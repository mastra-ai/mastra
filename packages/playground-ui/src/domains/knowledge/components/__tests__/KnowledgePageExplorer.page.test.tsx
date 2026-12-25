// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgeNotePayload, KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerPageDetail,
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSource,
  KnowledgeExplorerTreeLevel,
  KnowledgeExplorerView,
} from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';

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

function note(id: string, pageId: string, text: string, mentions: string[] = []): KnowledgeNotePayload {
  return {
    id,
    pageId,
    text,
    stampScopeIds: ['org'],
    mentions,
    provenance: { author: 'support-agent' },
    createdAt: '2026-10-28T00:00:00.000Z',
    updatedAt: '2026-10-28T00:00:00.000Z',
  };
}

const org = page('org', null, { name: 'Acme', address: 'org:acme' });
const policies = page('policies', 'org', { name: 'Policies', key: 'policies', position: 'a0' });
const refund = page('refund', 'policies', {
  name: 'Refund Policy',
  key: 'refund',
  version: 3,
  updatedBy: { author: 'admin' },
  body: '## Limits\n\nRefunds over **$100** need a manager.\n\n<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>\n\n[bad](javascript:alert(1))',
});
const escalation = page('escalation', 'policies', { name: 'Escalation Process', key: 'escalation', position: 'a1' });
const children = Array.from({ length: 3 }, (_, index) =>
  page(`child-${index}`, 'refund', { name: `Child ${index}`, position: `a${index}` }),
);

const grandchild = page('grandchild', 'child-1', { name: 'Grandchild', position: 'a0', childCount: 0 });

const firstNotes = [note('n1', 'refund', 'First note')];
const laterNotes = [note('n2', 'refund', 'Later note')];

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const idle: KnowledgeExplorerQueryState<never> = { isPending: false, isError: false, error: null };

function detail(pageId: string, noteCursor?: string): KnowledgeExplorerPageDetail {
  const target =
    [org, policies, refund, escalation, ...children, grandchild].find(candidate => candidate.id === pageId) ?? refund;
  if (pageId === 'refund') {
    return {
      page: refund,
      notes: noteCursor ? laterNotes : firstNotes,
      ...(noteCursor ? {} : { notesNextCursor: 'notes-2' }),
      ancestors: [org, policies],
      related: [escalation],
      mentionedBy: [note('m1', 'escalation', 'See [[Refund Policy]] first', ['refund'])],
    };
  }
  const ancestors =
    target.parentId === 'refund' ? [org, policies, refund] : target.parentId === 'policies' ? [org, policies] : [org];
  return { page: target, notes: [], ancestors, related: [] };
}

const levels: Record<string, KnowledgeExplorerTreeLevel> = {
  '': { pages: [org] },
  org: { pages: [policies] },
  policies: { pages: [refund], nextCursor: 'policies-2' },
  'policies@policies-2': { pages: [escalation] },
  refund: { pages: children.slice(0, 2), nextCursor: 'refund-2' },
  'refund@refund-2': { pages: children.slice(2) },
  'child-1': { pages: [], nextCursor: 'child-1-2' },
  'child-1@child-1-2': { pages: [grandchild] },
};

const source: KnowledgeExplorerSource = {
  usePage: (pageId, noteCursor) => (pageId ? ok(detail(pageId, noteCursor)) : idle),
  useSearch: () => ({ data: { results: [] } }),
  useTreeLevels: requests =>
    requests.map(({ parentId, cursor }) =>
      ok(levels[`${parentId ?? ''}${cursor ? `@${cursor}` : ''}`] ?? { pages: [] }),
    ),
  useActivity: () =>
    ok({
      events: [
        {
          id: 'a1',
          action: 'page-updated',
          scopeId: 'org',
          pageId: 'refund',
          provenance: { author: 'admin' },
          createdAt: '2026-10-29T10:00:00.000Z',
        },
        {
          id: 'a0',
          action: 'page-restored',
          scopeId: 'org',
          pageId: 'refund',
          provenance: { author: 'admin' },
          createdAt: '2026-10-28T10:00:00.000Z',
        },
      ],
    }),
};

const graph = { pages: [org, policies, refund, escalation], edges: [], pinnedIds: [], truncated: true };

function Host({
  initial = null,
  initialView = 'graph',
}: {
  initial?: string | null;
  initialView?: KnowledgeExplorerView;
}) {
  const [selected, setSelected] = useState<string | null>(initial);
  const [view, setView] = useState<KnowledgeExplorerView>(initialView);
  return (
    <>
      <output data-testid="view">{view}</output>
      <KnowledgePageExplorer
        graph={graph}
        source={source}
        selectedPageId={selected}
        onSelect={setSelected}
        view={view}
        onViewChange={setView}
      />
    </>
  );
}

/** Selection changed from outside the explorer, the way search or a link picks a page. */
function OutsidePickerHost() {
  const [selected, setSelected] = useState<string | null>('child-2');
  return (
    <>
      <button type="button" onClick={() => setSelected(null)}>
        Clear selection
      </button>
      <button type="button" onClick={() => setSelected('child-2')}>
        Pick child-2
      </button>
      <KnowledgePageExplorer
        graph={graph}
        source={source}
        selectedPageId={selected}
        onSelect={setSelected}
        view="page"
        onViewChange={() => {}}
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

const pageView = () => screen.getByRole('region', { name: 'Selected page' });

describe('KnowledgePageExplorer page view', () => {
  describe('when a page is open', () => {
    it('opens the page in a drawer over the graph', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      expect(screen.getByTestId('knowledge-graph-container').contains(pageView())).toBe(true);
      expect(screen.getByRole('tab', { name: 'Page' }).getAttribute('aria-selected')).toBe('true');
    });

    it('closes the page drawer back to the graph, keeping the selection', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      fireEvent.click(within(pageView()).getByRole('button', { name: 'Close page' }));
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
      expect(screen.getByTestId('view').textContent).toBe('graph');
      expect(screen.getByRole('region', { name: 'Page details' })).toBeTruthy();
    });

    it('returns to the graph from the toggle, keeping the selection', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
      expect(screen.getByTestId('knowledge-graph-container')).toBeTruthy();
      expect(
        within(screen.getByRole('tree', { name: 'Knowledge pages' })).getByRole('treeitem', { selected: true })
          .textContent,
      ).toContain('Refund Policy');
    });

    it('renders the body as markdown without letting raw HTML or script links through', () => {
      const { container } = renderWithProviders(<Host initial="refund" initialView="page" />);
      const body = screen.getByTestId('knowledge-page-body');
      expect(within(body).getByRole('heading', { name: 'Limits' })).toBeTruthy();
      expect(within(body).getByText('$100').tagName).toBe('STRONG');
      expect(container.querySelector('[data-testid="knowledge-page-body"] img')).toBeNull();
      expect(container.querySelector('[data-testid="knowledge-page-body"] script')).toBeNull();
      expect(container.querySelector('[data-testid="knowledge-page-body"] a[href^="javascript"]')).toBeNull();
      expect((window as { __pwned?: number }).__pwned).toBeUndefined();
    });

    it('shows where the page lives, its version and who last changed it', async () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const view = within(pageView());
      await userEvent.hover(view.getByTestId('knowledge-page-title'));
      expect((await screen.findByRole('tooltip')).textContent).toBe('org:acme#policies/refund');
      await userEvent.unhover(view.getByTestId('knowledge-page-title'));
      const details = within(view.getByRole('region', { name: 'Details' }));
      const terms = details.getAllByRole('term').map(term => term.textContent);
      const values = details.getAllByRole('definition').map(value => value.textContent);
      expect(terms).toEqual(['Scope', 'Updated', 'By', 'Created', 'Version']);
      expect(values[0]).toBe('Acme');
      expect(values[2]).toBe('admin');
      expect(values[4]).toBe('v3');
      expect(view.getByRole('heading', { name: 'Refund Policy' }).parentElement?.textContent).toContain('v3');
      const crumbs = within(view.getByRole('navigation', { name: 'Breadcrumb' }));
      expect(crumbs.getAllByRole('button').map(button => button.textContent)).toEqual(['Acme', 'Policies']);
    });

    it('lists child pages a page at a time and opens one', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const childList = within(within(pageView()).getByRole('region', { name: 'Pages' }));
      expect(childList.getAllByRole('treeitem').map(item => item.textContent)).toEqual(['Child 0', 'Child 1']);
      fireEvent.click(childList.getByRole('button', { name: 'Load more' }));
      expect(childList.getAllByRole('treeitem').map(item => item.textContent)).toEqual([
        'Child 0',
        'Child 1',
        'Child 2',
      ]);
      fireEvent.click(childList.getByRole('button', { name: 'Open Child 2' }));
      expect(within(pageView()).getByRole('heading', { name: 'Child 2' })).toBeTruthy();
    });

    it('keeps Load more after an empty batch and opens a page found deeper in the tree', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const childList = within(within(pageView()).getByRole('region', { name: 'Pages' }));
      fireEvent.click(childList.getByText('Child 1'));
      expect(childList.queryByText('No pages under this one.')).toBeNull();
      fireEvent.click(childList.getAllByRole('button', { name: 'Load more' })[0]);
      fireEvent.click(childList.getByRole('treeitem', { name: 'Grandchild' }));
      expect(within(pageView()).getByRole('heading', { name: 'Grandchild' })).toBeTruthy();
    });

    it('lets a child page without a count open, and says when it has nothing under it', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const childList = within(within(pageView()).getByRole('region', { name: 'Pages' }));
      fireEvent.click(childList.getByText('Child 0'));
      expect(childList.getByText('No pages under this one.')).toBeTruthy();
    });

    it('starts the next page’s child list from its first batch, not where the last one was', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const refundChildren = within(within(pageView()).getByRole('region', { name: 'Pages' }));
      fireEvent.click(refundChildren.getByRole('button', { name: 'Load more' }));
      expect(refundChildren.queryByRole('button', { name: 'Load more' })).toBeNull();

      const crumbs = within(within(pageView()).getByRole('navigation', { name: 'Breadcrumb' }));
      fireEvent.click(crumbs.getByRole('button', { name: 'Policies' }));
      const policyChildren = within(within(pageView()).getByRole('region', { name: 'Pages' }));
      expect(policyChildren.getAllByRole('treeitem').map(item => item.textContent)).toEqual(['Refund Policy']);
      expect(policyChildren.getByRole('button', { name: 'Load more' })).toBeTruthy();
    });

    it('loads more notes past the first page', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const notes = within(within(pageView()).getByRole('region', { name: 'Notes' }));
      expect(notes.queryByText('Later note')).toBeNull();
      fireEvent.click(notes.getByRole('button', { name: 'Load more notes' }));
      expect(notes.getByText('First note')).toBeTruthy();
      expect(notes.getByText('Later note')).toBeTruthy();
    });

    it('lists notes elsewhere that mention the page, linking to where they sit', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const mentioned = within(within(pageView()).getByRole('region', { name: 'Mentioned in' }));
      fireEvent.click(mentioned.getByRole('button', { name: 'Escalation Process' }));
      expect(within(pageView()).getByRole('heading', { name: 'Escalation Process' })).toBeTruthy();
    });

    it('shows the page activity', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const activity = within(within(pageView()).getByRole('region', { name: 'Activity' }));
      expect(activity.getByText('Page edited')).toBeTruthy();
      const [event] = activity.getAllByRole('listitem');
      expect(Array.from(event.querySelectorAll('[data-slot="metadata-item"]'), item => item.textContent)).toEqual([
        'admin',
        expect.stringMatching(/.+/),
      ]);
    });

    it('says in words that a deleted page was restored', () => {
      renderWithProviders(<Host initial="refund" initialView="page" />);
      const activity = within(within(pageView()).getByRole('region', { name: 'Activity' }));
      const [, restored] = activity.getAllByRole('listitem');
      expect(within(restored).getByText('Page restored')).toBeTruthy();
    });
  });

  describe('when a page is clicked in the graph', () => {
    // Escalation sits two links from the scope at the centre, so it starts as a dot and grows into a
    // labelled circle once focused.
    const escalationNode = () =>
      waitFor(() => {
        const node = document.querySelector<HTMLElement>('.react-flow__node [data-page-id="escalation"]');
        if (!node) throw new Error('no Escalation Process node');
        return node;
      });
    const graphNodes = () => [...document.querySelectorAll<HTMLElement>('.react-flow__node [data-page-id]')];

    it('selects it on the first click and stays on the graph', async () => {
      renderWithProviders(<Host />);
      fireEvent.click(await escalationNode());
      expect(screen.getByTestId('view').textContent).toBe('graph');
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
      expect((await escalationNode()).querySelector('.knowledge-circle')?.hasAttribute('data-selected')).toBe(true);
      const row = screen.getByRole('treeitem', { selected: true });
      expect(row.textContent).toContain('Escalation Process');
    });

    it('pins the view to the graph when it was opened in the default view', async () => {
      renderWithProviders(<Host initialView="tree" />);
      fireEvent.click(await escalationNode());
      expect(screen.getByTestId('view').textContent).toBe('graph');
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
    });

    it('clears the selection on a click on empty canvas', async () => {
      const { container } = renderWithProviders(<Host />);
      fireEvent.click(await escalationNode());
      expect(document.querySelector('.knowledge-graph')?.getAttribute('data-emphasis')).toBe('on');
      expect(
        graphNodes().some(node => !node.closest('.react-flow__node')?.classList.contains('knowledge-neighbour')),
      ).toBe(true);

      const pane = container.querySelector('.react-flow__pane');
      if (!pane) throw new Error('no graph pane');
      fireEvent.pointerDown(pane, { clientX: 40, clientY: 40 });
      fireEvent.click(pane, { clientX: 40, clientY: 40 });

      // Unfocused again, it may shrink back to a dot; either way nothing marks it selected.
      expect((await escalationNode()).querySelector('[data-selected]')).toBeNull();
      expect(screen.queryByRole('treeitem', { selected: true })).toBeNull();
      expect(document.querySelector('.knowledge-graph')?.hasAttribute('data-emphasis')).toBe(false);
      expect(screen.getByTestId('view').textContent).toBe('graph');
    });

    it('keeps the selection when the canvas is dragged', async () => {
      const { container } = renderWithProviders(<Host />);
      fireEvent.click(await escalationNode());

      const pane = container.querySelector('.react-flow__pane');
      if (!pane) throw new Error('no graph pane');
      fireEvent.pointerDown(pane, { clientX: 40, clientY: 40 });
      fireEvent.click(pane, { clientX: 140, clientY: 90 });

      expect((await escalationNode()).querySelector('.knowledge-circle')?.hasAttribute('data-selected')).toBe(true);
      expect(screen.getByRole('treeitem', { selected: true }).textContent).toContain('Escalation Process');
    });

    it('opens it as a page on the second click', async () => {
      renderWithProviders(<Host />);
      fireEvent.click(await escalationNode());
      fireEvent.click(await escalationNode());
      expect(screen.getByTestId('view').textContent).toBe('page');
      expect(within(pageView()).getByRole('heading', { name: 'Escalation Process' })).toBeTruthy();
    });

    it('selects then opens it with Enter on the focused node', async () => {
      renderWithProviders(<Host />);
      const wrapper = async () => {
        const node = (await escalationNode()).closest('.react-flow__node');
        if (!node) throw new Error('no node wrapper');
        return node;
      };
      fireEvent.keyDown(await wrapper(), { key: 'Enter' });
      expect(screen.getByTestId('view').textContent).toBe('graph');
      fireEvent.keyDown(await wrapper(), { key: ' ' });
      expect(screen.getByTestId('view').textContent).toBe('page');
    });
  });

  describe('the tree, loaded a level at a time', () => {
    it('opens levels on demand and pages through long ones', () => {
      renderWithProviders(<Host />);
      const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
      expect(tree.getAllByRole('treeitem').map(row => row.textContent)).toEqual(['Acmeorg:acme']);
      fireEvent.click(tree.getByRole('button', { name: 'Expand Acme' }));
      expect(tree.getAllByRole('treeitem').map(row => row.textContent)).toEqual(['Acmeorg:acme', 'Policies']);
      fireEvent.click(tree.getByRole('button', { name: 'Expand Policies' }));
      expect(tree.getByRole('treeitem', { name: /Refund Policy/ })).toBeTruthy();
      expect(tree.queryByText('Escalation Process')).toBeNull();
      fireEvent.click(tree.getByRole('button', { name: 'Load more' }));
      expect(tree.getByText('Escalation Process')).toBeTruthy();
    });

    it('opens the path to a page selected outside the loaded levels', () => {
      renderWithProviders(<Host initial="child-2" initialView="page" />);
      const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
      expect(tree.getByRole('treeitem', { selected: true }).textContent).toContain('Child 2');
    });

    describe('when a parent of the selected page is collapsed', () => {
      it('stays collapsed, hiding the selected page', () => {
        renderWithProviders(<Host initial="child-2" initialView="page" />);
        const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
        fireEvent.click(tree.getByRole('button', { name: 'Collapse Policies' }));
        expect(tree.getByRole('treeitem', { name: 'Policies' }).getAttribute('aria-expanded')).toBe('false');
        expect(tree.queryByRole('treeitem', { selected: true })).toBeNull();
      });

      it('opens the path again when another page is selected under it', async () => {
        renderWithProviders(<Host initial="child-2" initialView="page" />);
        const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
        fireEvent.click(tree.getByRole('button', { name: 'Collapse Policies' }));
        fireEvent.click(within(pageView()).getByRole('button', { name: /Refund Policy/ }));
        expect(tree.getByRole('treeitem', { selected: true }).textContent).toContain('Refund Policy');
      });

      it('opens the path again when the same page is picked after the selection was cleared', () => {
        renderWithProviders(<OutsidePickerHost />);
        const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
        fireEvent.click(tree.getByRole('button', { name: 'Collapse Policies' }));
        fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
        fireEvent.click(screen.getByRole('button', { name: 'Pick child-2' }));
        expect(tree.getByRole('treeitem', { name: 'Policies' }).getAttribute('aria-expanded')).toBe('true');
        expect(tree.getByRole('treeitem', { selected: true })).toBeTruthy();
      });
    });
  });
});
