import type { KnowledgeItemLinksResponse, KnowledgeLinkCountsResponse } from '@mastra/client-js';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import KnowledgePage from '../index';
import {
  emptyKnowledgeGraph,
  knowledgeGraph,
  knowledgeGraphWithDenials,
  knowledgeGraphWithGrants,
  knowledgeGraphWithTimeline,
  knowledgeTreeLevelWithTimeline,
  knowledgeInstances,
  noKnowledgeInstances,
  knowledgeTreeLevel,
  knowledgeTreeLevelWithChargebacks,
  paymentsActivity,
  runbookTimelineItems,
  paymentsPage,
  paymentsPageMarkdownView,
  paymentsPageView,
  paymentsRestoredActivity,
  paymentsPageViewAfterEdit,
  paymentsUpdatedNotice,
  runbookSearch,
  runbookPage,
  runbookPageView,
  runbookOldItem,
  noPageLinks,
  knowledgeGraphWithDisplayLabel,
} from './fixtures/knowledge';
import { Link } from '@/lib/link';
import { stubLinkPaths } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const api = `${TEST_BASE_URL}/api/knowledge`;

function LocationProbe() {
  return <output data-testid="location-search">{useLocation().search}</output>;
}

const renderPage = (entry = '/knowledge') =>
  renderWithProviders(
    <TooltipProvider>
      <LinkComponentProvider Link={Link} navigate={() => {}} paths={stubLinkPaths}>
        <Routes>
          <Route path="/knowledge" element={<KnowledgePage />} />
        </Routes>
        <LocationProbe />
      </LinkComponentProvider>
    </TooltipProvider>,
    { router: { initialEntries: [entry] } },
  );

const withInstance = (graph = knowledgeGraph) =>
  server.use(
    http.get(api, () => HttpResponse.json(knowledgeInstances)),
    http.get(`${api}/main/graph`, () => HttpResponse.json(graph)),
    http.get(`${api}/main/tree`, ({ request }) =>
      HttpResponse.json(knowledgeTreeLevel(new URL(request.url).searchParams.get('parentId'))),
    ),
    http.get(`${api}/main/activity`, () => HttpResponse.json({ events: [] })),
    // A server on an older @mastra/core can't stream changes; the page then polls.
    http.get(`${api}/main/events`, () => HttpResponse.json({ error: 'Not implemented' }, { status: 501 })),
  );

async function renderGestureCanvas() {
  withInstance();
  server.use(
    http.get(`${api}/main/link-counts`, () => HttpResponse.json({ counts: {} } satisfies KnowledgeLinkCountsResponse)),
  );
  const { container } = renderPage('/knowledge?view=graph');
  await screen.findAllByTestId('knowledge-page-node');
  const pane = container.querySelector('.react-flow__pane');
  const viewport = container.querySelector<HTMLElement>('.react-flow__viewport');
  if (!pane || !viewport) throw new Error('Expected the loaded Knowledge canvas');
  return {
    pane,
    position: () => {
      const transform = viewport.style.transform.match(/^translate\(([^,]+)px,\s*([^)]+)px\) scale\(([^)]+)\)$/);
      if (!transform) throw new Error(`Unexpected canvas transform: ${viewport.style.transform}`);
      return { x: Number(transform[1]), y: Number(transform[2]), zoom: Number(transform[3]) };
    },
  };
}

/** An events route that stays open; `push` sends one change notice down it. */
function withChangeStream() {
  const encoder = new TextEncoder();
  let send: ((chunk: string) => void) | undefined;
  server.use(
    http.get(`${api}/main/events`, () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          send = chunk => controller.enqueue(encoder.encode(chunk));
          send(': connected\n\n');
        },
      });
      return new HttpResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }),
  );
  return {
    connected: () => waitFor(() => expect(send).toBeDefined()),
    push: (notice: unknown) => send?.(`data: ${JSON.stringify(notice)}\n\n`),
  };
}

