import type { InMemoryKnowledgePageSnapshot } from './pages-inmemory';
import type { InMemoryKnowledgeSequencesStorage } from './sequences-inmemory';

export interface Inventory {
  pages: {
    id: string;
    parentId: string | null;
    version: number;
    deletedAt: unknown;
    isScope: unknown;
    mergedInto?: unknown;
  }[];
  notes: { id: string; pageId: string; version: number }[];
  items: { id: string; sequenceId: string; externalId: string; version: number; pageId?: string | null }[];
  counts: Record<string, number>;
}
export type ErasureRows = (ids: string[], remove: boolean) => Promise<Inventory>;

/** Only called under a transaction's structure and withdrawal locks. The two SQL stores share these columns. */
export function sqlErasureRows(
  dialect: 'pg' | 'sqlite',
  schema: string | undefined,
  execute: (sql: string, ids: string[]) => Promise<Record<string, unknown>[]>,
): ErasureRows {
  const pg = dialect === 'pg';
  const table = (name: string) => (schema ? `"${schema.replaceAll('"', '""')}".` : '') + `"mastra_knowledge_${name}"`;
  const set = pg ? '(SELECT jsonb_array_elements_text($1::jsonb))' : '(SELECT value FROM json_each(?1))';
  return async (ids, remove) => {
    const query = (sql: string) => execute(sql, [JSON.stringify(ids)]);
    const members = `"pageId" IN ${set}`;
    const notes = `"noteId" IN (SELECT id FROM ${table('notes')} WHERE ${members})`;
    const items = `"sequenceId" IN ${set} OR ${members}`;
    const where: Record<string, string> = {
      note_stamps: notes,
      mentions: `${notes} OR ${members}`,
      activity: `${members} OR ${notes}`,
      page_links: `"fromPageId" IN ${set} OR "toPageId" IN ${set}`,
      sequence_item_links: `"sequenceId" IN ${set} OR "toPageId" IN ${set} OR "itemId" IN (SELECT id FROM ${table('sequence_items')} WHERE ${items})`,
      ...(!pg ? { pin_audiences: `"pinId" IN (SELECT id FROM ${table('pins')} WHERE ${members})` } : {}),
      pins: members,
      notes: members,
      sequence_items: items,
      sequences: members,
      pages: `id IN ${set}`,
    };
    const read = async (name: string, fields: string, predicate: string) =>
      query(
        `SELECT ${fields} FROM ${table(name)} WHERE ${predicate} ORDER BY id LIMIT 10001${pg ? ' FOR UPDATE' : ''}`,
      );
    const pages = await read(
      'pages',
      'id,"parentId",version,"deletedAt","isScope","mergedInto"',
      `id IN ${set} OR "parentId" IN ${set}`,
    );
    const rows = await read('notes', 'id,"pageId",version', members);
    const entries = await read('sequence_items', 'id,"sequenceId","externalId",version,"pageId"', items);
    const counts: Record<string, number> = {};
    for (const [name, predicate] of Object.entries(where)) {
      if (remove) await query(`DELETE FROM ${table(name)} WHERE ${predicate}`);
      counts[name] = Number((await query(`SELECT count(*) AS n FROM ${table(name)} WHERE ${predicate}`))[0]!.n);
    }
    return {
      pages: pages.map(p => ({
        id: String(p.id),
        parentId: p.parentId === null ? null : String(p.parentId),
        version: Number(p.version),
        deletedAt: p.deletedAt,
        isScope: p.isScope,
        mergedInto: p.mergedInto,
      })),
      notes: rows.map(n => ({ id: String(n.id), pageId: String(n.pageId), version: Number(n.version) })),
      items: entries.map(i => ({
        id: String(i.id),
        sequenceId: String(i.sequenceId),
        externalId: String(i.externalId),
        version: Number(i.version),
        pageId: i.pageId === null ? null : String(i.pageId),
      })),
      counts,
    };
  };
}

export function memoryErasure(
  snapshot: InMemoryKnowledgePageSnapshot,
  seq: ReturnType<InMemoryKnowledgeSequencesStorage['snapshot']>,
  ids: string[],
  remove: boolean,
): Inventory {
  const targets = new Set(ids);
  const pages = [...snapshot.pages.values()].filter(
    p => targets.has(p.id) || (!!p.parentId && targets.has(p.parentId)),
  );
  const notes = [...snapshot.notes.values()].filter(n => targets.has(n.pageId));
  const noteIds = new Set(notes.map(n => n.id));
  const items = [...seq.items.values()].filter(i => targets.has(i.sequenceId) || (!!i.pageId && targets.has(i.pageId)));
  const counts: Record<string, number> = {
    pages: pages.length,
    notes: notes.length,
    items: items.length,
    links: 0,
    activity: 0,
    pins: 0,
    sequences: 0,
  };
  const itemKeys = new Set(items.map(i => JSON.stringify([i.sequenceId, i.id])));
  for (const map of [snapshot.bodyLinks, seq.itemLinks])
    for (const [key, links] of map) {
      const own = map === snapshot.bodyLinks ? targets.has(key) : itemKeys.has(key);
      const kept = own ? [] : links.filter(l => !l.toPageId || !targets.has(l.toPageId));
      counts.links! += links.length - kept.length;
      if (remove) {
        if (kept.length) map.set(key, kept);
        else map.delete(key);
      }
    }
  snapshot.activity = snapshot.activity.filter(e => {
    if (!targets.has(e.pageId) && !(e.noteId && noteIds.has(e.noteId))) return true;
    counts.activity!++;
    return !remove;
  });
  for (const [k, p] of snapshot.pins)
    if (targets.has(p.pageId)) {
      counts.pins!++;
      if (remove) snapshot.pins.delete(k);
    }
  for (const id of ids)
    if (seq.sequences.has(id)) {
      counts.sequences!++;
      if (remove) seq.sequences.delete(id);
    }
  if (remove) {
    for (const id of ids) snapshot.pages.delete(id);
    for (const id of noteIds) snapshot.notes.delete(id);
    for (const i of items) seq.items.delete(JSON.stringify([i.sequenceId, i.externalId]));
    for (const k of itemKeys) seq.linkRevisions.delete(k);
    for (const n of snapshot.notes.values()) n.mentions = n.mentions.filter(id => !targets.has(id));
  }
  return {
    pages: pages.map(p => ({ ...p, parentId: p.parentId ?? null, deletedAt: p.deletedAt, isScope: p.isScope })),
    notes,
    items,
    counts,
  };
}
