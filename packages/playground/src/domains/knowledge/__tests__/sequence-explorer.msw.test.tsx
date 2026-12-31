import type { KnowledgePageResponse, KnowledgeSequenceResponse } from '@mastra/client-js';
import { KnowledgePageExplorer } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeSequenceView } from '../../../pages/knowledge/sequence';
import { server } from '../../../test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../test/render';
import { useKnowledgePage, useKnowledgeSearch } from '../use-studio-knowledge';
import { sequenceResponse } from './fixtures/sequence';
import {
  deploy,
  incident,
  item,
  older,
  plain,
  removed,
  reply,
  root,
  stepOne,
  stepPage,
  timeline,
  typedInfo,
} from './fixtures/sequence-explorer';
import { emptySearch, explorerGraph, pageResponse } from './fixtures/sequence-explorer-responses';

const endpoint = `${TEST_BASE_URL}/api/knowledge/main/pages/:pageId/sequence`;
type Respond = (
  query: URLSearchParams,
) => KnowledgeSequenceResponse | Response | Promise<KnowledgeSequenceResponse | Response>;
const defaultResponse: Respond = query => {
  const itemId = query.get('itemId');
  if (itemId) {
    const selected = [reply, root, older].find(item => item.id === itemId);
    return selected ? sequenceResponse([selected], null) : HttpResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return query.get('q')
    ? sequenceResponse([reply, root], null)
    : query.get('cursor')
      ? sequenceResponse([older], null)
      : sequenceResponse([removed, reply, root], 'older');
};

function setup({
  info = timeline,
  respond = defaultResponse,
}: {
  info?: KnowledgePageResponse['sequence'];
  respond?: Respond;
} = {}) {
  const queries: URLSearchParams[] = [];
  server.use(
    http.get(endpoint, async ({ request }) => {
      const query = new URL(request.url).searchParams;
      queries.push(query);
      const response = await respond(query);
      return response instanceof Response ? response : HttpResponse.json(response);
    }),
    http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/:pageId`, ({ params }) =>
      // Only real page ids exist; a [[Name]] lookup by name finds nothing, as on a server without that key.
      ['general', 'plain', 'runbook'].includes(String(params.pageId))
        ? HttpResponse.json(pageResponse(String(params.pageId), info))
        : HttpResponse.json({ error: 'Not found' }, { status: 404 }),
    ),
    http.get(`${TEST_BASE_URL}/api/knowledge/main/search`, () => HttpResponse.json(emptySearch)),
  );
  return queries;
}

function Explorer({
  pageId = 'general',
  itemId,
  onSelect = () => {},
}: {
  pageId?: string;
  itemId?: string;
  onSelect?: (id: string | null, itemId?: string) => void;
}) {
  return (
    <KnowledgePageExplorer
      graph={explorerGraph}
      selectedPageId={pageId}
      selectedItemId={itemId}
      onSelect={onSelect}
      view="page"
      onViewChange={() => {}}
      source={{
        usePage: id => useKnowledgePage('main', false, id),
        useSearch: query => useKnowledgeSearch('main', query),
        renderSequence: props => (
          <KnowledgeSequenceView key={props.pageId} {...props} knowledgeKey="main" live={false} />
        ),
      }}
    />
  );
}
async function renderPage(
  pageId = 'general',
  onSelect?: (id: string | null, itemId?: string) => void,
  itemId?: string,
) {
  const result = renderWithProviders(<Explorer pageId={pageId} onSelect={onSelect} itemId={itemId} />);
  await screen.findByRole('list', { name: 'Sequence items' });
  return result;
}
const itemTexts = () =>
  within(screen.getByRole('list', { name: 'Sequence items' }))
    .getAllByRole('listitem')
    .map(row => row.textContent ?? '');
const lastQuery = (queries: URLSearchParams[]) => Object.fromEntries(queries.at(-1) ?? []);
async function refresh(queryClient: ReturnType<typeof renderWithProviders>['queryClient']) {
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: ['knowledge', 'main', 'sequence', 'general', {}],
      exact: true,
    });
  });
}

describe('Knowledge sequence explorer through the SDK', () => {
  describe('when a timeline has live, edited and deleted items', () => {
    it('shows newest first with author properties, edit and deletion markers', async () => {
      const queries = setup();
      await renderPage();
      expect(lastQuery(queries)).toEqual({});
      const texts = itemTexts();
      expect(texts).toHaveLength(3);
      expect(texts[0]).toContain('Deleted');
      expect(texts[1]).toContain('Grace');
      expect(texts[1]).toContain('Deploy finished');
      expect(texts[1]).toContain('edited');
      expect(texts[2]).toContain('Ada');
      expect(texts[2]).toContain('Deploy is starting');
    });
    it('appends the older cursor page', async () => {
      const queries = setup();
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('Yesterday standup');
      expect(lastQuery(queries)).toEqual({ cursor: 'older' });
      expect(itemTexts()).toHaveLength(4);
      expect(screen.queryByRole('button', { name: 'Load older items' })).toBeNull();
    });
    it('sends ISO date bounds and ascending order to the server', async () => {
      const queries = setup();
      await renderPage();
      fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01T00:00' } });
      fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-02T00:00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Oldest first' }));
      await waitFor(() =>
        expect(lastQuery(queries)).toEqual({
          order: 'asc',
          since: new Date('2026-11-01T00:00').toISOString(),
          until: new Date('2026-11-02T00:00').toISOString(),
        }),
      );
      expect(await screen.findByRole('button', { name: 'Load newer items' })).toBeTruthy();
    });
    it('sends keyword search and shows its two results', async () => {
      const queries = setup();
      await renderPage();
      fireEvent.change(screen.getByLabelText('Search items'), { target: { value: 'deploy' } });
      fireEvent.submit(screen.getByLabelText('Search items'));
      await waitFor(() => expect(lastQuery(queries)).toEqual({ q: 'deploy' }));
      await waitFor(() => expect(itemTexts()).toHaveLength(2));
    });
  });
  describe('when keyword search is active', () => {
    it('disables reversing until search is cleared', async () => {
      setup();
      await renderPage();
      fireEvent.change(screen.getByLabelText('Search items'), { target: { value: 'deploy' } });
      fireEvent.submit(screen.getByLabelText('Search items'));
      await waitFor(() => expect(itemTexts()).toHaveLength(2));
      const reverse = screen.getByRole('button', { name: 'Oldest first' });
      expect(reverse.hasAttribute('disabled')).toBe(true);
      fireEvent.change(screen.getByLabelText('Search items'), { target: { value: '' } });
      await waitFor(() => expect(reverse.hasAttribute('disabled')).toBe(false));
    });
  });
  describe('when stored properties have an inherited object name', () => {
    it('shows that property after the declared properties', async () => {
      setup({
        info: typedInfo,
        respond: () =>
          sequenceResponse([{ ...deploy, properties: { ...deploy.properties, toString: 'stored note' } }], null),
      });
      await renderPage();
      expect(screen.getByText('stored note')).toBeTruthy();
    });
  });
  describe('when polling changes the first page boundary', () => {
    it('reanchors the following page and keeps displaced items', async () => {
      let polled = false;
      const queries = setup({
        respond: query =>
          !polled
            ? defaultResponse(query)
            : query.get('cursor') === 'shifted'
              ? sequenceResponse([root, older], null)
              : sequenceResponse([removed, reply], 'shifted'),
      });
      const { queryClient } = await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('Yesterday standup');
      polled = true;
      await refresh(queryClient);
      await waitFor(() => expect(queries.some(query => query.get('cursor') === 'shifted')).toBe(true));
      expect(await screen.findByText('Deploy is starting')).toBeTruthy();
      expect(itemTexts()).toHaveLength(4);
    });
  });
  describe('when a reanchored page is still pending', () => {
    it('hides cached later pages until the missing page arrives', async () => {
      let polled = false;
      let release = () => {};
      const pending = new Promise<void>(resolve => {
        release = resolve;
      });
      setup({
        respond: async query => {
          const cursor = query.get('cursor');
          if (cursor === 'shifted') {
            await pending;
            return sequenceResponse([older], null);
          }
          if (cursor === 'older') return sequenceResponse([older], 'oldest');
          if (cursor === 'oldest')
            return sequenceResponse([item('e9', '2026-10-30T08:00:00.000Z', 'Stale third page')], null);
          return sequenceResponse([removed, reply, root], polled ? 'shifted' : 'older');
        },
      });
      const { queryClient } = await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('Yesterday standup');
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      await screen.findByText('Stale third page');
      polled = true;
      try {
        await refresh(queryClient);
        await waitFor(() => expect(itemTexts()).toHaveLength(3));
        expect(screen.queryByText('Stale third page')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Load older items' })).toBeNull();
      } finally {
        release();
      }
    });
  });
  describe('when a later page fails', () => {
    it('keeps the loaded items and retries the failed HTTP request', async () => {
      let failed = true;
      setup({
        respond: query =>
          query.get('cursor') && failed
            ? HttpResponse.json({ error: 'Server unavailable' }, { status: 500 })
            : defaultResponse(query),
      });
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Load older items' }));
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(itemTexts()).toHaveLength(3);
      failed = false;
      fireEvent.click(retry);
      await screen.findByText('Yesterday standup');
      expect(itemTexts()).toHaveLength(4);
    });
  });
  describe('when the sequence declares an item schema', () => {
    it('shows the schema description, labels, links and declared properties first', async () => {
      setup({ info: typedInfo, respond: () => sequenceResponse([incident, deploy], null) });
      await renderPage();
      expect(screen.getByText('Schema ops-events').getAttribute('title')).toBe(
        'Deploys and incidents from the ops channel',
      );
      expect(screen.queryByText(/not in Knowledge config/)).toBeNull();
      const rows = within(screen.getByRole('list', { name: 'Sequence items' })).getAllByRole('listitem');
      const deployRow = rows[1];
      const incidentRow = rows[0];
      if (!deployRow || !incidentRow) throw new Error('expected deploy and incident rows');
      expect(within(deployRow).getByText('Deploy')).toBeTruthy();
      expect(within(deployRow).getByText('Deploy 1.84')).toBeTruthy();
      expect(within(deployRow).getByRole('link', { name: 'CI run 7' }).getAttribute('href')).toBe(
        'https://ci.example.com/run/7',
      );
      expect(within(deployRow).getByRole('link', { name: 'https://example.com/raw' })).toBeTruthy();
      expect(
        within(deployRow)
          .getAllByRole('term')
          .map(term => term.textContent),
      ).toEqual(['env', 'durationMs', 'notes']);
      expect(within(deployRow).getByText('4200')).toBeTruthy();
      expect(within(incidentRow).getByText('incident')).toBeTruthy();
      expect(within(incidentRow).getByText('severity')).toBeTruthy();
    });
    it('sends declared type and untyped filters', async () => {
      const queries = setup({ info: typedInfo, respond: () => sequenceResponse([incident, deploy], null) });
      await renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
      await waitFor(() => expect(lastQuery(queries)).toEqual({ type: 'deploy' }));
      fireEvent.click(screen.getByRole('button', { name: 'Untyped' }));
      await waitFor(() => expect(lastQuery(queries)).toEqual({ untyped: 'true' }));
      fireEvent.click(screen.getByRole('button', { name: 'All types' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'All types' }).getAttribute('aria-pressed')).toBe('true'),
      );
    });
  });
  describe('when a named schema is missing', () => {
    it('shows stored properties in their order without type filters', async () => {
      setup({
        info: { orderBy: 'timeline', itemSchema: { name: 'ops-events', resolved: null, schemaMissing: true } },
        respond: () => sequenceResponse([deploy], null),
      });
      await renderPage();
      expect(screen.getByText(/Schema ops-events is not in Knowledge config/)).toBeTruthy();
      expect(
        within(screen.getByRole('list', { name: 'Sequence items' }))
          .getAllByRole('term')
          .map(term => term.textContent),
      ).toEqual(['notes', 'env', 'durationMs']);
      expect(screen.queryByRole('group', { name: 'Item type' })).toBeNull();
    });
  });
  describe('when the sequence is position ordered', () => {
    it('has no date filters, reverses its order and opens child pages', async () => {
      const queries = setup({ respond: () => sequenceResponse([stepOne, stepPage], 'more') });
      const onSelect = vi.fn();
      await renderPage('runbook', onSelect);
      expect(itemTexts()[0]).toContain('Check the order');
      expect(screen.queryByLabelText('From')).toBeNull();
      expect(screen.queryByLabelText('To')).toBeNull();
      expect(screen.getByRole('button', { name: 'Load more items' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Last first' }));
      await waitFor(() => expect(lastQuery(queries)).toEqual({ order: 'desc' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Approve the refund' }));
      expect(onSelect).toHaveBeenCalledWith('approve');
    });
  });
  describe('when an ordinary page is selected', () => {
    it('makes no sequence request', async () => {
      const queries = setup();
      renderWithProviders(<Explorer pageId="plain" />);
      await screen.findByText('Just a page');
      expect(screen.queryByRole('list', { name: 'Sequence items' })).toBeNull();
      expect(queries).toHaveLength(0);
    });
  });
  describe('when item text includes a linked page and a repeated title', () => {
    it('renders markdown, deduplicates the title and opens the resolved page', async () => {
      setup({
        respond: () =>
          sequenceResponse(
            [
              item('l2', '2026-11-03T10:00:00.000Z', 'Rollback plan agreed', { title: 'Rollback' }),
              item('l1', '2026-11-03T09:00:00.000Z', 'See [[runbook]] for **steps**', { title: 'See …' }),
            ],
            null,
          ),
      });
      const onSelect = vi.fn();
      await renderPage('general', onSelect);
      const [first, second] = itemTexts();
      expect(first).toContain('Rollback');
      expect(first).toContain('Rollback plan agreed');
      expect(second?.match(/See/g)).toHaveLength(1);
      expect(screen.getByText('steps').tagName).toBe('STRONG');
      fireEvent.click(
        await within(screen.getByRole('list', { name: 'Sequence items' })).findByRole('button', { name: 'Runbook' }),
      );
      expect(onSelect).toHaveBeenCalledWith('runbook');
    });
  });
  describe('when item text links one item of a timeline', () => {
    it('opens that timeline with the item named, and leaves an unknown page unresolved', async () => {
      setup({
        respond: () =>
          sequenceResponse(
            [item('l1', '2026-11-03T09:00:00.000Z', 'Follow-up to [[general@e1]] and [[Nowhere@e1]]'), root],
            null,
          ),
      });
      const onSelect = vi.fn();
      await renderPage('general', onSelect);
      const list = within(screen.getByRole('list', { name: 'Sequence items' }));
      fireEvent.click(await list.findByRole('button', { name: '#general' }));
      expect(onSelect).toHaveBeenLastCalledWith('general', 'e1');
      expect(list.getByText('Nowhere@e1').dataset.testid).toBe('knowledge-body-link-unresolved');
    });
  });
  describe('when the selection names an item of the timeline', () => {
    const original = Element.prototype.scrollIntoView;
    afterEach(() => {
      Element.prototype.scrollIntoView = original;
    });
    it('marks that item and scrolls it into view', async () => {
      const scrolled: Element[] = [];
      const scrollIntoView = vi.fn(function (this: Element) {
        scrolled.push(this);
      });
      Element.prototype.scrollIntoView = scrollIntoView;
      setup();
      await renderPage('general', undefined, 'e1');
      const rows = within(screen.getByRole('list', { name: 'Sequence items' })).getAllByRole('listitem');
      const current = rows.filter(row => row.getAttribute('aria-current') === 'true');
      expect(current).toHaveLength(1);
      expect(current[0]?.textContent).toContain('Deploy is starting');
      expect(scrolled).toContain(current[0]);
    });
    it('marks nothing when the item is not in the list', async () => {
      const scrolled: Element[] = [];
      Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
        scrolled.push(this);
      });
      setup();
      await renderPage('general', undefined, 'missing');
      const list = screen.getByRole('list', { name: 'Sequence items' });
      const rows = within(list).getAllByRole('listitem');
      expect(rows.some(row => row.hasAttribute('aria-current'))).toBe(false);
      expect(scrolled.filter(element => list.contains(element))).toEqual([]);
    });
  });
  describe('when a linked page is renamed after it loads', () => {
    it('shows the new name and opens that page', async () => {
      setup({
        respond: () => sequenceResponse([item('o1', '2026-11-03T09:00:00.000Z', 'Ask [[scope:docs#ops]]')], null),
      });
      let name = 'Ops';
      server.use(
        http.get(`${TEST_BASE_URL}/api/knowledge/main/pages/:ref`, ({ params }) => {
          if (params.ref !== 'scope:docs#ops') return;
          return HttpResponse.json({ ...pageResponse('plain'), page: { ...plain, id: 'ops', name } });
        }),
      );
      const onSelect = vi.fn();
      const { queryClient } = await renderPage('general', onSelect);
      const list = () => within(screen.getByRole('list', { name: 'Sequence items' }));
      await list().findByRole('button', { name: 'Ops' });
      name = 'Operations';
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      fireEvent.click(await list().findByRole('button', { name: 'Operations' }));
      expect(onSelect).toHaveBeenLastCalledWith('ops');
    });
  });
  describe('when a title is only a prefix of a distinct body', () => {
    it('keeps the title', async () => {
      setup({
        respond: () =>
          sequenceResponse(
            [item('t1', '2026-11-03T11:00:00.000Z', 'Deployment failed on prod', { title: 'Deploy' })],
            null,
          ),
      });
      await renderPage();
      expect(screen.getByText('Deploy', { selector: 'strong' })).toBeTruthy();
    });
  });
  describe('when item text contains fenced code', () => {
    it('keeps the code exact and plain text line breaks', async () => {
      setup({
        respond: () =>
          sequenceResponse(
            [item('c1', '2026-11-03T12:00:00.000Z', 'Run this:\nthen check\n```\nnpm i\nnpm test\n```')],
            null,
          ),
      });
      await renderPage();
      const list = screen.getByRole('list', { name: 'Sequence items' });
      expect(list.querySelector('pre')?.textContent).toBe('npm i\nnpm test');
      expect(list.querySelector('br')).toBeTruthy();
    });
  });
  describe('when item text contains headings and lists', () => {
    it('adds no stray backslash before the next block', async () => {
      setup({
        respond: () =>
          sequenceResponse(
            [item('c2', '2026-11-03T12:00:00.000Z', 'Steps:\n- do this\n- do that\n\n## Result\nDone')],
            null,
          ),
      });
      await renderPage();
      expect(screen.getByRole('list', { name: 'Sequence items' }).textContent).not.toContain('\\');
      expect(screen.getByRole('heading', { name: 'Result' })).toBeTruthy();
    });
  });
  describe('when the link request fails for a page already loaded in the graph', () => {
    it('opens the known page from its item link', async () => {
      setup({ respond: () => sequenceResponse([item('l1', '2026-11-03T09:00:00.000Z', 'See [[Runbook]]')], null) });
      const onSelect = vi.fn();
      await renderPage('general', onSelect);
      fireEvent.click(
        await within(screen.getByRole('list', { name: 'Sequence items' })).findByRole('button', { name: 'Runbook' }),
      );
      expect(onSelect).toHaveBeenCalledWith('runbook');
    });
  });
});
