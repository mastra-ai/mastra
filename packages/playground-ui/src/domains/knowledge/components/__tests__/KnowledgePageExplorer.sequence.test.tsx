// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSource,
  KnowledgeExplorerSequence,
  KnowledgeExplorerSequenceInfo,
  KnowledgeExplorerSequenceItem,
  KnowledgeExplorerSequenceRequest,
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

function item(
  id: string,
  occurredAt: string,
  body: string,
  extra: Partial<KnowledgeExplorerSequenceItem> = {},
): KnowledgeExplorerSequenceItem {
  return {
    id,
    sequenceId: 'general',
    externalId: id,
    occurredAt,
    writtenAt: occurredAt,
    editedAt: null,
    deletedAt: null,
    position: null,
    type: null,
    title: null,
    body,
    links: [],
    properties: { author: 'Ada' },
    pageId: null,
    version: 1,
    writtenBy: 'importer:slack',
    ...extra,
  };
}

const org = page('org', null, { name: 'Acme', address: 'org:acme' });
const general = page('general', 'org', { name: '#general', key: 'general' });
const plain = page('plain', 'org', { name: 'Plain', key: 'plain', body: 'Just a page' });
const runbook = page('runbook', 'org', { name: 'Runbook', key: 'runbook' });

const root = item('e1', '2026-11-01T09:00:00.000Z', 'Deploy is starting');
const reply = item('e2', '2026-11-01T09:05:00.000Z', 'Deploy finished', {
  type: 'thread-reply',
  properties: { author: 'Grace' },
  editedAt: '2026-11-01T09:06:00.000Z',
});
const removed = item('e3', '2026-11-01T10:00:00.000Z', '', { body: null, deletedAt: '2026-11-01T10:01:00.000Z' });
const older = item('e0', '2026-10-31T08:00:00.000Z', 'Yesterday standup');

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const idle: KnowledgeExplorerQueryState<never> = { isPending: false, isError: false, error: null };

const timeline: KnowledgeExplorerSequenceInfo = { orderBy: 'timeline', itemSchema: null };

const deploy = item('d1', '2026-11-02T12:00:00.000Z', '', {
  body: null,
  type: 'deploy',
  title: 'Deploy 1.84',
  links: [{ url: 'https://ci.example.com/run/7', title: 'CI run 7' }, { url: 'https://example.com/raw' }],
  properties: { notes: 'smooth', env: 'prod', durationMs: 4200 },
});
const incident = item('i1', '2026-11-02T13:00:00.000Z', 'Pager went off', {
  type: 'incident',
  properties: { severity: 2 },
});
const typedInfo: KnowledgeExplorerSequenceInfo = {
  orderBy: 'timeline',
  itemSchema: {
    name: 'ops-events',
    schemaMissing: false,
    resolved: {
      description: 'Deploys and incidents from the ops channel',
      types: {
        deploy: {
          label: 'Deploy',
          propertiesSchema: {
            type: 'object',
            properties: { env: { type: 'string' }, durationMs: { type: 'number' } },
          },
        },
      },
    },
  },
};

const stepOne = item('s1', '', '', { occurredAt: null, position: 'a', title: 'Check the order', body: null });
const stepPage = item('page:approve', '', '', {
  occurredAt: null,
  position: 'b',
  title: 'Approve the refund',
  body: null,
  pageId: 'approve',
});
const steps: KnowledgeExplorerSequenceInfo = { orderBy: 'position', itemSchema: null };

function respond(request: KnowledgeExplorerSequenceRequest): KnowledgeExplorerSequence {
  if (request.q) return { items: [reply, root].filter(item => /deploy/i.test(item.body ?? '')), nextCursor: null };
  if (request.cursor === 'older') return { items: [older], nextCursor: null };
  return { items: [removed, reply, root], nextCursor: 'older' };
}

function setup(generalInfo: KnowledgeExplorerSequenceInfo = timeline) {
  const calls: Array<{ pageId: string; requests: KnowledgeExplorerSequenceRequest[] }> = [];
  const source: KnowledgeExplorerSource = {
    usePage: pageId => {
      if (!pageId) return idle;
      if (pageId === 'general')
        return ok({ page: general, notes: [], ancestors: [org], related: [], sequence: generalInfo });
      if (pageId === 'runbook') return ok({ page: runbook, notes: [], ancestors: [org], related: [], sequence: steps });
      return ok({ page: plain, notes: [], ancestors: [org], related: [] });
    },
    useSearch: () => ({ data: { results: [] } }),
    useSequence: (pageId, requests) => {
      calls.push({ pageId, requests });
      return requests.map(request => ok(respond(request)));
    },
  };
  return { source, calls };
}

