import { KnowledgeConflictError } from './base';
import type { KnowledgeStorage } from './base';
import type { KnowledgeImporterNodeRecord } from './importers';
import { MAX_KNOWLEDGE_PAGE_LIST_LIMIT } from './pages';
import type {
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageSearchHit,
  KnowledgeListedPin,
  KnowledgeReadScope,
} from './pages';
import { knowledgeSequencePageItemId } from './sequences';
import type { KnowledgeSequenceItemRecord } from './sequences';
import { KnowledgeWithdrawnError, KnowledgeWithdrawalReadError } from './withdrawal-ledger';
import type { KnowledgeWithdrawalLedger } from './withdrawal-ledger';

async function filter<T>(rows: T[], visible: (row: T) => Promise<boolean>) {
  const kept: T[] = [];
  for (const row of rows) if (await visible(row)) kept.push(row);
  return kept;
}
function deny(): never {
  throw new KnowledgeWithdrawalReadError();
}
function conflict(): never {
  throw new KnowledgeConflictError('withdrawal cursor');
}

// Cursor authentication is scoped to one checked view and its transaction views.
async function token(secret: CryptoKey, input: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', secret, bytes)), b =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export async function withdrawalRead(
  tx: KnowledgeStorage,
  ledger: KnowledgeWithdrawalLedger,
  key: PropertyKey,
  args: unknown[],
  secret: CryptoKey,
  strict = false,
) {
  try {
    const stamp = await ledger.readStamp();
    const result = await checkedRead(tx, ledger, key, args, secret, stamp, strict);
    await ledger.assertCurrent(stamp);
    return result;
  } catch (error) {
    if (
      error instanceof KnowledgeWithdrawnError ||
      error instanceof KnowledgeConflictError ||
      error instanceof KnowledgeWithdrawalReadError
    )
      throw error;
    return deny();
  }
}
async function checkedRead(
  tx: KnowledgeStorage,
  ledger: KnowledgeWithdrawalLedger,
  key: PropertyKey,
  args: unknown[],
  secret: CryptoKey,
  stamp: Awaited<ReturnType<KnowledgeWithdrawalLedger['readStamp']>>,
  strict: boolean,
) {
  const verified = new Map<string, KnowledgePage>();
  async function receipt(entity: Parameters<typeof ledger.check>[0][number], version: number) {
    const [result] = await ledger.readReceipts({ stamp, refs: [{ namespaceId: stamp.namespaceId, entity, version }] });
    if (result?.state === 'withdrawn') throw new KnowledgeWithdrawnError();
    if (result?.state !== 'live') deny();
  }
  async function ancestry(id: string) {
    if (verified.has(id)) return verified.get(id)!;
    let next: string | null = id;
    let home: string | undefined;
    const chain = new Map<string, KnowledgePage>();
    while (next) {
      if (chain.has(next) || chain.size >= 1024) deny();
      const row: KnowledgePage | null = await tx.getPage({ id: next, read: 'all' });
      if (!row || row.id !== next || row.mergedInto || !row.scopeId || (home && row.scopeId !== home)) deny();
      await receipt({ kind: 'page', id: row.id }, row.version);
      if (row.isScope && row.id !== row.scopeId) deny();
      home = row.isScope ? undefined : row.scopeId;
      chain.set(next, row);
      next = row.parentId;
    }
    if (home || !chain.size) deny();
    for (const [k, row] of chain) verified.set(k, row);
    return verified.get(id)!;
  }
  async function visible(check: () => Promise<void>) {
    try {
      await check();
      return true;
    } catch (error) {
      if (!strict && error instanceof KnowledgeWithdrawnError) return false;
      throw error;
    }
  }
  const page = (p: KnowledgePage) =>
    visible(async () => {
      if ((await ancestry(p.id)).version !== p.version) deny();
    });
  async function scopes(ids: string[]) {
    for (const id of ids) if (!(await ancestry(id)).isScope) deny();
  }
  const note = (n: KnowledgeNote) =>
    visible(async () => {
      await receipt({ kind: 'note', id: n.id }, n.version);
      await ancestry(n.pageId);
      await scopes(n.stampScopeIds);
      for (const id of n.mentions) await ancestry(id);
    });
  const item = (i: KnowledgeSequenceItemRecord) =>
    visible(async () => {
      await ancestry(i.sequenceId);
      await scopes(i.stampScopeIds ?? []);
      const entity = { kind: 'item' as const, id: i.sequenceId, externalId: i.externalId };
      const row = (
        await tx.sequences!.getItemsByExternalId({ sequenceId: i.sequenceId, externalIds: [i.externalId] })
      ).get(i.externalId);
      if (!row || row.id !== i.id || row.version !== i.version || row.pageId !== i.pageId) deny();
      if (i.pageId !== null) {
        // A projected child has no independent importer capture. Verify both identities.
        await ledger.check([entity]);
        if (
          i.externalId !== knowledgeSequencePageItemId(i.pageId) ||
          (await ancestry(i.pageId)).parentId !== i.sequenceId
        )
          deny();
      } else await receipt(entity, i.version);
    });
  const node = (n: KnowledgeImporterNodeRecord) =>
    visible(async () => {
      await ancestry(n.pageId);
      if (n.adopted || n.template || n.links.length || n.unresolvedLinks.length || n.linkSection) deny();
      await ledger.verifyNode(n.bindingId, n.pageId, n.sourceId);
    });
  const pin = (p: KnowledgeListedPin) =>
    visible(async () => {
      await ancestry(p.pageId);
      const rows = await tx.getScopesByAddress(p.audience);
      if (rows.length !== new Set(p.audience).size) deny();
      await scopes(rows.map(r => r.id));
    });
  async function container(id: string, readScope: KnowledgeReadScope = 'all') {
    const row = await tx.getPage({ id, read: readScope });
    if (row) await ancestry(row.id);
  }
  const input = args[0] as
    | {
        pageId?: string;
        parentId?: string;
        sequenceId?: string;
        scopeId?: string;
        scopeIds?: string[];
        sequenceIds?: string[];
        read?: KnowledgeReadScope;
      }
    | undefined;
  for (const id of [
    input?.pageId,
    input?.parentId,
    input?.sequenceId,
    input?.scopeId,
    ...(input?.scopeIds ?? []),
    ...(input?.sequenceIds ?? []),
  ])
    if (id) await container(id, input?.read);
  // Proxy arguments are opaque, but each method name determines its result type.
  function read<T extends object, K extends keyof T>(
    target: T,
    method: K,
    params?: unknown[],
  ): ReturnType<Extract<T[K], (...args: never[]) => unknown>>;
  function read(target: object, method: PropertyKey, params = args): unknown {
    return Reflect.apply(Reflect.get(target, method), target, params);
  }
  const single = async <T>(row: T | null, check: (row: T) => Promise<boolean>) => {
    if (row && !(await check(row))) throw new KnowledgeWithdrawnError();
    return row;
  };
  // Replay deterministic provider pages, including the in-page boundary, never exposing raw cursors.
  const checkedPage = async <T, F extends string>(
    field: F,
    predicate: (row: T) => Promise<boolean>,
    load: (params: unknown[]) => Promise<Record<F, T[]> & { next?: string | null; nextCursor?: string | null }>,
  ) => {
    const nodes = key === 'listNodes';
    const cursorKey = nodes ? 'after' : 'cursor';
    const nextKey = nodes ? 'next' : 'nextCursor';
    const options = { ...(args[nodes ? 1 : 0] ?? {}) } as Record<string, unknown>;
    const requested = options[cursorKey];
    delete options[cursorKey];
    const limit = Number(options.limit ?? (nodes ? 500 : MAX_KNOWLEDGE_PAGE_LIST_LIMIT));
    if (!Number.isSafeInteger(limit) || limit < 1) deny();
    const kept: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let started = requested === undefined;
    let boundary: string | undefined;
    for (let scanned = 0; scanned < 10000;) {
      const params = { ...options, [cursorKey]: cursor };
      const result = await load(nodes ? [args[0], params] : [params]);
      for (const [index, row] of result[field].entries()) {
        if (++scanned > 10000) deny();
        if (!(await predicate(row))) continue;
        if (started && kept.length === limit) return { [field]: kept, [nextKey]: boundary };
        if (started) kept.push(row);
        if (!started || kept.length === limit) {
          boundary = await token(secret, [key, nodes ? args[0] : null, options, stamp, cursor, index, row]);
          if (!started && requested === boundary) started = true;
        }
      }
      const next = result[nextKey];
      if (!next) {
        if (!started) conflict();
        return { [field]: kept, [nextKey]: next };
      }
      if (seen.has(next) || seen.size >= 10000) deny();
      seen.add(next);
      cursor = next;
    }
    return deny();
  };
  switch (key) {
    case 'getPage':
    case 'getPageByPath':
      return single(await read(tx, key), page);
    case 'getPageParents': {
      const rows = await read(tx, key);
      for (const row of rows) await ancestry(row.id);
      return rows;
    }
    case 'getPageChains': {
      const rows = await read(tx, key);
      for (const chain of Object.values(rows)) for (const row of chain) await ancestry(row.id);
      return rows;
    }
    case 'getPages':
    case 'getScopesByAddress':
    case 'findPagesByName':
      return filter(await read(tx, key), page);
    case 'getPagesByPaths':
    case 'getPagesAtPaths': {
      const results = [];
      for (const row of await read(tx, key)) results.push(row && (await page(row)) ? row : null);
      return results;
    }
    case 'findPagesByNames': {
      const result = await read(tx, key);
      for (const [id, rows] of Object.entries(result)) result[id] = await filter(rows, page);
      return result;
    }
    case 'listNotesByPages': {
      const result = await read(tx, key);
      for (const [id, rows] of Object.entries(result)) result[id] = await filter(rows, note);
      return result;
    }
    case 'listScopeDeclarations': {
      // Raw totals establish completeness and ordering, never visibility. Traverse nested
      // scopes even below a marker so their absence cannot mask an incomplete inventory.
      const inventory = await tx.listScopeDeclarations();
      const remaining = new Map(inventory.map(row => [row.declaration, row.scopes]));
      if (remaining.size !== inventory.length) deny();
      const counts = new Map<string, number>();
      const pending: (string | null)[] = [null];
      const visited = new Set<string>();
      while (remaining.size) {
        const parentId = pending.pop();
        if (parentId === undefined) deny();
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const result = await tx.listChildScopes({
            parentId,
            read: 'all',
            cursor,
            limit: MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
          });
          for (const row of result.pages) {
            if (visited.has(row.id) || row.parentId !== parentId || !row.isScope) deny();
            visited.add(row.id);
            pending.push(row.id);
            if (!row.declaration) continue;
            const left = remaining.get(row.declaration);
            if (!left) deny();
            if (left === 1) remaining.delete(row.declaration);
            else remaining.set(row.declaration, left - 1);
            if (await page(row)) counts.set(row.declaration, (counts.get(row.declaration) ?? 0) + 1);
          }
          cursor = result.nextCursor;
          if (cursor) {
            if (seen.has(cursor) || seen.size >= 10000) deny();
            seen.add(cursor);
          }
        } while (cursor);
      }
      return inventory.flatMap(({ declaration }) => {
        const scopes = counts.get(declaration);
        return scopes ? [{ declaration, scopes }] : [];
      });
    }
    case 'listPages':
    case 'listChildPages':
    case 'listChildScopes':
      return checkedPage('pages', page, params => read(tx, key, params));
    case 'getNote': {
      const lookup = args[0] as Parameters<KnowledgeStorage['getNote']>[0];
      // Keep the caller's scope: only a readable tombstone can establish withdrawal.
      const row = await tx.getNote({ ...lookup, includeDeleted: true });
      if (row?.deletedAt && !lookup.includeDeleted) {
        await ledger.check([{ kind: 'note', id: row.id }]);
        return null;
      }
      return single(row, note);
    }
    case 'listNotes':
    case 'listNotesMentioning':
      return checkedPage('notes', note, params => read(tx, key, params));
    case 'countNotes':
    case 'countChildScopes':
    case 'countChildPages': {
      const input = args[0] as
        | Parameters<KnowledgeStorage['countNotes']>[0]
        | Parameters<KnowledgeStorage['countChildPages']>[0];
      const counts: Record<string, number> = Object.create(null);
      for (const id of new Set('pageIds' in input ? input.pageIds : input.parentIds)) {
        let cursor: string | undefined;
        await container(id, input.read);
        const seen = new Set<string>();
        let count = 0;
        do {
          if (key === 'countNotes') {
            const result = await tx.listNotes({ pageId: id, read: input.read, cursor });
            count += (await filter(result.notes, note)).length;
            cursor = result.nextCursor;
          } else {
            const result = await tx[key === 'countChildPages' ? 'listChildPages' : 'listChildScopes']({
              parentId: id,
              read: input.read,
              cursor,
            });
            count += (await filter(result.pages, page)).length;
            cursor = result.nextCursor;
          }
          if (cursor) {
            if (seen.has(cursor) || seen.size >= 10000) deny();
            seen.add(cursor);
          }
        } while (cursor);
        counts[id] = count;
      }
      return counts;
    }
    case 'searchPages':
      return filter(await read(tx, key), (hit: KnowledgePageSearchHit) =>
        hit.type === 'note' ? note(hit.note) : page(hit.page),
      );
    case 'listPins':
      if ((args[0] as { count?: boolean }).count) return deny();
      return checkedPage('pins', pin, params => read(tx, key, params));
    case 'listPinsByTier': {
      const result = await read(tx, key);
      if (result.total !== undefined) return deny();
      return { pins: await filter(result.pins, pin) };
    }
    case 'getSequence':
      return single(await read(tx.sequences!, key), (s: { pageId: string }) =>
        visible(async () => {
          await ancestry(s.pageId);
        }),
      );
    case 'getItem':
      return single(await read(tx.sequences!, key), item);
    case 'getItemsByExternalId': {
      const rows: Map<string, KnowledgeSequenceItemRecord> = await read(tx.sequences!, key);
      const kept = new Map<string, KnowledgeSequenceItemRecord>();
      for (const [id, row] of rows) if (await item(row)) kept.set(id, row);
      return kept;
    }
    case 'listItems':
      return checkedPage('items', item, params => read(tx.sequences!, key, params));
    case 'searchItems':
      return filter(await read(tx.sequences!, key), item);
    case 'getScopeDeclarations': {
      const d = await read(tx, key);
      if (Object.keys(d).length) deny();
      return d;
    }
    case 'readWriterGuard':
      return read(tx.importers!, key);
    case 'listRuns': {
      const rows = await read(tx.importers!, key);
      if (rows.length) deny();
      return rows;
    }
    case 'getState': {
      const state = await read(tx.importers!, key);
      if (Object.keys(state).length) deny();
      return state;
    }
    case 'getNode':
    case 'getNodeByPage':
    case 'findNodeByAlias':
      return single(await read(tx.importers!, key), node);
    case 'getNodes':
    case 'getNodesByPages':
      return filter(await read(tx.importers!, key), node);
    case 'listNodes':
      return checkedPage('items', node, params => read(tx.importers!, key, params));
    // A partial link graph, index, history, schema or summary is not a valid repair input.
    default:
      return deny();
  }
}
