import {
  listKnowledgeTreeChildren,
  readKnowledgePage,
  readKnowledgePageActivity,
  searchKnowledgeExplorerPages,
} from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import type { Context, Hono } from 'hono';

export type KnowledgeRead = 'describe' | 'tree' | 'page' | 'search' | 'activity' | 'importers';

export interface KnowledgeControls {
  /** `METHOD /path?query` of every request the Knowledge service received, in order. */
  requests: () => string[];
  /** Makes one kind of read answer with this HTTP status, or stops it failing with `undefined`. */
  fail: (read: KnowledgeRead, status: number | undefined) => void;
  /** Delays reads of one kind that arrive from now on until the returned function is called. */
  hold: (read: KnowledgeRead) => () => void;
  /**
   * Acts like the hosted service: the Platform sign-in is refused, and only this organization API key
   * is accepted. `undefined` accepts the sign-in again.
   */
  requireApiKey: (apiKey: string | undefined) => void;
  /** The bearer credentials Knowledge requests carried, in order. */
  credentials: () => string[];
  close: () => void;
}

/** Planted in page bodies, notes and importer settings; none of it may reach the screen. */
export const knowledgeSecrets = ['sk-live-knowledge-secret', 'NOTION_SECRET_VALUE', 'pwned-knowledge'];

interface Run {
  run: Record<string, unknown> & { id: string; status: string };
  changes: Array<Record<string, unknown> & { address: string; cursor: string }>;
  diffs?: Record<string, string | null>;
}
interface Importer {
  importer: Record<string, unknown> & { id: string };
  pages: Array<Record<string, unknown>>;
  runs: Run[];
}
interface Instance {
  projectId: string;
  pages: KnowledgeStorage;
  importers: Importer[];
}

async function store() {
  return (await new InMemoryStore().getStore('knowledge')) as KnowledgeStorage;
}

const linear = 'linear:acme:conn_linear';

