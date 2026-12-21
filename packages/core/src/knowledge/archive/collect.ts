import type { KnowledgeStorage, KnowledgePage } from '../../storage/domains/knowledge';
import type { Entity, Stamp, receiptReader } from './evidence';
import type { KnowledgeArchiveAuthority } from './export';
import type { Encoded, Row } from './v1';
import { check, canonical, sha } from './v1';
type Evidence = Awaited<ReturnType<ReturnType<typeof receiptReader>['readReceipts']>>[number];
type LiveReceipt = Extract<Evidence, { state: 'live' }>['receipt'];
async function eligible(
  ledger: ReturnType<typeof receiptReader>,
  authority: KnowledgeArchiveAuthority,
  stamp: Stamp,
  entities: Entity[],
  omissions: Record<'withdrawn' | 'deleted', number>,
  proofs: LiveReceipt[],
) {
  const refs = entities.map(({ version, ...entity }) => ({ namespaceId: stamp.namespaceId, version, entity }));
  const status = await ledger.readReceipts({ stamp: { ...stamp }, refs });
  const receipts = await authority.lineage(
    Object.freeze(entities.map(entity => Object.freeze({ ...entity }))),
    Object.freeze({ ...stamp }),
  );
  check(status.length === entities.length && receipts.length === entities.length);
  const result: boolean[] = [];
  for (const [i, entity] of entities.entries()) {
    const receipt = receipts[i],
      evidence = status[i],
      marker = evidence?.state;
    check(marker === 'live' || marker === 'withdrawn' || marker === 'deleted');
    if (marker !== 'live') {
      omissions[marker === 'withdrawn' ? 'withdrawn' : 'deleted']++;
      result.push(false);
      continue;
    }
    check(evidence?.state === 'live');
    const source = evidence.receipt;
    check(Number.isSafeInteger(entity.version) && entity.version > 0);
    check(
      source.namespaceId === stamp.namespaceId &&
        source.version === entity.version &&
        source.entity.id === entity.id &&
        source.entity.kind === entity.kind &&
        (entity.kind !== 'item' || (source.entity.kind === 'item' && source.entity.externalId === entity.externalId)),
    );
    check(
      source.origin === 'native' ||
        (source.origin === 'imported' && source.sources.length > 0) ||
        (source.origin === 'derived' && source.derivedFrom.length > 0),
    );
    check(
      receipt &&
        receipt.namespaceId === stamp.namespaceId &&
        receipt.version === entity.version &&
        receipt.entity.id === entity.id &&
        receipt.entity.kind === entity.kind &&
        (entity.kind !== 'item' || (receipt.entity.kind === 'item' && receipt.entity.externalId === entity.externalId)),
    );
    check(
      receipt.complete === true &&
        receipt.keyCoverage === true &&
        receipt.dependenciesComplete === true &&
        receipt.purge === 'clear',
    );
    proofs.push(source);
    result.push(true);
  }
  return result;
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
  ledger: ReturnType<typeof receiptReader>,
  authority: KnowledgeArchiveAuthority,
  stamp: Stamp,
  config: { scopes: Record<string, unknown>; schemas: Record<string, unknown> },
  deadline: number,
) {
  const sequences = tx.sequences;
  check(sequences);
  const rows: Encoded[] = [];
  const projections: import('../../storage/domains/knowledge').KnowledgeSequenceItemRecord[] = [];
  const proofs: LiveReceipt[] = [];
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
  await eligible(ledger, authority, stamp, [], omissions, proofs);
  const metadata = await tx.getArchiveMetadata();
  check(Number.isSafeInteger(metadata.deleted) && metadata.deleted >= 0 && metadata.links.length <= 100000);
  omissions.deleted = metadata.deleted;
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
      ledger,
      authority,
      stamp,
      batch.map(p => ({ kind: 'page', id: p.id, version: p.version })),
      omissions,
      proofs,
    );
    for (const [i, p] of batch.entries()) {
      if (!allowed[i]) continue;
      if (p.deletedAt) continue;
      if (p.mergedInto) {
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
  // Child pagers only visit visible parents. Count the other children without reading their payloads.
  check(metadata.liveChildren.size <= 100000);
  for (const [owner, count] of metadata.liveChildren) {
    check(Number.isSafeInteger(count) && count > 0);
    if (!visible.has(owner)) omissions.dependent += count;
  }
  const items = new Map<string, [string, string]>();
  for (const id of visible) {
    const parent = parents.get(id);
    check(parent === null || (parent && visible.has(parent)));
    for await (const batch of pages(cursor => tx.listNotes({ pageId: id, read, cursor, limit }))) {
      const allowed = await eligible(
        ledger,
        authority,
        stamp,
        batch.notes.map(n => ({ kind: 'note', id: n.id, version: n.version })),
        omissions,
        proofs,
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
        ledger,
        authority,
        stamp,
        records.map(it => ({ kind: 'item', id, externalId: it.externalId, version: it.version })),
        omissions,
        proofs,
      );
      for (const [i, it] of records.entries()) {
        if (!allowed[i]) continue;
        check(!it.stampScopeIds || (it.stampScopeIds.length && it.stampScopeIds.every(s => scopeIds.has(s))));
        if (it.pageId) {
          check(visible.has(it.pageId));
          projections.push(structuredClone(it));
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
  // Aggregated page links erase the item endpoint and the original ref key.
  const ordinals = new Map<string, number>();
  const end = (page: string, item: string | null | undefined) => (item == null ? ['page', page] : ['item', page, item]);
  metadata.links.sort((a, b) => Buffer.compare(Buffer.from(a.ref), Buffer.from(b.ref)));
  for (const { fromPageId, fromItemId, ref, toPageId, toItemId, count } of metadata.links) {
    if (
      !visible.has(fromPageId) ||
      (fromItemId != null && items.get(fromItemId)?.[0] !== fromPageId) ||
      !toPageId ||
      !visible.has(toPageId) ||
      (toItemId != null && items.get(toItemId)?.[0] !== toPageId)
    ) {
      omissions.dependent++;
      continue;
    }
    const key = [...end(fromPageId, fromItemId), 'body', ...end(toPageId, toItemId)];
    const pair = JSON.stringify(key);
    const ordinal = ordinals.get(pair) ?? 0;
    ordinals.set(pair, ordinal + 1);
    await add({ kind: 'edge', key: [...key, String(ordinal)], data: { ref, toPageId, toItemId, count } });
  }
  return {
    rows,
    omissions,
    projections,
    proofs,
    receiptDigest: sha(Buffer.from(proofs.map(canonical).sort().join('\n'))),
  };
}
