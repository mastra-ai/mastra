// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';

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
const pages = [org, onboarding, billing];

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const idle: KnowledgeExplorerQueryState<never> = { isPending: false, isError: false, error: null };

function detail(pageId: string): KnowledgeExplorerPageDetail {
  const target = pages.find(candidate => candidate.id === pageId) ?? onboarding;
  return { page: target, notes: [], ancestors: target.parentId ? [org] : [], related: [] };
}

const source: KnowledgeExplorerSource = {
  usePage: pageId => (pageId ? ok(detail(pageId)) : idle),
  useSearch: () => ({ data: { results: [] } }),
};

const graph = { pages, edges: [], pinnedIds: [], truncated: false };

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
      <output data-testid="selected">{selected ?? ''}</output>
      <button type="button" onClick={() => setSelected(null)}>
        Host clears the selection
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

describe('KnowledgePageExplorer Escape from the page view', () => {
  it('goes back to the graph from a page opened by clicking its node, keeps it selected and focuses its node', async () => {
    renderWithProviders(<Host initial="onboarding" />);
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
    renderWithProviders(<Host initial="onboarding" />);
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Page details' })).getByRole('button', { name: 'Open page' }),
    );
    const tab = screen.getByRole('tab', { selected: true });
    expect(document.activeElement).toBe(tab);
    fireEvent.keyDown(tab, { key: 'Escape' });
    expect(view()).toBe('graph');
  });

  it('stays on a page that was not opened from the graph', () => {
    renderWithProviders(<Host initial="onboarding" initialView="page" />);
    fireEvent.keyDown(pageRegion(), { key: 'Escape' });
    expect(view()).toBe('page');
  });

  it('lets something open on top of the page take the Escape first', () => {
    renderWithProviders(<Host initial="onboarding" />);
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

  it('ignores an Escape from a portaled popup outside the page', () => {
    renderWithProviders(<Host initial="onboarding" />);
    fireEvent.click(node('onboarding'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(view()).toBe('page');
  });
});
