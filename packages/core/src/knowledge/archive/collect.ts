import type { KnowledgeStorage, KnowledgePage, KnowledgeItemLinkEnd } from '../../storage/domains/knowledge';
import { MAX_KNOWLEDGE_PAGE_LINKS } from '../../storage/domains/knowledge';
import type { KnowledgeArchiveAuthority, Entity } from './export';
import type { Encoded, Row } from './v1';
import { check } from './v1';
async function eligible(
  tx: KnowledgeStorage,
  authority: KnowledgeArchiveAuthority,
  entities: Entity[],
  omissions: Record<'withdrawn' | 'deleted', number>,
) {
  check(authority.ledger);
  const status = await authority.ledger(tx, entities);
  const receipts = await authority.lineage(tx, entities);
  check(status.length === entities.length && receipts.length === entities.length);
  return entities.map((_, i) => {
    const receipt = receipts[i],
      marker = status[i];
    check(receipt?.complete === true && ['local', 'imported', 'mixed'].includes(receipt.origin));
    check(
      marker &&
        ['live', 'withdrawn', 'deleted'].includes(marker) &&
        ['live', 'withdrawn', 'deleted'].includes(receipt.state),
    );
    const state = marker === 'live' ? receipt.state : marker;
    if (state === 'live') return true;
    omissions[state]++;
    return false;
  });
}
// A host content review is mandatory even when these high-confidence patterns don't match.
function inspect(value: unknown): void {
  if (typeof value === 'string')
    check(
      !/(?:\b(?:Bearer|Basic)\s+\S+|-----BEGIN [^\n]*PRIVATE KEY-----|\w+:\/\/[^/\s]+:[^/\s]+@|[?&](?:token|signature|api_key)=)/i.test(
        value,
      ),
    );
  else if (value instanceof Date) check(Number.isFinite(value.getTime()));
  else if (value && typeof value === 'object') {
    check(
      Array.isArray(value) ||
        Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null,
    );
    for (const [name, item] of Object.entries(value)) {
      check(
        !/^(?:password|secret|authorization|token|api[_-]?key|access[_-]?token|connectionString|privateKey)$/i.test(
          name,
        ),
      );
      inspect(item);
    }
  } else check(value == null || typeof value === 'boolean' || Number.isFinite(value));
}
function fields<T extends object>(value: T, names: (keyof T)[]) {
  return Object.fromEntries(names.map(k => [k, value[k]]));
}
async function* pages<T extends { nextCursor?: string | null }>(read: (cursor?: string) => Promise<T>) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const batch = await read(cursor);
    yield batch;
    cursor = batch.nextCursor ?? undefined;
    if (cursor) {
      check(!seen.has(cursor));
      seen.add(cursor);
    }
  } while (cursor);
}
export async function collect(
  tx: KnowledgeStorage,
  authority: KnowledgeArchiveAuthority,
  config: { scopes: Record<string, unknown>; schemas: Record<string, unknown> },
  deadline: number,
) {
  const sequences = tx.sequences;
  check(sequences && authority.ledger);
  const rows: Encoded[] = [];
  let total = 0;
  const omissions = { withdrawn: 0, deleted: 0, dependent: 0 };
  async function add(row: Row) {
    check(Date.now() < deadline && rows.length < 100000);
    inspect(row);
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    total += bytes.length;
    check(total <= 128 * 1024 * 1024 && bytes.length <= 64 * 1024 * 1024);
    check((await authority.inspect(structuredClone(row))) === 'clear');
    rows.push({ kind: row.kind, key: row.key, bytes });
  }
  // Even an empty store must attest that its ledger is initialized.
  await eligible(tx, authority, [], omissions);
  const scopes = { ...(await tx.getScopeDeclarations()), ...config.scopes };
  const schemas = { ...(await tx.getSchemas()), ...config.schemas };
  for (const [pattern, data] of Object.entries(scopes)) await add({ kind: 'declaration', key: [pattern], data });
  for (const [name, data] of Object.entries(schemas)) await add({ kind: 'schema', key: [name], data });
  const visible = new Set<string>(),
    scopeIds = new Set<string>(),
    addresses = new Set<string>();
  const parents = new Map<string, string | null>();
  async function visit(batch: KnowledgePage[]) {
    const allowed = await eligible(
      tx,
      authority,
      batch.map(p => ({ kind: 'page', id: p.id, version: p.version })),
      omissions,
    );
    for (const [i, p] of batch.entries()) {
      if (!allowed[i]) continue;
      if (p.deletedAt || p.mergedInto) {
        omissions.deleted++;
        continue;
      }
      check(!visible.has(p.id));
      visible.add(p.id);
      parents.set(p.id, p.parentId);
      if (p.isScope) {
        check(p.address && p.declaration && Object.hasOwn(scopes, p.declaration.split('/')[0]!));
        scopeIds.add(p.id);
        addresses.add(p.address);
      } else check(scopeIds.has(p.scopeId));
      await add({
        kind: p.isScope ? 'scope' : 'page',
        key: [p.id],
        data: fields(p, [
          'id',
          'scopeId',
          'parentId',
          'isScope',
          'address',
          'declaration',
          'key',
          'position',
          'name',
          'description',
          'body',
          'version',
          'createdBy',
          'updatedBy',
          'createdAt',
          'updatedAt',
          'occurredAt',
        ]),
      });
    }
  }
  const read = 'all' as const,
    limit = 50;
  // listPages excludes scopes. Walk every level of the independently paged scope tree.
  const roots: (string | null)[] = [null];
  for (const parentId of roots) {
    for await (const batch of pages(cursor => tx.listChildScopes({ parentId, read, cursor, limit }))) {
      await visit(batch.pages);
      roots.push(...batch.pages.map(p => p.id));
      check(roots.length <= 100001);
    }
  }
  for await (const batch of pages(cursor => tx.listPages({ read, cursor, limit }))) await visit(batch.pages);
  const items = new Map<string, [string, string]>();
  for (const id of visible) {
    const parent = parents.get(id);
    check(parent === null || (parent && visible.has(parent)));
    for await (const batch of pages(cursor => tx.listNotes({ pageId: id, read, cursor, limit }))) {
      const allowed = await eligible(
        tx,
        authority,
        batch.notes.map(n => ({ kind: 'note', id: n.id, version: n.version })),
        omissions,
      );
      for (const [i, n] of batch.notes.entries()) {
        if (!allowed[i] || n.deletedAt) continue;
        check(
          n.stampScopeIds.length &&
            n.stampScopeIds.every(s => scopeIds.has(s)) &&
            n.mentions.every(p => visible.has(p)),
        );
        await add({
          kind: 'note',
          key: [n.id],
          data: fields(n, [
            'id',
            'pageId',
            'text',
            'when',
            'stampScopeIds',
            'mentions',
            'provenance',
            'version',
            'createdAt',
            'updatedAt',
          ]),
        });
      }
    }
    const seq = await sequences.getSequence({ pageId: id });
    if (!seq) continue;
    check(!seq.itemSchema || Object.hasOwn(schemas, seq.itemSchema));
    await add({ kind: 'sequence', key: [id], data: fields(seq, ['pageId', 'orderBy', 'itemSchema']) });
    for await (const batch of pages(cursor => sequences.listItems({ sequenceId: id, read, limit, cursor }))) {
      const records = batch.items.filter(item => !item.deletedAt);
      const allowed = await eligible(
        tx,
        authority,
        records.map(it => ({ kind: 'item', id, externalId: it.externalId, version: it.version })),
        omissions,
      );
      for (const [i, it] of records.entries()) {
        if (!allowed[i]) continue;
        check(!it.stampScopeIds || (it.stampScopeIds.length && it.stampScopeIds.every(s => scopeIds.has(s))));
        if (it.pageId) {
          check(visible.has(it.pageId));
          continue;
        }
        items.set(it.id, [id, it.id]);
        await add({
          kind: 'item',
          key: [id, it.id],
          data: fields(it, [
            'id',
            'sequenceId',
            'externalId',
            'occurredAt',
            'position',
            'writtenAt',
            'editedAt',
            'type',
            'title',
            'body',
            'links',
            'properties',
            'version',
            'writtenBy',
            'stampScopeIds',
          ]),
        });
      }
    }
  }
  for await (const batch of pages(cursor => tx.listPins({ audience: 'all', read, limit, cursor }))) {
    for (const p of batch.pins) {
      if (!visible.has(p.pageId) || !p.audience.length || !p.audience.every(s => addresses.has(s))) {
        omissions.dependent++;
        continue;
      }
      await add({
        kind: 'pin',
        key: [p.id],
        data: fields(p, ['id', 'pageId', 'kind', 'depth', 'audience', 'createdBy', 'createdAt', 'updatedAt']),
      });
    }
  }
  for (const id of visible) {
    const links = await tx.listPageLinks({
      pageIds: [id],
      read,
      direction: 'out',
      kinds: ['body'],
      limit: MAX_KNOWLEDGE_PAGE_LINKS,
    });
    check(links.length < MAX_KNOWLEDGE_PAGE_LINKS);
    for (const link of links) {
      if (!visible.has(link.toPageId)) {
        omissions.dependent++;
        continue;
      }
      await add({ kind: 'edge', key: ['page', id, 'body', 'page', link.toPageId], data: link });
    }
  }
  for (const [pageId, itemId] of items.values()) {
    let after: Record<string, { in?: KnowledgeItemLinkEnd; out?: KnowledgeItemLinkEnd }> | undefined;
    do {
      const [window] = await tx.listItemLinkWindow({ pageId, itemIds: [itemId], read, after });
      check(window);
      const next: { in?: KnowledgeItemLinkEnd; out?: KnowledgeItemLinkEnd } = {};
      for (const direction of ['in', 'out'] as const) {
        if (after && !after[itemId]?.[direction]) continue;
        const side = window[direction];
        for (const edge of side.edges) {
          if (direction === 'in' && edge.from.itemId) continue;
          if (
            ![edge.from, edge.to].every(
              e => visible.has(e.pageId) && (!e.itemId || items.get(e.itemId)?.[0] === e.pageId),
            )
          ) {
            omissions.dependent++;
            continue;
          }
          const end = (p: KnowledgeItemLinkEnd) => (p.itemId ? ['item', p.pageId, p.itemId] : ['page', p.pageId]);
          await add({ kind: 'edge', key: [...end(edge.from), 'body', ...end(edge.to)], data: edge });
        }
        if (side.more) {
          const last = side.edges.at(-1);
          check(last);
          next[direction] = direction === 'in' ? last.from : last.to;
        }
      }
      after = next.in || next.out ? { [itemId]: next } : undefined;
    } while (after);
  }
  return { rows, omissions };
}
