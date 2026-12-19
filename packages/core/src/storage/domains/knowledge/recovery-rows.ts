import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeUnsupportedCapabilityError } from './base';
import { tenantRows, KnowledgeWithdrawnError } from './withdrawal-ledger';
import type { KnowledgeWithdrawalLedger } from './withdrawal-ledger';

type Stamp = Awaited<ReturnType<KnowledgeWithdrawalLedger['readStamp']>>;
type Entity = Parameters<KnowledgeWithdrawalLedger['check']>[0][number];
type Member = {
  id: string;
  version: number;
  pageId: string;
  sequenceId: string;
  externalId: string;
  parentId: string | null;
  scopeId: string;
  deletedAt: string | null;
  isScope: boolean;
  mergedInto: string | null;
  position: string;
  writtenBy: string;
};
export type Pin = {
  id: string;
  pageId: string;
  audience: string[];
  createdBy: string;
  kind: string;
  depth: number | null;
  createdAt: string;
  updatedAt: string;
};
export type Plan = {
  stamp: Stamp;
  policy: string;
  expires: number;
  root: string;
  actor: string;
  pages: Member[];
  ancestors: Member[];
  notes: Member[];
  items: Member[];
  pins: Pin[];
  digest: string;
  done: number;
  refs: Entity[];
};
export type Receipt = { job: string; time: number; counts: Record<string, number> };
export type Group = {
  id: string;
  status: string;
  payload: Plan;
  preview: { id: string; actor: string; expires: number; policy: string; stamp: Stamp };
  receipt: Receipt;
  request: string;
  binding: string;
};
export function ensure(value: unknown): asserts value {
  if (!value) throw new Error('Recovery conflict');
}
export function hash(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ),
    )
    .digest('hex');
}

