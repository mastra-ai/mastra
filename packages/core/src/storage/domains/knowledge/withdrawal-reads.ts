import type { KnowledgeStorage } from './base';
import type { KnowledgeImporterNodeRecord } from './importers';
import type { KnowledgeNote, KnowledgePage, KnowledgePageSearchHit, KnowledgeListedPin } from './pages';
import type { KnowledgeSequenceItemRecord } from './sequences';
import { KnowledgeWithdrawnError } from './withdrawal-ledger';
import type { KnowledgeWithdrawalLedger } from './withdrawal-ledger';

async function filter<T>(rows: T[], visible: (row: T) => Promise<boolean>) {
  const kept: T[] = [];
  for (const row of rows) if (await visible(row)) kept.push(row);
  return kept;
}
const deny = (): never => {
  throw new KnowledgeWithdrawnError();
};
// Never expose provider cursors containing suppressed keys. Reconstruct the raw boundary
// under the caller's original read scope. A changed boundary requires a fresh listing.
async function token(key: string, input: object, generation: string, raw: string) {
  const data = JSON.stringify([key, input, generation, raw]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/** Only called after the checked transaction acquires its marker fence. */
export async function withdrawalRead(
  tx: KnowledgeStorage,
  ledger: KnowledgeWithdrawalLedger,
  key: PropertyKey,
  args: unknown[],
) {
  const visible = async (ids: string[], extra: Parameters<typeof ledger.check>[0] = []) => {
    try {
      await ledger.check(extra);
      for (const id of new Set(ids)) {
        let next: string | null = id;
        const seen = new Set<string>();
        while (next) {
          if (seen.has(next) || seen.size > 1024) return deny();
          seen.add(next);
          await ledger.check([{ kind: 'page', id: next }]);
          const ancestor: KnowledgePage | null = await tx.getPage({ id: next, read: 'all' });
          if (!ancestor) return false;
          next = ancestor.parentId;
        }
      }
      return true;
    } catch (e) {
      if (e instanceof KnowledgeWithdrawnError) return false;
      throw e;
    }
  };
  const page = (p: KnowledgePage) => visible([p.id]);
  const note = (n: KnowledgeNote) =>
    visible([n.pageId, ...n.stampScopeIds, ...n.mentions], [{ kind: 'note', id: n.id }]);
  const item = (i: KnowledgeSequenceItemRecord) =>
    visible(
      [i.sequenceId, ...(i.pageId === null ? [] : [i.pageId]), ...(i.stampScopeIds ?? [])],
      [{ kind: 'item', id: i.sequenceId, externalId: i.externalId }],
    );
  const node = (n: KnowledgeImporterNodeRecord) => visible([n.pageId]);
  const pin = (p: KnowledgeListedPin) => visible([p.pageId]);
  // Proxy arguments are opaque, but each method name determines its result type.
  function read<T extends object, K extends keyof T>(
    target: T,
    method: K,
    params?: unknown[],
  ): ReturnType<Extract<T[K], (...args: never[]) => unknown>>;
  function read(target: object, method: PropertyKey, params = args): unknown {
    return Reflect.apply(Reflect.get(target, method), target, params);
  }
  const single = async <T>(row: T | null, check: (value: T) => Promise<boolean>) =>
    row && (await check(row)) ? row : null;
  const checkedPage = async <T, F extends string>(
    field: F,
    predicate: (row: T) => Promise<boolean>,
    load: (params: unknown[]) => Promise<Record<F, T[]> & { next?: string | null; nextCursor?: string | null }>,
  ) => {
    const nodes = key === 'listNodes';
    const cursorKey = nodes ? 'after' : 'cursor';
    const nextKey = nodes ? 'next' : 'nextCursor';
    const input = { ...(args[nodes ? 1 : 0] ?? {}) } as Record<string, unknown>;
    const requested = input[cursorKey];
    delete input[cursorKey];
    const generation = await ledger.revision();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let cursorToken: string | undefined;
    for (;;) {
      const params = { ...input, [cursorKey]: cursor };
      const result = await load(nodes ? [args[0], params] : [params]);
      const raw = result[nextKey];
      if (raw && seen.has(raw)) return deny();
      const next = raw ? await token(String(key), [nodes ? args[0] : null, input], generation, raw) : result[nextKey];
      if (!requested || requested === cursorToken) {
        const kept = await filter<T>(result[field], predicate);
        return { [field]: kept, [nextKey]: next };
      }
      if (!raw) return deny();
      seen.add(raw);
      cursor = raw;
      cursorToken = next ?? undefined;
    }
  };

  switch (key) {
    case 'getPage':
    case 'getPageByPath':
      return single(await read(tx, key), page);
    case 'getPages':
    case 'getPageParents':
    case 'getScopesByAddress':
    case 'findPagesByName':
      return filter(await read(tx, key), page);
    case 'getPagesByPaths':
    case 'getPagesAtPaths': {
      const results = [];
      for (const row of await read(tx, key)) results.push(await single(row, page));
      return results;
    }
    case 'getPageChains':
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
    case 'listPages':
    case 'listChildPages':
    case 'listChildScopes':
      return checkedPage('pages', page, params => read(tx, key, params));
    case 'getNote':
      return single(await read(tx, key), note);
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
      return single(await read(tx.sequences!, key), (s: { pageId: string }) => visible([s.pageId]));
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
