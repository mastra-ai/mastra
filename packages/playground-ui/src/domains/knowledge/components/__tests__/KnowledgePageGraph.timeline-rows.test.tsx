// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePageEdge, KnowledgePagePayload } from '../../pageTypes';
import { KnowledgePageGraph } from '../KnowledgePageGraph';
import type { KnowledgeTimelineCardData } from '../KnowledgeTimelineCard';

// Which row a line belongs to, from Tyler's r501 screenshot: lines left the card between rows and on the side
// away from the row's counts, and nothing on a row said a line was its own.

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
  page('runbook', 'sre', { name: 'Runbook' }),
  page('postmortem', 'sre', { name: 'Postmortem' }),
  page('guide', 'sre', { name: 'Postgres guide' }),
];

const edges: KnowledgePageEdge[] = [
  { source: 'log', target: 'runbook', kind: 'link' },
  { source: 'log', target: 'guide', kind: 'link' },
  { source: 'postmortem', target: 'log', kind: 'link' },
];

const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
const card: KnowledgeTimelineCardData = {
  pageId: 'log',
  items: [
    { id: 'i1', title: 'Incident closed', type: 'status', occurredAt: at(3) },
    { id: 'i2', title: 'Raised pool size', type: 'decision', occurredAt: at(3) },
    { id: 'i3', title: 'Connection pool exhausted', type: 'incident', occurredAt: at(2) },
  ],
  total: 35,
  hasNewer: false,
  hasOlder: true,
  links: [
    { itemId: 'i1', direction: 'out', pageId: 'runbook', endItemId: null, endTitle: null, count: 1 },
    { itemId: 'i2', direction: 'in', pageId: 'postmortem', endItemId: null, endTitle: null, count: 1 },
    { itemId: 'i3', direction: 'out', pageId: 'runbook', endItemId: null, endTitle: null, count: 1 },
    { itemId: 'i3', direction: 'out', pageId: 'guide', endItemId: null, endTitle: null, count: 1 },
  ],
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

function renderGraph(onOpenItem?: (pageId: string, itemId: string) => void) {
  return renderWithProviders(
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageGraph
        pages={pages}
        edges={edges}
        onSelect={() => {}}
        selectedPageId="log"
        timeline={card}
        onOpenItem={onOpenItem}
      />
    </div>,
  );
}

function found<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`missing ${what}`);
  return value;
}

const itemLines = () => [...document.querySelectorAll<SVGGElement>('.react-flow__edge[data-id^="item:"]')];
const line = (id: string) =>
  found(document.querySelector<SVGGElement>(`.react-flow__edge[data-id="${CSS.escape(id)}"]`), `line ${id}`);
const row = (itemId: string) =>
  found(
    document.querySelector<HTMLElement>(`[data-testid="knowledge-timeline-row"][data-item-id="${itemId}"]`),
    `row ${itemId}`,
  );