/** The project's docs: a scope with policy pages, a handbook of 30 sections, notes, and importers. */
async function docs(): Promise<Instance> {
  const pages = await store();
  const host = { author: 'host' };
  const support = { author: 'agent:support', sourceThreadId: 'thread-refunds' };
  const { scope } = await pages.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance: host,
  });
  const refunds = await pages.createPage({
    parentId: scope.id,
    key: 'refunds',
    name: 'Refund policy',
    description: 'How refunds work',
    body:
      'Refunds go back to the original card within five days.\n' +
      'Internal: token=sk-live-knowledge-secret\n' +
      '\u001b]8;;https://pwned-knowledge\u0007click\u001b]8;;\u0007',
    provenance: support,
  });
  for (const name of ['Shipping', 'Returns', 'Warranty']) {
    await pages.createPage({ parentId: scope.id, name, body: `${name} notes for customers.`, provenance: host });
  }
  const handbook = await pages.createPage({
    parentId: scope.id,
    key: 'handbook',
    name: 'Handbook',
    body: 'The support handbook.',
    provenance: host,
  });
  for (let i = 1; i <= 30; i++) {
    const section = await pages.createPage({
      parentId: handbook.id,
      name: `Section ${String(i).padStart(2, '0')}`,
      body: `Handbook section ${i}.`,
      provenance: host,
    });
    if (i !== 1) continue;
    // Pages nest as deep as their source does, as Notion's do.
    const escalations = await pages.createPage({
      parentId: section.id,
      name: 'Escalations',
      body: 'When to hand a refund to a person.',
      provenance: host,
    });
    await pages.createPage({
      parentId: escalations.id,
      name: 'Chargebacks',
      body: 'A chargeback always goes to a person.',
      provenance: host,
    });
  }
  await pages.addNote({
    pageId: refunds.id,
    text: 'Refunds to a closed card take ten days.',
    stampScopeIds: [scope.id],
    mentions: [],
    provenance: support,
  });

  const run = (id: string, status: string, fields: Record<string, unknown>): Run['run'] => ({
    id,
    importerId: 'imp-linear',
    trigger: 'schedule',
    status,
    error: null,
    errorCode: null,
    pagesCreated: 0,
    pagesUpdated: 0,
    pagesRemoved: 0,
    startedAt: '2026-12-14T09:00:00.000Z',
    completedAt: '2026-12-14T09:01:00.000Z',
    ...fields,
  });
  const failed = run('run-3', 'failed', {
    error: 'Linear answered 429 for https://api.linear.app?token=sk-live-knowledge-secret',
    errorCode: 'rate_limited',
    startedAt: '2026-12-14T11:00:00.000Z',
    completedAt: '2026-12-14T11:00:05.000Z',
  });
  const changes = Array.from({ length: 30 }, (_, i) => {
    const n = i + 1;
    return {
      address: `${linear}#issues/sup-${n}`,
      name: `SUP-${n}`,
      path: `issues/sup-${n}`,
      pageId: n === 30 ? null : `page-sup-${n}`,
      cursor: String(n),
      changedAt: new Date(Date.UTC(2026, 11, 13, 0, 0, n)).toISOString(),
      change: n === 30 ? 'removed' : n % 5 === 0 ? 'updated' : 'created',
      hasDiff: n <= 2,
    };
  });
  return {
    projectId: 'local-project',
    pages,
    importers: [
      {
        importer: {
          id: 'imp-linear',
          provider: 'linear',
          connectionId: 'conn_linear',
          scope: linear,
          pathPrefix: 'issues',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          settings: { teamKey: 'SUP' },
          schedule: { cron: '0 * * * *', enabled: true, nextRunAt: '2026-12-14T13:00:00.000Z' },
          latestRun: failed,
        },
        pages: changes
          .filter(change => change.pageId)
          .map(({ address, name, path, pageId, changedAt }) => ({
            address,
            name,
            path,
            pageId,
            importedAt: changedAt,
          })),
        runs: [
          { run: failed, changes: [] },
          {
            run: run('run-2', 'running', {
              trigger: 'manual',
              pagesCreated: 1,
              startedAt: '2026-12-14T10:00:00.000Z',
              completedAt: null,
            }),
            changes: [changes[0]!],
          },
          {
            run: run('run-1', 'succeeded', {
              pagesCreated: 24,
              pagesUpdated: 5,
              pagesRemoved: 1,
              startedAt: '2026-12-13T00:00:00.000Z',
              completedAt: '2026-12-13T00:01:00.000Z',
            }),
            changes,
            diffs: {
              [`${linear}#issues/sup-1`]: '- Customer asked about shipping\n+ Customer asked for a refund',
              [`${linear}#issues/sup-2`]: null,
            },
          },
        ],
      },
      {
        importer: {
          id: 'imp-notion',
          source: 'custom',
          environmentId: 'env-production',
          environmentName: 'production',
          importer: 'notion-sync',
          label: 'Notion',
          inLiveDeploy: false,
          scope: 'notion:acme',
          settings: { workspace: 'acme', token: 'NOTION_SECRET_VALUE' },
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

async function other(): Promise<Instance> {
  const pages = await store();
  await pages.materializeScope({
    address: 'org:beta',
    declaration: 'org:$orgId',
    name: 'Beta',
    provenance: { author: 'host' },
  });
  return { projectId: 'second-project', pages, importers: [] };
}

function paged<T>(items: T[], c: Context, defaultLimit: number) {
  const start = Number(c.req.query('cursor') ?? '0');
  const limit = Number(c.req.query('limit') ?? defaultLimit);
  return {
    slice: items.slice(start, start + limit),
    nextCursor: start + limit < items.length ? String(start + limit) : null,
  };
}

/**
 * knowledge-service's session read routes at `${base}/v1/knowledge/:instanceId`. Page routes run
 * core's explorer helpers on real in-memory page stores, as the service does; importer routes page
 * fixed rows the way the service does and send settings and credential slots, which the SDK drops.
 */
export async function mountKnowledge(app: Hono, base: string, token: string): Promise<KnowledgeControls> {
  const instances = new Map<string, Instance>([
    ['kn-docs', await docs()],
    ['kn-other', await other()],
  ]);
  const requests: string[] = [];
  const credentials: string[] = [];
  let apiKey: string | undefined;
  const failures = new Map<KnowledgeRead, number>();
  const holds = new Map<KnowledgeRead, Promise<void>>();
  const pending = new Set<() => void>();
  const problem = (c: Context, status: number, detail: string) =>
    c.json({ type: 'about:blank', title: 'Error', status, detail }, status as 404);

  const handle = async (c: Context) => {
    const url = new URL(c.req.url);
    requests.push(`${c.req.method} ${url.pathname.slice(base.length)}${url.search}`);
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    credentials.push(bearer);
    if (bearer !== (apiKey ?? token)) return problem(c, 401, 'Missing or invalid credentials');
    if (c.req.method !== 'GET') return problem(c, 405, 'Method not allowed');
    const instanceId = c.req.param('instanceId') ?? '';
    const instance = instances.get(instanceId);
    if (!instance) return problem(c, 404, 'Knowledge instance not found');
    const rest = url.pathname
      .slice(`${base}/v1/knowledge/${encodeURIComponent(instanceId)}`.length)
      .split('/')
      .filter(Boolean);
    const kind: KnowledgeRead =
      rest.length === 0
        ? 'describe'
        : ((['tree', 'search', 'activity', 'importers'] as const).find(k => k === rest[0]) ?? 'page');
    await holds.get(kind);
    const failed = failures.get(kind);
    if (failed)
      return problem(
        c,
        failed,
        failed === 403 ? 'You do not have access to this instance' : 'Knowledge is unavailable',
      );

    const q = (key: string) => c.req.query(key);
    const pages = instance.pages;
    if (rest.length === 0) return c.json({ id: instanceId, projectId: instance.projectId });
    if (rest[0] === 'tree') {
      return c.json(
        await listKnowledgeTreeChildren(pages, {
          parentId: q('parentId') ?? null,
          read: 'all',
          cursor: q('cursor'),
          limit: q('limit') ? Number(q('limit')) : undefined,
        }),
      );
    }
    if (rest[0] === 'pages' && rest[1] && rest.length === 2) {
      const view = await readKnowledgePage(pages, {
        pageId: decodeURIComponent(rest[1]),
        read: 'all',
        noteCursor: q('noteCursor'),
        noteLimit: q('noteLimit') ? Number(q('noteLimit')) : undefined,
      });
      return view ? c.json(view) : problem(c, 404, 'Knowledge page not found');
    }
    if (rest[0] === 'search') {
      const scopeIds = c.req.queries('scopeId');
      return c.json({
        results: await searchKnowledgeExplorerPages(pages, {
          query: q('q') ?? '',
          read: 'all',
          scopeIds: scopeIds?.length ? scopeIds : undefined,
          limit: q('limit') ? Number(q('limit')) : undefined,
        }),
      });
    }
    if (rest[0] === 'activity') {
      return c.json(
        await readKnowledgePageActivity(pages, {
          read: 'all',
          scopeId: q('scopeId'),
          pageId: q('pageId'),
          cursor: q('cursor'),
          limit: q('limit') ? Number(q('limit')) : undefined,
        }),
      );
    }
    if (rest[0] === 'importers') {
      if (rest.length === 1) return c.json({ importers: instance.importers.map(entry => entry.importer) });
      const importer = instance.importers.find(entry => entry.importer.id === decodeURIComponent(rest[1]!));
      if (!importer) return problem(c, 404, 'Importer not found');
      if (rest[2] === 'pages' && rest.length === 3) {
        const { slice, nextCursor } = paged(importer.pages, c, 50);
        return c.json({ pages: slice, nextCursor });
      }
      if (rest[2] === 'runs' && rest.length === 3) {
        const { slice, nextCursor } = paged(
          importer.runs.map(entry => entry.run),
          c,
          50,
        );
        return c.json({ runs: slice, nextCursor });
      }
      const run =
        rest[2] === 'runs'
          ? importer.runs.find(entry => entry.run.id === decodeURIComponent(rest[3] ?? ''))
          : undefined;
      if (!run) return problem(c, 404, 'Run not found');
      if (rest.length === 4) return c.json(run.run);
      if (rest[4] === 'changes') {
        const after = q('after');
        const from = after ? run.changes.findIndex(change => change.cursor === after) + 1 : 0;
        const limit = Number(q('limit') ?? 100);
        const items = run.changes.slice(from, from + limit);
        const hasMore = from + limit < run.changes.length;
        return c.json({
          run: run.run,
          changes: items.map(change => ({ kind: 'page', ...change })),
          nextCursor: items.at(-1)?.cursor ?? after ?? null,
          done: run.run.status !== 'running' && !hasMore,
        });
      }
      if (rest[4] === 'diff') {
        const address = q('address') ?? '';
        if (!run.diffs || !(address in run.diffs)) return problem(c, 404, 'The run did not change that page');
        return c.json({ diff: run.diffs[address] });
      }
    }
    return problem(c, 404, 'Not found');
  };
  app.all(`${base}/v1/knowledge/:instanceId`, handle);
  app.all(`${base}/v1/knowledge/:instanceId/*`, handle);

  return {
    requests: () => [...requests],
    credentials: () => [...credentials],
    requireApiKey: key => {
      apiKey = key;
    },
    fail: (kind, status) => {
      if (status) failures.set(kind, status);
      else failures.delete(kind);
    },
    hold: kind => {
      let resume = () => {};
      const promise = new Promise<void>(resolve => {
        resume = resolve;
      });
      holds.set(kind, promise);
      pending.add(resume);
      return () => {
        if (holds.get(kind) === promise) holds.delete(kind);
        pending.delete(resume);
        resume();
      };
    },
    close: () => {
      for (const resume of pending) resume();
      pending.clear();
      holds.clear();
    },
  };
}
