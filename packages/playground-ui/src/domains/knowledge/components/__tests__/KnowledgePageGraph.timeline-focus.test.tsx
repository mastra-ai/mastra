// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import type { Viewport } from '@xyflow/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import { timelineCardHeight, TIMELINE_CARD_WIDTH } from '../../lib/timelineCard';
import type { KnowledgePagePayload } from '../../pageTypes';
import { KnowledgePageGraph } from '../KnowledgePageGraph';
import type { KnowledgeTimelineCardData } from '../KnowledgeTimelineCard';

// jsdom can't lay React Flow out, so only the viewport it is handed is observed.
const setViewport = vi.fn(async (_viewport: Viewport, _options?: { duration?: number }) => true);
let currentPan = { x: 0, y: 0 };
const ZOOM = 0.8;
vi.mock('@xyflow/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return {
    ...actual,
    useReactFlow: () => ({
      ...actual.useReactFlow(),
      setViewport,
      getViewport: () => ({ ...currentPan, zoom: ZOOM }),
    }),
  };
});

const WIDTH = 800;
const HEIGHT = 600;
let paneWidth = WIDTH;
let paneHeight = HEIGHT;
beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // React Flow re-measures a node whose type changes (circle to card) and reads the pane zoom from this.
  window.DOMMatrixReadOnly ??= class {
    m22 = 1;
  } as unknown as typeof DOMMatrixReadOnly;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => paneWidth });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => paneHeight });
});
afterAll(() => {
  // @ts-expect-error restore jsdom's own getters from Element.prototype
  delete HTMLElement.prototype.clientWidth;
  // @ts-expect-error restore jsdom's own getters from Element.prototype
  delete HTMLElement.prototype.clientHeight;
});

const page = (id: string, parentId: string | null, extra: Partial<KnowledgePagePayload> = {}) =>
  ({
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
  }) satisfies KnowledgePagePayload;

const pages = [
  page('org', null),
  page('log', 'org', { name: 'Incident log', sequence: { orderBy: 'timeline', itemCount: 40 } }),
  page('runbook', 'org'),
];

const card: KnowledgeTimelineCardData = {
  pageId: 'log',
  items: [1, 2, 3, 4, 5].map(n => ({ id: `i${n}`, title: `Item ${n}`, type: null, occurredAt: null })),
  total: 40,
  hasNewer: false,
  hasOlder: true,
  links: [{ itemId: 'i1', direction: 'out', pageId: 'runbook', endItemId: null, endTitle: null, count: 1 }],
};

/** A node's top-left in the graph's own coordinates. */
function flowOrigin(node: Element | null | undefined) {
  const [, x = '0', y = '0'] =
    /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec((node as HTMLElement | null)?.style.transform ?? '') ?? [];
  return { x: Number(x), y: Number(y) };
}

const circleCentre = (id: string) => {
  const element = document.querySelector<HTMLElement>(`.react-flow__node [data-page-id="${id}"]`);
  const origin = flowOrigin(element?.closest('.react-flow__node'));
  const half = Number.parseFloat(element?.style.width ?? '0') / 2;
  return { x: origin.x + half, y: origin.y + half };
};

