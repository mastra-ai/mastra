import { KNOWLEDGE_PAGES_TABLE_NAMES, inspectKnowledgePagesSchema } from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import type { DbClient } from '../../client';
import { runKnowledgeSetup, schemaLockKey } from './setup';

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
  if (!coreFeatures.has('knowledge-page-limits')) return [];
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

type BuildMode = 'transaction' | 'concurrent';

/** Checks out its own client. Only concurrent builds require session affinity. */
export async function migrateLinkIndexes(
  db: DbClient,
  schema: string | undefined,
  activate: boolean,
  lockTimeoutMs = 5000,
  background = false,
  mode: BuildMode = 'transaction',
) {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 2_147_483_647) {
    throw new RangeError('lockTimeoutMs must be an integer between 1 and 2147483647');
  }
  const client = await db.connect();
  const table = (name: string) => qualify(schema, name);
  const concurrent = mode === 'concurrent';
  try {
    if (concurrent) return await build();
    await client.query('BEGIN');
    try {
      await build();
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    // Discard the client even on a failed rollback or an interrupted concurrent build.
    client.release(true);
  }

  async function build() {
    await client.query(`SELECT set_config('lock_timeout', $1, ${!concurrent})`, [`${lockTimeoutMs}ms`]);
    const lock = concurrent ? 'advisory_lock' : 'advisory_xact_lock';
    // Initialization on another replica must not queue behind the concurrent index builds.
    const lockKey = "hashtext('knowledge-link-upgrade'),hashtext(coalesce($1::text,current_schema()::text))";
    if (background) {
      const election = await client.query(`SELECT pg_try_${lock}(${lockKey}) AS won`, [schema ?? null]);
      if (!election.rows[0]?.won) return;
    } else {
      await client.query(`SELECT pg_${lock}(${lockKey})`, [schema ?? null]);
    }
    // Transactional builds retain table locks through activation. Serialize with schema initialization
    // before touching the state or link tables so concurrent openers cannot lock them in reverse order.
    if (!background || !concurrent) {
      for (const prefix of ['mastra-knowledge-schema', 'mastra-knowledge-sequences-schema'])
        await client.query(`SELECT pg_${lock}(${schemaLockKey})`, [prefix, schema ?? null]);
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
    // In a transaction, defer the exclusive state-table lock until the indexes are ready.
    const prepare = async () => {
      await client.query(
        `ALTER TABLE ${table(state)} ADD COLUMN IF NOT EXISTS "linkLimits" text NOT NULL DEFAULT 'legacy'`,
      );
      await mark('preparing');
    };
    if (concurrent) await prepare();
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
        await client.query(`DROP INDEX ${concurrent ? 'CONCURRENTLY ' : ''}${table(index.name)}`);
      }
      await client.query(definition(index, schema, concurrent));
    }
    const rebuilt = await verify(client, schema, 'rebuilt');
    for (const row of rebuilt) {
      if (!legacyIndex(row)) continue;
      if (row.pk) {
        await client.query(`ALTER TABLE ${table(row.source)} DROP CONSTRAINT ${quote(row.constraint_name)}`);
      } else {
        await client.query(`DROP INDEX ${concurrent ? 'CONCURRENTLY ' : ''}${table(row.name)}`);
      }
    }
    await verify(client, schema);
    if (!concurrent) await prepare();
    await mark('verified');
    if (activate) await mark('active');
  }
}

export class KnowledgeCompatibilityError extends Error {
  constructor(
    readonly code: 'KNOWLEDGE_INCOMPATIBLE' | 'KNOWLEDGE_COMPATIBILITY_UNAVAILABLE' = 'KNOWLEDGE_INCOMPATIBLE',
  ) {
    super(
      code === 'KNOWLEDGE_INCOMPATIBLE'
        ? 'Upgrade Core before using this Knowledge schema.'
        : 'Cannot verify Knowledge schema compatibility.',
    );
    this.name = 'KnowledgeCompatibilityError';
  }
}

