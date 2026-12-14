import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraProject } from '../mastra-platform';
import { KnowledgeRequestError } from './http';
import { pageStore, startKnowledgeStandIn } from './test-service';
import type { FixtureInstance, KnowledgeStandIn } from './test-service';

const TOKEN = 'shared-token';
const stands: KnowledgeStandIn[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stands.splice(0).map(stand => stand.close()));
});

async function docsInstance(): Promise<FixtureInstance> {
  const store = await pageStore();
  const host = { author: 'host' };
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance: host,
  });
  const refunds = await store.createPage({
    parentId: scope.id,
    key: 'refunds',
    name: 'Refund policy',
    description: 'How refunds work',
    body: 'Refunds go back to the original card.',
    provenance: { author: 'agent:support', sourceThreadId: 'thread_9' },
  });
  for (const name of ['Shipping', 'Returns', 'Warranty']) {
    await store.createPage({ parentId: scope.id, name, body: `${name} notes.`, provenance: host });
  }
  await store.addNote({
    pageId: refunds.id,
    text: 'Refunds to a closed card take five days.',
    stampScopeIds: [scope.id],
    mentions: [],
    provenance: { author: 'agent:support', sourceThreadId: 'thread_9' },
  });
  return {
    projectId: 'proj_a',
    pages: store,
    importers: [
      {
        importer: {
          id: 'imp_linear',
          provider: 'linear',
          connectionId: 'conn_linear',
          scope: 'linear:acme:conn_linear',
          pathPrefix: 'issues',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          settings: { teamKey: 'SUP' },
          schedule: { cron: '0 * * * *', enabled: true, nextRunAt: '2026-12-14T13:00:00.000Z' },
          latestRun: {
            id: 'run_2',
            importerId: 'imp_linear',
            trigger: 'schedule',
            status: 'failed',
            error: 'Linear answered 429',
            pagesCreated: 0,
            pagesUpdated: 0,
            pagesRemoved: 0,
            startedAt: '2026-12-14T12:00:00.000Z',
            completedAt: '2026-12-14T12:00:05.000Z',
          },
        },
        pages: [
          {
            address: 'linear:acme:conn_linear#issues/sup-1',
            name: 'SUP-1',
            path: 'issues/sup-1',
            pageId: 'p1',
            importedAt: '2026-12-13T00:00:00.000Z',
          },
          {
            address: 'linear:acme:conn_linear#issues/sup-2',
            name: 'SUP-2',
            path: 'issues/sup-2',
            pageId: 'p2',
            importedAt: '2026-12-13T00:00:00.000Z',
          },
          {
            address: 'linear:acme:conn_linear#issues/sup-3',
            name: 'SUP-3',
            path: 'issues/sup-3',
            pageId: null,
            importedAt: null,
          },
        ],
        runs: [
          {
            run: {
              id: 'run_2',
              importerId: 'imp_linear',
              trigger: 'schedule',
              status: 'failed',
              error: 'Linear answered 429',
              errorCode: null,
              pagesCreated: 0,
              pagesUpdated: 0,
              pagesRemoved: 0,
              startedAt: '2026-12-14T12:00:00.000Z',
              completedAt: '2026-12-14T12:00:05.000Z',
            },
            changes: [],
          },
          {
            run: {
              id: 'run_1',
              importerId: 'imp_linear',
              trigger: 'manual',
              status: 'succeeded',
              error: null,
              pagesCreated: 2,
              pagesUpdated: 1,
              pagesRemoved: 0,
              startedAt: '2026-12-13T00:00:00.000Z',
              completedAt: '2026-12-13T00:01:00.000Z',
            },
            changes: [
              {
                address: 'linear:acme:conn_linear#issues/sup-1',
                name: 'SUP-1',
                path: 'issues/sup-1',
                pageId: 'p1',
                cursor: '1',
                changedAt: '2026-12-13T00:00:10.000Z',
                change: 'created',
                hasDiff: true,
              },
              {
                address: 'linear:acme:conn_linear#issues/sup-2',
                name: 'SUP-2',
                path: 'issues/sup-2',
                pageId: 'p2',
                cursor: '2',
                changedAt: '2026-12-13T00:00:20.000Z',
                change: 'created',
                hasDiff: false,
              },
              {
                address: 'linear:acme:conn_linear#issues/sup-3',
                name: 'SUP-3',
                path: 'issues/sup-3',
                pageId: null,
                cursor: '3',
                changedAt: '2026-12-13T00:00:30.000Z',
                change: 'updated',
                hasDiff: true,
              },
            ],
            diffs: {
              'linear:acme:conn_linear#issues/sup-1': '+ Customer asked for a refund',
              'linear:acme:conn_linear#issues/sup-2': null,
            },
          },
        ],
      },
      {
        importer: {
          id: 'imp_custom',
          source: 'custom',
          environmentId: 'env_production',
          environmentName: 'production',
          importer: 'notion-sync',
          label: 'Notion',
          inLiveDeploy: false,
          scope: 'notion:acme',
          settings: { workspace: 'acme' },
          credentials: { apiKey: { env: 'NOTION_TOKEN' } },
          paused: true,
          schedule: null,
          latestRun: null,
        },
        pages: [],
        runs: [],
      },
    ],
  };
}