describe('KnowledgePageGraph when the selected timeline opens as a card', () => {
  beforeEach(() => {
    setViewport.mockClear();
    currentPan = { x: 0, y: 0 };
    paneWidth = WIDTH;
    paneHeight = HEIGHT;
    vi.useRealTimers();
  });
  // The first moments after mount refit the whole graph as it fills in; these cases come after that.
  const pastFirstView = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
  };

  it('zooms out to fit an unlinked card on a narrow pane', async () => {
    paneWidth = 260;
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} />,
    );
    await screen.findAllByTestId('knowledge-page-node');
    pastFirstView();
    setViewport.mockClear();
    rerender(
      <KnowledgePageGraph
        pages={pages}
        edges={[]}
        selectedPageId="log"
        onSelect={() => {}}
        timeline={{ ...card, links: [] }}
      />,
    );
    await screen.findByTestId('knowledge-timeline-card');
    const viewport = setViewport.mock.calls.at(-1)?.[0];
    expect(viewport).toBeDefined();
    if (!viewport) throw new Error('Expected a fitted viewport');
    expect(viewport.zoom).toBeLessThan(ZOOM);
    expect(TIMELINE_CARD_WIDTH * viewport.zoom).toBeLessThanOrEqual(paneWidth);
  });

  it('frames the first populated card even without links, but not later pages', async () => {
    const pending = { ...card, pending: true, items: [], links: [] };
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={pending} />,
    );
    const node = (await screen.findByTestId('knowledge-timeline-card')).closest('.react-flow__node');
    const origin = flowOrigin(node);
    currentPan = { x: WIDTH / 2 - (origin.x + TIMELINE_CARD_WIDTH / 2) * ZOOM, y: -origin.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();
    const loaded = { ...card, links: [] };
    rerender(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={loaded} />,
    );
    await screen.findAllByTestId('knowledge-timeline-row');
    expect(setViewport).toHaveBeenCalledTimes(1);
    setViewport.mockClear();
    rerender(
      <KnowledgePageGraph
        pages={pages}
        edges={[]}
        selectedPageId="log"
        onSelect={() => {}}
        timeline={{ ...loaded, items: loaded.items.map(item => ({ ...item, id: `older-${item.id}` })) }}
      />,
    );
    expect(setViewport).not.toHaveBeenCalled();
  });

  it('pans just enough to show the whole card, keeping the zoom', async () => {
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} />,
    );
    await screen.findAllByTestId('knowledge-page-node');
    // The circle sits on screen near the right edge, where the far wider card would run off it.
    const centre = circleCentre('log');
    currentPan = { x: WIDTH - 90 - centre.x * ZOOM, y: HEIGHT / 2 - centre.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();

    rerender(<KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={card} />);
    const node = (await screen.findByTestId('knowledge-timeline-card')).closest('.react-flow__node');

    expect(setViewport).toHaveBeenCalledTimes(1);
    const [viewport] = setViewport.mock.calls[0] ?? [];
    expect(viewport.zoom).toBe(ZOOM);
    const origin = flowOrigin(node);
    const left = origin.x * ZOOM + viewport.x;
    const top = origin.y * ZOOM + viewport.y;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + TIMELINE_CARD_WIDTH * ZOOM).toBeLessThanOrEqual(WIDTH);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + timelineCardHeight(5) * ZOOM).toBeLessThanOrEqual(HEIGHT);
  });

  it('does not move the view when Older pages the card already on screen', async () => {
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={card} />,
    );
    await screen.findByTestId('knowledge-timeline-card');
    const centre = circleCentre('log');
    currentPan = { x: WIDTH / 2 - centre.x * ZOOM, y: HEIGHT / 2 - centre.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();

    const older = {
      ...card,
      hasNewer: true,
      items: card.items.map(item => ({ ...item, id: `o${item.id}` })),
      links: [],
    };
    rerender(<KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={older} />);
    await screen.findAllByText(/Item 1/);

    expect(setViewport).not.toHaveBeenCalled();
  });

  it('does not move the view when the lines of an Older page arrive after its items', async () => {
    paneHeight = 450;
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={card} />,
    );
    await screen.findAllByTestId('knowledge-timeline-row');
    const centre = circleCentre('log');
    currentPan = { x: WIDTH / 2 - centre.x * ZOOM, y: paneHeight / 2 - centre.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();

    // Older swaps the items first; their link read lands a moment later.
    const items = card.items.map(item => ({ ...item, id: `o${item.id}` }));
    const older = { ...card, hasNewer: true, items, links: [] };
    rerender(<KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={older} />);
    const linked = { ...older, links: card.links.map(link => ({ ...link, itemId: `o${link.itemId}` })) };
    rerender(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={linked} />,
    );
    await screen.findAllByTestId('knowledge-timeline-row');

    expect(setViewport).not.toHaveBeenCalled();
  });

  it('on a phone-sized pane, zooms out to show the card with the pages its rows link to', async () => {
    // A phone pane under Studio's toolbar: the card and the page above it don't both fit at this zoom.
    paneWidth = 402;
    paneHeight = 450;
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} />,
    );
    await screen.findAllByTestId('knowledge-page-node');
    const centre = circleCentre('log');
    currentPan = { x: paneWidth / 2 - centre.x * ZOOM, y: paneHeight / 2 - centre.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();

    rerender(<KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={card} />);
    const node = (await screen.findByTestId('knowledge-timeline-card')).closest('.react-flow__node');

    expect(setViewport).toHaveBeenCalledTimes(1);
    const [viewport] = setViewport.mock.calls[0] ?? [];
    expect(viewport.zoom).toBeLessThan(ZOOM);
    expect(viewport.zoom).toBeGreaterThanOrEqual(0.5);
    const toScreen = (x: number) => x * viewport.zoom + viewport.x;
    const cardLeft = toScreen(flowOrigin(node).x);
    const runbook = circleCentre('runbook');
    for (const x of [cardLeft, cardLeft + TIMELINE_CARD_WIDTH * viewport.zoom, toScreen(runbook.x)]) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(paneWidth);
    }
    const toScreenY = (y: number) => y * viewport.zoom + viewport.y;
    const cardTop = toScreenY(flowOrigin(node).y);
    for (const y of [cardTop, cardTop + timelineCardHeight(5) * viewport.zoom, toScreenY(runbook.y)]) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(paneHeight);
    }
  });

  it('moves the view again when the links arrive after the card opened, to show the pages they reach', async () => {
    paneHeight = 450;
    const noLinks = { ...card, links: [] };
    const { rerender } = renderWithProviders(
      <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={noLinks} />,
    );
    await screen.findByTestId('knowledge-timeline-card');
    const centre = circleCentre('log');
    currentPan = { x: WIDTH / 2 - centre.x * ZOOM, y: paneHeight / 2 - centre.y * ZOOM };
    pastFirstView();
    setViewport.mockClear();

    // The item-link read lands later than the items: the card's row now links the Runbook above it.
    rerender(<KnowledgePageGraph pages={pages} edges={[]} selectedPageId="log" onSelect={() => {}} timeline={card} />);
    await screen.findAllByTestId('knowledge-timeline-row');

    expect(setViewport).toHaveBeenCalledTimes(1);
    const [viewport] = setViewport.mock.calls[0] ?? [];
    const runbookTop = (circleCentre('runbook').y - 40) * viewport.zoom + viewport.y;
    expect(runbookTop).toBeGreaterThanOrEqual(0);
  });
});
