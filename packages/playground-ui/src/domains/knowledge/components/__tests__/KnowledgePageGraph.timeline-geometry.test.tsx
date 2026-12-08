// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import { TIMELINE_CARD_WIDTH, timelineCardHeight } from '../../lib/timelineCard';
import type { KnowledgePageEdge, KnowledgePagePayload } from '../../pageTypes';
import { KnowledgePageGraph } from '../KnowledgePageGraph';
import { KnowledgeTimelineCard } from '../KnowledgeTimelineCard';
import type { KnowledgeTimelineCardData } from '../KnowledgeTimelineCard';

// Where lines and tags sit around an open timeline card: the cases from a phone screenshot of the graph,
// where lines ended in empty space beside the card and a tag sat on top of its timeline's circle.

const page = (id: string, parentId: string | null, extra: Partial<KnowledgePagePayload> = {}) =>
  ({
    id,
    scopeId: parentId === null ? id : 'sre',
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
  }) satisfies KnowledgePagePayload;

const pages = [
  page('sre', null, { name: 'SRE' }),
  page('log', 'sre', { name: 'Incident log', sequence: { orderBy: 'timeline', itemCount: 35 } }),
  page('rollout', 'sre', { name: 'Rollout plan', sequence: { orderBy: 'timeline', itemCount: 2 } }),
  page('runbook', 'sre', { name: 'Runbook' }),
  page('postmortem', 'sre', { name: 'Postmortem' }),
];

// The Incident log links the Rollout plan through one of its items: a page link and an item link.
const edges: KnowledgePageEdge[] = [{ source: 'log', target: 'rollout', kind: 'link' }];

const rolloutCard: KnowledgeTimelineCardData = {
  pageId: 'rollout',
  items: [
    { id: 'r2', title: 'Enable for 50%', type: 'step', occurredAt: '2026-12-02T00:00:00.000Z' },
    { id: 'r1', title: 'Enable for 10%', type: 'step', occurredAt: '2026-12-01T00:00:00.000Z' },
  ],
  total: 2,
  hasNewer: false,
  hasOlder: false,
  links: [{ itemId: 'r1', direction: 'in', pageId: 'log', endItemId: 'l9', endTitle: 'Rolled back canary', count: 1 }],
};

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

function renderGraph() {
  return renderWithProviders(
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageGraph
        pages={pages}
        edges={edges}
        onSelect={() => {}}
        selectedPageId="rollout"
        timeline={rolloutCard}
      />
    </div>,
  );
}

type Box = { left: number; top: number; right: number; bottom: number };

function nodeBox(node: Element | null | undefined): Box {
  expect(node).toBeInstanceOf(HTMLElement);
  const element = node as HTMLElement;
  const position = /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec(element.style.transform);
  expect(position).not.toBeNull();
  if (!position) throw new Error('Missing graph node position');
  const [, x, y] = position;
  const width = Number.parseFloat(element.style.width);
  const height = Number.parseFloat(element.style.height);
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  return { left: Number(x), top: Number(y), right: Number(x) + width, bottom: Number(y) + height };
}

const flowNode = (id: string) => document.querySelector(`.react-flow__node[data-id="${CSS.escape(id)}"]`);

/** The end point of a drawn line, in the graph's own coordinates. */
function lineEnd(id: string) {
  const d = document.querySelector(`.react-flow__edge[data-id="${CSS.escape(id)}"] path`)?.getAttribute('d') ?? '';
  const numbers = d.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [];
  return { x: numbers[numbers.length - 2] ?? NaN, y: numbers[numbers.length - 1] ?? NaN };
}

/** How far a point is from the outline of a box: 0 on it. */
function distanceToOutline(point: { x: number; y: number }, box: Box) {
  const dx = Math.max(box.left - point.x, 0, point.x - box.right);
  const dy = Math.max(box.top - point.y, 0, point.y - box.bottom);
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  return Math.min(point.x - box.left, box.right - point.x, point.y - box.top, box.bottom - point.y);
}

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

describe('KnowledgePageGraph open timeline card geometry', () => {
  it('ends the line from its parent on the card outline, not on the circle the card replaced', () => {
    renderGraph();
    const card = nodeBox(flowNode('rollout'));
    expect(card.right - card.left).toBe(TIMELINE_CARD_WIDTH);
    expect(card.bottom - card.top).toBe(timelineCardHeight(2));
    expect(distanceToOutline(lineEnd('parent:sre->rollout'), card)).toBeLessThanOrEqual(6);
  });

  it('draws the link to a page through its item rows only, with no page line beside them', () => {
    renderGraph();
    expect(document.querySelector('.react-flow__edge[data-id="item:in:r1:log:l9"]')).toBeTruthy();
    expect(document.querySelector('.react-flow__edge[data-id="link:log->rollout"]')).toBeNull();
  });

  it('keeps an item tag off its timeline circle and the stacked copies behind it', () => {
    renderGraph();
    const tag = nodeBox(flowNode('item-tag:log:l9'));
    const circle = nodeBox(flowNode('log'));
    // The stacked copies reach 22px up and to the right of the circle.
    const stack = { ...circle, top: circle.top - 22, right: circle.right + 22 };
    expect(overlaps(tag, stack)).toBe(false);
  });

  it('keeps an item tag off the card', () => {
    renderGraph();
    expect(overlaps(nodeBox(flowNode('item-tag:log:l9')), nodeBox(flowNode('rollout')))).toBe(false);
  });
});

describe('KnowledgeTimelineCard link counts', () => {
  it('writes the card total and each row count the same way as the circles: →in and out→', () => {
    render(
      <KnowledgeTimelineCard
        name="Rollout plan"
        data={rolloutCard}
        pageLinks={{ in: 1, out: 4 }}
        itemLinks={new Map([['r1', { in: 1, out: 0 }]])}
        onNewer={() => {}}
        onOlder={() => {}}
        onOpenItem={() => {}}
      />,
    );
    const card = screen.getByTestId('knowledge-timeline-card');
    // r620: the header totals take the row counts' colours and words, not gray glyphs.
    const header = within(card).getByText('Rollout plan').parentElement as HTMLElement;
    const totalIn = within(header).getByLabelText('1 incoming link');
    expect(totalIn.textContent).toBe('→1');
    expect(totalIn.style.color).toBe('var(--chart-orange)');
    const totalOut = within(header).getByLabelText('4 outgoing links');
    expect(totalOut.textContent).toBe('4→');
    expect(totalOut.style.color).toBe('var(--chart-green)');
    const row = within(card)
      .getAllByTestId('knowledge-timeline-row')
      .find(element => element.getAttribute('data-item-id') === 'r1');
    expect(within(row as HTMLElement).getByLabelText('1 incoming link').textContent).toBe('→1');
  });
});
