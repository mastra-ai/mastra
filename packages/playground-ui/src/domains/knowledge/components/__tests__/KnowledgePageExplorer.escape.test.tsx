// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerPageDetail,
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSource,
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

const org = page('org', null, { name: 'Acme', address: 'org:acme' });
const onboarding = page('onboarding', 'org', {
  name: 'Customer onboarding',
  description: 'Taking a new workspace from trial to production.',
});
const billing = page('billing', 'org', {
  name: 'Billing and refunds',
  position: 'a1',
  body: Array.from({ length: 40 }, (_, line) => `Refund rule ${line + 1}.`).join('\n\n'),
});
// A timeline whose host-rendered item list opens a popup through a portal, outside the explorer's DOM.
const releases = page('releases', 'org', { name: 'Releases', position: 'a2', sequence: { orderBy: 'timeline' } });
const pages = [org, onboarding, billing, releases];

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const idle: KnowledgeExplorerQueryState<never> = { isPending: false, isError: false, error: null };

function detail(pageId: string): KnowledgeExplorerPageDetail {
  const target = pages.find(candidate => candidate.id === pageId) ?? onboarding;
  return {
    page: target,
    notes: [],
    ancestors: target.parentId ? [org] : [],
    related: [],
    sequence: target.sequence,
  };
}

const source: KnowledgeExplorerSource = {
  usePage: pageId => (pageId ? ok(detail(pageId)) : idle),
  useSearch: () => ({ data: { results: [] } }),
  renderSequence: () => createPortal(<button type="button">Popup action</button>, document.body),
};

// Onboarding's notes mention Billing, so the graph draws a mention line that opens a popup when clicked.
const graph = {
  pages,
  edges: [{ kind: 'mention' as const, source: 'onboarding', target: 'billing', count: 1 }],
  pinnedIds: [],
  truncated: false,
};

// Every case starts on Onboarding; the explorer's own contract uses null for "nothing selected".
function Host({
  initial = 'onboarding',
  initialView = 'graph',
}: {
  initial?: string;
  initialView?: KnowledgeExplorerView;
}) {
  const [selected, setSelected] = useState<string | null>(initial);
  const [view, setView] = useState<KnowledgeExplorerView>(initialView);
  return (
    <>
      <output data-testid="view">{view}</output>
      <output data-testid="selected">{selected ?? ''}</output>
      <button type="button" onClick={() => setView('graph')}>
        Host shows the graph
      </button>
      <button
        type="button"
        onClick={() => {
          setSelected('billing');
          setView('page');
        }}
      >
        Host shows Billing
      </button>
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

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const pageRegion = () => screen.getByRole('region', { name: 'Selected page' });
const view = () => screen.getByTestId('view').textContent;
const node = (id: string) => {
  const element = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
  if (!element) throw new Error(`node ${id} not drawn`);
  return element;
};
const focused = () => {
  if (!(document.activeElement instanceof HTMLElement)) throw new Error('nothing focused');
  return document.activeElement;
};

afterEach(() => vi.unstubAllGlobals());

describe('KnowledgePageExplorer Escape from the page view', () => {
  it('goes back to the graph from a page opened by clicking its node, keeps it selected and focuses its node', async () => {
    renderWithProviders(<Host />);
    fireEvent.click(node('onboarding'));
    expect(view()).toBe('page');
    // The node left with the graph; focus is on the view tab, not dropped to the body.
    expect(document.activeElement).toBe(screen.getByRole('tab', { selected: true }));
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect(view()).toBe('graph');
    expect(screen.getByTestId('selected').textContent).toBe('onboarding');
    await waitFor(() => expect(document.activeElement).toBe(node('onboarding')));
  });

  it("goes back from a page opened with the drawer's Open page, where focus lands on the view tab", () => {
    renderWithProviders(<Host />);
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Page details' })).getByRole('button', { name: 'Open page' }),
    );
    const tab = screen.getByRole('tab', { selected: true });
    expect(document.activeElement).toBe(tab);
    fireEvent.keyDown(tab, { key: 'Escape' });
    expect(view()).toBe('graph');
  });

  it('stays on a page that was not opened from the graph', () => {
    renderWithProviders(<Host initialView="page" />);
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('lets something open on top of the page take the Escape first', () => {
    renderWithProviders(<Host />);
    fireEvent.click(node('onboarding'));
    const close = within(pageRegion()).getByRole('button', { name: 'Close page' });
    close.setAttribute('aria-expanded', 'true');
    fireEvent.keyDown(close, { key: 'Escape' });
    fireEvent.keyDown(pageRegion(), { key: 'Escape', isComposing: true });
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    handled.preventDefault();
    pageRegion().dispatchEvent(handled);
    expect(view()).toBe('page');
  });

  it('leaves an Escape from a popup portaled out of the page to that popup', () => {
    renderWithProviders(<Host initial="releases" />);
    fireEvent.click(node('releases'));
    expect(view()).toBe('page');
    const popup = screen.getByRole('button', { name: 'Popup action' });
    popup.focus();
    fireEvent.keyDown(popup, { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('stays on a page opened from the tree after an earlier one was opened from the graph', () => {
    renderWithProviders(<Host />);
    fireEvent.click(node('onboarding'));
    fireEvent.click(within(screen.getByRole('tree', { name: 'Knowledge pages' })).getByText('Billing and refunds'));
    expect(screen.getByTestId('selected').textContent).toBe('billing');
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('stays on a page the host brings up after one opened from the graph, as browser history does', () => {
    renderWithProviders(<Host />);
    fireEvent.click(node('onboarding'));
    fireEvent.click(screen.getByRole('button', { name: 'Host shows the graph' }));
    fireEvent.click(screen.getByRole('button', { name: 'Host shows Billing' }));
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('stays on a page the host swaps in for one opened from the graph', () => {
    renderWithProviders(<Host />);
    fireEvent.click(node('onboarding'));
    fireEvent.click(screen.getByRole('button', { name: 'Host shows Billing' }));
    expect(screen.getByTestId('selected').textContent).toBe('billing');
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('lets an open mention popup take the Escape first, and stays on the page', () => {
    renderWithProviders(<Host />);
    const line = document.querySelector('.react-flow__edge[data-id="mention:onboarding->billing"]');
    if (!line) throw new Error('mention line not drawn');
    fireEvent.click(line);
    const popup = () => screen.queryByLabelText('Customer onboarding mentions Billing and refunds');
    expect(popup()).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Page details' })).getByRole('button', { name: 'Open page' }),
    );
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect(popup()).toBeNull();
    expect(view()).toBe('page');
  });

  it('returns to the graph when the window narrows with a mention popup open, since the popup is gone', () => {
    // A window that can turn phone-width mid-test, telling the explorer's media query when it does.
    let narrow = false;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return narrow && query.includes('max-width');
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }));
    renderWithProviders(<Host />);
    const line = document.querySelector('.react-flow__edge[data-id="mention:onboarding->billing"]');
    if (!line) throw new Error('mention line not drawn');
    fireEvent.click(line);
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Page details' })).getByRole('button', { name: 'Open page' }),
    );
    act(() => {
      narrow = true;
      for (const listener of listeners) listener();
    });
    expect(screen.queryByLabelText('Customer onboarding mentions Billing and refunds')).toBeNull();
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('graph');
  });
});