const node = (id: string) =>
  found(document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`), `node ${id}`);
const near = (element: Element) => element.classList.contains('knowledge-neighbour');

/** The x where a line touches the card: its start out of an item, its end into one. */
function cardEndX(id: string) {
  const d = line(id).querySelector('path')?.getAttribute('d') ?? '';
  const numbers = d.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [];
  return id.startsWith('item:out:') ? found(numbers[0], 'start x') : found(numbers[numbers.length - 2], 'end x');
}

describe('KnowledgePageGraph timeline card rows and their lines', () => {
  it('marks each line on its own row with a port dot, on the side the line leaves, in its colour', () => {
    renderGraph();
    const box = node('log');
    const [, x = '0'] = /translate\((-?[\d.]+)px/.exec(box.style.transform) ?? [];
    const middle = Number(x) + Number.parseFloat(box.style.width) / 2;
    const lines = itemLines();
    expect(lines).toHaveLength(4);
    for (const drawn of lines) {
      const id = found(drawn.dataset.id, 'line id');
      const [, direction, itemId] = id.split(':');
      const side = cardEndX(id) < middle ? 'left' : 'right';
      const ports = found(row(found(itemId, 'item id')).closest('li'), 'row item').querySelectorAll<HTMLElement>(
        `[data-testid="knowledge-timeline-port"][data-side="${side}"]`,
      );
      expect(ports.length, `${id} has a port on the ${side} of its row`).toBe(1);
      expect(found(ports[0], 'port').dataset.direction).toMatch(direction === 'out' ? /out|both/ : /in|both/);
    }
    // One port per row and side that lines leave from: i3's two lines share one when they leave the same side.
    const sides = new Set(
      lines.map(
        drawn =>
          `${found(drawn.dataset.id, 'line id').split(':')[2]}:${cardEndX(found(drawn.dataset.id, 'line id')) < middle ? 'left' : 'right'}`,
      ),
    );
    expect(screen.getAllByTestId('knowledge-timeline-port')).toHaveLength(sides.size);
  });

  it('pointing at a row brightens its lines and the pages they reach and dims every other line and row', () => {
    renderGraph();
    fireEvent.pointerEnter(row('i3'), { pointerType: 'mouse' });
    const graph = screen.getByTestId('knowledge-page-graph');
    expect(graph.dataset.emphasis).toBe('on');
    expect(near(line('item:out:i3:runbook:'))).toBe(true);
    expect(near(line('item:out:i3:guide:'))).toBe(true);
    expect(near(line('item:out:i1:runbook:'))).toBe(false);
    expect(near(line('item:in:i2:postmortem:'))).toBe(false);
    expect(near(node('runbook'))).toBe(true);
    expect(near(node('guide'))).toBe(true);
    expect(near(node('postmortem'))).toBe(false);
    expect(row('i3').dataset.active).toBe('true');
    expect(row('i1').dataset.dimmed).toBe('true');
    expect(row('i2').dataset.dimmed).toBe('true');

    fireEvent.pointerLeave(row('i3'), { pointerType: 'mouse' });
    expect(row('i3').dataset.active).toBeUndefined();
    expect(row('i1').dataset.dimmed).toBeUndefined();
  });

  it('pointing at a line brightens the row it leaves from', () => {
    renderGraph();
    fireEvent.mouseEnter(line('item:in:i2:postmortem:'));
    expect(row('i2').dataset.active).toBe('true');
    expect(row('i1').dataset.dimmed).toBe('true');
    expect(near(node('postmortem'))).toBe(true);
    fireEvent.mouseLeave(line('item:in:i2:postmortem:'));
    expect(row('i2').dataset.active).toBeUndefined();
  });

  it('a tap on a row keeps its lines bright after the finger lifts, until a tap on empty canvas', () => {
    renderGraph();
    fireEvent.pointerEnter(row('i1'), { pointerType: 'touch' });
    fireEvent.click(row('i1'));
    fireEvent.pointerLeave(row('i1'), { pointerType: 'touch' });
    expect(row('i1').dataset.active).toBe('true');
    expect(near(line('item:out:i1:runbook:'))).toBe(true);
    expect(near(line('item:out:i3:runbook:'))).toBe(false);
    fireEvent.click(found(document.querySelector('.react-flow__pane'), 'pane'));
    expect(row('i1').dataset.active).toBeUndefined();
  });

  it('on a phone the first tap on a row shows its lines and the second tap opens the item', () => {
    const opened: string[] = [];
    renderGraph((_pageId, itemId) => opened.push(itemId));
    const tap = (itemId: string) => {
      fireEvent.pointerDown(row(itemId), { pointerType: 'touch' });
      fireEvent.click(row(itemId));
    };
    tap('i3');
    expect(opened).toEqual([]);
    expect(row('i3').dataset.active).toBe('true');
    tap('i3');
    expect(opened).toEqual(['i3']);
    // A mouse click opens straight away: the hover already showed the lines.
    fireEvent.pointerDown(row('i1'), { pointerType: 'mouse' });
    fireEvent.click(row('i1'));
    expect(opened).toEqual(['i3', 'i1']);
  });
});