/** Private tenant records. Only the transaction that owns the writer and ledger locks may use them. */
export function recoveryRows(ledger: KnowledgeWithdrawalLedger) {
  const rows = tenantRows.get(ledger);
  if (!rows?.recoverySql || !rows.invalidateRecovery) throw new KnowledgeUnsupportedCapabilityError('page recovery');
  const [, schema, run] = rows.recoverySql;
  const table = (suffix: string) =>
    (schema ? `"${schema.replaceAll('"', '""')}".` : '') + `"mastra_knowledge_${suffix}"`;
  const groups = table('recovery'),
    pages = table('pages'),
    items = table('sequence_items');
  const query = (sql: string, ...args: string[]) => run(sql, args);
  const ids = '(SELECT jsonb_array_elements_text($1::jsonb))';
  async function get(id: string) {
    const [row] = await query(`SELECT * FROM ${groups} WHERE id=$1 FOR UPDATE`, id);
    ensure(row);
    if (row.status === 'withdrawn') throw new KnowledgeWithdrawnError();
    return row as Group;
  }
  async function inventory(group: string[]) {
    const arg = JSON.stringify(group);
    const read = async (sql: string) => query(`${sql} ORDER BY id LIMIT 10001 FOR UPDATE`, arg);
    const pageRows = await read(
      `SELECT id,"parentId","scopeId",key,position,version,"deletedAt","isScope","mergedInto",depth FROM ${pages} WHERE id IN ${ids} OR ("parentId" IN ${ids} AND "deletedAt" IS NULL)`,
    );
    ensure(pageRows.length === group.length);
    const notes = await read(
      `SELECT id,"pageId",version,"deletedAt",ARRAY(SELECT "scopeId" FROM ${table('note_stamps')} s WHERE s."noteId"=n.id ORDER BY 1) AS stamps,ARRAY(SELECT "pageId" FROM ${table('mentions')} m WHERE m."noteId"=n.id ORDER BY 1) AS mentions FROM ${table('notes')} n WHERE "pageId" IN ${ids} AND "deletedAt" IS NULL`,
    );
    const entries = await read(
      `SELECT id,"sequenceId","externalId","pageId",position,"occurredAt",type,"stampScopeIds",version,"writtenBy","deletedAt" FROM ${items} WHERE ("sequenceId" IN ${ids} OR "pageId" IN ${ids}) AND ("deletedAt" IS NULL OR "pageId" IN ${ids})`,
    );
    const sequences = await read(
      `SELECT "pageId" AS id,"orderBy","itemSchema" FROM ${table('sequences')} WHERE "pageId" IN ${ids} OR "pageId" IN (SELECT "parentId" FROM ${pages} WHERE id IN ${ids})`,
    );
    const pins = await read(`SELECT * FROM ${table('pins')} WHERE "pageId" IN ${ids}`);
    ensure(group.length + notes.length + entries.length + pins.length <= 10000);
    return {
      notes: notes as Member[],
      items: entries as Member[],
      pins: pins as Pin[],
      digest: hash([pageRows, notes, entries, sequences, pins]),
    };
  }
  return {
    get,
    inventory,
    async init() {
      await query(
        `CREATE TABLE IF NOT EXISTS ${groups}(id text PRIMARY KEY,status text NOT NULL,subjects text[],payload jsonb,preview jsonb,request text UNIQUE,binding text,receipt jsonb,actor text,created timestamptz NOT NULL DEFAULT now(),expires timestamptz NOT NULL)`,
      );
    },
    async lock() {
      // Prevent new children, stamps and placement collisions between validation and commit.
      await query(
        `LOCK TABLE ${['pages', 'notes', 'note_stamps', 'mentions', 'pins', 'sequences', 'sequence_items'].map(table).join(',')} IN SHARE ROW EXCLUSIVE MODE`,
      );
    },
    async expire() {
      await query(
        `UPDATE ${groups} SET status='expired',subjects=NULL,payload=NULL,preview=NULL WHERE status IN ('pending','complete') AND expires<=clock_timestamp()`,
      );
    },
    async tree(root: string) {
      const list = (await query(
        `WITH RECURSIVE branch(id) AS (SELECT id FROM ${pages} WHERE id=$1 AND "deletedAt" IS NULL UNION SELECT p.id FROM ${pages} p JOIN branch b ON p."parentId"=b.id WHERE p."deletedAt" IS NULL) SELECT id,"scopeId","parentId",version,position,"isScope","mergedInto" FROM ${pages} WHERE id IN (SELECT id FROM branch) ORDER BY depth,id LIMIT 1001 FOR UPDATE`,
        root,
      )) as Member[];
      ensure(list.length > 0 && list.length <= 1000 && list[0]!.id === root);
      const seen = new Set<string>();
      for (const p of list) {
        ensure(
          !p.isScope && !p.mergedInto && p.scopeId === list[0]!.scopeId && (p.id === root || seen.has(p.parentId!)),
        );
        seen.add(p.id);
      }
      return list;
    },
    async parents(root: Member) {
      const parents: Member[] = [];
      let id = root.parentId;
      while (id) {
        ensure(parents.length < 1000);
        const [p] = (await query(
          `SELECT id,"scopeId","parentId",version,position,"isScope",address,declaration FROM ${pages} WHERE id=$1 AND "deletedAt" IS NULL AND "mergedInto" IS NULL FOR UPDATE`,
          id,
        )) as Member[];
        ensure(p && !parents.some(a => a.id === p.id));
        parents.push(p);
        id = p.parentId;
      }
      ensure(parents.find(p => p.isScope)?.id === root.scopeId);
      return parents;
    },
    async create(plan: Plan) {
      const id = randomUUID();
      const subjects = plan.refs.map(e => JSON.stringify([e.kind, e.id, e.kind === 'item' ? e.externalId : null]));
      const data = JSON.stringify(plan);
      ensure(Buffer.byteLength(data) <= 8388608);
      await query(
        `INSERT INTO ${groups}(id,status,subjects,payload,actor,expires) VALUES($1,'pending',ARRAY(SELECT jsonb_array_elements_text($2::jsonb)),$3::jsonb,$4,to_timestamp($5::double precision/1000))`,
        id,
        JSON.stringify(subjects),
        data,
        plan.actor,
        String(plan.expires),
      );
      return id;
    },
    async save(id: string, plan: Plan, status: string) {
      await query(`UPDATE ${groups} SET payload=$2::jsonb,status=$3 WHERE id=$1`, id, JSON.stringify(plan), status);
    },
    async preview(id: string, preview: Group['preview']) {
      await query(`UPDATE ${groups} SET preview=$2::jsonb WHERE id=$1`, id, JSON.stringify(preview));
    },
    async retry(request: string, binding: string) {
      const [r] = await query(`SELECT binding,receipt FROM ${groups} WHERE request=$1`, request);
      if (!r) return;
      ensure(r.binding === binding && r.receipt);
      return r.receipt as Receipt;
    },
    async finish(id: string, actor: string, request: string, binding: string, receipt: Receipt) {
      await query(
        `UPDATE ${groups} SET payload=NULL,subjects=NULL,preview=NULL,status='restored',actor=$2,request=$3,binding=$4,receipt=$5::jsonb WHERE id=$1`,
        id,
        actor,
        request,
        binding,
        JSON.stringify(receipt),
      );
    },
    async restore(plan: Plan, actor: string) {
      for (const p of plan.pages) {
        const changed = await query(
          `UPDATE ${pages} p SET "deletedAt"=NULL,"deletedBy"=NULL,version=version+1,"updatedAt"=now(),"updatedBy"=$3::jsonb WHERE id=$1 AND version=$2::int AND "deletedAt" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${pages} s WHERE s."parentId"=p."parentId" AND s."deletedAt" IS NULL AND (s.key=p.key OR s.position=p.position)) RETURNING id`,
          p.id,
          String(p.version + 1),
          JSON.stringify({ author: actor }),
        );
        ensure(changed.length === 1);
        await query(
          `INSERT INTO ${table('activity')}(id,action,"scopeId","pageId",provenance,"createdAt") VALUES ($1,'page-restored',$2,$3,$4::jsonb,now())`,
          randomUUID(),
          p.scopeId,
          p.id,
          JSON.stringify({ author: actor }),
        );
      }
      for (const i of plan.items) {
        if (!i.pageId) continue;
        const changed = await query(
          `UPDATE ${items} i SET "deletedAt"=NULL,"title"=p.name,"writtenBy"=$3,version=i.version+1 FROM ${pages} p WHERE p.id=i."pageId" AND i.id=$1 AND i.version=$2::int AND i."deletedAt" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${items} s WHERE s."sequenceId"=i."sequenceId" AND s.position=i.position AND s."deletedAt" IS NULL) RETURNING i.id`,
          i.id,
          String(i.version + 1),
          i.writtenBy,
        );
        ensure(changed.length === 1);
      }
    },
    async pin(pin: Pin) {
      await query(
        `INSERT INTO ${table('pins')} SELECT * FROM jsonb_populate_record(NULL::${table('pins')},$1::jsonb)`,
        JSON.stringify(pin),
      );
    },
  };
}