const graph = { pages: [org, general, plain, runbook], edges: [], pinnedIds: [], truncated: false };

function renderPage(
  source: KnowledgeExplorerSource,
  pageId: string,
  onSelect: (pageId: string | null) => void = () => {},
) {
  return renderWithProviders(
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={pageId}
      onSelect={onSelect}
      view="page"
      onViewChange={() => {}}
    />,
  );
}

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const itemTexts = () =>
  within(screen.getByRole('list', { name: 'Sequence items' }))
    .getAllByRole('listitem')
    .map(item => item.textContent ?? '');

describe('KnowledgePageExplorer sequence', () => {
  it("lists a sequence page's items newest first, with author, edits and deletions", () => {
    const { source, calls } = setup();
    renderPage(source, 'general');
    expect(calls.at(-1)).toEqual({ pageId: 'general', requests: [{}] });
    const texts = itemTexts();
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain('Deleted');
    expect(texts[1]).toContain('Grace');
    expect(texts[1]).toContain('Deploy finished');
    expect(texts[1]).toContain('edited');
    expect(texts[2]).toContain('Ada');
    expect(texts[2]).toContain('Deploy is starting');
  });

  it('loads older items with the cursor', async () => {
    const { source, calls } = setup();
    renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Load older items' }));
    expect(calls.at(-1)?.requests).toEqual([{}, { cursor: 'older' }]);
    expect(itemTexts()).toHaveLength(4);
    expect(itemTexts()[3]).toContain('Yesterday standup');
    expect(screen.queryByRole('button', { name: 'Load older items' })).toBeNull();
  });

  it('reanchors loaded pages when polling shifts the first page', async () => {
    const { source } = setup();
    let polled = false;
    source.useSequence = (_pageId, requests) =>
      requests.map(request =>
        ok(
          !polled
            ? respond(request)
            : request.cursor === 'shifted'
              ? { items: [root, older], nextCursor: null }
              : request.cursor === 'older'
                ? { items: [older], nextCursor: null }
                : { items: [removed, reply], nextCursor: 'shifted' },
        ),
      );
    const view = renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Load older items' }));
    polled = true;
    view.rerender(
      <KnowledgePageExplorer
        graph={graph}
        source={source}
        selectedPageId="general"
        onSelect={() => {}}
        view="page"
        onViewChange={() => {}}
      />,
    );
    expect(screen.getByText('Deploy is starting')).toBeTruthy();
    expect(itemTexts()).toHaveLength(4);
  });

  it('shows no cached later page past a reanchored page that is still loading', async () => {
    const { source } = setup();
    let polled = false;
    const third = item('e9', '2026-10-30T08:00:00.000Z', 'Stale third page');
    source.useSequence = (_pageId, requests) =>
      requests.map(request =>
        request.cursor === 'older'
          ? ok({ items: [older], nextCursor: 'oldest' })
          : request.cursor === 'oldest'
            ? ok({ items: [third], nextCursor: null })
            : request.cursor === 'shifted'
              ? { isPending: true, isError: false, error: null }
              : ok({ items: [removed, reply, root], nextCursor: polled ? 'shifted' : 'older' }),
      );
    const view = renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Load older items' }));
    await userEvent.click(screen.getByRole('button', { name: 'Load older items' }));
    expect(itemTexts()).toHaveLength(5);
    polled = true;
    view.rerender(
      <KnowledgePageExplorer
        graph={graph}
        source={source}
        selectedPageId="general"
        onSelect={() => {}}
        view="page"
        onViewChange={() => {}}
      />,
    );
    expect(itemTexts()).toHaveLength(3);
    expect(screen.queryByText('Stale third page')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load older items' })).toBeNull();
  });

  it('keeps loaded items and offers a retry when a later page fails', async () => {
    const { source } = setup();
    const refetch = vi.fn();
    source.useSequence = (_pageId, requests) =>
      requests.map(request =>
        request.cursor === 'older'
          ? { isPending: false, isError: true, error: new Error('Server unavailable'), refetch }
          : ok(respond(request)),
      );
    renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Load older items' }));
    expect(itemTexts()).toHaveLength(3);
    expect(screen.getByText('Server unavailable')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('labels ascending pagination as newer items', async () => {
    const { source } = setup();
    renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Oldest first' }));
    expect(screen.getByRole('button', { name: 'Load newer items' })).toBeTruthy();
  });

  it('reads a date range as ISO times and oldest first when asked', async () => {
    const { source, calls } = setup();
    renderPage(source, 'general');
    await userEvent.type(screen.getByLabelText('From'), '2026-11-01T00:00');
    await userEvent.type(screen.getByLabelText('To'), '2026-11-02T00:00');
    await userEvent.click(screen.getByRole('button', { name: 'Oldest first' }));
    expect(calls.at(-1)?.requests).toEqual([
      {
        order: 'asc',
        since: new Date('2026-11-01T00:00').toISOString(),
        until: new Date('2026-11-02T00:00').toISOString(),
      },
    ]);
  });

  it('searches items by keyword', async () => {
    const { source, calls } = setup();
    renderPage(source, 'general');
    await userEvent.type(screen.getByLabelText('Search items'), 'deploy{Enter}');
    expect(calls.at(-1)?.requests).toEqual([{ q: 'deploy' }]);
    expect(itemTexts()).toHaveLength(2);
  });

  it("shows an item's type, title, links and properties, declared ones first", () => {
    const { source } = setup(typedInfo);
    source.useSequence = (_pageId, requests) => requests.map(() => ok({ items: [incident, deploy], nextCursor: null }));
    renderPage(source, 'general');
    const list = screen.getByRole('list', { name: 'Sequence items' });
    const [incidentItem, deployItem] = Array.from(list.children);
    expect(within(deployItem as HTMLElement).getByText('Deploy')).toBeTruthy();
    expect(within(deployItem as HTMLElement).getByText('Deploy 1.84')).toBeTruthy();
    expect(
      within(deployItem as HTMLElement)
        .getByRole('link', { name: 'CI run 7' })
        .getAttribute('href'),
    ).toBe('https://ci.example.com/run/7');
    expect(within(deployItem as HTMLElement).getByRole('link', { name: 'https://example.com/raw' })).toBeTruthy();
    const keys = within(deployItem as HTMLElement)
      .getAllByRole('term')
      .map(term => term.textContent);
    expect(keys).toEqual(['env', 'durationMs', 'notes']);
    expect(within(deployItem as HTMLElement).getByText('4200')).toBeTruthy();
    // An undeclared type shows its raw key.
    expect(within(incidentItem as HTMLElement).getByText('incident')).toBeTruthy();
    expect(within(incidentItem as HTMLElement).getByText('severity')).toBeTruthy();
  });

  it("names the sequence's item schema with its description", () => {
    const { source } = setup(typedInfo);
    renderPage(source, 'general');
    const schema = screen.getByText('Schema ops-events');
    expect(schema.getAttribute('title')).toBe('Deploys and incidents from the ops channel');
    expect(screen.queryByText(/not in Knowledge config/)).toBeNull();
  });

  it('says when config no longer has the named schema, and shows properties as stored', () => {
    const { source } = setup({
      orderBy: 'timeline',
      itemSchema: { name: 'ops-events', resolved: null, schemaMissing: true },
    });
    source.useSequence = (_pageId, requests) => requests.map(() => ok({ items: [deploy], nextCursor: null }));
    renderPage(source, 'general');
    expect(screen.getByText(/Schema ops-events is not in Knowledge config/)).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Sequence items' });
    const keys = within(list.children[0] as HTMLElement)
      .getAllByRole('term')
      .map(term => term.textContent);
    expect(keys).toEqual(['notes', 'env', 'durationMs']);
    expect(screen.queryByRole('group', { name: 'Item type' })).toBeNull();
  });

  it('filters by a declared type or by untyped items', async () => {
    const { source, calls } = setup(typedInfo);
    source.useSequence = (pageId, requests) => {
      calls.push({ pageId, requests });
      return requests.map(() => ok({ items: [incident, deploy], nextCursor: null }));
    };
    renderPage(source, 'general');
    await userEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(calls.at(-1)?.requests).toEqual([{ types: ['deploy'] }]);
    await userEvent.click(screen.getByRole('button', { name: 'Untyped' }));
    expect(calls.at(-1)?.requests).toEqual([{ untyped: true }]);
    await userEvent.click(screen.getByRole('button', { name: 'All types' }));
    expect(calls.at(-1)?.requests).toEqual([{}]);
  });

  it('reads a position sequence in order, without a date range, and opens child pages', async () => {
    const { source, calls } = setup();
    source.useSequence = (pageId, requests) => {
      calls.push({ pageId, requests });
      return requests.map(() => ok({ items: [stepOne, stepPage], nextCursor: 'more' }));
    };
    const onSelect = vi.fn();
    renderPage(source, 'runbook', onSelect);
    expect(calls.at(-1)?.requests).toEqual([{}]);
    expect(itemTexts()[0]).toContain('Check the order');
    expect(screen.queryByLabelText('From')).toBeNull();
    expect(screen.queryByLabelText('To')).toBeNull();
    expect(screen.getByRole('button', { name: 'Load more items' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Last first' }));
    expect(calls.at(-1)?.requests).toEqual([{ order: 'desc' }]);
    await userEvent.click(screen.getByRole('button', { name: 'Approve the refund' }));
    expect(onSelect).toHaveBeenCalledWith('approve');
  });

  it('shows no sequence on an ordinary page', () => {
    const { source, calls } = setup();
    renderPage(source, 'plain');
    expect(screen.queryByRole('list', { name: 'Sequence items' })).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('KnowledgePageExplorer sequence item text', () => {
  const linking = item('l1', '2026-11-03T09:00:00.000Z', 'See [[runbook]] for **steps**', {
    title: 'See …',
  });
  const titled = item('l2', '2026-11-03T10:00:00.000Z', 'Rollback plan agreed', { title: 'Rollback' });

  function linkSetup() {
    const { source } = setup();
    const linked: string[][] = [];
    return {
      linked,
      source: {
        ...source,
        useSequence: (_pageId, requests) => requests.map(() => ok({ items: [titled, linking], nextCursor: null })),
        useLinkedPages: keys => {
          linked.push(keys);
          return keys.map(key =>
            key === 'runbook' ? ok({ page: runbook, notes: [], ancestors: [org], related: [] }) : idle,
          );
        },
      } satisfies KnowledgeExplorerSource,
    };
  }

  it('renders item text as markdown and opens the page a [[link]] in it resolves to', async () => {
    const onSelect = vi.fn();
    const { source, linked } = linkSetup();
    renderPage(source, 'general', onSelect);
    expect(linked.at(-1)).toEqual(['runbook']);
    const row = within(screen.getByRole('list', { name: 'Sequence items' }))
      .getAllByRole('listitem')
      .at(1);
    if (!row) throw new Error('expected a second item row');
    expect(within(row).getByText('steps').tagName).toBe('STRONG');
    await userEvent.click(within(row).getByRole('button', { name: 'Runbook' }));
    expect(onSelect).toHaveBeenCalledWith('runbook');
  });

  it("hides a title that only repeats the start of the item's text, and keeps one that adds to it", () => {
    const { source } = linkSetup();
    renderPage(source, 'general');
    const [first, second] = itemTexts();
    if (!second) throw new Error('expected a second item');
    expect(first).toContain('Rollback');
    expect(first).toContain('Rollback plan agreed');
    expect(second.match(/See/g)).toHaveLength(1);
  });

  it('shows a title the text only starts with, as the title on its own', () => {
    const { source } = setup();
    source.useSequence = (_pageId, requests) =>
      requests.map(() =>
        ok({
          items: [item('t1', '2026-11-03T11:00:00.000Z', 'Deployment failed on prod', { title: 'Deploy' })],
          nextCursor: null,
        }),
      );
    renderPage(source, 'general');
    expect(screen.getByText('Deploy', { selector: 'strong' })).toBeTruthy();
  });

  it('keeps fenced code byte for byte while plain lines keep their breaks', () => {
    const { source } = linkSetup();
    const body = 'Run this:\nthen check\n```\nnpm i\nnpm test\n```';
    source.useSequence = (_pageId, requests) =>
      requests.map(() => ok({ items: [item('c1', '2026-11-03T12:00:00.000Z', body)], nextCursor: null }));
    renderPage(source, 'general');
    const row = within(screen.getByRole('list', { name: 'Sequence items' })).getAllByRole('listitem')[0];
    if (!row) throw new Error('expected an item row');
    expect(row.querySelector('pre')?.textContent).toBe('npm i\nnpm test');
    expect(row.querySelector('br')).not.toBeNull();
  });

  it('adds no stray backslash before a list or heading in item text', () => {
    const { source } = linkSetup();
    const body = 'Agenda:\n- ship\n- test\n## Notes\nall good';
    source.useSequence = (_pageId, requests) =>
      requests.map(() => ok({ items: [item('m1', '2026-11-03T12:00:00.000Z', body)], nextCursor: null }));
    renderPage(source, 'general');
    const row = within(screen.getByRole('list', { name: 'Sequence items' })).getAllByRole('listitem')[0];
    if (!row) throw new Error('expected an item row');
    expect(row.textContent).not.toContain('\\');
    expect(row.querySelectorAll('li')).toHaveLength(2);
  });

  it('resolves a [[link]] to a page the explorer has loaded, without fetching it', async () => {
    const onSelect = vi.fn();
    const { source } = linkSetup();
    const { useLinkedPages: _, ...withoutFetch } = source;
    renderPage(withoutFetch, 'general', onSelect);
    const row = within(screen.getByRole('list', { name: 'Sequence items' }))
      .getAllByRole('listitem')
      .at(1);
    if (!row) throw new Error('expected a second item row');
    await userEvent.click(within(row).getByRole('button', { name: 'Runbook' }));
    expect(onSelect).toHaveBeenCalledWith('runbook');
  });
});