describe('Knowledge page', () => {
  describe.each([
    [
      'does not register the Knowledge routes',
      () => HttpResponse.json({ error: 'Not found' }, { status: 404 }),
      'Set up Knowledge',
    ],
    [
      'lists no Knowledge instances the caller can read',
      () => HttpResponse.json(noKnowledgeInstances),
      'No Knowledge instances',
    ],
  ])('when the server %s', (_condition, respond, title) => {
    const withoutKnowledge = () => server.use(http.get(api, respond));

    it(`shows "${title}"`, async () => {
      withoutKnowledge();
      renderPage();
      expect(await screen.findByText(title)).toBeTruthy();
    });

    it('links to the Knowledge docs', async () => {
      withoutKnowledge();
      renderPage();
      const link = await screen.findByRole('link', { name: /Knowledge documentation/ });
      expect(link.getAttribute('href')).toBe('https://mastra.ai/docs/knowledge/overview');
    });
  });

  describe('when the caller lacks knowledge:read', () => {
    it('shows the permission wall', async () => {
      server.use(http.get(api, () => HttpResponse.json({ error: 'Forbidden' }, { status: 403 })));
      renderPage();
      expect(await screen.findByText(/Permission Denied/i)).toBeTruthy();
    });
  });

  describe('when the instance has no pages yet', () => {
    it('says agents add them as they run', async () => {
      withInstance(emptyKnowledgeGraph);
      renderPage();
      expect(await screen.findByText('No pages yet')).toBeTruthy();
    });
  });

  describe('when the instance has pages', () => {
    it('reads the graph without asking for a scope', async () => {
      const graphQueries: string[] = [];
      withInstance();
      server.use(
        http.get(`${api}/main/graph`, ({ request }) => {
          graphQueries.push(new URL(request.url).search);
          return HttpResponse.json(knowledgeGraph);
        }),
      );
      renderPage();
      await waitFor(() => expect(graphQueries).toEqual(['']));
    });

    it('lists every page in the tree under its scope once the scope is opened', async () => {
      withInstance();
      renderPage();
      const tree = await screen.findByRole('tree');
      expect(within(tree).getByText('Acme')).toBeTruthy();
      expect(within(tree).queryByText('Payments Service')).toBeNull();
      fireEvent.click(await within(tree).findByRole('button', { name: 'Expand Acme' }));
      expect(await within(tree).findByText('Payments Service')).toBeTruthy();
      expect(within(tree).getByText('Deploy Runbook')).toBeTruthy();
    });
  });

  describe('when a two-finger scroll moves across the graph', () => {
    it('pans in both directions at the current zoom', async () => {
      const { pane, position } = await renderGestureCanvas();
      const before = position();

      fireEvent.wheel(pane, { deltaX: 80, deltaY: 50 });

      await waitFor(() => {
        const after = position();
        expect(after.x).toBeLessThan(before.x);
        expect(after.y).toBeLessThan(before.y);
        expect(after.zoom).toBe(before.zoom);
      });
    });
  });

  describe('when a trackpad pinch zooms in on the graph', () => {
    it('increases the zoom', async () => {
      const { pane, position } = await renderGestureCanvas();
      const before = position();

      // Browsers send trackpad pinches as wheel events with Ctrl set.
      fireEvent.wheel(pane, { ctrlKey: true, deltaY: -100 });

      await waitFor(() => expect(position().zoom).toBeGreaterThan(before.zoom));
    });
  });

  describe('when a trackpad pinch reaches a zoom limit', () => {
    it.each([
      { button: 'Zoom out', deltaY: 4000, limit: 0.1 },
      { button: 'Zoom in', deltaY: -4000, limit: 2 },
    ])('disables $button', async ({ button, deltaY, limit }) => {
      const { pane, position } = await renderGestureCanvas();
      const control = screen.getByRole('button', { name: button });
      expect(control.hasAttribute('disabled')).toBe(false);

      fireEvent.wheel(pane, { ctrlKey: true, deltaY });

      await waitFor(() => expect(position().zoom).toBe(limit));
      expect(control.hasAttribute('disabled')).toBe(true);
    });
  });

  describe('when the server sends grants between scopes', () => {
    it('draws a grant line naming the role, from a placeholder for the unwritten principal', async () => {
      withInstance(knowledgeGraphWithGrants);
      const { container } = renderPage('/knowledge?view=graph');
      await screen.findAllByTestId('knowledge-page-node');
      await waitFor(() => expect(container.querySelector('[data-testid="knowledge-grant-edge"]')).not.toBeNull());
      const grant = container.querySelector<SVGPathElement>('[data-testid="knowledge-grant-edge"]');
      expect(grant?.closest('.react-flow__edge')?.getAttribute('data-id')).toBe(
        'grant:unplaced:role:acme:admin->scope-acme',
      );
      expect(grant?.dataset.role).toBe('owner');
      const placeholder = screen
        .getAllByTestId('knowledge-page-node')
        .find(node => node.dataset.pageType === 'placeholder');
      expect(placeholder?.textContent).toContain('acme admin');
    });
  });

  describe('when the server sends none rules', () => {
    it('draws a no-access line from a placeholder for the denied principals', async () => {
      withInstance(knowledgeGraphWithDenials);
      const { container } = renderPage('/knowledge?view=graph');
      await screen.findAllByTestId('knowledge-page-node');
      await waitFor(() => expect(container.querySelector('[data-testid="knowledge-denial-edge"]')).not.toBeNull());
      const denial = container.querySelector<SVGPathElement>('[data-testid="knowledge-denial-edge"]');
      expect(denial?.closest('.react-flow__edge')?.getAttribute('data-id')).toBe(
        'denial:unplaced:client:acme:$clientId->scope-acme',
      );
      expect(screen.getByTestId('knowledge-legend-denial')).toBeTruthy();
    });
  });

  describe("when a scope's declaration has a display label", () => {
    it('captions the scope with it in the graph', async () => {
      // The server labels scopes the same way in the tree, which the graph is drawn from.
      const graph = knowledgeGraphWithDisplayLabel();
      withInstance(graph);
      server.use(
        http.get(`${api}/main/tree`, ({ request }) => {
          const parentId = new URL(request.url).searchParams.get('parentId');
          return HttpResponse.json({ pages: graph.pages.filter(page => page.parentId === parentId), truncated: false });
        }),
      );
      renderPage();
      const caption = await screen.findByTestId('knowledge-scope-caption');
      expect(caption.textContent).toBe('Organization');
    });
  });

  describe('when a page is selected in the tree', () => {
    it('shows its detail with its notes beside the graph', async () => {
      withInstance();
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)));
      renderPage();
      const tree = await screen.findByRole('tree');
      fireEvent.click(await within(tree).findByRole('button', { name: 'Expand Acme' }));
      fireEvent.click(await within(tree).findByText('Payments Service'));
      const detail = await screen.findByRole('region', { name: 'Page details' });
      expect(await within(detail).findByText('Retries card charges three times before failing.')).toBeTruthy();
      expect(screen.getByTestId('location-search').textContent).toContain('view=graph');
    });
  });

  describe('when a page is clicked in the graph', () => {
    const paymentsNode = async () => {
      const nodes = await screen.findAllByTestId('knowledge-page-node');
      const node = nodes.find(n => n.dataset.pageId === 'page-payments');
      if (!node) throw new Error('Payments Service not drawn');
      return node;
    };

    it.each([
      ['with ?view=graph', '/knowledge?view=graph'],
      ['with no query params', '/knowledge'],
    ])('selects it on the first click and opens it on the second (%s)', async (_, entry) => {
      withInstance();
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)));
      renderPage(entry);
      fireEvent.click(await paymentsNode());
      await waitFor(async () =>
        expect((await paymentsNode()).querySelector('.knowledge-circle')?.hasAttribute('data-selected')).toBe(true),
      );
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
      expect(screen.getByTestId('knowledge-graph-container')).toBeTruthy();

      fireEvent.click(await paymentsNode());
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByText('Retries card charges three times before failing.')).toBeTruthy();
    });

    it('drops it from the URL on a click on empty canvas', async () => {
      withInstance();
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)));
      const { container } = renderPage('/knowledge?view=graph&page=page-payments');
      await paymentsNode();
      const pane = container.querySelector('.react-flow__pane');
      if (!pane) throw new Error('no graph pane');
      fireEvent.pointerDown(pane, { clientX: 30, clientY: 30 });
      fireEvent.click(pane, { clientX: 30, clientY: 30 });
      await waitFor(() => expect(screen.getByTestId('location-search').textContent).toBe('?view=graph'));
    });
  });

  describe('when a linked page is opened', () => {
    it('shows it as a page with a safe markdown body, path and activity', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageMarkdownView)),
        http.get(`${api}/main/activity`, () => HttpResponse.json(paymentsActivity)),
      );
      renderPage('/knowledge?page=page-payments');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByRole('heading', { name: 'Retries' })).toBeTruthy();
      expect(within(detail).getByText('three').tagName).toBe('STRONG');
      expect(detail.querySelector('script')).toBeNull();
      expect((window as { __injected?: boolean }).__injected).toBeUndefined();
      const title = within(detail).getByRole('heading', { name: 'Payments Service' });
      fireEvent.pointerOver(title, { pointerType: 'mouse' });
      fireEvent.pointerEnter(title, { pointerType: 'mouse' });
      fireEvent.mouseOver(title);
      fireEvent.mouseEnter(title);
      fireEvent.pointerMove(title, { pointerType: 'mouse' });
      fireEvent.mouseMove(title);
      expect((await screen.findByRole('tooltip', {}, { timeout: 2000 })).textContent).toBe('org:acme#payments');
      expect(within(await within(detail).findByRole('region', { name: 'Details' })).getByText('Updated')).toBeTruthy();
      expect(document.querySelector('.react-flow')).toBeNull();
    });

    it('says in words that a deleted page was restored', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)),
        http.get(`${api}/main/activity`, () => HttpResponse.json(paymentsRestoredActivity)),
      );
      renderPage('/knowledge?page=page-payments');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByText('Page restored')).toBeTruthy();
    });

    it('returns to the graph from the page', async () => {
      withInstance();
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)));
      renderPage('/knowledge?page=page-payments');
      await screen.findByRole('region', { name: 'Selected page' });
      fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
      expect(await screen.findByTestId('knowledge-graph-container')).toBeTruthy();
      expect(screen.queryByRole('region', { name: 'Selected page' })).toBeNull();
    });
  });

  describe('when an older timeline item is opened by its link', () => {
    it('loads the selected item directly without replacing the normal list', async () => {
      withInstance(knowledgeGraphWithTimeline);
      let directReads = 0;
      server.use(
        http.get(`${api}/main/pages/page-runbook`, () => HttpResponse.json(runbookPageView)),
        http.get(`${api}/main/pages/page-runbook/links`, () => HttpResponse.json(noPageLinks)),
        http.get(`${api}/main/pages/page-runbook/sequence`, ({ request }) => {
          if (new URL(request.url).searchParams.get('itemId') === 'old') {
            directReads++;
            return HttpResponse.json(runbookOldItem);
          }
          return HttpResponse.json(runbookTimelineItems);
        }),
      );
      renderPage('/knowledge?view=page&page=page-runbook&item=old');
      expect(await screen.findByText('First rollout months ago')).toBeTruthy();
      expect(await screen.findByText('Paused rollout')).toBeTruthy();
      expect(directReads).toBe(1);
    });
  });

  describe('when a timeline is selected in the graph', () => {
    beforeAll(() => {
      // React Flow re-measures a node whose type changes (circle to card) and reads the pane zoom from this.
      window.DOMMatrixReadOnly ??= class {
        m22 = 1;
      } as unknown as typeof DOMMatrixReadOnly;
    });
    const openCard = (sequence: () => Response, itemLinks: () => Response) => {
      withInstance(knowledgeGraphWithTimeline);
      server.use(
        http.get(`${api}/main/link-counts`, () =>
          HttpResponse.json({ counts: {} } satisfies KnowledgeLinkCountsResponse),
        ),
        http.get(`${api}/main/pages/page-runbook`, () => HttpResponse.json(runbookPageView)),
        http.get(`${api}/main/tree`, ({ request }) =>
          HttpResponse.json(knowledgeTreeLevelWithTimeline(new URL(request.url).searchParams.get('parentId'))),
        ),
        http.get(`${api}/main/pages/page-runbook/links`, () => HttpResponse.json(noPageLinks)),
        http.get(`${api}/main/pages/page-runbook/sequence`, sequence),
        http.get(`${api}/main/pages/page-runbook/item-links`, itemLinks),
      );
      renderPage('/knowledge?view=graph&page=page-runbook');
    };
    // The card node is drawn again as its data arrives, so each check reads the one on screen now.
    const cardText = () => screen.getByTestId('knowledge-timeline-card').textContent ?? '';

    it('polls the card items and links when the server cannot stream changes', async () => {
      let itemReads = 0;
      let linkReads = 0;
      openCard(
        () => {
          itemReads++;
          return HttpResponse.json(runbookTimelineItems);
        },
        () => {
          linkReads++;
          return HttpResponse.json({ items: [], pages: [], endItems: [] } satisfies KnowledgeItemLinksResponse);
        },
      );
      await waitFor(() => expect(linkReads).toBe(1));
      await waitFor(
        () => {
          expect(itemReads).toBeGreaterThan(1);
          expect(linkReads).toBeGreaterThan(1);
        },
        { timeout: 7_000 },
      );
    }, 10_000);

    it('says the items could not load when the timeline read fails, not that it has none', async () => {
      openCard(
        () => HttpResponse.json({ error: 'boom' }, { status: 500 }),
        () => HttpResponse.json({ error: 'unused' }, { status: 500 }),
      );
      await waitFor(() => expect(cardText()).toContain('Couldn’t load items.'));
      expect(cardText()).not.toContain('No items yet.');
    });

    it('still lists the items when only their links fail to load', async () => {
      openCard(
        () => HttpResponse.json(runbookTimelineItems),
        () => HttpResponse.json({ error: 'Not implemented' }, { status: 501 }),
      );
      await waitFor(() => expect(cardText()).toContain('Rolled out'));
      expect(cardText()).toContain('Paused rollout');
      expect(cardText()).not.toContain('Couldn’t load items.');
    });

    it('says the links could not load when only their read fails, not that the items have none', async () => {
      openCard(
        () => HttpResponse.json(runbookTimelineItems),
        () => HttpResponse.json({ error: 'boom' }, { status: 500 }),
      );
      await waitFor(() => expect(cardText()).toContain('Couldn’t load links.'), { timeout: 7_000 });
      expect(cardText()).toContain('Rolled out');
    }, 10_000);

    it('marks a row count as a lower bound when the read cut its links short', async () => {
      const edge = {
        from: { pageId: 'page-payments', itemId: null },
        to: { pageId: 'page-runbook', itemId: 'item-1' },
        count: 1,
      };
      openCard(
        () => HttpResponse.json(runbookTimelineItems),
        () =>
          HttpResponse.json({
            items: [
              { itemId: 'item-1', in: { edges: [edge], more: true }, out: { edges: [], more: false } },
              { itemId: 'item-2', in: { edges: [], more: false }, out: { edges: [], more: false } },
            ],
            pages: [],
            endItems: [],
          } satisfies KnowledgeItemLinksResponse),
      );
      const count = await screen.findByLabelText('1 or more incoming links');
      expect(count.textContent).toBe('→1+');
    });
  });

  describe('when a page body links one item of a timeline', () => {
    const withLinks = () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/page-payments`, () =>
          HttpResponse.json({
            ...paymentsPageView,
            page: { ...paymentsPage, body: 'See [[Deploy Runbook@Item-7]] or [[Deploy Runbook]].' },
          }),
        ),
        http.get(`${api}/main/pages/page-runbook`, () =>
          HttpResponse.json({ ...paymentsPageView, page: runbookPage, notes: [] }),
        ),
      );
    };
    const search = () =>
      Object.fromEntries(new URLSearchParams(screen.getByTestId('location-search').textContent ?? ''));

    it('opens the timeline page with the item, in its case, in the URL', async () => {
      withLinks();
      renderPage('/knowledge?page=page-payments&view=page');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      const [itemLink] = await within(detail).findAllByRole('button', { name: 'Deploy Runbook' });
      if (!itemLink) throw new Error('no item link');
      fireEvent.click(itemLink);
      await waitFor(() => expect(search()).toEqual({ page: 'page-runbook', view: 'page', item: 'Item-7' }));
    });

    it('drops the item from the URL when a plain page link opens', async () => {
      withLinks();
      renderPage('/knowledge?page=page-payments&view=page&item=old');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      const [, pageLink] = await within(detail).findAllByRole('button', { name: 'Deploy Runbook' });
      if (!pageLink) throw new Error('no page link');
      fireEvent.click(pageLink);
      await waitFor(() => expect(search()).toEqual({ page: 'page-runbook', view: 'page' }));
    });
  });

  describe('when a page body links one item of a timeline the explorer does not hold', () => {
    const hiddenPage = { ...runbookPage, id: 'page-hidden', name: 'Hidden Runbook' };
    const asked: string[] = [];
    const withHiddenLink = () => {
      asked.length = 0;
      withInstance();
      server.use(
        http.get(`${api}/main/pages/:ref`, ({ params }) => {
          const ref = String(params.ref);
          asked.push(ref);
          if (ref === 'page-payments') {
            return HttpResponse.json({
              ...paymentsPageView,
              page: { ...paymentsPage, body: 'See [[scope:docs#hidden@E-1]].' },
            });
          }
          return ref === 'scope:docs#hidden' || ref === 'page-hidden'
            ? HttpResponse.json({ ...paymentsPageView, page: hiddenPage, notes: [] })
            : HttpResponse.json({ error: 'Not found' }, { status: 404 });
        }),
      );
    };

    it('fetches the page part of the ref and opens that page at the item', async () => {
      withHiddenLink();
      renderPage('/knowledge?page=page-payments&view=page');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      const link = await within(detail).findByTestId('knowledge-body-link');
      expect(link.textContent).toBe('Hidden Runbook');
      expect(asked).toContain('scope:docs#hidden');
      fireEvent.click(link);
      await waitFor(() =>
        expect(
          Object.fromEntries(new URLSearchParams(screen.getByTestId('location-search').textContent ?? '')),
        ).toEqual({ page: 'page-hidden', view: 'page', item: 'E-1' }),
      );
    });

    it('lists the timeline page under Links to', async () => {
      withHiddenLink();
      renderPage('/knowledge?page=page-payments&view=page');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      await within(detail).findByTestId('knowledge-body-link');
      const linksTo = await within(detail).findByRole('region', { name: 'Links to' });
      expect(within(linksTo).queryByRole('button', { name: 'Hidden Runbook' })).not.toBeNull();
    });
  });

  describe('when a chat card links a page by its reference', () => {
    it('opens the page and puts its id in the URL', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/:ref`, ({ params }) =>
          params.ref === 'org:acme#payments' || params.ref === 'page-payments'
            ? HttpResponse.json(paymentsPageView)
            : HttpResponse.json({ error: 'Not found' }, { status: 404 }),
        ),
      );
      renderPage(`/knowledge?page=${encodeURIComponent('org:acme#payments')}&view=page`);
      await screen.findByRole('region', { name: 'Selected page' });
      await waitFor(() =>
        expect(screen.getByTestId('location-search').textContent).toBe('?page=page-payments&view=page'),
      );
    });
  });

  describe('when the server streams a change to the open page', () => {
    it('shows the new text as soon as the change arrives', async () => {
      withInstance();
      const changes = withChangeStream();
      let view = paymentsPageView;
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(view)));
      renderPage('/knowledge?page=page-payments');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByText('Retries card charges three times before failing.')).toBeTruthy();
      await changes.connected();
      view = paymentsPageViewAfterEdit;
      changes.push(paymentsUpdatedNotice);
      // Well inside the five-second poll, so only the pushed change can explain it.
      expect(
        await within(detail).findByText('Card charges now retry five times.', {}, { timeout: 5_000 }),
      ).toBeTruthy();
    });
  });

  describe('when the server cannot stream changes and an agent edits the open page', () => {
    it('shows the new text without a reload', async () => {
      withInstance();
      let view = paymentsPageView;
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(view)));
      renderPage('/knowledge?page=page-payments');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByText('Retries card charges three times before failing.')).toBeTruthy();
      view = paymentsPageViewAfterEdit;
      expect(
        await within(detail).findByText('Card charges now retry five times.', {}, { timeout: 8_000 }),
      ).toBeTruthy();
    }, 15_000);
  });

  describe('when the server cannot stream changes and an agent adds a page', () => {
    it('shows the new page in the tree without a reload', async () => {
      withInstance();
      let level = knowledgeTreeLevel;
      server.use(
        http.get(`${api}/main/tree`, ({ request }) =>
          HttpResponse.json(level(new URL(request.url).searchParams.get('parentId'))),
        ),
      );
      renderPage();
      const tree = await screen.findByRole('tree');
      fireEvent.click(await within(tree).findByRole('button', { name: 'Expand Acme' }));
      expect(await within(tree).findByText('Payments Service')).toBeTruthy();
      level = knowledgeTreeLevelWithChargebacks;
      expect(await within(tree).findByText('Chargebacks', {}, { timeout: 8_000 })).toBeTruthy();
    }, 15_000);
  });

  describe('when a later poll of the graph fails', () => {
    it('keeps the explorer and its selection on screen', async () => {
      withInstance();
      let failing = false;
      server.use(
        http.get(`${api}/main/graph`, () =>
          failing ? HttpResponse.json({ error: 'boom' }, { status: 500 }) : HttpResponse.json(knowledgeGraph),
        ),
        http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)),
      );
      renderPage('/knowledge?page=page-payments&view=graph');
      expect(await screen.findByRole('tree')).toBeTruthy();
      failing = true;
      await new Promise(resolve => setTimeout(resolve, 7_000));
      expect(screen.queryByText('Failed to load Knowledge')).toBeNull();
      expect(screen.getByRole('tree')).toBeTruthy();
      expect(screen.getByTestId('location-search').textContent).toContain('page=page-payments');
    }, 15_000);
  });

  describe('when a later refetch of the instance list fails', () => {
    it('keeps the explorer and its selection on screen', async () => {
      withInstance();
      let failing = false;
      server.use(
        http.get(api, () =>
          failing ? HttpResponse.json({ error: 'boom' }, { status: 500 }) : HttpResponse.json(knowledgeInstances),
        ),
        http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(paymentsPageView)),
      );
      const { queryClient } = renderPage('/knowledge?page=page-payments&view=graph');
      expect(await screen.findByRole('tree')).toBeTruthy();
      failing = true;
      await queryClient.refetchQueries({ queryKey: ['knowledge', 'instances'] });
      await waitFor(() => expect(queryClient.getQueryState(['knowledge', 'instances'])?.status).toBe('error'));
      expect(screen.queryByText('Failed to load Knowledge')).toBeNull();
      expect(screen.getByRole('tree')).toBeTruthy();
      expect(screen.getByTestId('location-search').textContent).toContain('page=page-payments');
    });
  });

  describe('when the tab is hidden while the change stream is open', () => {
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    afterEach(() => setVisibility('visible'));

    function withCountedStream() {
      const streams = { opened: 0, closed: 0 };
      server.use(
        http.get(`${api}/main/events`, ({ request }) => {
          streams.opened += 1;
          request.signal.addEventListener('abort', () => (streams.closed += 1), { once: true });
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(': connected\n\n'));
            },
          });
          return new HttpResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
        }),
      );
      return streams;
    }

    it('closes the stream so it holds no connection', async () => {
      withInstance();
      const streams = withCountedStream();
      renderPage();
      expect(await screen.findByRole('tree')).toBeTruthy();
      await waitFor(() => expect(streams.opened).toBe(1), { timeout: 5_000 });
      setVisibility('hidden');
      await waitFor(() => expect(streams.closed).toBe(1), { timeout: 5_000 });
    });

    it('reopens it and shows what changed when the tab is shown again', async () => {
      withInstance();
      const streams = withCountedStream();
      let view = paymentsPageView;
      server.use(http.get(`${api}/main/pages/page-payments`, () => HttpResponse.json(view)));
      renderPage('/knowledge?page=page-payments');
      const detail = await screen.findByRole('region', { name: 'Selected page' });
      expect(await within(detail).findByText('Retries card charges three times before failing.')).toBeTruthy();
      await waitFor(() => expect(streams.opened).toBe(1), { timeout: 5_000 });
      setVisibility('hidden');
      await waitFor(() => expect(streams.closed).toBe(1), { timeout: 5_000 });
      view = paymentsPageViewAfterEdit;
      setVisibility('visible');
      await waitFor(() => expect(streams.opened).toBe(2), { timeout: 5_000 });
      expect(
        await within(detail).findByText('Card charges now retry five times.', {}, { timeout: 5_000 }),
      ).toBeTruthy();
    });
  });

  describe('when the server cannot stream changes', () => {
    it('asks for the stream once and then only polls', async () => {
      withInstance();
      let streamRequests = 0;
      server.use(
        http.get(`${api}/main/events`, () => {
          streamRequests += 1;
          return HttpResponse.json({ error: 'Not implemented' }, { status: 501 });
        }),
      );
      renderPage();
      expect(await screen.findByRole('tree')).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 6_000));
      expect(streamRequests).toBe(1);
    }, 15_000);
  });

  describe('when a link names a page that does not exist and asks for the graph', () => {
    it('says the page was not found', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/page-gone`, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })),
      );
      renderPage('/knowledge?page=page-gone&view=graph');
      expect((await screen.findByRole('alert')).textContent).toContain('Page not found');
    });
  });

  describe('when the selected page no longer exists', () => {
    it('says it may have been deleted or merged', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/pages/page-gone`, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })),
      );
      renderPage('/knowledge?page=page-gone');
      expect(await screen.findByText('Page not found')).toBeTruthy();
    });
  });

  describe('when a search matches a page', () => {
    it('selects the page that is picked from the results', async () => {
      withInstance();
      server.use(
        http.get(`${api}/main/search`, () => HttpResponse.json(runbookSearch)),
        http.get(`${api}/main/pages/page-runbook`, () =>
          HttpResponse.json({ ...paymentsPageView, page: knowledgeGraph.pages[2], notes: [] }),
        ),
      );
      renderPage();
      fireEvent.change(await screen.findByLabelText('Search knowledge'), { target: { value: 'deploy' } });
      fireEvent.click(
        await within(await screen.findByRole('listbox')).findByRole('button', { name: 'Deploy Runbook' }),
      );
      const detail = await screen.findByRole('region', { name: 'Page details' });
      expect(await within(detail).findByRole('heading', { name: 'Deploy Runbook' })).toBeTruthy();
    });
  });
});
