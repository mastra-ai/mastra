// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import {
  TIMELINE_CARD_BORDER,
  TIMELINE_CARD_WIDTH,
  TIMELINE_PORT_RING,
  TIMELINE_PORT_SIZE,
  timelineCardRowY,
} from '../../lib/timelineCard';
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
    { id: 'i4', title: 'Pager check', type: null, occurredAt: at(1) },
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

type GraphOptions = {
  pages?: KnowledgePagePayload[];
  edges?: KnowledgePageEdge[];
  timeline?: KnowledgeTimelineCardData;
};

function graphOf(onOpenItem: ((pageId: string, itemId: string) => void) | undefined, options: GraphOptions) {
  return (
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageGraph
        pages={options.pages ?? pages}
        edges={options.edges ?? edges}
        onSelect={() => {}}
        selectedPageId="log"
        timeline={options.timeline ?? card}
        onOpenItem={onOpenItem}
      />
    </div>
  );
}

function renderGraph(onOpenItem?: (pageId: string, itemId: string) => void, options: GraphOptions = {}) {
  const rendered = renderWithProviders(graphOf(onOpenItem, options));
  return {
    ...rendered,
    update: (next: GraphOptions) => rendered.rerender(graphOf(onOpenItem, { ...options, ...next })),
  };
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

  it.each(['Enter', ' '])('leaves %s on card controls to their own handlers', key => {
    renderGraph();
    for (const control of [row('i1'), screen.getByRole('button', { name: 'Older' })]) {
      control.focus();
      expect(fireEvent.keyDown(control, { key, code: key === 'Enter' ? 'Enter' : 'Space' })).toBe(true);
    }
  });

  describe('when a touch gesture does not produce a click', () => {
    it.each(['cancel', 'leave', 'neither'])('opens the row on the first keyboard activation after %s', end => {
      const opened: string[] = [];
      renderGraph((_pageId, itemId) => opened.push(itemId));
      fireEvent.pointerDown(row('i1'), { pointerType: 'touch' });
      if (end === 'cancel') fireEvent.pointerCancel(row('i1'), { pointerType: 'touch' });
      if (end === 'leave') fireEvent.pointerLeave(row('i1'), { pointerType: 'touch' });
      row('i1').focus();
      // Native button keyboard activation dispatches a click with detail 0.
      fireEvent.click(row('i1'), { detail: 0 });
      expect(opened).toEqual(['i1']);
    });
  });

  it('a real touch tap lights the row even when pointerleave fires before click', () => {
    const opened: string[] = [];
    renderGraph((_pageId, itemId) => opened.push(itemId));
    // Browser order for a touch tap: pointerdown, pointerup, pointerleave, click.
    fireEvent.pointerDown(row('i1'), { pointerType: 'touch' });
    fireEvent.pointerUp(row('i1'), { pointerType: 'touch' });
    fireEvent.pointerLeave(row('i1'), { pointerType: 'touch' });
    fireEvent.click(row('i1'), { detail: 1 });
    expect(opened).toEqual([]);
    expect(row('i1').dataset.active).toBe('true');
  });

  it('a tap on a row keeps its lines bright after the finger lifts, until a tap on empty canvas', () => {
    const opened: string[] = [];
    renderGraph((_pageId, itemId) => opened.push(itemId));
    fireEvent.pointerDown(row('i1'), { pointerType: 'touch' });
    fireEvent.click(row('i1'), { detail: 1 });
    fireEvent.pointerLeave(row('i1'), { pointerType: 'touch' });
    expect(opened).toEqual([]);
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
      fireEvent.click(row(itemId), { detail: 1 });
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
    // A row that draws no line has nothing to show first: one tap opens it.
    tap('i4');
    expect(opened).toEqual(['i3', 'i1', 'i4']);
  });
  // r437: Tyler's screenshots showed gray counts, a dot half on the card border, a thin dark line and arrowhead,
  // and lines that ended at a page with no marker.
  it('colours each row count by direction and names it in words', () => {
    renderGraph();
    const outs = within(row('i3')).getByLabelText('2 outgoing links');
    expect(outs.textContent).toBe('2→');
    expect(outs.style.color).toBe('var(--chart-green)');
    expect(row('i3').contains(outs)).toBe(true);
    const ins = within(row('i2')).getByLabelText('1 incoming link');
    expect(ins.textContent).toBe('→1');
    expect(ins.style.color).toBe('var(--chart-orange)');
    expect(row('i2').contains(ins)).toBe(true);
  });

  it('marks a row count as a lower bound when the read cut its links short', () => {
    renderGraph(undefined, { timeline: { ...card, moreLinks: [{ itemId: 'i2', direction: 'in' }] } });
    const ins = within(row('i2')).getByLabelText('1 or more incoming links');
    expect(ins.textContent).toBe('→1+');
    expect(row('i2').contains(ins)).toBe(true);
    expect(within(row('i3')).getByLabelText('2 outgoing links').textContent).toBe('2→');
  });

  // r620: Tyler's screenshots showed the dots floating past the card edge and a thicker stub where a line met its dot.
  it('centres the row dot on the card border, with a ring in the canvas colour', () => {
    renderGraph();
    const box = node('log');
    const [, x = '0'] = /translate\((-?[\d.]+)px/.exec(box.style.transform) ?? [];
    const left = Number(x);
    const right = left + TIMELINE_CARD_WIDTH;
    for (const port of screen.getAllByTestId('knowledge-timeline-port')) {
      const side = found(port.dataset.side, 'side') as 'left' | 'right';
      expect(Number.parseFloat(port.style.width)).toBe(TIMELINE_PORT_SIZE);
      expect(TIMELINE_PORT_SIZE).toBeGreaterThanOrEqual(10);
      // The row sits inside the border; the dot's middle sits on the border, half in and half out.
      expect(Number.parseFloat(port.style[side])).toBe(-(TIMELINE_CARD_BORDER / 2 + TIMELINE_PORT_SIZE / 2));
      expect(port.style.boxShadow).toContain('var(--background)');
    }
    // Each line meets its row's dot at the dot's outer edge, never the border under it.
    const [, , y = '0'] = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(box.style.transform) ?? [];
    for (const drawn of itemLines()) {
      const id = found(drawn.dataset.id, 'line id');
      const [, direction, itemId] = id.split(':');
      const d = found(drawn.querySelector('path.react-flow__edge-path'), 'line').getAttribute('d') ?? '';
      const n = d.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [];
      const [px = 0, py = 0] = direction === 'out' ? [n[0], n[1]] : [n[n.length - 2], n[n.length - 1]];
      const onLeft = px < (left + right) / 2;
      const dot = {
        x: onLeft ? left + TIMELINE_CARD_BORDER / 2 : right - TIMELINE_CARD_BORDER / 2,
        y: Number(y) + timelineCardRowY(card.items.findIndex(item => item.id === itemId)),
      };
      expect(Math.abs(Math.hypot(px - dot.x, py - dot.y) - (TIMELINE_PORT_SIZE / 2 + TIMELINE_PORT_RING))).toBeLessThan(
        0.5,
      );
    }
  });

  it('draws each line at one width all the way into its dots', () => {
    renderGraph();
    for (const drawn of itemLines()) {
      const main = found(drawn.querySelector<SVGPathElement>('path.react-flow__edge-path'), 'line');
      expect(Number.parseFloat(main.style.strokeWidth)).toBe(1.5);
      // Only the line itself is drawn: no second, wider path near either dot.
      expect(drawn.querySelectorAll('path:not(.react-flow__edge-interaction)').length).toBe(1);
    }
  });

  it('ends each line on a dot in its colour on the edge of the page it reaches, shared per page and direction', () => {
    renderGraph();
    const centres = new Map<string, string>();
    for (const drawn of itemLines()) {
      const id = found(drawn.dataset.id, 'line id');
      const [, direction, , end = ''] = id.split(':');
      const dot = found(
        drawn.querySelector<SVGCircleElement>('[data-testid="knowledge-timeline-end-port"]'),
        `${id} end dot`,
      );
      expect(dot.getAttribute('fill')).toBe(direction === 'out' ? 'var(--chart-green)' : 'var(--chart-orange)');
      expect(dot.getAttribute('stroke')).toBe('var(--background)');
      const cx = Number(dot.getAttribute('cx'));
      const cy = Number(dot.getAttribute('cy'));
      // The dot sits just outside the page circle's rim, like the row dot sits just outside the card.
      const target = node(end);
      const [, tx = '0', ty = '0'] = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(target.style.transform) ?? [];
      const r = Number.parseFloat(target.style.width) / 2;
      const distance = Math.hypot(cx - (Number(tx) + r), cy - (Number(ty) + r));
      expect(
        Math.abs(distance - (r + TIMELINE_PORT_RING + TIMELINE_PORT_SIZE / 2)),
        `${id} dot on ${end}'s rim`,
      ).toBeLessThan(1);
      // The line meets the dot's outer edge.
      const d = found(drawn.querySelector('path.react-flow__edge-path'), 'line').getAttribute('d') ?? '';
      const n = d.match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [];
      const [px, py] = direction === 'out' ? [n[n.length - 2], n[n.length - 1]] : [n[0], n[1]];
      expect(
        Math.abs(Math.hypot(Number(px) - cx, Number(py) - cy) - (TIMELINE_PORT_SIZE / 2 + TIMELINE_PORT_RING)),
      ).toBeLessThan(0.5);
      const key = `${end}:${direction}`;
      const at = `${cx.toFixed(2)},${cy.toFixed(2)}`;
      expect(centres.get(key) ?? at, `${key} lines share one dot`).toBe(at);
      centres.set(key, at);
    }
    expect(centres.get('runbook:out')).toBeDefined();
  });

  // CodeRabbit on #32592: an item line stands in only for a page link the same way, never for a note mention.
  it('keeps a note mention and a page link the other way beside the item lines', () => {
    renderGraph(undefined, {
      edges: [
        ...edges,
        { source: 'runbook', target: 'log', kind: 'mention', count: 1 },
        { source: 'log', target: 'postmortem', kind: 'link' },
      ],
    });
    const drawn = (id: string) => document.querySelector(`.react-flow__edge[data-id="${CSS.escape(id)}"]`);
    expect(drawn('mention:runbook->log')).not.toBeNull();
    expect(drawn('link:log->postmortem')).not.toBeNull();
    // i1 and i3 link out to Runbook and i2 in from Postmortem: those page links are the item lines.
    expect(drawn('link:log->runbook')).toBeNull();
    expect(drawn('link:postmortem->log')).toBeNull();
  });

  it('opens the item an item tag names on Enter, as a click does', () => {
    const opened: Array<[string, string]> = [];
    renderGraph((pageId, itemId) => opened.push([pageId, itemId]), {
      pages: [
        ...pages,
        page('rollout', 'sre', { name: 'Rollout plan', sequence: { orderBy: 'timeline', itemCount: 2 } }),
      ],
      edges: [...edges, { source: 'log', target: 'rollout', kind: 'link' }],
      timeline: {
        ...card,
        links: [
          ...card.links,
          { itemId: 'i1', direction: 'out', pageId: 'rollout', endItemId: 'r1', endTitle: 'Enable for 10%', count: 1 },
        ],
      },
    });
    const tag = found(screen.getByTestId('knowledge-item-tag').closest<HTMLElement>('.react-flow__node'), 'tag node');
    expect(tag.getAttribute('aria-label')).toBe('Enable for 10%');
    fireEvent.keyDown(tag, { key: 'Enter' });
    expect(opened).toEqual([['rollout', 'r1']]);
    // The open card holds its own buttons, so it is a group, not a button.
    expect(screen.getByTestId('knowledge-timeline-card').closest('.react-flow__node')?.getAttribute('role')).toBe(
      'group',
    );
  });
});