// Old Core can return a domain without calling init or verifyKnowledgeLimits. Never
// reuse an earlier admission: a maintenance session can replace both primary keys.
export async function checkLegacyLayout(db: Queryable, schema?: string, inspectOnly = false) {
  if (coreFeatures.has('knowledge-page-limits')) return;
  try {
    const tables = await db.query(
      `SELECT n.nspname, t.relname, t.relkind, n.nspname=coalesce($1,current_schema()) AS targeted FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
      WHERE (n.nspname=coalesce($1,current_schema()) OR ($1 IS NULL AND n.nspname=ANY(current_schemas(true)))) AND starts_with(t.relname,'mastra_knowledge_') AND t.relkind IN ('r','p','v','m','f') LIMIT 128`,
      [schema ?? null],
    );
    if (!tables.rows.length) return;
    const marker = tables.rows.find(row => row.relname === state && row.relkind === 'r');
    const tableNames = tables.rows.map(row => row.relname);
    const required = [
      ...KNOWLEDGE_PAGES_TABLE_NAMES,
      page,
      item,
      'mastra_knowledge_sequences',
      'mastra_knowledge_sequence_items',
    ];
    if (
      !marker ||
      tables.rows.length === 128 ||
      tables.rows.some(row => !row.targeted || row.relkind !== 'r') ||
      !required.every(name => tableNames.includes(name))
    )
      throw new KnowledgeCompatibilityError();
    const result = await db.query(
      `SELECT "schemaVersion", to_jsonb(s)->>'linkLimits' AS phase FROM ${qualify(marker.nspname, state)} s WHERE id='knowledge' LIMIT 2`,
    );
    const row = result.rows[0];
    if (
      result.rows.length !== 1 ||
      inspectKnowledgePagesSchema({ tableNames, schemaVersion: row?.schemaVersion }).status !== 'compatible'
    )
      throw new KnowledgeCompatibilityError();
    if (inspectOnly && row.phase === 'verified') {
      await verify(db, marker.nspname);
      return;
    }
    if (row.phase !== null && row.phase !== 'legacy') throw new KnowledgeCompatibilityError();
    const keys = await catalog(db, marker.nspname);
    if (
      ![page, item].every(source =>
        keys.some(key => key.source === source && key.valid && key.pk && legacyIndex(key)),
      ) ||
      keys.some(key => indexes.some(index => index.name === key.name) || (/\bref\b/.test(key.ddl) && !legacyIndex(key)))
    )
      throw new KnowledgeCompatibilityError();
  } catch (error) {
    if (error instanceof KnowledgeCompatibilityError) throw error;
    // Setup retries lock timeouts and deadlocks; they say nothing about the layout.
    if (error && typeof error === 'object' && 'code' in error && (error.code === '55P03' || error.code === '40P01'))
      throw error;
    throw new KnowledgeCompatibilityError('KNOWLEDGE_COMPATIBILITY_UNAVAILABLE');
  }
}

/** Startup admission for older Core, bounded like setup DDL so queued DDL cannot stall opening. */
export async function admitLegacyLayout(
  db: DbClient,
  schema: string | undefined,
  timeoutMs?: number,
  inspectOnly = false,
) {
  if (coreFeatures.has('knowledge-page-limits')) return;
  await runKnowledgeSetup(db, timeoutMs, tx => checkLegacyLayout(tx, schema, inspectOnly));
}

/** Only the legacy Knowledge domain pays for catalog checks; other PG domains share the original client. */
export function knowledgeClient(client: DbClient, schema?: string): DbClient {
  if (coreFeatures.has('knowledge-page-limits')) return client;
  const check = () => checkLegacyLayout(client, schema);
  return {
    get $pool() {
      return client.$pool;
    },
    async connect() {
      await check();
      return client.connect();
    },
    async tx(fn, options) {
      await check();
      return client.tx(fn, options);
    },
    async query(sql, args) {
      await check();
      return client.query(sql, args);
    },
    async none(sql, args) {
      await check();
      return client.none(sql, args);
    },
    async one(sql, args) {
      await check();
      return client.one(sql, args);
    },
    async oneOrNone(sql, args) {
      await check();
      return client.oneOrNone(sql, args);
    },
    async many(sql, args) {
      await check();
      return client.many(sql, args);
    },
    async any(sql, args) {
      await check();
      return client.any(sql, args);
    },
    async manyOrNone(sql, args) {
      await check();
      return client.manyOrNone(sql, args);
    },
  };
}

/** Release the session before backing off. A later open resumes interrupted work. */
export function upgradeInBackground(
  db: DbClient,
  schema: string | undefined,
  mode: BuildMode | undefined,
  onFailure: () => void,
) {
  function schedule(delay: number, attempt: number) {
    setTimeout(() => {
      void migrateLinkIndexes(db, schema, true, 250, true, mode).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03' && attempt < 5) {
          schedule(500 * 2 ** attempt, attempt + 1);
        } else onFailure();
      });
    }, delay).unref?.();
  }
  schedule(0, 0);
}
