import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  listKnowledgeTreeChildren,
  readKnowledgePage,
  readKnowledgePageActivity,
  searchKnowledgeExplorerPages,
} from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';

/** An importer run as knowledge-service sends it, with the pages it changed. */
export interface FixtureRun {
  run: Record<string, unknown> & { id: string; status: string };
  changes: Array<Record<string, unknown> & { address: string; cursor: string }>;
  /** Body diffs the run kept, by page address. `null`: the run kept none for that page. */
  diffs?: Record<string, string | null>;
}

export interface FixtureImporter {
  /** The importer as `GET /importers` sends it, settings and credential slots included. */
  importer: Record<string, unknown> & { id: string };
  pages: Array<Record<string, unknown>>;
  /** Newest first. */
  runs: FixtureRun[];
}

export interface FixtureInstance {
  projectId: string;
  pages: KnowledgeStorage;
  importers: FixtureImporter[];
}

export interface KnowledgeStandIn {
  url: string;
  /** `METHOD /path?query` of every request that reached the service, in order. */
  requests: string[];
  instances: Map<string, FixtureInstance>;
  close(): Promise<void>;
}

/** A fresh in-memory page store, the same store core's Knowledge runs on. */
export async function pageStore(): Promise<KnowledgeStorage> {
  return (await new InMemoryStore().getStore('knowledge')) as KnowledgeStorage;
}

function page<T>(items: T[], query: URLSearchParams, key: string, defaultLimit: number) {
  const start = Number(query.get(key) ?? '0');
  const limit = Number(query.get('limit') ?? defaultLimit);
  const slice = items.slice(start, start + limit);
  return { slice, nextCursor: start + limit < items.length ? String(start + limit) : null };
}

/**
 * A stand-in for knowledge-service's session read routes. The page routes run core's explorer
 * helpers on a real in-memory page store, as the service does, so the wire shapes (JSON dates,
 * cursors, search hits) are the service's own. Importer routes serve fixed rows the way the service
 * pages them. Every request needs one of `tokens`; anything other than a GET is refused.
 */
export async function startKnowledgeStandIn(options: {
  tokens: string[];
  instances: Record<string, FixtureInstance>;
  /** Runs before each answer, e.g. to hold one until a test releases it. */
  beforeRespond?: (path: string) => Promise<void>;
}): Promise<KnowledgeStandIn> {
  const instances = new Map(Object.entries(options.instances));
  const requests: string[] = [];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    for await (const _chunk of req);
    const url = new URL(req.url ?? '/', 'http://localhost');
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' });
      res.end(JSON.stringify(body));
    };
    const problem = (status: number, detail: string) => send(status, { type: 'error', title: detail, status, detail });
    if (!options.tokens.some(token => req.headers.authorization === `Bearer ${token}`)) {
      return problem(401, 'Unauthorized');
    }
    if (req.method !== 'GET') return problem(405, 'Read-only stand-in');

    const parts = url.pathname.split('/').map(decodeURIComponent);
    // ['', 'v1', 'knowledge', instanceId, ...rest]
    if (parts[1] !== 'v1' || parts[2] !== 'knowledge' || !parts[3]) return problem(404, 'Not found');
    const instanceId = parts[3];
    const instance = instances.get(instanceId);
    if (!instance) return problem(404, 'Knowledge instance not found');
    await options.beforeRespond?.(url.pathname);
    const rest = parts.slice(4);
    const q = url.searchParams;
    const store = instance.pages;

    if (rest.length === 0) return send(200, { id: instanceId, projectId: instance.projectId });
    if (rest[0] === 'tree') {
      const level = await listKnowledgeTreeChildren(store, {
        parentId: q.get('parentId'),
        read: 'all',
        cursor: q.get('cursor') ?? undefined,
        limit: q.has('limit') ? Number(q.get('limit')) : undefined,
      });
      return send(200, level);
    }
    if (rest[0] === 'pages' && rest[1] && rest.length === 2) {
      const view = await readKnowledgePage(store, {
        pageId: rest[1],
        read: 'all',
        noteCursor: q.get('noteCursor') ?? undefined,
        noteLimit: q.has('noteLimit') ? Number(q.get('noteLimit')) : undefined,
      });
      return view ? send(200, view) : problem(404, 'Knowledge page not found');
    }
    if (rest[0] === 'search') {
      const results = await searchKnowledgeExplorerPages(store, {
        query: q.get('q') ?? '',
        read: 'all',
        scopeIds: q.getAll('scopeId').length ? q.getAll('scopeId') : undefined,
        limit: q.has('limit') ? Number(q.get('limit')) : undefined,
      });
      return send(200, { results });
    }
    if (rest[0] === 'activity') {
      return send(
        200,
        await readKnowledgePageActivity(store, {
          read: 'all',
          scopeId: q.get('scopeId') ?? undefined,
          pageId: q.get('pageId') ?? undefined,
          cursor: q.get('cursor') ?? undefined,
          limit: q.has('limit') ? Number(q.get('limit')) : undefined,
        }),
      );
    }
    if (rest[0] === 'importers') {
      if (rest.length === 1) {
        return send(200, { importers: instance.importers.map(entry => entry.importer) });
      }
      const importer = instance.importers.find(entry => entry.importer.id === rest[1]);
      if (!importer) return problem(404, 'Importer not found');
      if (rest[2] === 'pages' && rest.length === 3) {
        const { slice, nextCursor } = page(importer.pages, q, 'cursor', 50);
        return send(200, { pages: slice, nextCursor });
      }
      if (rest[2] === 'runs' && rest.length === 3) {
        const { slice, nextCursor } = page(
          importer.runs.map(entry => entry.run),
          q,
          'cursor',
          50,
        );
        return send(200, { runs: slice, nextCursor });
      }
      const run = rest[2] === 'runs' ? importer.runs.find(entry => entry.run.id === rest[3]) : undefined;
      if (!run) return problem(404, 'Run not found');
      if (rest.length === 4) return send(200, run.run);
      if (rest[4] === 'changes') {
        const after = q.get('after');
        const from = after ? run.changes.findIndex(change => change.cursor === after) + 1 : 0;
        const limit = Number(q.get('limit') ?? 100);
        const items = run.changes.slice(from, from + limit);
        const hasMore = from + limit < run.changes.length;
        return send(200, {
          run: run.run,
          changes: items.map(change => ({ kind: 'page', ...change })),
          nextCursor: items.at(-1)?.cursor ?? after ?? null,
          done: run.run.status !== 'running' && !hasMore,
        });
      }
      if (rest[4] === 'diff') {
        const address = q.get('address') ?? '';
        if (!run.diffs || !(address in run.diffs)) return problem(404, 'The run did not change that page');
        return send(200, { diff: run.diffs[address] });
      }
    }
    return problem(404, 'Not found');
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ title: String(error) }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    instances,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
