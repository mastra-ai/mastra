import { MAX_KNOWLEDGE_PAGE_BODY_LINKS, MAX_KNOWLEDGE_PIN_LIST_DEPTH } from '../../storage/domains/knowledge/pages';
import type { KnowledgeLimits } from '../../storage/domains/knowledge/pages';
import {
  knowledgeSequencePageItemId,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES,
} from '../../storage/domains/knowledge/sequences';
import type { Config } from './evidence';
import type { KnowledgeArchiveSidecar } from './export';
import { canonical, check, sha } from './v1';
import type { Row } from './v1';

export type Limits = Record<'depth' | 'refs' | 'refLength' | 'rows' | 'bytes' | 'propertyBytes' | 'pinDepth', number>;
export type Mismatch = {
  family: string;
  ordinal: number;
  code: keyof Limits;
  required: number;
  allowed: number;
  unit: string;
};
export const digest = (value: unknown) => sha(Buffer.from(canonical(value)));
export function definitions(rows: Row[]): Config {
  const byKind = (kind: Row['kind']) =>
    Object.fromEntries(rows.filter(r => r.kind === kind).map(r => [r.key[0]!, r.data]));
  return { scopes: byKind('declaration'), schemas: byKind('schema') };
}
// The graph has already matched a fresh, receipt-checked source serialization byte for byte.
export function plan(rows: Row[], catalog: KnowledgeArchiveSidecar, limits: Limits, destination: KnowledgeLimits) {
  for (const k of ['rows', 'bytes', 'propertyBytes', 'pinDepth', 'depth', 'refs', 'refLength'] as const)
    check(Number.isSafeInteger(limits[k]) && limits[k] > 0);
  const caps = {
    ...limits,
    propertyBytes: Math.min(limits.propertyBytes, MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES),
    depth: Math.min(limits.depth, destination.pageDepth),
    refs: Math.min(limits.refs, MAX_KNOWLEDGE_PAGE_BODY_LINKS),
    refLength: Math.min(limits.refLength, destination.linkRefLength),
    pinDepth: Math.min(limits.pinDepth, MAX_KNOWLEDGE_PIN_LIST_DEPTH),
  };
  const mismatches: Mismatch[] = [];
  function measure(family: string, ordinal: number, code: keyof Limits, required: number, unit: string) {
    if (required > caps[code]) mismatches.push({ family, ordinal, code, required, allowed: caps[code], unit });
  }
  const pages = new Map<string, { parent: string | null; version: number; scope: boolean }>();
  const sequences = new Set<string>();
  const counts = new Map<string, Set<string>>();
  const records = rows.filter(r => r.kind !== 'schema' && r.kind !== 'declaration');
  const entities = new Map<string, number>();
  for (const { kind, key, data } of records) {
    const d = data as Record<string, unknown>;
    const id = key[0]!;
    if (kind === 'sequence') sequences.add(id);
    if (kind === 'page' || kind === 'scope') {
      check(d.id === id && !pages.has(id) && (d.parentId == null || typeof d.parentId === 'string'));
      pages.set(id, { parent: d.parentId ?? null, version: Number(d.version), scope: kind === 'scope' });
    }
    if (kind === 'scope' || kind === 'page' || kind === 'note' || kind === 'item') {
      const entity =
        kind === 'item' ? { kind, id, externalId: d.externalId } : { kind: kind === 'note' ? 'note' : 'page', id };
      check(!entities.has(canonical(entity)));
      entities.set(canonical(entity), Number(d.version));
    }
  }
  const proofs = new Map(catalog.proofs.map(p => [canonical(p.entity), p]));
  const projected = new Set<string>();
  for (const it of catalog.projections) {
    const child = it.pageId;
    check(
      child &&
        pages.get(child)?.parent === it.sequenceId &&
        sequences.has(it.sequenceId) &&
        !projected.has(child) &&
        it.externalId === knowledgeSequencePageItemId(child),
    );
    projected.add(child);
    const key = canonical({ kind: 'item', id: it.sequenceId, externalId: it.externalId });
    const proof = proofs.get(key);
    check(proof && proof.version === it.version && !entities.has(key));
    entities.set(key, it.version);
    for (const id of [child, it.sequenceId])
      check(
        proof.derivedFrom.some(
          p =>
            p.entity.kind === 'page' &&
            p.entity.id === id &&
            p.version === pages.get(id)?.version &&
            p.namespaceId === proof.namespaceId,
        ),
      );
  }
  for (const [key, version] of entities) check(proofs.get(key)?.version === version);
  for (const [ordinal, { kind, key, data }] of records.entries()) {
    const d = data as Record<string, unknown>;
    if (kind === 'page') {
      let current = pages.get(key[0]!)!;
      let depth = 0;
      if (current.parent && sequences.has(current.parent)) check(projected.has(key[0]!));
      while (!current.scope) {
        depth++;
        check(current.parent && depth <= pages.size);
        const parent = pages.get(current.parent);
        check(parent);
        current = parent;
      }
      measure(kind, ordinal, 'depth', depth, 'levels');
    }
    if (kind === 'item' && d.properties != null)
      measure(kind, ordinal, 'propertyBytes', Buffer.byteLength(JSON.stringify(d.properties)), 'bytes');
    if (kind === 'pin' && typeof d.depth === 'number') measure(kind, ordinal, 'pinDepth', d.depth, 'levels');
    if (kind === 'edge') {
      check(typeof d.ref === 'string' && Number.isSafeInteger(d.count) && Number(d.count) > 0);
      const source = canonical(key.slice(0, key[0] === 'item' ? 3 : 2));
      const refs = counts.get(source) ?? new Set<string>();
      check(!refs.has(d.ref));
      refs.add(d.ref);
      counts.set(source, refs);
      measure(kind, ordinal, 'refs', refs.size, 'refs');
      measure(kind, ordinal, 'refLength', d.ref.length, 'UTF-16 units');
    }
  }
  return { records, mismatches, measure };
}
