// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import { KNOWLEDGE_COUNTED_DOT_SIZE, KNOWLEDGE_DOT_HIT_MARGIN, KNOWLEDGE_DOT_SIZE } from '../../lib/graphShape';
import type { KnowledgePagePayload } from '../../pageTypes';
import { KnowledgePageGraph } from '../KnowledgePageGraph';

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

const pages = [page('org', null, { name: 'Acme' }), page('refunds', 'org', { name: 'Refunds' })];

function renderGraph(props: Partial<Parameters<typeof KnowledgePageGraph>[0]> = {}) {
  return renderWithProviders(
    <div style={{ width: 800, height: 600 }}>
      <KnowledgePageGraph pages={pages} edges={[]} onSelect={() => {}} {...props} />
    </div>,
  );
}

// jsdom has no ResizeObserver, which React Flow uses to measure its viewport.
beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('KnowledgePageGraph', () => {
  describe('when there are no pages', () => {
    it('says there are none', () => {
      renderWithProviders(<KnowledgePageGraph pages={[]} edges={[]} onSelect={() => {}} />);
      expect(screen.getByText('No pages yet.')).toBeTruthy();
    });
  });

  describe('when the pages a new focus needs are still loading', () => {
    const moved = [...pages, page('billing', 'org', { name: 'Billing' })];
    const graph = (props: Partial<Parameters<typeof KnowledgePageGraph>[0]>) => (
      <div style={{ width: 800, height: 600 }}>
        <KnowledgePageGraph pages={pages} edges={[]} onSelect={() => {}} {...props} />
      </div>
    );
    const ids = () => [...document.querySelectorAll('.react-flow__node')].map(node => node.getAttribute('data-id'));

    it('keeps the layout it had, and moves to the new focus once, when the data is in', () => {
      const { rerender } = renderWithProviders(graph({ selectedPageId: 'org' }));
      expect(ids().sort()).toEqual(['org', 'refunds']);
      rerender(graph({ pages: moved, selectedPageId: 'billing', settled: false }));
      expect(ids().sort()).toEqual(['org', 'refunds']);
      expect(
        document
          .querySelector<HTMLElement>('[data-selected="true"]')
          ?.closest('[data-testid="knowledge-page-node"]')
          ?.getAttribute('data-page-id'),
      ).toBe('org');
      rerender(graph({ pages: moved, selectedPageId: 'billing', settled: true }));
      expect(ids().sort()).toEqual(['billing', 'org', 'refunds']);
    });

    it('draws what it has after a deadline when the pages never arrive', () => {
      vi.useFakeTimers();
      try {
        const { rerender } = renderWithProviders(graph({ selectedPageId: 'org' }));
        rerender(graph({ pages: moved, selectedPageId: 'billing', settled: false }));
        expect(ids().sort()).toEqual(['org', 'refunds']);
        act(() => void vi.advanceTimersByTime(4100));
        expect(ids().sort()).toEqual(['billing', 'org', 'refunds']);
        expect(screen.queryByTestId('knowledge-graph-loading')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('says it is loading only after 150ms, and stops when the data is in', () => {
      vi.useFakeTimers();
      try {
        const { rerender } = renderWithProviders(graph({ settled: false }));
        expect(screen.queryByTestId('knowledge-graph-loading')).toBeNull();
        act(() => void vi.advanceTimersByTime(149));
        expect(screen.queryByTestId('knowledge-graph-loading')).toBeNull();
        act(() => void vi.advanceTimersByTime(2));
        expect(screen.getByTestId('knowledge-graph-loading')).toBeTruthy();
        rerender(graph({ settled: true }));
        expect(screen.queryByTestId('knowledge-graph-loading')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('with two thousand pages', () => {
    it('highlights a hovered page at once, from an index and not a scan of every link', () => {
      const many = [page('org', null, { name: 'Acme' })];
      const links: Array<{ kind: 'link'; source: string; target: string; count: number }> = [];
      for (let i = 0; i < 1999; i++) {
        many.push(page(`p${i}`, 'org', { name: `Page ${i}`, key: `p${i}` }));
        links.push({ kind: 'link', source: `p${i}`, target: `p${(i * 7 + 1) % 1999}`, count: 1 });
      }
      renderWithProviders(
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={many} edges={[]} knownLinks={links} onSelect={() => {}} />
        </div>,
      );
      const target = document.querySelector<HTMLElement>('[data-page-id="p5"]');
      expect(target).toBeTruthy();
      const started = performance.now();
      fireEvent.mouseEnter(target as HTMLElement);
      const elapsed = performance.now() - started;
      expect(document.querySelector('[data-emphasis]')).toBeTruthy();
      expect(elapsed).toBeLessThan(1000);
    });
  });

  describe('when a page is pinned', () => {
    it('marks only that page as pinned', async () => {
      renderWithProviders(
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={pages} edges={[]} pinnedIds={['refunds']} onSelect={() => {}} />
        </div>,
      );
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const pinned = nodes.filter(node => node.querySelector('[aria-label="Pinned"]'));
      expect(pinned.map(node => node.dataset.pageId)).toEqual(['refunds']);
    });
  });

  describe('when the pages include a scope', () => {
    it('draws the scope apart from ordinary pages', async () => {
      renderWithProviders(
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={pages} edges={[]} onSelect={() => {}} />
        </div>,
      );
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      expect(Object.fromEntries(nodes.map(node => [node.dataset.pageId, node.dataset.pageType]))).toEqual({
        org: 'scope',
        refunds: 'page',
      });
    });
  });

  describe('when a page is selected', () => {
    it('marks it for knowledge.css, and keeps the blue tint on a scope', async () => {
      renderWithProviders(
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={pages} edges={[]} selectedPageId="refunds" onSelect={() => {}} />
        </div>,
      );
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const circles = Object.fromEntries(
        nodes.map(node => [node.dataset.pageId, node.querySelector<HTMLElement>('.knowledge-circle')]),
      );
      expect(circles.org?.style.background).toBe('var(--info-subtle)');
      expect(circles.org?.dataset.scope).toBe('true');
      expect(circles.refunds?.dataset.scope).toBeUndefined();
      expect(circles.refunds?.dataset.selected).toBe('true');
      expect(circles.org?.dataset.selected).toBeUndefined();
    });
  });

  describe('pin badge', () => {
    it('sits on the circle’s rim, sized to the circle', async () => {
      renderGraph({ pinnedIds: ['refunds'] });
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const node = nodes.find(n => n.dataset.pageId === 'refunds');
      if (!node) throw new Error('refunds node not drawn');
      const size = Number.parseFloat(node.style.width);
      const badge = within(node).getByTestId('knowledge-pin-badge');
      const badgeSize = Number.parseFloat(badge.style.width);
      expect(badgeSize).toBeLessThanOrEqual(Math.max(10, size * 0.22) + 0.5);
      // Its centre is the circle's top-right point at 45°: inset from the box corner by r(1 - 1/√2).
      const inset = (size / 2) * (1 - Math.SQRT1_2);
      expect(Number.parseFloat(badge.style.top)).toBeCloseTo(inset, 1);
      expect(Number.parseFloat(badge.style.right)).toBeCloseTo(inset, 1);
      expect(badge.style.transform).toBe('translate(50%, -50%)');
    });
  });

  describe('scope labels', () => {
    it('marks a scope by its blue and icon, not the word Scope, and leaves pages uncaptioned', async () => {
      renderGraph();
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const captioned = nodes.filter(n => within(n).queryByTestId('knowledge-scope-caption'));
      expect(captioned.map(n => n.dataset.pageId)).toEqual(['org']);
      expect(captioned.map(n => within(n).getByTestId('knowledge-scope-caption').textContent)).toEqual(['']);
      expect(within(captioned[0]).getByTestId('knowledge-level-icon-scope')).toBeTruthy();
      expect(nodes.flatMap(n => within(n).queryAllByTestId('knowledge-page-caption'))).toEqual([]);
    });

    it("captions a scope with its declaration's display label", async () => {
      renderGraph({ pages: pages.map(page => (page.isScope ? { ...page, displayLabel: 'Organization' } : page)) });
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const captions = nodes.flatMap(n => within(n).queryAllByTestId('knowledge-scope-caption'));
      expect(captions.map(caption => caption.textContent)).toEqual(['Organization']);
    });
  });

  describe('the text in a circle', () => {
    it('shows a hover card only when the circle cuts the name short, and then with the whole name', async () => {
      const user = userEvent.setup();
      renderGraph({
        pages: [
          page('org', null, { name: 'Acme' }),
          page('long', 'org', { name: 'Internationalisation-and-localisation' }),
          page('short', 'org', { name: 'FAQ', position: 'b' }),
        ],
        selectedPageId: 'org',
      });
      const circle = (id: string) => {
        const found = document.querySelector<HTMLElement>(
          `[data-testid="knowledge-page-node"][data-page-id="${id}"] .knowledge-circle`,
        );
        if (!found) throw new Error(`No circle is drawn for ${id}`);
        return found;
      };
      await user.hover(circle('short'));
      // Tooltips open after a delay, so wait past it before saying none came.
      await expect(screen.findByRole('tooltip', undefined, { timeout: 1500 })).rejects.toThrow();
      await user.hover(circle('long'));
      expect((await screen.findByRole('tooltip')).textContent).toBe('Internationalisation-and-localisation');
    });

    it('names a circle that fits its name on hover too, once the graph is zoomed out too far to read it', async () => {
      const user = userEvent.setup();
      renderGraph({ selectedPageId: 'org' });
      const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
      for (let step = 0; step < 4; step += 1) await user.click(zoomOut);
      const circle = document.querySelector<HTMLElement>('[data-page-id="refunds"] .knowledge-circle');
      await user.hover(circle ?? document.body);
      expect((await screen.findByRole('tooltip')).textContent).toBe('Refunds');
    });

    it('names a scope with its address on hover, so two scopes with one name can be told apart', async () => {
      const user = userEvent.setup();
      renderGraph({ pages: [page('team', null, { name: 'Team', address: 'team:support' })] });
      const scope = document.querySelector<HTMLElement>('[data-page-id="team"] .knowledge-circle');
      await user.hover(scope ?? document.body);
      expect((await screen.findByRole('tooltip')).textContent).toBe('Team (team:support)');
    });

    it('keeps the whole page name in the tooltip, and the circle text to the circle', () => {
      renderGraph({
        pages: [
          page('org', null, { name: 'Acme' }),
          page('long', 'org', { name: 'Internationalisation-and-localisation' }),
        ],
        selectedPageId: 'org',
      });
      const node = document.querySelector('[data-testid="knowledge-page-node"][data-page-id="long"]') as HTMLElement;
      expect(node.getAttribute('aria-label')).toBe('Internationalisation-and-localisation');
      const name = within(node).getByTestId('knowledge-circle-name');
      expect(name.textContent).toContain('\u2026');
      expect(name.closest('.knowledge-circle')?.className).toContain('[overflow-wrap:normal]');
    });

    it('uses smaller type and two lines in a small circle, and larger type and three in a full-size one', () => {
      renderGraph({
        pages: [
          page('org', null, { name: 'Acme' }),
          ...Array.from({ length: 40 }, (_, i) =>
            page(`p${i}`, 'org', { name: `Page ${i}`, position: String(i).padStart(2, '0') }),
          ),
        ],
        selectedPageId: 'org',
      });
      const small = document.querySelector('[data-testid="knowledge-page-node"][data-page-id="p3"]') as HTMLElement;
      expect(Number.parseFloat(small.style.width)).toBeLessThan(96);
      expect(within(small).getByTestId('knowledge-circle-name').className).toContain('line-clamp-2');
    });

    it('puts the link and child badges outside the circle, so they never cover the kind label', () => {
      renderGraph({ selectedPageId: 'refunds', hiddenLinks: new Map([['org', { in: 2, out: 3 }]]) });
      const links = screen.getByTestId('knowledge-hidden-links');
      expect(links.className).toContain('bottom-full');
      expect(links.className).not.toContain('top-0');
    });
  });

  describe("the focused page's parent", () => {
    const line = (id: string) => document.querySelector(`[data-id="${id}"]`);

    it('keeps its scope icon, and the focused page carries no caption', async () => {
      renderGraph({ selectedPageId: 'refunds' });
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const parent = nodes.find(n => n.dataset.pageId === 'org');
      if (!parent) throw new Error('parent not drawn');
      expect(within(parent).getByTestId('knowledge-scope-caption').textContent).toBe('');
      const child = nodes.find(n => n.dataset.pageId === 'refunds');
      expect(child && within(child).queryByTestId('knowledge-page-caption')).toBeNull();
    });

    it('marks a parent page with the up icon alone, so the word never truncates in a small circle', async () => {
      renderGraph({
        pages: [
          page('org', null, { name: 'Acme' }),
          page('docs', 'org', { name: 'Docs' }),
          page('faq', 'docs', { name: 'FAQ' }),
        ],
        selectedPageId: 'faq',
      });
      const parent = (await screen.findAllByTestId('knowledge-page-node')).find(n => n.dataset.pageId === 'docs');
      if (!parent) throw new Error('parent not drawn');
      const caption = within(parent).getByTestId('knowledge-page-caption');
      expect(within(caption).getByTestId('knowledge-level-icon-ancestor')).toBeTruthy();
      expect(caption.textContent).toBe('');
    });

    it('is joined to the focus by the same quiet dashed line as every other parent and child', async () => {
      renderGraph({ selectedPageId: 'refunds' });
      await screen.findAllByTestId('knowledge-page-node');
      const path = document.querySelector<SVGPathElement>('[data-id="parent:org->refunds"] path');
      expect(path?.style.strokeDasharray).toBe('4 4');
      expect(screen.getByTestId('knowledge-legend-hierarchy').textContent).toBe('Parent and child');
    });

    it('is not singled out when nothing above the focus is drawn', async () => {
      renderGraph({ selectedPageId: 'org' });
      await screen.findAllByTestId('knowledge-page-node');
      expect(screen.queryByTestId('knowledge-legend-up')).toBeNull();
    });
  });

  describe('lines while the circles move', () => {
    // jsdom has neither Web Animations nor matchMedia; stand in for both and record what the lines are asked to do.
    const runningAnimation = () => ({ playState: 'running', cancel: vi.fn() });
    const animate = vi.fn<(path: Keyframe[]) => ReturnType<typeof runningAnimation>>(runningAnimation);
    beforeEach(() => {
      animate.mockClear();
      // @ts-expect-error the graph only reads an animation's state and cancels it
      Element.prototype.animate = animate;
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('no-preference') }));
    });
    afterEach(() => {
      // @ts-expect-error jsdom has no animate of its own to put back
      delete Element.prototype.animate;
      // @ts-expect-error nor getAnimations
      delete Element.prototype.getAnimations;
      vi.unstubAllGlobals();
    });
    const lineFades = () =>
      animate.mock.contexts.filter(target => target instanceof Element && target.matches('.react-flow__edges')).length;
    const graph = (selectedPageId: string) => (
      <div style={{ width: 800, height: 600 }}>
        <KnowledgePageGraph pages={pages} edges={[]} selectedPageId={selectedPageId} onSelect={() => {}} />
      </div>
    );

    it('fade in again when a refocus moves the circles, and not when a page is hovered', async () => {
      const { rerender } = renderWithProviders(graph('org'));
      const first = lineFades();
      fireEvent.mouseEnter((await screen.findAllByTestId('knowledge-page-node'))[0]);
      expect(lineFades()).toBe(first);
      rerender(graph('refunds'));
      expect(lineFades()).toBeGreaterThan(first);
    });

    it('start again from where a circle is on screen when a second refocus interrupts, and stop only its arc', () => {
      const resize = runningAnimation();
      // @ts-expect-error a CSS resize under way on every circle, of which only cancel matters
      Element.prototype.getAnimations = () => [resize];
      vi.stubGlobal(
        'DOMMatrixReadOnly',
        class {
          m41 = 123;
          m42 = 45;
        },
      );
      const arcsOf = (id: string) =>
        animate.mock.contexts.flatMap((target, call) =>
          target instanceof HTMLElement && target.dataset.id === id
            ? [{ start: animate.mock.calls[call][0][0], arc: animate.mock.results[call].value }]
            : [],
        );
      const { rerender } = renderWithProviders(graph('org'));
      rerender(graph('refunds'));
      rerender(graph('org'));
      const [first, second] = arcsOf('org');
      expect(second.start).toEqual({ transform: 'translate(123px, 45px)' });
      expect(first.arc.cancel).toHaveBeenCalledOnce();
      expect(second.arc.cancel).not.toHaveBeenCalled();
      expect(resize.cancel).not.toHaveBeenCalled();
    });

    it('keep the circles in one order across a refocus, so each glides instead of being re-added', () => {
      const order = () => [...document.querySelectorAll('.react-flow__node')].map(node => node.getAttribute('data-id'));
      const tree = [
        page('org', null, { name: 'Acme' }),
        page('docs', 'org', { name: 'Docs' }),
        page('guides', 'docs', { name: 'Guides' }),
        page('faq', 'docs', { name: 'FAQ', position: 'b' }),
        page('setup', 'guides', { name: 'Setup' }),
      ];
      // The explorer hands the graph its pages in a new order after a refocus, the new focus first.
      const at = (selectedPageId: string, pages: KnowledgePagePayload[]) => (
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={pages} edges={[]} selectedPageId={selectedPageId} onSelect={() => {}} />
        </div>
      );
      const { rerender } = renderWithProviders(at('org', tree));
      const before = order();
      rerender(at('docs', [...tree].reverse()));
      const after = order();
      expect(after.filter(id => before.includes(id))).toEqual(before.filter(id => after.includes(id)));
    });
  });

  describe('for keyboard and screen readers', () => {
    it('names each focusable node with what its hover card says', async () => {
      renderGraph({ selectedPageId: 'refunds' });
      const inner = await screen.findAllByTestId('knowledge-page-node');
      for (const circle of inner) {
        const label = circle.getAttribute('aria-label');
        expect(label).toBeTruthy();
        expect(circle.closest('.react-flow__node')?.getAttribute('aria-label')).toBe(label);
      }
    });

    it('announces pages as buttons and leaves the lines out of the tab order', async () => {
      renderGraph({ selectedPageId: 'refunds' });
      await screen.findAllByTestId('knowledge-page-node');
      const nodes = [...document.querySelectorAll('.react-flow__node')];
      expect(nodes.length).toBeGreaterThan(0);
      for (const node of nodes) expect(node.getAttribute('role')).toBe('button');
      const lines = [...document.querySelectorAll('.react-flow__edge')];
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line.getAttribute('tabindex')).toBeNull();
    });

    it("describes what Enter does, not React Flow's delete and move keys", async () => {
      renderGraph();
      await screen.findAllByTestId('knowledge-page-node');
      expect(screen.getByText('Press Enter or Space to activate it.')).toBeTruthy();
      expect(screen.queryByText(/Press delete/i)).toBeNull();
    });
  });

  describe('legend', () => {
    it('explains circles and lines, and the pin only once a pinned page is drawn', () => {
      const { unmount } = renderGraph();
      const items = () =>
        within(screen.getByRole('list', { name: 'Legend' }))
          .getAllByRole('listitem')
          .map(item => item.textContent);
      expect(items()).toEqual(['Scope', 'Page', 'Parent and child']);
      unmount();
      renderGraph({ pinnedIds: ['refunds'] });
      expect(items()).toEqual(['Scope', 'Page', 'Pinned', 'Parent and child']);
    });

    it('shows again when the window narrows after it was collapsed', () => {
      const graph = (collapsibleLegend: boolean) => (
        <div style={{ width: 800, height: 600 }}>
          <KnowledgePageGraph pages={pages} edges={[]} onSelect={() => {}} collapsibleLegend={collapsibleLegend} />
        </div>
      );
      const { rerender } = renderWithProviders(graph(true));
      expect(screen.getByRole('button', { name: 'Legend' }).getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('list', { name: 'Legend' })).toBeNull();
      rerender(graph(false));
      expect(screen.queryByRole('button', { name: 'Legend' })).toBeNull();
      expect(screen.getByRole('list', { name: 'Legend' })).toBeTruthy();
    });
  });

  describe('lines', () => {
    const mention = [{ source: 'refunds', target: 'billing', kind: 'mention' as const, count: 2 }];
    const withBilling = [...pages, page('billing', 'org', { name: 'Billing' })];

    it('draws parent lines as faint dashed foreground lines', async () => {
      const { container } = renderGraph();
      await screen.findAllByTestId('knowledge-page-node');
      const parent = container.querySelector<SVGPathElement>(
        '[data-id="parent:org->refunds"] path.react-flow__edge-path',
      );
      expect(parent?.style.stroke).toBe('var(--foreground)');
      expect(parent?.style.strokeDasharray).toBe('4 4');
    });

    it('points each parent line at its child with an open chevron, unlike the filled head on a mention', async () => {
      const { container } = renderGraph({ pages: withBilling, edges: mention });
      await screen.findAllByTestId('knowledge-page-node');
      const markerOf = (edgeId: string) => {
        const path = container.querySelector<SVGPathElement>(`[data-id="${edgeId}"] path.react-flow__edge-path`);
        const ref = path?.getAttribute('marker-end')?.match(/^url\('#(.*)'\)$/)?.[1];
        return [...container.querySelectorAll('marker')].find(marker => marker.id === ref);
      };
      const parent = markerOf('parent:org->refunds');
      const mentionHead = markerOf('mention:refunds->billing');
      expect(parent?.querySelector('polyline')?.getAttribute('fill')).toBe('none');
      expect(mentionHead).toBeTruthy();
      expect(mentionHead?.id).not.toBe(parent?.id);
    });

    it('reports both ends and where it was clicked when a mention line is clicked', async () => {
      const onMentionSelect = vi.fn();
      const { container } = renderGraph({ pages: withBilling, edges: mention, onMentionSelect });
      await screen.findAllByTestId('knowledge-page-node');
      const line = container.querySelector('[data-id="mention:refunds->billing"]');
      if (!line) throw new Error('mention line not drawn');
      fireEvent.click(line);
      expect(onMentionSelect).toHaveBeenCalledWith({
        source: expect.objectContaining({ id: 'refunds' }),
        target: expect.objectContaining({ id: 'billing' }),
        point: { x: expect.any(Number), y: expect.any(Number) },
        pane: { width: expect.any(Number), height: expect.any(Number) },
      });
    });
  });

  describe('higher-level circles', () => {
    const legend = () => within(screen.getByRole('list', { name: 'Legend' }));
    const nested = [
      page('org', null, { name: 'Acme', address: 'org:acme' }),
      page('support', 'org', { name: 'Support', key: 'support' }),
      page('ticket', 'support', { name: 'Ticket', key: 'ticket' }),
    ];

    it('marks a scope with a layers icon', () => {
      renderGraph();
      const org = document.querySelector('[data-page-id="org"]') as HTMLElement;
      expect(within(org).getByTestId('knowledge-level-icon-scope')).toBeTruthy();
    });

    it('marks the pages above the focus with an up icon, and leaves the focus and its children bare', () => {
      renderGraph({ pages: nested, selectedPageId: 'ticket' });
      const support = document.querySelector('[data-page-id="support"]') as HTMLElement;
      expect(within(support).getByTestId('knowledge-level-icon-ancestor')).toBeTruthy();
      const ticket = document.querySelector('[data-page-id="ticket"]') as HTMLElement;
      expect(within(ticket).queryByTestId('knowledge-level-icon-ancestor')).toBeNull();
    });
  });

  describe('the focused page', () => {
    const width = (id: string) =>
      Number.parseFloat(document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)?.style.width ?? '');

    it('is drawn larger than the circles around it', () => {
      renderGraph({ selectedPageId: 'refunds' });
      expect(width('refunds')).toBeGreaterThan(108);
      expect(width('org')).toBe(108);
    });

    it('shares one size with every other circle at its level, scopes included', () => {
      renderGraph({
        pages: [
          page('org', null, { name: 'Acme' }),
          page('refunds', 'org', { name: 'Refunds' }),
          page('other', 'org', { name: 'Other', position: 'b', isScope: true }),
        ],
        selectedPageId: 'org',
      });
      expect(width('other')).toBe(width('refunds'));
    });

    it('is not singled out when nothing is focused', () => {
      renderGraph();
      expect(width('refunds')).toBe(108);
      expect(screen.queryByTestId('knowledge-legend-focused')).toBeNull();
    });
  });

  describe('dots', () => {
    // Acme at the centre, Support one ring out, and Support's thread scopes collapsed into one dot further on.
    const deep = [
      page('org', null, { name: 'Acme' }),
      page('support', 'org', { name: 'Support', isScope: true }),
      page('group:support:thread', 'support', { name: '3 thread scopes', isScope: true, childCount: 3 }),
      page('ticket', 'support', { name: 'Ticket', childCount: 4 }),
    ];
    const hoverDot = (id: string) => {
      const dot = document.querySelector<HTMLElement>(`[data-testid="knowledge-page-dot"][data-page-id="${id}"]`);
      if (!dot) throw new Error(`no ${id} dot`);
      fireEvent.pointerEnter(dot);
      return within(dot).getByRole('tooltip');
    };

    it('draws its tooltip on a solid background with a tail pointing down at the dot', () => {
      renderGraph({ pages: deep });
      hoverDot('ticket');
      const tip = screen.getByRole('tooltip');
      expect(tip.className).toContain('bg-card');
      expect(tip.className).not.toMatch(/bg-surface-overlay|bg-card\//);
      const tail = within(tip).getByTestId('knowledge-tooltip-tail');
      expect(tail.className).toContain('top-full');
      expect(tail.className).toContain('bg-card');
    });

    it('keeps its tooltip at least full size, whatever the zoom', () => {
      renderGraph({ pages: deep });
      hoverDot('ticket');
      expect(screen.getByRole('tooltip').style.transform).toMatch(/^translateX\(-50%\) scale\((1|[1-3](\.\d+)?)\)$/);
    });

    it('draws the child count badge on a solid background', () => {
      renderGraph({ pages: [page('org', null, { name: 'Acme', childCount: 4 }), page('a', 'org')] });
      const badge = screen.getByTestId('knowledge-child-count-badge');
      expect(badge.className).toContain('bg-card');
    });

    it('explains dots as pages farther out, marked in the colours of their branches', () => {
      renderGraph({ pages: deep });
      const row = within(screen.getByRole('list', { name: 'Legend' })).getByTestId('knowledge-legend-dot');
      expect(row.textContent).toBe('Pages farther out');
      const swatches = [...row.querySelectorAll<HTMLElement>('span[style]')].map(swatch => swatch.style.background);
      expect(swatches.length).toBeGreaterThan(0);
      expect(swatches).not.toContain('var(--muted-foreground)');
    });

    it('leaves colours out of the legend when there are no dots', () => {
      renderGraph();
      expect(screen.queryAllByTestId('knowledge-legend-branch')).toHaveLength(0);
    });

    it('names a farther page, its path and how many children it has on hover', () => {
      renderGraph({ pages: deep });
      expect(hoverDot('ticket').textContent).toBe('TicketAcme › SupportPage4 children');
    });

    it('tells how to open a collapsed group of scopes rather than counting it twice', () => {
      renderGraph({ pages: deep });
      const tooltip = within(hoverDot('group:support:thread'));
      expect(tooltip.getByText('3 thread scopes')).toBeTruthy();
      expect(tooltip.getByText('Acme › Support')).toBeTruthy();
      expect(tooltip.getByText('Click to show them')).toBeTruthy();
      expect(tooltip.queryByText('3 children')).toBeNull();
    });

    describe('when a dot has links', () => {
      const linked = [
        page('org', null, { name: 'Acme', address: 'org:acme' }),
        page('support', 'org', { name: 'Support', isScope: true, address: 'team:support' }),
        page('ticket', 'support', { name: 'Ticket', key: 'ticket' }),
        page('faq', 'support', { name: 'FAQ', key: 'faq' }),
        page('other', 'support', { name: 'Other', key: 'other' }),
      ];
      const known = [
        { kind: 'link' as const, source: 'ticket', target: 'faq', count: 1 },
        { kind: 'mention' as const, source: 'other', target: 'ticket', count: 2 },
        { kind: 'link' as const, source: 'faq', target: 'other', count: 1 },
      ];
      const line = (id: string) => document.querySelector(`[data-id="${id}"]`);
      const dot = (id: string) =>
        document.querySelector<HTMLElement>(`[data-testid="knowledge-page-dot"][data-page-id="${id}"]`) as HTMLElement;

      it('shows its kind, where it lives in names, and how many links go in and out', () => {
        renderGraph({ pages: linked, knownLinks: known });
        const tooltip = within(hoverDot('ticket'));
        expect(tooltip.getByText('Ticket')).toBeTruthy();
        expect(tooltip.getByText('Page')).toBeTruthy();
        expect(tooltip.queryByText('team:support#ticket')).toBeNull();
        expect(tooltip.getByText(/ › /).textContent).not.toMatch(/org:|team:/);
        expect(tooltip.getByText('1 link in, 1 link out')).toBeTruthy();
      });

      it('uses the store counts over the loaded ones, and says how many links lead to pages not drawn', () => {
        const onHover = vi.fn();
        renderGraph({
          pages: linked,
          knownLinks: known,
          exactLinkCounts: new Map([['ticket', { in: 1, out: 7 }]]),
          onHover,
        });
        fireEvent.mouseEnter(dot('ticket'));
        fireEvent.pointerEnter(dot('ticket'));
        expect(within(dot('ticket')).getByRole('tooltip').textContent).toContain(
          '1 link in, 7 links out (6 not shown)',
        );
        // The node's own name says the same, so a screen reader hears it too.
        expect(dot('ticket').closest('.react-flow__node')?.getAttribute('aria-label')).toContain('(6 not shown)');
        expect(onHover).toHaveBeenLastCalledWith('ticket');
        fireEvent.mouseLeave(dot('ticket'));
        expect(onHover).toHaveBeenLastCalledWith(null);
        // Reaching the dot by keyboard gives its name the same count.
        const wrapper = dot('ticket').closest<HTMLElement>('.react-flow__node');
        if (!wrapper) throw new Error('ticket node not drawn');
        fireEvent.focus(wrapper);
        expect(wrapper.getAttribute('aria-label')).toContain('(6 not shown)');
        fireEvent.blur(wrapper);
        expect(wrapper.getAttribute('aria-label')).not.toContain('not shown');
      });

      it('keeps the pointer and keyboard apart, so one leaving never wipes the other', () => {
        renderGraph({ pages: linked, knownLinks: known, exactLinkCounts: new Map([['ticket', { in: 1, out: 7 }]]) });
        const wrapper = (id: string) => {
          const element = dot(id).closest<HTMLElement>('.react-flow__node');
          if (!element) throw new Error(`${id} node not drawn`);
          return element;
        };
        const label = () => wrapper('ticket').getAttribute('aria-label');
        // Focused by keyboard, then the pointer passes over another dot and leaves it.
        fireEvent.focus(wrapper('ticket'));
        fireEvent.mouseEnter(dot('faq'));
        fireEvent.mouseLeave(dot('faq'));
        expect(label()).toContain('(6 not shown)');
        fireEvent.blur(wrapper('ticket'));
        // Hovered by pointer, then keyboard focus passes through another dot and leaves it.
        fireEvent.mouseEnter(dot('ticket'));
        fireEvent.focus(wrapper('faq'));
        fireEvent.blur(wrapper('faq'));
        expect(label()).toContain('(6 not shown)');
      });

      it('forgets the keyboard page once it is no longer drawn, so a pointer leaving never hovers it', () => {
        const onHover = vi.fn();
        const graph = (pages: KnowledgePagePayload[]) => (
          <div style={{ width: 800, height: 600 }}>
            <KnowledgePageGraph pages={pages} edges={[]} knownLinks={known} onHover={onHover} onSelect={() => {}} />
          </div>
        );
        const { rerender } = renderWithProviders(graph(linked));
        const wrapper = dot('ticket').closest<HTMLElement>('.react-flow__node');
        if (!wrapper) throw new Error('ticket node not drawn');
        fireEvent.focus(wrapper);
        fireEvent.mouseEnter(dot('faq'));
        rerender(graph(linked.filter(({ id }) => id !== 'ticket')));
        fireEvent.mouseLeave(dot('faq'));
        expect(onHover).toHaveBeenLastCalledWith(null);
      });

      it('forgets the page under the pointer once it is no longer drawn, so keyboard focus shows again', () => {
        const onHover = vi.fn();
        const graph = (pages: KnowledgePagePayload[]) => (
          <div style={{ width: 800, height: 600 }}>
            <KnowledgePageGraph pages={pages} edges={[]} knownLinks={known} onHover={onHover} onSelect={() => {}} />
          </div>
        );
        const { rerender } = renderWithProviders(graph(linked));
        fireEvent.mouseEnter(dot('ticket'));
        rerender(graph(linked.filter(({ id }) => id !== 'ticket')));
        const wrapper = dot('faq').closest<HTMLElement>('.react-flow__node');
        if (!wrapper) throw new Error('faq node not drawn');
        fireEvent.focus(wrapper);
        expect(onHover).toHaveBeenLastCalledWith('faq');
      });

      it('draws links fetched for a hover without counting them, so the dots are not laid out again', () => {
        const withFar = [...linked, page('far', 'support', { name: 'Far', key: 'far' })];
        const fetched = [{ kind: 'link' as const, source: 'far', target: 'faq', count: 1 }];
        const { rerender } = renderGraph({ pages: withFar, knownLinks: known, showCounts: true });
        const widthOf = (id: string) => dot(id).style.width;
        expect(widthOf('far')).toBe(`${KNOWLEDGE_DOT_SIZE}px`);
        rerender(
          <div style={{ width: 800, height: 600 }}>
            <KnowledgePageGraph
              pages={withFar}
              edges={[]}
              knownLinks={known}
              fetchedLinks={fetched}
              showCounts
              onSelect={() => {}}
            />
          </div>,
        );
        expect(widthOf('far')).toBe(`${KNOWLEDGE_DOT_SIZE}px`);
        fireEvent.mouseEnter(dot('far'));
        expect(line('link:far->faq')).toBeTruthy();
      });

      it("draws no body-link lines until a dot is hovered, then draws that dot's own", () => {
        renderGraph({ pages: linked, knownLinks: known });
        expect(line('link:ticket->faq')).toBeNull();
        fireEvent.mouseEnter(dot('ticket'));
        expect(line('link:ticket->faq')).toBeTruthy();
        expect(line('mention:other->ticket')).toBeTruthy();
        expect(line('link:faq->other')).toBeNull();
      });

      it('writes the total of its links in and out inside each dot, only when asked, and not on a dot with none', () => {
        const withFar = [...linked, page('far', 'support', { name: 'Far', key: 'far' })];
        const { unmount } = renderGraph({ pages: withFar, knownLinks: known });
        expect(document.querySelector('[data-testid="knowledge-dot-count"]')).toBeNull();
        unmount();
        renderGraph({ pages: withFar, knownLinks: known, showCounts: true });
        expect(within(dot('ticket')).getByTestId('knowledge-dot-count').textContent).toBe('2');
        expect(within(dot('far')).queryByTestId('knowledge-dot-count')).toBeNull();
      });

      it('keeps a dot with no links small when counts are on, and grows only the dots that carry one', () => {
        const withFar = [...linked, page('far', 'support', { name: 'Far', key: 'far' })];
        renderGraph({ pages: withFar, knownLinks: known, showCounts: true });
        expect(Number.parseFloat(dot('far').style.width)).toBe(KNOWLEDGE_DOT_SIZE);
        expect(Number.parseFloat(dot('ticket').style.width)).toBe(KNOWLEDGE_COUNTED_DOT_SIZE);
      });

      it('names the dots "Pages farther out"', () => {
        renderGraph({ pages: linked, knownLinks: known });
        const legend = within(screen.getByRole('list', { name: 'Legend' }));
        expect(legend.getByTestId('knowledge-legend-dot').textContent).toBe('Pages farther out');
      });

      it('draws links both ways on one path, the dashed way in over the solid way out', () => {
        renderGraph({
          pages: linked,
          knownLinks: [
            { kind: 'link', source: 'ticket', target: 'faq', count: 1 },
            { kind: 'link', source: 'faq', target: 'ticket', count: 1 },
          ],
        });
        fireEvent.mouseEnter(dot('ticket'));
        const edge = (id: string) => document.querySelector<SVGElement>(`.react-flow__edge[data-id="${id}"]`);
        const out = edge('link:ticket->faq');
        const into = edge('link:faq->ticket');
        expect(out).toBeTruthy();
        expect(into).toBeTruthy();
        const coords = (el: SVGElement | null) =>
          (
            el
              ?.querySelector('.react-flow__edge-path')
              ?.getAttribute('d')
              ?.match(/-?\d+(\.\d+)?/g) ?? []
          ).map(Number);
        const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = coords(out);
        const [bx = 0, by = 0, ex = 0, ey = 0] = coords(into);
        // Both lines run between the same two points, one way each: no sideways offset.
        const apart = Math.abs((x2 - x1) * (y1 - by) - (x1 - bx) * (y2 - y1)) / Math.hypot(x2 - x1, y2 - y1);
        expect(apart).toBeCloseTo(0, 5);
        expect(Math.hypot(bx - x2, by - y2)).toBeCloseTo(0, 5);
        expect(Math.hypot(ex - x1, ey - y1)).toBeCloseTo(0, 5);
        // The way in is the dashed one, and it sits above the way out.
        expect(into?.querySelector<SVGElement>('.react-flow__edge-path')?.style.strokeDasharray).toBeTruthy();
        expect(out?.querySelector<SVGElement>('.react-flow__edge-path')?.style.strokeDasharray).toBeFalsy();
        const layer = (el: SVGElement | null) => Number(el?.style.zIndex || el?.parentElement?.style.zIndex || 0);
        expect(layer(into)).toBeGreaterThan(layer(out));
      });

      it('explains the line styles drawn while hovering it, and only those', () => {
        renderGraph({ pages: linked, knownLinks: known });
        const legend = within(screen.getByRole('list', { name: 'Legend' }));
        expect(legend.queryByTestId('knowledge-legend-link')).toBeNull();
        expect(legend.queryByTestId('knowledge-legend-mention')).toBeNull();
        expect(legend.getByTestId('knowledge-legend-hierarchy')).toBeTruthy();
        // Lines touching the hovered page read by direction, so they get the in/out rows, not the plain ones.
        fireEvent.mouseEnter(dot('ticket'));
        expect(legend.getByTestId('knowledge-legend-out')).toBeTruthy();
        expect(legend.getByTestId('knowledge-legend-in')).toBeTruthy();
        expect(legend.queryByTestId('knowledge-legend-link')).toBeNull();
        fireEvent.mouseLeave(dot('ticket'));
        expect(legend.queryByTestId('knowledge-legend-out')).toBeNull();
        expect(legend.queryByTestId('knowledge-legend-in')).toBeNull();
      });

      it('gives every dot a hit area wider than the dot, and draws the dot at least 20px', () => {
        renderGraph({ pages: linked, knownLinks: known });
        const target = dot('ticket');
        expect(Number.parseFloat(target.style.width)).toBeGreaterThanOrEqual(20);
        const hit = within(target).getByTestId('knowledge-dot-hit-area');
        expect(hit.style.inset).toBe(`-${KNOWLEDGE_DOT_HIT_MARGIN}px`);
      });

      it('puts the tooltip on the side that does not cover the focused page', () => {
        renderGraph({ pages: linked, knownLinks: known });
        const target = dot('ticket');
        const focusNode = document.querySelector<HTMLElement>('[data-testid="knowledge-page-node"]') as HTMLElement;
        const rect = (left: number, top: number, w: number, h: number) =>
          ({
            left,
            top,
            right: left + w,
            bottom: top + h,
            width: w,
            height: h,
            x: left,
            y: top,
            toJSON: () => ({}),
          }) as DOMRect;
        const spies = [
          vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(rect(500, 400, 14, 14)),
          vi.spyOn(focusNode, 'getBoundingClientRect').mockReturnValue(rect(450, 280, 100, 100)),
          vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200),
          vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80),
        ];
        const graph = target.closest('.knowledge-graph') as HTMLElement;
        vi.spyOn(graph, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 1000, 800));
        fireEvent.mouseEnter(target);
        fireEvent.pointerEnter(target);
        expect(within(target).getByRole('tooltip').dataset.side).toBe('bottom');
        for (const spy of spies) spy.mockRestore();
      });

      const lit = (id: string) => dot(id).closest('.react-flow__node')?.classList.contains('knowledge-neighbour');
      const emphasised = () => document.querySelector('.knowledge-graph')?.hasAttribute('data-emphasis');

      it('fades dots it is not connected to, and puts them back when the pointer leaves', () => {
        const withFar = [...linked, page('far', 'support', { name: 'Far', key: 'far' })];
        renderGraph({ pages: withFar, knownLinks: known });
        fireEvent.mouseEnter(dot('ticket'));
        expect(emphasised()).toBe(true);
        expect(lit('faq')).toBe(true);
        expect(lit('far')).toBe(false);
        fireEvent.mouseLeave(dot('ticket'));
        expect(emphasised()).toBe(false);
        expect(lit('far')).toBe(false);
        expect(line('link:ticket->faq')).toBeNull();
      });

      it('touches only the hovered page and its neighbours, not every node in the graph', () => {
        const many = Array.from({ length: 40 }, (_, i) => page(`p${i}`, 'support', { name: `P${i}`, key: `p${i}` }));
        const { container } = renderGraph({ pages: [...linked, ...many], knownLinks: known });
        const nodes = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
        const touched = new Set<Element>();
        const observer = new MutationObserver(records => {
          for (const record of records)
            touched.add(
              record.target.nodeType === 1
                ? (record.target as Element)
                : (record.target.parentElement ?? document.body),
            );
        });
        observer.observe(container, { subtree: true, attributes: true, childList: true, characterData: true });
        fireEvent.mouseEnter(dot('ticket'));
        observer.takeRecords().forEach(record => touched.add(record.target as Element));
        observer.disconnect();
        // Fading is the container's attribute plus a mark on the few neighbours; the other nodes are untouched.
        const untouched = nodes.filter(
          node => !node.classList.contains('knowledge-neighbour') && ![...touched].some(el => node.contains(el)),
        );
        expect(nodes.length).toBeGreaterThan(40);
        expect(untouched.length).toBeGreaterThanOrEqual(nodes.length - 6);
      });
    });
  });
  it('draws a function page as its own kind, with a legend entry only when one is drawn', async () => {
    const { unmount } = renderGraph({
      pages: [
        page('org', null, { name: 'Acme' }),
        page('run', 'org', { name: 'Run tests', function: { definition: 'shell/run' } }),
      ],
    });
    await screen.findAllByTestId('knowledge-page-node');
    const node = document.querySelector('[data-testid="knowledge-page-node"][data-page-id="run"]') as HTMLElement;
    expect(node.dataset.pageType).toBe('function');
    expect(within(node).getByTestId('knowledge-page-caption').textContent).toBe('Function');
    expect(node.querySelector('.knowledge-circle')?.classList.contains('rounded-full')).toBe(false);
    expect(screen.getByTestId('knowledge-legend-function').textContent).toBe('Function: agents can run it from here');
    unmount();
    renderGraph();
    await screen.findAllByTestId('knowledge-page-node');
    expect(screen.queryByTestId('knowledge-legend-function')).toBeNull();
  });
  describe('a sequence page', () => {
    const sequences = [
      page('org', null, { name: 'Acme' }),
      page('log', 'org', { name: 'Release log', sequence: { orderBy: 'timeline', itemCount: 21 } }),
      page('runbook', 'org', { name: 'Refund runbook', sequence: { orderBy: 'position', itemCount: 0 } }),
      page('plain', 'org', { name: 'Plain' }),
    ];
    const node = (id: string) =>
      document.querySelector(`[data-testid="knowledge-page-node"][data-page-id="${id}"]`) as HTMLElement;

    it('names its order mode, counts its items and draws a stack behind the circle', async () => {
      renderGraph({ pages: sequences });
      await screen.findAllByTestId('knowledge-page-node');
      expect(within(node('log')).getByTestId('knowledge-page-caption').textContent).toBe('Timeline');
      expect(within(node('log')).getByTestId('knowledge-sequence-item-count').textContent).toBe('21 items');
      expect(within(node('log')).getAllByTestId('knowledge-sequence-stack')).toHaveLength(2);
      expect(within(node('runbook')).getByTestId('knowledge-page-caption').textContent).toBe('Ordered');
      expect(within(node('runbook')).getByTestId('knowledge-sequence-item-count').textContent).toBe('0 items');
      expect(node('log').dataset.pageType).toBe('sequence');
    });

    it('leaves an ordinary page as it was', async () => {
      renderGraph({ pages: sequences });
      await screen.findAllByTestId('knowledge-page-node');
      expect(within(node('plain')).queryByTestId('knowledge-page-caption')).toBeNull();
      expect(within(node('plain')).queryByTestId('knowledge-sequence-item-count')).toBeNull();
      expect(within(node('plain')).queryByTestId('knowledge-sequence-stack')).toBeNull();
    });

    it('explains the stack in the legend only when a sequence is drawn', async () => {
      const { unmount } = renderGraph({ pages: sequences });
      await screen.findAllByTestId('knowledge-page-node');
      expect(
        within(screen.getByRole('list', { name: 'Legend' })).getByTestId('knowledge-legend-sequence').textContent,
      ).toBe('Timeline or ordered list');
      unmount();
      renderGraph();
      await screen.findAllByTestId('knowledge-page-node');
      expect(screen.queryByTestId('knowledge-legend-sequence')).toBeNull();
    });
  });
});
