// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import { KnowledgePageGraph } from '../KnowledgePageGraph';
import type { KnowledgeTimelineCardData } from '../KnowledgeTimelineCard';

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

const pages = [
  page('org', null, { name: 'Acme' }),
  page('log', 'org', { name: 'Incident log', sequence: { orderBy: 'timeline', itemCount: 4210 } }),
  page('runbook', 'org', { name: 'Runbook' }),
  page('postmortem', 'org', { name: 'Postmortem' }),
  page('rollout', 'org', { name: 'Rollout plan', sequence: { orderBy: 'timeline', itemCount: 12 } }),
];

const item = (n: number) => ({
  id: `i${n}`,
  title: `Incident ${n}`,
  type: n === 1 ? 'decision' : null,
  occurredAt: `2026-12-0${6 - n}T12:00:00.000Z`,
});

const card = (extra: Partial<KnowledgeTimelineCardData> = {}): KnowledgeTimelineCardData => ({
  pageId: 'log',
  items: [1, 2, 3, 4, 5].map(item),
  total: 4210,
  hasNewer: false,
  hasOlder: true,
  links: [
    { itemId: 'i1', direction: 'out', pageId: 'runbook', endItemId: null, endTitle: null, count: 1 },
    { itemId: 'i2', direction: 'in', pageId: 'postmortem', endItemId: null, endTitle: null, count: 2 },
    { itemId: 'i3', direction: 'out', pageId: 'rollout', endItemId: 'r1', endTitle: 'Enable for 10%', count: 1 },
    { itemId: 'i4', direction: 'out', pageId: 'not-drawn', endItemId: null, endTitle: null, count: 1 },
  ],
  ...extra,
});

function renderGraph(props: Partial<Parameters<typeof KnowledgePageGraph>[0]> = {}) {
  return renderWithProviders(
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageGraph pages={pages} edges={[]} onSelect={() => {}} selectedPageId="log" {...props} />
    </div>,
  );
}

const edge = (id: string) => document.querySelector(`.react-flow__edge[data-id="${CSS.escape(id)}"]`);

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('KnowledgePageGraph timeline card', () => {
  describe('when the selected page is a timeline and the host passes its card', () => {
    it('opens the timeline in place as a card with one row per item and how many of the total it shows', () => {
      renderGraph({ timeline: card() });
      const opened = screen.getByTestId('knowledge-timeline-card');
      expect(opened.closest('[data-page-id]')?.getAttribute('data-page-id')).toBe('log');
      expect(within(opened).getByText('Incident log')).toBeTruthy();
      expect(within(opened).getByText('5 of 4,210')).toBeTruthy();
      const rows = within(opened).getAllByTestId('knowledge-timeline-row');
      expect(rows.map(row => row.getAttribute('data-item-id'))).toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
      expect(rows[0].textContent).toContain('Incident 1');
      expect(rows[0].textContent).toContain('decision');
    });

    it('draws each item link from its row to the page at the other end, out of the item and into it', () => {
      renderGraph({ timeline: card() });
      expect(edge('item:out:i1:runbook:')).toBeTruthy();
      expect(edge('item:in:i2:postmortem:')).toBeTruthy();
    });

    it('draws the item lines under the card, so no line crosses its rows', () => {
      renderGraph({ timeline: card() });
      const layer = (element: Element | null | undefined) => Number((element as HTMLElement | null)?.style.zIndex || 0);
      const line = edge('item:out:i1:runbook:')?.closest('svg');
      const cardNode = screen.getByTestId('knowledge-timeline-card').closest('.react-flow__node');
      expect(layer(line)).toBeLessThan(layer(cardNode) || 1);
      expect(layer(line)).toBe(0);
    });

    it('ends a link to an item on another timeline at a small tag on that timeline, named for the item', () => {
      renderGraph({ timeline: card() });
      const tag = screen.getByTestId('knowledge-item-tag');
      expect(tag.textContent).toContain('Enable for 10%');
      expect(tag.getAttribute('data-page-id')).toBe('rollout');
      expect(edge('item:out:i3:rollout:r1')).toBeTruthy();
      // The other timeline stays a stacked circle.
      const rollout = document.querySelector('[data-testid="knowledge-page-node"][data-page-id="rollout"]');
      expect(rollout?.querySelector('[data-testid="knowledge-sequence-stack"]')).toBeTruthy();
    });

    it('draws no line to a page the graph does not show, and counts it on the row instead', () => {
      renderGraph({ timeline: card() });
      expect(edge('item:out:i4:not-drawn:')).toBeNull();
      const row = screen.getAllByTestId('knowledge-timeline-row').find(r => r.getAttribute('data-item-id') === 'i4');
      expect(row?.querySelector('[data-testid="knowledge-timeline-row-hidden"]')?.textContent).toBe('+1');
    });

    it('pages to older and newer items through the host', () => {
      const onOlder = vi.fn();
      const onNewer = vi.fn();
      const { rerender } = renderGraph({ timeline: card(), onTimelineOlder: onOlder, onTimelineNewer: onNewer });
      const newer = screen.getByRole('button', { name: 'Newer' });
      expect(newer.hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Older' }));
      expect(onOlder).toHaveBeenCalledTimes(1);
      rerender(
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph
            pages={pages}
            edges={[]}
            onSelect={() => {}}
            selectedPageId="log"
            timeline={card({ hasNewer: true, hasOlder: false, items: [6, 7].map(item) })}
            onTimelineOlder={onOlder}
            onTimelineNewer={onNewer}
          />
        </div>,
      );
      expect(screen.getByRole('button', { name: 'Older' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
      expect(onNewer).toHaveBeenCalledTimes(1);
      expect(screen.getAllByTestId('knowledge-timeline-row')).toHaveLength(2);
    });

    it('opens an item when its row is clicked', () => {
      const onOpenItem = vi.fn();
      renderGraph({ timeline: card(), onOpenItem });
      fireEvent.click(screen.getAllByTestId('knowledge-timeline-row')[1]);
      expect(onOpenItem).toHaveBeenCalledWith('log', 'i2');
    });
  });

  describe('when the timeline is not the selected page', () => {
    it('draws it as a stacked circle with no card', () => {
      renderGraph({ selectedPageId: 'runbook', timeline: card() });
      expect(screen.queryByTestId('knowledge-timeline-card')).toBeNull();
      const log = document.querySelector('[data-testid="knowledge-page-node"][data-page-id="log"]');
      expect(log?.querySelector('[data-testid="knowledge-sequence-stack"]')).toBeTruthy();
      expect(edge('item:out:i1:runbook:')).toBeNull();
    });
  });
});
