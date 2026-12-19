import type { DbClient } from '../../client';

const page = 'mastra_knowledge_page_links';
const item = 'mastra_knowledge_sequence_item_links';
const state = 'mastra_knowledge_access_state';
const indexes = [
  { table: page, name: 'mastra_knowledge_page_source_digest', keys: '"fromPageId", md5(ref)', unique: true },
  { table: page, name: 'mastra_knowledge_page_unresolved_digest', keys: 'md5(ref)', predicate: '"toPageId" IS NULL' },
  {
    table: page,
    name: 'mastra_knowledge_page_target_digest',
    keys: '"toPageId", md5(ref)',
    predicate: '"toPageId" IS NOT NULL',
  },
  { table: item, name: 'mastra_knowledge_item_source_digest', keys: '"sequenceId", "itemId", md5(ref)', unique: true },
  { table: item, name: 'mastra_knowledge_item_ref_prefix', keys: '"left"(ref, 600) COLLATE "C"' },
];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const qualify = (schema: string | undefined, name: string) =>
  schema ? `${quote(schema)}.${quote(name)}` : quote(name);

function definition(index: (typeof indexes)[number], schema?: string, concurrent = false) {
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${concurrent ? 'CONCURRENTLY ' : 'IF NOT EXISTS '}${quote(index.name)} ON ${qualify(schema, index.table)} (${index.keys})${index.predicate ? ` WHERE ${index.predicate}` : ''}`;
}
export function freshLinkIndexes(kind: 'page' | 'item', schema?: string) {
  return indexes.filter(i => i.table === (kind === 'page' ? page : item)).map(i => definition(i, schema));
}

type Queryable = Pick<DbClient, 'query'>;
async function catalog(db: Queryable, schema?: string) {
  const { rows } = await db.query(
    `SELECT t.relname AS source, c.relname AS name, i.indisvalid AS valid, i.indisprimary AS pk, i.indisunique AS uq,
 pg_get_indexdef(c.oid) AS ddl, con.conname AS constraint_name
 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
 JOIN pg_class c ON c.oid=i.indexrelid LEFT JOIN pg_constraint con ON con.conindid=c.oid AND con.contype='p'
 WHERE n.nspname=coalesce($1,current_schema()) AND t.relname IN ($2,$3)`,
    [schema ?? null, page, item],
  );
  return rows;
}
function checkIndex(row: Record<string, unknown>, index: (typeof indexes)[number]) {
  const suffix = ` USING btree (${index.keys})${index.predicate ? ` WHERE (${index.predicate})` : ''}`;
  if (row.source !== index.table || row.uq !== !!index.unique || !String(row.ddl).endsWith(suffix))
    throw new Error(`Unexpected Knowledge index definition: ${row.ddl}`);
}
function legacyIndex(row: Record<string, unknown>) {
  const ddl = String(row.ddl);
  if (row.pk)
    return ddl.endsWith(
      row.source === page ? ' USING btree ("fromPageId", ref)' : ' USING btree ("sequenceId", "itemId", ref)',
    );
  if (row.uq) return false;
  return row.source === page
    ? row.name === 'mastra_knowledge_page_links_ref_idx' &&
        ddl.endsWith(' USING btree (ref) WHERE ("toPageId" IS NULL)')
    : row.name === 'mastra_knowledge_sequence_item_links_by_ref_c' && ddl.endsWith(' USING btree (ref COLLATE "C")');
}
async function verify(db: Queryable, schema?: string, phase: 'preflight' | 'rebuilt' | 'active' = 'active') {
  const rows = await catalog(db, schema);
  for (const index of indexes) {
    const row = rows.find(r => r.name === index.name);
    if (phase !== 'preflight' && !row?.valid) throw new Error(`Missing or invalid Knowledge index ${index.name}`);
    if (row) checkIndex(row, index);
  }
  for (const row of rows) {
    if (phase !== 'active' && legacyIndex(row)) continue;
    if (row.pk || (!indexes.some(i => i.name === row.name) && /\bref\b/.test(row.ddl)))
      throw new Error(`Unexpected Knowledge ref index ${row.name}`);
  }
  const {
    rows: [check],
  } = await db.query(
    `SELECT current_setting('block_size')::int >= 8192 AND count(*)=2 AS supported FROM information_schema.columns WHERE table_schema=coalesce($1,current_schema()) AND table_name IN ($2,$3) AND column_name='ref' AND data_type='text' AND is_nullable='NO'`,
    [schema ?? null, page, item],
  );
  if (!check?.supported)
    throw new Error('Knowledge long refs require text columns and at least 8 KiB PostgreSQL blocks');
  return rows;
}
export async function verifiedLinkIndexes(db: Queryable, schema?: string) {
  // With disableInit the caller needs the domain before it can create the schema.
  const table = await db.query('SELECT to_regclass($1) AS relation', [qualify(schema, state)]);
  if (!table.rows[0]?.relation) return undefined;
  const result = await db.query(
    `SELECT to_jsonb(s)->>'linkLimits' AS phase FROM ${qualify(schema, state)} s WHERE id='knowledge'`,
  );
  if (!result.rows.length) return undefined;
  const phase = result.rows[0].phase;
  if (!phase || ['legacy', 'preparing', 'verified'].includes(phase)) return false;
  if (phase !== 'active') throw new Error('Unknown Knowledge link migration state');
  await verify(db, schema);
  return true;
}

/** Dedicated maintenance session. Never call from init or inside a transaction. */
export async function migrateLinkIndexes(
  db: DbClient,
  schema: string | undefined,
  activate: boolean,
  lockTimeoutMs = 5000,
  background = false,
) {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 2_147_483_647) {
    throw new RangeError('lockTimeoutMs must be an integer between 1 and 2147483647');
  }
  const client = await db.connect();
  const table = (name: string) => qualify(schema, name);
  try {
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [`${lockTimeoutMs}ms`]);
    // Initialization on another replica must not queue behind the concurrent index builds.
    const lockKey = "hashtext('knowledge-link-upgrade'),hashtext(coalesce($1::text,current_schema()::text))";
    if (background) {
      const election = await client.query(`SELECT pg_try_advisory_lock(${lockKey}) AS won`, [schema ?? null]);
      if (!election.rows[0]?.won) return;
    } else {
      await client.query(`SELECT pg_advisory_lock(${lockKey})`, [schema ?? null]);
      for (const prefix of ['mastra-knowledge-schema', 'mastra-knowledge-sequences-schema'])
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [`${prefix}:${schema ?? ''}`]);
    }
    if (await verifiedLinkIndexes(client, schema)) return;
    // Dropping the old primary keys must not break replication or dependent foreign keys.
    const dependencies = await client.query(
      `SELECT t.relname FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname=coalesce($1,current_schema()) AND t.relname IN ($2,$3) AND (
         EXISTS (SELECT FROM pg_constraint WHERE contype='f' AND confrelid=t.oid)
         OR t.relreplident='i' OR (t.relreplident<>'f' AND EXISTS (
           SELECT FROM pg_publication_tables WHERE schemaname=n.nspname AND tablename=t.relname)))`,
      [schema ?? null, page, item],
    );
    if (dependencies.rows.length)
      throw new Error('Check foreign keys and replica identity before migrating Knowledge links');
    const rows = await verify(client, schema, 'preflight');
    const mark = async (phase: string) => {
      const result = await client.query(`UPDATE ${table(state)} SET "linkLimits"=$1 WHERE id='knowledge'`, [phase]);
      if (result.rowCount !== 1) throw new Error('Initialize Knowledge before migrating its link indexes');
    };
    await client.query(
      `ALTER TABLE ${table(state)} ADD COLUMN IF NOT EXISTS "linkLimits" text NOT NULL DEFAULT 'legacy'`,
    );
    await mark('preparing');
    for (const source of [page, item]) {
      const keys = source === page ? '"fromPageId"' : '"sequenceId", "itemId"';
      const duplicates = await client.query(
        `SELECT 1 FROM ${table(source)} GROUP BY ${keys},md5(ref) HAVING count(*)>1 LIMIT 1`,
      );
      if (duplicates.rows.length) throw new Error(`Duplicate or colliding Knowledge link digest in ${source}`);
    }
    for (const index of indexes) {
      const row = rows.find(r => r.name === index.name);
      if (row) {
        checkIndex(row, index);
        if (row.valid) continue;
        await client.query(`DROP INDEX CONCURRENTLY ${table(index.name)}`);
      }
      await client.query(definition(index, schema, true));
    }
    const rebuilt = await verify(client, schema, 'rebuilt');
    for (const row of rebuilt) {
      if (!legacyIndex(row)) continue;
      if (row.pk) {
        await client.query(`ALTER TABLE ${table(row.source)} DROP CONSTRAINT ${quote(row.constraint_name)}`);
      } else {
        await client.query(`DROP INDEX CONCURRENTLY ${table(row.name)}`);
      }
    }
    await verify(client, schema);
    await mark('verified');
    if (activate) await mark('active');
  } finally {
    // Discard the dedicated session, releasing both advisory locks even after an interrupted build.
    client.release(true);
  }
}

/** Release the session before backing off. A later open resumes interrupted work. */
export function upgradeInBackground(db: DbClient, schema: string | undefined, onFailure: () => void) {
  function schedule(delay: number, attempt: number) {
    setTimeout(() => {
      void migrateLinkIndexes(db, schema, true, 250, true).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03' && attempt < 5) {
          schedule(500 * 2 ** attempt, attempt + 1);
        } else onFailure();
      });
    }, delay).unref?.();
  }
  schedule(0, 0);
}