async function setup(extra: { beforeRespond?: (path: string) => Promise<void> } = {}) {
  const other = await pageStore();
  await other.materializeScope({
    address: 'org:beta',
    declaration: 'org:$orgId',
    name: 'Beta',
    provenance: { author: 'host' },
  });
  const stand = await startKnowledgeStandIn({
    tokens: [TOKEN],
    instances: {
      kn_docs: await docsInstance(),
      kn_other: { projectId: 'proj_b', pages: other, importers: [] },
    },
    ...extra,
  });
  stands.push(stand);
  return stand;
}

function project(options: { fetch?: typeof fetch } = {}) {
  return new MastraProject({ accessToken: TOKEN, projectId: 'proj_a', apiUrl: 'http://127.0.0.1:1', ...options });
}

describe('getKnowledgeInspection', () => {
  it('walks the page tree a page at a time and reads a page with its notes and provenance', async () => {
    const stand = await setup();
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });

    const roots = await knowledge.tree();
    expect(roots.pages.map(page => [page.name, page.address, page.childCount])).toEqual([['Acme', 'org:acme', 4]]);
    const scope = roots.pages[0]!;

    const first = await knowledge.tree({ parentId: scope.id, limit: 2 });
    expect(first.nextCursor).not.toBeNull();
    const second = await knowledge.tree({ parentId: scope.id, limit: 2, cursor: first.nextCursor! });
    const names = [...first.pages, ...second.pages].map(page => page.name);
    expect(names).toEqual(['Refund policy', 'Shipping', 'Returns', 'Warranty']);
    expect(new Set(names).size).toBe(names.length);
    expect(second.nextCursor).toBeNull();

    const refunds = first.pages[0]!;
    const detail = await knowledge.page(refunds.id);
    expect(detail.page).toMatchObject({
      name: 'Refund policy',
      key: 'refunds',
      body: 'Refunds go back to the original card.',
      createdBy: { author: 'agent:support', sourceThreadId: 'thread_9' },
    });
    // Dates come over the wire as ISO strings, and stay strings.
    expect(detail.page.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(detail.ancestors.map(page => page.address)).toEqual(['org:acme']);
    expect(detail.notes).toEqual([
      expect.objectContaining({
        text: 'Refunds to a closed card take five days.',
        provenance: { author: 'agent:support', sourceThreadId: 'thread_9' },
        stampScopeIds: [scope.id],
      }),
    ]);
    expect(detail.notesNextCursor).toBeNull();
  });

  it('searches pages and notes and says where each hit came from', async () => {
    const stand = await setup();
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });

    const hits = await knowledge.search('refunds card');
    expect(hits.map(hit => [hit.type, hit.page.name])).toEqual([
      ['page', 'Refund policy'],
      ['note', 'Refund policy'],
    ]);
    const note = hits.find(hit => hit.type === 'note');
    expect(note?.type === 'note' && note.note.provenance).toEqual({
      author: 'agent:support',
      sourceThreadId: 'thread_9',
    });
    expect(await knowledge.search('nothing-matches-this')).toEqual([]);

    const activity = await knowledge.activity({ limit: 2 });
    expect(activity.events).toHaveLength(2);
    expect(activity.nextCursor).not.toBeNull();
    const more = await knowledge.activity({ limit: 50, cursor: activity.nextCursor! });
    expect(more.events.some(event => activity.events.some(seen => seen.id === event.id))).toBe(false);
  });

  it('lists importers without their settings or credential slots, then their pages, runs and changes', async () => {
    const stand = await setup();
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });

    const importers = await knowledge.listImporters();
    expect(importers).toEqual([
      {
        id: 'imp_linear',
        source: 'builtin',
        label: 'linear',
        scope: 'linear:acme:conn_linear',
        connectionId: 'conn_linear',
        pathPrefix: 'issues',
        paused: false,
        schedule: { cron: '0 * * * *', enabled: true, nextRunAt: '2026-12-14T13:00:00.000Z' },
        latestRun: expect.objectContaining({
          id: 'run_2',
          status: 'failed',
          error: 'Linear answered 429',
          errorCode: null,
        }),
      },
      {
        id: 'imp_custom',
        source: 'custom',
        label: 'Notion',
        scope: 'notion:acme',
        environmentId: 'env_production',
        environmentName: 'production',
        inLiveDeploy: false,
        paused: true,
        schedule: null,
        latestRun: null,
      },
    ]);
    expect(JSON.stringify(importers)).not.toMatch(/NOTION_TOKEN|teamKey|settings|credentials/);

    const pages = await knowledge.importedPages('imp_linear', { limit: 2 });
    expect(pages.items.map(page => page.name)).toEqual(['SUP-1', 'SUP-2']);
    const rest = await knowledge.importedPages('imp_linear', { limit: 2, cursor: pages.nextCursor! });
    expect(rest).toEqual({
      items: [expect.objectContaining({ name: 'SUP-3', pageId: null, importedAt: null })],
      nextCursor: null,
    });

    const runs = await knowledge.listRuns('imp_linear', { limit: 1 });
    expect(runs.items.map(run => run.id)).toEqual(['run_2']);
    const older = await knowledge.listRuns('imp_linear', { cursor: runs.nextCursor! });
    expect(older.items.map(run => [run.id, run.pagesCreated, run.completedAt])).toEqual([
      ['run_1', 2, '2026-12-13T00:01:00.000Z'],
    ]);
    expect(await knowledge.getRun('imp_linear', 'run_1')).toMatchObject({ trigger: 'manual', status: 'succeeded' });

    const changes = await knowledge.runChanges('imp_linear', 'run_1', { limit: 2 });
    expect(changes.changes.map(change => [change.name, change.change, change.hasDiff])).toEqual([
      ['SUP-1', 'created', true],
      ['SUP-2', 'created', false],
    ]);
    expect(changes.done).toBe(false);
    const last = await knowledge.runChanges('imp_linear', 'run_1', { after: changes.nextCursor! });
    expect(last.changes.map(change => change.name)).toEqual(['SUP-3']);
    expect(last.done).toBe(true);

    expect(await knowledge.runDiff('imp_linear', 'run_1', 'linear:acme:conn_linear#issues/sup-1')).toBe(
      '+ Customer asked for a refund',
    );
    expect(await knowledge.runDiff('imp_linear', 'run_1', 'linear:acme:conn_linear#issues/sup-2')).toBeNull();
    const missing = await knowledge.getRun('imp_linear', 'run_404').catch(error => error);
    expect(missing).toBeInstanceOf(KnowledgeRequestError);
    expect(missing).toMatchObject({ status: 404, message: 'Reading an importer run failed (404): Run not found' });

    // Inspecting never writes.
    expect(stand.requests.every(request => request.startsWith('GET '))).toBe(true);
  });

  it("refuses another project's instance before any read reaches it", async () => {
    const stand = await setup();
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_other', apiUrl: stand.url });
    const reads = [
      () => knowledge.tree(),
      () => knowledge.page('anything'),
      () => knowledge.search('beta'),
      () => knowledge.activity(),
      () => knowledge.listImporters(),
      () => knowledge.listRuns('imp_linear'),
      () => knowledge.runChanges('imp_linear', 'run_1'),
    ];
    for (const read of reads) await expect(read()).rejects.toThrow('kn_other does not belong to project proj_a');
    // Only the instance description was ever asked for; nothing else of kn_other's was read.
    expect(new Set(stand.requests)).toEqual(new Set(['GET /v1/knowledge/kn_other']));
  });

  it('checks input before sending anything', async () => {
    const stand = await setup();
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });
    await expect(knowledge.search('   ')).rejects.toThrow();
    await expect(knowledge.tree({ limit: 101 })).rejects.toThrow();
    await expect(knowledge.runChanges('imp_linear', 'run_1', { limit: 0 })).rejects.toThrow();
    expect(stand.requests).toEqual([]);
  });

  it("sends every read through the project's configured fetch and none around it", async () => {
    const stand = await setup();
    const realFetch = globalThis.fetch;
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    const seen: string[] = [];
    const recorder: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      seen.push(`${init?.method} ${url.pathname}${url.search}`);
      expect(init?.redirect).toBe('error');
      return realFetch(input, init);
    };
    const knowledge = project({ fetch: recorder }).getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });
    await knowledge.tree();
    await knowledge.search('refund');
    await knowledge.listImporters();
    await knowledge.runChanges('imp_linear', 'run_1');
    expect(globalFetch).not.toHaveBeenCalled();
    expect(seen).toEqual(stand.requests);
    expect(seen[0]).toBe('GET /v1/knowledge/kn_docs');
    expect(seen).toHaveLength(5);
  });

  it('stops a read when its signal aborts', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const stand = await setup({ beforeRespond: path => (path.endsWith('/search') ? held : Promise.resolve()) });
    const knowledge = project().getKnowledgeInspection({ instanceId: 'kn_docs', apiUrl: stand.url });
    await knowledge.tree();
    const controller = new AbortController();
    const search = knowledge.search('refund', { signal: controller.signal });
    await vi.waitFor(() => expect(stand.requests.at(-1)).toMatch(/^GET \/v1\/knowledge\/kn_docs\/search/));
    controller.abort();
    await expect(search).rejects.toMatchObject({ name: 'AbortError' });
    release();
  });
});
