import { knowledgeSearchWords } from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import type {
  KnowledgeProvenance,
  KnowledgeReadScope,
  KnowledgeSequenceItemsPage,
  KnowledgeSequenceItemRecord,
  KnowledgeSequenceItemRemoveInput,
  KnowledgeSequenceItemRemoveResult,
  KnowledgeSequenceItemBatchResult,
  KnowledgeSequenceItemLinkSource,
  KnowledgeSequenceItemUpsertResult,
  KnowledgePageBodyLink,
  KnowledgePropertySchema,
  KnowledgeSequenceOrderBy,
  KnowledgeSequencePurgeResult,
  KnowledgeSequenceRecord,
  KnowledgeSequenceSummary,
  KnowledgeSequencesStorage,
  ListKnowledgeSequenceItemsInput,
  MarkKnowledgeSequenceInput,
  SearchKnowledgeSequenceItemsInput,
  UpsertKnowledgeSequenceItemInput,
} from '@mastra/core/storage';

import type { DbClient, TxClient } from '../../client';
import { freshLinkIndexes } from './link-indexes';
import { escapeLike, Params, PG_KNOWLEDGE_PAGES_TABLES, ReadFilter } from './pages';
import { listPgSchemaDefinitions } from './schema-definitions';
import { missingStatements, runKnowledgeSetup, schemaLockKey } from './setup';

type Queryable = Pick<TxClient, 'none' | 'one' | 'oneOrNone' | 'any' | 'query'>;

export const PG_KNOWLEDGE_SEQUENCE_TABLES = {
  sequences: 'mastra_knowledge_sequences',
  items: 'mastra_knowledge_sequence_items',
  itemLinks: 'mastra_knowledge_sequence_item_links',
  schemas: 'mastra_knowledge_sequence_schemas',
} as const;

const qualify = (schemaName: string | undefined, table: string) =>
  schemaName ? `"${schemaName}"."${table}"` : `"${table}"`;

function tables(schemaName?: string) {
  return {
    sequences: qualify(schemaName, PG_KNOWLEDGE_SEQUENCE_TABLES.sequences),
    items: qualify(schemaName, PG_KNOWLEDGE_SEQUENCE_TABLES.items),
    itemLinks: qualify(schemaName, PG_KNOWLEDGE_SEQUENCE_TABLES.itemLinks),
    schemas: qualify(schemaName, PG_KNOWLEDGE_SEQUENCE_TABLES.schemas),
    pages: qualify(schemaName, PG_KNOWLEDGE_PAGES_TABLES.pages),
    activity: qualify(schemaName, PG_KNOWLEDGE_PAGES_TABLES.activity),
  };
}

/**
 * The sequence tables in `schemaName`, next to the page tables. Items carry no scope column: a
 * read goes through the sequence page, so moving or deleting the page reaches every item without
 * rewriting one. `occurredAt` is epoch milliseconds so the `(occurredAt, id)` cursor compares
 * exactly; IDs compare byte for byte under the `C` collation, matching the cursor's order.
 * `searchText` is the lowercased text search matches (`knowledgeSequenceItemSearchText`).
 */
export function pgKnowledgeSequencesDDL(schemaName?: string, fresh = true): string[] {
  const t = tables(schemaName);
  return [
    `CREATE TABLE IF NOT EXISTS ${t.sequences} (
      "pageId" text PRIMARY KEY,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "orderBy" text NOT NULL,
      "itemSchema" text
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.items} (
      "id" text COLLATE "C" PRIMARY KEY,
      "sequenceId" text NOT NULL REFERENCES ${t.sequences} ("pageId"),
      "externalId" text COLLATE "C" NOT NULL,
      "occurredAt" bigint,
      "position" text COLLATE "C",
      "writtenAt" timestamptz NOT NULL,
      "editedAt" timestamptz,
      "deletedAt" timestamptz,
      "type" text COLLATE "C",
      "title" text,
      "body" text,
      "links" jsonb,
      "properties" jsonb,
      "searchText" text NOT NULL,
      "version" integer NOT NULL,
      "writtenBy" text NOT NULL,
      "placementIdentity" text,
      "pageId" text,
      "stampScopeIds" text[] COLLATE "C",
      "linkRevision" integer NOT NULL DEFAULT 0,
      UNIQUE ("sequenceId", "externalId")
    )`,
    // Item tables from before page items, placement identity, stamps and link revisions.
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS "placementIdentity" text`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS "pageId" text`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS "stampScopeIds" text[] COLLATE "C"`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS "linkRevision" integer NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_items_order ON ${t.items} ("sequenceId", "occurredAt", "id")`,
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_items_position ON ${t.items} ("sequenceId", "position", "id") WHERE "position" IS NOT NULL`,
    // Summaries add the stamped items a reader can see to the stored count; this keeps that read small.
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_items_stamped ON ${t.items} ("sequenceId") WHERE "stampScopeIds" IS NOT NULL AND "deletedAt" IS NULL`,
    // Summaries subtract the live unstamped items of types a reader can't see (scope `itemTypeAccess`)
    // from the stored count by type, index-only.
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_items_type ON ${t.items} ("sequenceId", "type") WHERE "deletedAt" IS NULL AND "stampScopeIds" IS NULL`,
    // Item body links: one row per (item, ref key), as page body links are per (page, ref key).
    `CREATE TABLE IF NOT EXISTS ${t.itemLinks} (
      "sequenceId" text COLLATE "C" NOT NULL,
      "itemId" text COLLATE "C" NOT NULL,
      "ref" text NOT NULL,
      "toPageId" text,
      "toItemId" text COLLATE "C",
      "count" integer NOT NULL${coreFeatures.has('knowledge-page-limits') ? '' : ', PRIMARY KEY ("sequenceId", "itemId", ref)'}
    )`,
    // Item targets arrived after item links: additive, idempotent; older rows name only their page.
    `ALTER TABLE ${t.itemLinks} ADD COLUMN IF NOT EXISTS "toItemId" text COLLATE "C"`,
    // Every row by ref, resolved or not: a page claiming a name finds the item links resolved to a namesake.
    // Byte order, so a renamed page's `<name>@<item>` refs are one index range (see listItemLinkSources).
    ...(fresh ? freshLinkIndexes('item', schemaName) : []),
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_item_links_to ON ${t.itemLinks} ("toPageId")`,
    // A link window reads one item's incoming links in linking-item order and stops at its share;
    // its outgoing ones come by the primary key.
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_item_links_to_item ON ${t.itemLinks} ("toPageId", "toItemId", "sequenceId", "itemId") WHERE "toItemId" IS NOT NULL`,
    // Page link totals walk the distinct timeline/page pairs, one index probe each, both ways.
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_item_links_from_to ON ${t.itemLinks} ("sequenceId", "toPageId")`,
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_item_links_to_from ON ${t.itemLinks} ("toPageId", "sequenceId")`,
    // The items linking one page itself, in the order a page read lists them.
    `CREATE INDEX IF NOT EXISTS mastra_knowledge_sequence_item_links_to_page ON ${t.itemLinks} ("toPageId", "sequenceId", "itemId") WHERE "toItemId" IS NULL`,
    ...itemCountDDL(t, schemaName),
    // Property schemas importers declared, by `<importer id>/<name>`.
    `CREATE TABLE IF NOT EXISTS ${t.schemas} (
      "name" text COLLATE "C" PRIMARY KEY,
      "importer" text NOT NULL,
      "schema" jsonb NOT NULL,
      "savedAt" timestamptz NOT NULL DEFAULT now()
    )`,
  ];
}

/**
 * `unstampedItemCount` on a sequence: its live items with no stamps, the part of a summary count
 * that is the same for every reader. Statement triggers keep it, so every writer, this one or an
 * older one sharing the database, moves it in the transaction that changes the items. Added after
 * the tables shipped: the first init counts existing items, with item writes locked out until the
 * triggers exist.
 */
function itemCountDDL(t: ReturnType<typeof tables>, schemaName?: string): string[] {
  const fn = schemaName
    ? `"${schemaName}".mastra_knowledge_sequence_item_count`
    : 'mastra_knowledge_sequence_item_count';
  const counted = (table: string, sign: number) =>
    `SELECT "sequenceId", ${sign} AS "n" FROM ${table} WHERE "deletedAt" IS NULL AND "stampScopeIds" IS NULL`;
  const apply = (rows: string) =>
    `UPDATE ${t.sequences} s SET "unstampedItemCount" = s."unstampedItemCount" + d."n"
      FROM (SELECT "sequenceId", SUM("n")::int AS "n" FROM (${rows}) r GROUP BY "sequenceId" HAVING SUM("n") <> 0) d
      WHERE s."pageId" = d."sequenceId";`;
  const trigger = (name: string, event: string, referencing: string) =>
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('${t.items}') AND tgname = '${name}') THEN
        CREATE TRIGGER ${name} AFTER ${event} ON ${t.items} REFERENCING ${referencing}
          FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();
      END IF;
    END $$`;
  return [
    `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        ${apply(counted('new_items', 1))}
      ELSIF TG_OP = 'DELETE' THEN
        ${apply(counted('old_items', -1))}
      ELSE
        ${apply(`${counted('new_items', 1)} UNION ALL ${counted('old_items', -1)}`)}
      END IF;
      RETURN NULL;
    END $f$`,
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${t.sequences}') AND attname = 'unstampedItemCount' AND NOT attisdropped) THEN
        LOCK TABLE ${t.items} IN SHARE ROW EXCLUSIVE MODE;
        ALTER TABLE ${t.sequences} ADD COLUMN "unstampedItemCount" integer NOT NULL DEFAULT 0;
        ${apply(counted(t.items, 1))}
      END IF;
    END $$`,
    trigger('mastra_knowledge_sequence_items_count_insert', 'INSERT', 'NEW TABLE AS new_items'),
    trigger('mastra_knowledge_sequence_items_count_update', 'UPDATE', 'OLD TABLE AS old_items NEW TABLE AS new_items'),
    trigger('mastra_knowledge_sequence_items_count_delete', 'DELETE', 'OLD TABLE AS old_items'),
  ];
}

/** Loaded when first needed, so this adapter keeps loading on cores without `knowledge-sequences`. */
let core: Promise<typeof import('@mastra/core/storage')> | undefined;
const loadCore = () => (core ??= import('@mastra/core/storage'));

type Row = Record<string, any>;
const date = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string | Date));

const toSequence = (row: Row): KnowledgeSequenceRecord => ({
  pageId: row.pageId,
  orderBy: row.orderBy,
  itemSchema: row.itemSchema ?? null,
});

const toItem = (row: Row): KnowledgeSequenceItemRecord => ({
  id: row.id,
  sequenceId: row.sequenceId,
  externalId: row.externalId,
  occurredAt: row.occurredAt === null ? null : new Date(Number(row.occurredAt)),
  position: row.position ?? null,
  writtenAt: new Date(row.writtenAt),
  editedAt: date(row.editedAt),
  deletedAt: date(row.deletedAt),
  type: row.type ?? null,
  title: row.title ?? null,
  body: row.body ?? null,
  links: row.links ?? [],
  properties: row.properties ?? null,
  version: Number(row.version),
  writtenBy: row.writtenBy,
  placementIdentity: row.placementIdentity ?? null,
  pageId: row.pageId ?? null,
  stampScopeIds: row.stampScopeIds ?? null,
});

/** Columns a light item binds per row; `pageId` is NULL for them. */
const PG_SEQUENCE_ITEM_COLUMNS = [
  'id',
  'sequenceId',
  'externalId',
  'occurredAt',
  'position',
  'writtenAt',
  'editedAt',
  'deletedAt',
  'type',
  'title',
  'body',
  'links',
  'properties',
  'searchText',
  'version',
  'writtenBy',
  'placementIdentity',
  'stampScopeIds',
] as const;

/** PostgreSQL binds up to 65,535 parameters a statement; chunks stay at 100 rows, far under it. */
export const PG_SEQUENCE_ITEM_CHUNK = Math.min(100, Math.floor(65_535 / PG_SEQUENCE_ITEM_COLUMNS.length));

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** An escape `jsonb` refuses. After an odd number of backslashes, `u0000` is ordinary text. */
const REFUSED_ESCAPE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/;

/** A NUL, or in JSON a lone surrogate: what PostgreSQL refuses to store. `JSON.stringify` escapes both. */
const UNSTORABLE = /\\u0000|\\ud[89a-f]/i;

/** Whether `value` may hold something PostgreSQL refuses; false for input too deep to serialize, which planning refuses itself. */
function mayBeUnstorable(value: unknown): boolean {
  try {
    return UNSTORABLE.test(JSON.stringify(value));
  } catch {
    return false;
  }
}

/**
 * A batch writes only each item's final row, so a mutation PostgreSQL can't store (a NUL in text
 * or JSON, a lone surrogate in JSON) could be replaced before SQL sees it. Each such mutation is
 * refused here with its field, or by a cast of its fields, and the batch rolls back.
 */
async function refuseUnstorable(tx: Queryable, results: KnowledgeSequenceItemBatchResult[]): Promise<void> {
  for (const result of results) {
    if (result.status !== 'created' && result.status !== 'updated') continue;
    const { item } = result;
    if (!mayBeUnstorable(item)) continue;
    const field = unstorableField(item);
    if (field) {
      const { KnowledgeSequenceItemInvalidError } = await loadCore();
      throw new KnowledgeSequenceItemInvalidError(field, unstorableProblem(field));
    }
    const text = [item.externalId, item.type, item.title, item.body, item.writtenBy, item.placementIdentity].join('');
    await tx.one('SELECT $1::text, $2::jsonb, $3::jsonb', [
      text,
      JSON.stringify(item.links),
      item.properties ? JSON.stringify(item.properties) : null,
    ]);
  }
}

/** PostgreSQL can't bind text holding a NUL, so no stored key holds one: reads leave such keys out. */
export const bindable = (value: string) => !value.includes('\u0000');

const unstorableProblem = (field: string) =>
  `A sequence item's ${field} contains a NUL character or a lone surrogate PostgreSQL cannot store.`;

function unstorableField(item: KnowledgeSequenceItemRecord): string | undefined {
  for (const [field, value] of Object.entries({
    externalId: item.externalId,
    type: item.type,
    title: item.title,
    body: item.body,
    writtenBy: item.writtenBy,
  }))
    if (value?.includes('\u0000')) return field;
  // PostgreSQL accepts paired UTF-16 surrogates in JSON, but not lone ones or NULs, including keys.
  const invalidJsonText = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const [field, value] of [
    ['links', item.links],
    ['properties', item.properties],
  ] as const) {
    const pending: unknown[] = [value];
    while (pending.length) {
      const value = pending.pop();
      if (typeof value === 'string' && invalidJsonText.test(value)) return field;
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          if (invalidJsonText.test(key)) return field;
          pending.push(child);
        }
      }
    }
  }
  return undefined;
}

/**
 * The results with each item's last written state replaced by its row as stored (jsonb orders
 * object keys), so a result matches what a later read returns.
 */
function storedResults<R extends { status: string; item?: KnowledgeSequenceItemRecord }>(
  results: R[],
  stored: Map<string, KnowledgeSequenceItemRecord>,
): R[] {
  const last = new Map<string, number>();
  results.forEach((result, i) => {
    if (result.item && (result.status === 'created' || result.status === 'updated' || result.status === 'removed')) {
      last.set(result.item.externalId, i);
    }
  });
  return results.map((result, i) => {
    const row = result.item && last.get(result.item.externalId) === i ? stored.get(result.item.externalId) : undefined;
    return row ? { ...result, item: row } : result;
  });
}

/** The `types`/`untyped` filter as a predicate on `type`; `arg` binds a value and returns its placeholder. */
function typeSql(alias: string, filter: { types: string[]; untyped: boolean }, arg: (value: unknown) => string) {
  const terms: string[] = [];
  if (filter.types.length > 0) terms.push(`${alias}"type" = ANY(${arg(filter.types)}::text[])`);
  if (filter.untyped) terms.push(`${alias}"type" IS NULL`);
  return `(${terms.join(' OR ')})`;
}

/**
 * Sequences on PostgreSQL, on the same client and schema as the pages: on a transaction view the
 * view's transaction (each write a savepoint in it). Writers on one sequence serialize on its
 * sequence row (`FOR UPDATE`), which also keeps a purge from racing an upsert.
 */
export class PgKnowledgeSequences implements KnowledgeSequencesStorage {
  readonly #client: DbClient;
  readonly #schemaName?: string;
  readonly #setupLockTimeoutMs?: number;
  readonly #t: ReturnType<typeof tables>;
  /**
   * Set once the item link tables are known to exist: tables are never dropped outside a reset.
   * Shared with the stores' transaction views, so a check is made once per store, not per write.
   */
  #provisioned = { itemLinks: false, sequences: false };
  #committed?: { itemLinks: boolean; sequences: boolean };

  readonly #checkedProjection: <T>(read: KnowledgeReadScope, result: Promise<T>) => Promise<T>;
  constructor(config: {
    checkedProjection: <T>(read: KnowledgeReadScope, result: Promise<T>) => Promise<T>;
    client: DbClient;
    schemaName?: string;
    setupLockTimeoutMs?: number;
  }) {
    this.#checkedProjection = config.checkedProjection;
    this.#setupLockTimeoutMs = config.setupLockTimeoutMs;
    this.#client = config.client;
    this.#schemaName = config.schemaName;
    this.#t = tables(config.schemaName);
  }

  async init(): Promise<void> {
    await runKnowledgeSetup(this.#client, this.#setupLockTimeoutMs, async (tx, ddl) => {
      await tx.query(`SELECT pg_advisory_xact_lock(${schemaLockKey})`, [
        'mastra-knowledge-sequences-schema',
        this.#schemaName ?? null,
      ]);
      const exists = await tx.query('SELECT to_regclass($1) IS NOT NULL AS present', [this.#t.itemLinks]);
      const statements = pgKnowledgeSequencesDDL(this.#schemaName, !exists.rows[0]?.present);
      for (const statement of await missingStatements(tx, this.#schemaName, statements)) await ddl(statement);
    });
    this.#provisioned.itemLinks = true;
    this.#provisioned.sequences = true;
  }

  /** Takes `store`'s knowledge of which tables exist: a transaction view of the same tables. */
  sharesTablesWith(store: PgKnowledgeSequences): this {
    // The view trusts what the store knows, but keeps what it learns itself: its transaction can
    // still roll back the tables it saw or created.
    this.#committed = store.#provisioned;
    return this;
  }

  /** For the store's reset: drop the sequence tables, if they were ever created. */
  async dropOnReset(): Promise<void> {
    this.#provisioned.itemLinks = false;
    this.#provisioned.sequences = false;
    await this.#client.query(
      `DROP TABLE IF EXISTS ${this.#t.schemas}, ${this.#t.itemLinks}, ${this.#t.items}, ${this.#t.sequences}`,
    );
  }

  /** Qualified table names a clear-all truncates together with the page tables. */
  get clearTables(): string[] {
    return [this.#t.schemas, this.#t.itemLinks, this.#t.items, this.#t.sequences];
  }

  /**
   * Replaces the body-link rows of each item in `entries`: one delete and at most one insert, and
   * bumps the link revision of each item that was stored before.
   */
  async #writeItemLinks(
    tx: Queryable,
    sequenceId: string,
    entries: Array<{ itemId: string; bodyLinks: KnowledgePageBodyLink[]; stored?: boolean }>,
  ): Promise<void> {
    // An item stored for the first time by this call has no rows to delete.
    const replaced = entries.filter(entry => entry.stored !== false).map(entry => entry.itemId);
    if (replaced.length > 0) {
      await tx.none(`DELETE FROM ${this.#t.itemLinks} WHERE "sequenceId" = $1 AND "itemId" = ANY($2::text[])`, [
        sequenceId,
        replaced,
      ]);
      await tx.none(
        `UPDATE ${this.#t.items} SET "linkRevision" = "linkRevision" + 1 WHERE "sequenceId" = $1 AND "id" = ANY($2::text[])`,
        [sequenceId, replaced],
      );
    }
    const rows = entries.flatMap(({ itemId, bodyLinks }) => bodyLinks.map(link => ({ itemId, ...link })));
    if (rows.length === 0) return;
    await tx.none(
      `INSERT INTO ${this.#t.itemLinks} ("sequenceId","itemId","ref","toPageId","toItemId","count") SELECT $1, i, r, t, ti, c FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[]) AS x(i, r, t, ti, c)`,
      [
        sequenceId,
        rows.map(row => row.itemId),
        rows.map(row => row.ref),
        rows.map(row => row.toPageId),
        rows.map(row => row.toItemId ?? null),
        rows.map(row => row.count),
      ],
    );
  }

  /** The body links of each planned write that carries them, keyed by the stored item's ID. */
  #linkEntries(
    writes: Array<{ item: KnowledgeSequenceItemRecord; bodyLinks?: KnowledgePageBodyLink[]; stored?: boolean }>,
    stored: Map<string, KnowledgeSequenceItemRecord>,
  ) {
    return writes.flatMap(({ item, bodyLinks, stored: before }) =>
      bodyLinks ? [{ itemId: stored.get(item.externalId)?.id ?? item.id, bodyLinks, stored: before }] : [],
    );
  }

  /** Locks the sequence row, refusing when it isn't a live sequence; returns what it was marked with. */
  async #lockLive(tx: Queryable, sequenceId: string): Promise<KnowledgeSequenceRecord> {
    const row = await tx.oneOrNone(
      `SELECT t.* FROM ${this.#t.sequences} t JOIN ${this.#t.pages} p ON p."id" = t."pageId" WHERE t."pageId" = $1 AND p."deletedAt" IS NULL FOR UPDATE OF t`,
      [sequenceId],
    );
    if (!row) throw new (await loadCore()).KnowledgeSequenceNotFoundError(sequenceId);
    return toSequence(row);
  }

  /** One `sequence-updated` event on the sequence page when the call changed an item and asked to be logged. */
  async #logActivity(
    tx: Queryable,
    sequenceId: string,
    activity: KnowledgeProvenance | undefined,
    results: ReadonlyArray<{ status: string }>,
  ): Promise<void> {
    const { createKnowledgeUlid, knowledgeSequenceWriteChanged } = await loadCore();
    if (!activity || !knowledgeSequenceWriteChanged(results)) return;
    await tx.query(
      `INSERT INTO ${this.#t.activity} ("id","action","scopeId","pageId","provenance","createdAt") SELECT $1, 'sequence-updated', p."scopeId", p."id", $3::jsonb, $4 FROM ${this.#t.pages} p WHERE p."id" = $2`,
      [createKnowledgeUlid(), sequenceId, JSON.stringify(activity), new Date().toISOString()],
    );
  }

  async #item(tx: Queryable, sequenceId: string, externalId: string): Promise<KnowledgeSequenceItemRecord | undefined> {
    const row = await tx.oneOrNone(`SELECT * FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "externalId" = $2`, [
      sequenceId,
      externalId,
    ]);
    return row ? toItem(row) : undefined;
  }

  /** Rows of the sequence among `externalIds`, read in chunks. */
  async #items(tx: Queryable, sequenceId: string, externalIds: string[]): Promise<KnowledgeSequenceItemRecord[]> {
    const { chunkKnowledgeSequenceValues } = await loadCore();
    const rows: KnowledgeSequenceItemRecord[] = [];
    for (const chunk of chunkKnowledgeSequenceValues([...new Set(externalIds)], PG_SEQUENCE_ITEM_CHUNK)) {
      const found = await tx.any(
        `SELECT * FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "externalId" = ANY($2::text[])`,
        [sequenceId, chunk],
      );
      rows.push(...found.map(toItem));
    }
    return rows;
  }

  /**
   * Writes the final row of each item, one multi-row insert per chunk: new items insert, stored ones
   * take the new fields and keep their id and `writtenAt`. Returns the rows as stored.
   */
  async #write(tx: Queryable, items: KnowledgeSequenceItemRecord[]): Promise<Map<string, KnowledgeSequenceItemRecord>> {
    const { chunkKnowledgeSequenceValues, knowledgeSequenceItemSearchText } = await loadCore();
    const written = new Map<string, KnowledgeSequenceItemRecord>();
    for (const chunk of chunkKnowledgeSequenceValues(items, PG_SEQUENCE_ITEM_CHUNK)) {
      const values: unknown[] = [];
      const rows = chunk.map(item => {
        const row = [
          item.id,
          item.sequenceId,
          item.externalId,
          item.occurredAt ? item.occurredAt.getTime() : null,
          item.position,
          item.writtenAt,
          item.editedAt,
          item.deletedAt,
          item.type,
          item.title,
          item.body,
          item.links.length > 0 ? JSON.stringify(item.links) : null,
          item.properties ? JSON.stringify(item.properties) : null,
          knowledgeSequenceItemSearchText(item),
          item.version,
          item.writtenBy,
          item.placementIdentity,
          item.stampScopeIds,
        ];
        const at = values.length;
        values.push(...row);
        const cast = (i: number) => (i === 11 || i === 12 ? '::jsonb' : i === 17 ? '::text[]' : '');
        return `(${row.map((_, i) => `$${at + i + 1}${cast(i)}`).join(', ')}, NULL)`;
      });
      const stored = await tx.any(
        `INSERT INTO ${this.#t.items} (${PG_SEQUENCE_ITEM_COLUMNS.map(column => `"${column}"`).join(', ')}, "pageId")
          VALUES ${rows.join(', ')}
          ON CONFLICT ("sequenceId", "externalId") DO UPDATE SET ${PG_SEQUENCE_ITEM_COLUMNS.filter(
            column => !['id', 'sequenceId', 'externalId', 'writtenAt'].includes(column),
          )
            .map(column => `"${column}" = EXCLUDED."${column}"`)
            .join(', ')}
          RETURNING *`,
        values,
      );
      for (const row of stored) written.set(row.externalId, toItem(row));
    }
    return written;
  }

  async markSequence({
    pageId,
    orderBy = 'timeline',
    ...rest
  }: MarkKnowledgeSequenceInput): Promise<{ status: 'created' | 'unchanged' | 'updated' }> {
    const {
      checkKnowledgeSequenceMark,
      KnowledgeNotFoundError,
      knowledgeSequenceMarkPositions,
      KnowledgeSequenceOrderByChangeError,
      KnowledgeSequenceTooManyChildrenError,
      MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN,
    } = await loadCore();
    const { itemSchema } = checkKnowledgeSequenceMark(rest);
    return this.#client.tx(async tx => {
      const page = await tx.oneOrNone(`SELECT "deletedAt" FROM ${this.#t.pages} WHERE "id" = $1 FOR UPDATE`, [pageId]);
      if (!page || page.deletedAt) throw new KnowledgeNotFoundError('page', pageId);
      // The page-row lock above is what makes select-then-insert safe: a second markSequence waits on it.
      const row = await tx.oneOrNone(`SELECT * FROM ${this.#t.sequences} WHERE "pageId" = $1 FOR UPDATE`, [pageId]);
      if (row) {
        const marked = toSequence(row);
        if (marked.orderBy !== orderBy) throw new KnowledgeSequenceOrderByChangeError(pageId, marked.orderBy);
        if (marked.itemSchema === itemSchema) return { status: 'unchanged' as const };
        await tx.none(`UPDATE ${this.#t.sequences} SET "itemSchema" = $2 WHERE "pageId" = $1`, [pageId, itemSchema]);
        return { status: 'updated' as const };
      }
      // Child writes lock this page (create, move in) or the child itself (move out, delete), so
      // locking the children re-reads which are still here once a writer on one commits.
      const children = (
        await tx.any(
          `SELECT "id", "position" FROM ${this.#t.pages} WHERE "parentId" = $1 AND NOT "isScope" AND "deletedAt" IS NULL ORDER BY "id" LIMIT $2 FOR UPDATE`,
          [pageId, MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN + 1],
        )
      ).map(row => ({ id: String(row.id), position: String(row.position) }));
      if (children.length > MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN) {
        const count = await tx.one(
          `SELECT COUNT(*)::int AS "n" FROM ${this.#t.pages} WHERE "parentId" = $1 AND NOT "isScope" AND "deletedAt" IS NULL`,
          [pageId],
        );
        throw new KnowledgeSequenceTooManyChildrenError(pageId, Number(count.n));
      }
      await tx.none(`INSERT INTO ${this.#t.sequences} ("pageId", "orderBy", "itemSchema") VALUES ($1, $2, $3)`, [
        pageId,
        orderBy,
        itemSchema,
      ]);
      if (orderBy === 'position') {
        for (const [id, position] of knowledgeSequenceMarkPositions(children)) {
          if (children.find(child => child.id === id)!.position === position) continue;
          await tx.none(`UPDATE ${this.#t.pages} SET "position" = $2 WHERE "id" = $1`, [id, position]);
        }
      }
      for (const child of children) await this.#writePageItem(tx, pageId, orderBy, child.id);
      return { status: 'created' as const };
    });
  }

  /**
   * Brings page items in line with page `pageId` after the page store wrote it in `tx`: created,
   * renamed, moved from `from`, merged away or deleted. Tombstones its item in a sequence it left and
   * writes (or revives) the one in the sequence it is now a live child of. On a `position` sequence
   * `reposition` (no position was asked for) appends the page after every item, writing the key to the
   * page too; otherwise its key must be one no other item holds. Throwing rolls the page write back.
   * The page store holds the page's row (and the new parent's) by now, so each sequence row is
   * locked after them, the same order `markSequence` takes.
   */
  async pagePlaced(
    tx: Queryable,
    pageId: string,
    from: string | null,
    options: { reposition?: boolean; actor?: string } = {},
  ) {
    // A database provisioned from an export older than sequences has no sequence tables. Its pages
    // hold no sequence, so ordinary page writes go on without them. Asked in the page read, so a
    // placement costs no extra statement.
    const page = await tx.oneOrNone(
      `SELECT "parentId", "isScope", "deletedAt", "updatedBy", to_regclass($2) IS NOT NULL AS "provisioned" FROM ${this.#t.pages} WHERE "id" = $1`,
      [pageId, this.#t.sequences],
    );
    if (!page?.provisioned) return;
    const { knowledgeSequencePageItemId } = await loadCore();
    const externalId = knowledgeSequencePageItemId(pageId);
    const parentId: string | null = page.parentId ?? null;
    const live = page.deletedAt === null && !page.isScope;
    // Sorted so a merge or move touching two sequences locks them in id order.
    for (const sequenceId of [...new Set([from, parentId])].sort()) {
      if (sequenceId === null) continue;
      const marked = await tx.oneOrNone(`SELECT "orderBy" FROM ${this.#t.sequences} WHERE "pageId" = $1 FOR UPDATE`, [
        sequenceId,
      ]);
      if (!marked) continue;
      if (live && sequenceId === parentId) {
        await this.#writePageItem(tx, sequenceId, marked.orderBy, pageId, options);
        continue;
      }
      await tx.none(
        `UPDATE ${this.#t.items} SET "title" = NULL, "deletedAt" = $1, "writtenBy" = $2, "version" = "version" + 1 WHERE "sequenceId" = $3 AND "externalId" = $4 AND "deletedAt" IS NULL`,
        [page.deletedAt ?? new Date(), options.actor ?? String(page.updatedBy.author), sequenceId, externalId],
      );
    }
  }

  /**
   * The sequences table a batch's pages are checked against, or null while it doesn't exist (init
   * disabled). Once there it stays, so it is looked up until first found and never after.
   */
  async sequencesTable(tx: Queryable): Promise<string | null> {
    if (!this.#provisioned.sequences && !this.#committed?.sequences) {
      const tables = await tx.one(`SELECT to_regclass($1) IS NOT NULL AS "provisioned"`, [this.#t.sequences]);
      if (!tables.provisioned) return null;
      this.#provisioned.sequences = true;
    }
    return this.#t.sequences;
  }

  async #writePageItem(
    tx: Queryable,
    sequenceId: string,
    orderBy: KnowledgeSequenceOrderBy,
    pageId: string,
    options: { reposition?: boolean; actor?: string } = {},
  ): Promise<void> {
    const {
      createKnowledgeUlid,
      knowledgePositionBetween,
      knowledgeSequenceItemSearchText,
      knowledgeSequencePageItemId,
      checkKnowledgeSequencePagePosition,
      refuseKnowledgeSequencePagePosition,
    } = await loadCore();
    const externalId = knowledgeSequencePageItemId(pageId);
    const page = (await tx.oneOrNone(
      // `*`: a pages table from before page times has no "occurredAt".
      `SELECT * FROM ${this.#t.pages} WHERE "id" = $1`,
      [pageId],
    ))!;
    let position: string | null = null;
    if (orderBy === 'position') {
      const others = `"sequenceId" = $1 AND "externalId" <> $2 AND "position" IS NOT NULL`;
      if (options.reposition) {
        const last = await tx.oneOrNone(`SELECT MAX("position") AS "position" FROM ${this.#t.items} WHERE ${others}`, [
          sequenceId,
          externalId,
        ]);
        position = knowledgePositionBetween(last?.position ?? undefined);
        await tx.none(`UPDATE ${this.#t.pages} SET "position" = $2 WHERE "id" = $1`, [pageId, position]);
      } else {
        position = String(page.position);
        checkKnowledgeSequencePagePosition(position);
        const taken = await tx.oneOrNone(`SELECT 1 FROM ${this.#t.items} WHERE ${others} AND "position" = $3 LIMIT 1`, [
          sequenceId,
          externalId,
          position,
        ]);
        if (taken) refuseKnowledgeSequencePagePosition(position);
      }
    }
    const occurredAt = orderBy === 'timeline' ? new Date(page.occurredAt ?? page.createdAt).getTime() : null;
    const title = String(page.name);
    // A page item is found by its page's name, like any item by its title.
    const searchText = knowledgeSequenceItemSearchText({ title, body: null, links: [], properties: null });
    const writtenBy = options.actor ?? String(page.updatedBy.author);
    const stored = await this.#item(tx, sequenceId, externalId);
    if (!stored) {
      await tx.none(
        `INSERT INTO ${this.#t.items} ("id", "sequenceId", "externalId", "writtenAt", "version", "occurredAt", "position", "title", "searchText", "writtenBy", "pageId")
          VALUES ($1, $2, $3, now(), 1, $4, $5, $6, $7, $8, $9)`,
        [createKnowledgeUlid(), sequenceId, externalId, occurredAt, position, title, searchText, writtenBy, pageId],
      );
      return;
    }
    if (
      !stored.deletedAt &&
      stored.title === title &&
      stored.position === position &&
      (stored.occurredAt?.getTime() ?? null) === occurredAt
    ) {
      return;
    }
    await tx.none(
      `UPDATE ${this.#t.items} SET "occurredAt" = $1, "position" = $2, "title" = $3, "searchText" = $4, "writtenBy" = $5, "deletedAt" = NULL, "version" = "version" + 1 WHERE "id" = $6`,
      [occurredAt, position, title, searchText, writtenBy, stored.id],
    );
  }

  async getSequence({ pageId }: { pageId: string }): Promise<KnowledgeSequenceRecord | null> {
    const row = await withoutSequenceTables(
      () => this.#client.oneOrNone(`SELECT * FROM ${this.#t.sequences} WHERE "pageId" = $1`, [pageId]),
      null,
    );
    return row ? toSequence(row) : null;
  }

  async lockSequence({ sequenceId }: { sequenceId: string }): Promise<KnowledgeSequenceRecord | null> {
    const row = await this.#client.oneOrNone(
      `SELECT t.* FROM ${this.#t.sequences} t JOIN ${this.#t.pages} p ON p."id" = t."pageId" WHERE t."pageId" = $1 AND p."deletedAt" IS NULL FOR UPDATE OF t`,
      [sequenceId],
    );
    return row ? toSequence(row) : null;
  }

  listSequenceSummaries(input: Parameters<KnowledgeSequencesStorage['listSequenceSummaries']>[0]) {
    return this.#checkedProjection(input.read, this.#listSequenceSummaries(input));
  }

  async #listSequenceSummaries({
    pageIds,
    read,
  }: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceSummary[]> {
    if (pageIds.length === 0) return [];
    const params = new Params();
    const ids = params.add(pageIds);
    const filter = new ReadFilter(read, params, this.#t.pages);
    const stamped = this.#stampReadable('i', filter);
    const readable = read === 'all' ? '' : this.#readableSequence('t', read, params);
    const typeHidden = filter.typeHidden('i', 's');
    // Hidden unstamped items are in the stored count; take them back out through the type index.
    const unstamped =
      read !== 'all' && read.visiblePageIds
        ? `(SELECT COUNT(*) FROM ${this.#t.items} i WHERE i."sequenceId" = t."pageId" AND i."deletedAt" IS NULL AND i."stampScopeIds" IS NULL AND ${filter.item('i')}${typeHidden ? ` AND NOT ${typeHidden}` : ''})`
        : typeHidden
          ? `t."unstampedItemCount" - (SELECT COUNT(*) FROM ${this.#t.items} i WHERE i."sequenceId" = t."pageId" AND i."deletedAt" IS NULL AND i."type" IS NOT NULL AND i."stampScopeIds" IS NULL AND ${typeHidden})`
          : `t."unstampedItemCount"`;
    const rows = await withoutSequenceTables(
      () =>
        this.#client.any(
          `SELECT t."pageId", t."orderBy",
        ${unstamped} + (SELECT COUNT(*) FROM ${this.#t.items} i WHERE i."sequenceId" = t."pageId" AND i."stampScopeIds" IS NOT NULL AND i."deletedAt" IS NULL AND ${stamped}${typeHidden ? ` AND NOT ${typeHidden}` : ''}) AS "itemCount"
      FROM ${this.#t.sequences} t ${readable} WHERE t."pageId" = ANY(${ids}::text[])`,
          params.values,
        ),
      [],
    );
    const found = new Map(rows.map(row => [String(row.pageId), row]));
    return pageIds.flatMap(pageId => {
      const row = found.get(pageId);
      return row
        ? [{ pageId, orderBy: row.orderBy as KnowledgeSequenceOrderBy, itemCount: Number(row.itemCount) }]
        : [];
    });
  }

  async upsertItem(
    input: UpsertKnowledgeSequenceItemInput & { activity?: KnowledgeProvenance },
  ): Promise<KnowledgeSequenceItemUpsertResult> {
    const { sequenceId, activity, ...item } = input;
    return (await this.upsertItems({ sequenceId, items: [item], activity }))[0]!;
  }

  upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals: 'report';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemBatchResult[]>;
  upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemUpsertResult[]>;
  async upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw' | 'report';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemBatchResult[]> {
    if (input.items.length === 0) return [];
    const { planKnowledgeSequenceItemUpserts } = await loadCore();
    const { sequenceId } = input;
    return this.#client.tx(async tx => {
      const sequence = await this.#lockLive(tx, sequenceId);
      // Replans share the locked database snapshot; only the planner's candidate rows change.
      const lookedUp = new Set<string>();
      const storedItems = new Map<string, KnowledgeSequenceItemRecord>();
      const lookedUpPositions = new Set<string>();
      const positionHolders = new Map<string, string>();
      let lastPosition: string | null | undefined;
      const neighbors = new Map<string, Array<{ position: string; externalId: string }>>();
      const reads: Parameters<typeof planKnowledgeSequenceItemUpserts>[2] = {
        items: async externalIds => {
          const ids = [...new Set(externalIds.filter(bindable))];
          const missing = ids.filter(id => !lookedUp.has(id));
          if (missing.length) {
            for (const item of await this.#items(tx, sequenceId, missing)) storedItems.set(item.externalId, item);
            for (const id of missing) lookedUp.add(id);
          }
          return ids.flatMap(id => {
            const item = storedItems.get(id);
            return item ? [item] : [];
          });
        },
        holders: async positions => {
          const keys = [...new Set(positions.filter(bindable))];
          const missing = keys.filter(key => !lookedUpPositions.has(key));
          if (missing.length) {
            for (const row of await tx.any(
              `SELECT "position", "externalId" FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "position" = ANY($2::text[])`,
              [sequenceId, missing],
            ))
              positionHolders.set(row.position, row.externalId);
            for (const key of missing) lookedUpPositions.add(key);
          }
          return keys.flatMap(position => {
            const externalId = positionHolders.get(position);
            return externalId === undefined ? [] : [{ position, externalId }];
          });
        },
        last: async () => {
          if (lastPosition === undefined) {
            lastPosition =
              (
                await tx.oneOrNone(
                  `SELECT MAX("position") AS "position" FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "position" IS NOT NULL`,
                  [sequenceId],
                )
              )?.position ?? null;
          }
          return lastPosition ?? null;
        },
        scopes: async ids =>
          (
            await tx.any(
              `SELECT "id" FROM ${this.#t.pages} WHERE "id" = ANY($1::text[]) AND "isScope" AND "deletedAt" IS NULL`,
              [ids.filter(bindable)],
            )
          ).map(row => row.id as string),
        nearest: async requests => {
          // Exclusions are part of the lookup: a replan can move different stored rows away.
          const keys = requests.map(request => JSON.stringify([request.position, request.side, request.exclude ?? []]));
          const missing = requests.filter((_, i) => !neighbors.has(keys[i]!));
          if (missing.length === 0) return keys.map(key => neighbors.get(key)!);
          const rows = await tx.any(
            `SELECT r.i, x."position", x."externalId"
               FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS r("position", side, exclude, i)
               CROSS JOIN LATERAL (
                 SELECT "position", "externalId" FROM ${this.#t.items}
                  WHERE "sequenceId" = $1
                    AND ((r.side = 'after' AND "position" > r."position") OR (r.side = 'before' AND "position" < r."position"))
                    AND NOT ("position" = ANY(ARRAY(SELECT jsonb_array_elements_text(r.exclude::jsonb))))
                  ORDER BY CASE WHEN r.side = 'after' THEN "position" END ASC,
                           CASE WHEN r.side = 'before' THEN "position" END DESC
                  LIMIT 2
               ) x
              ORDER BY r.i`,
            [
              sequenceId,
              missing.map(request => request.position),
              missing.map(request => request.side),
              missing.map(request => JSON.stringify(request.exclude ?? [])),
            ],
          );
          const nearest: Array<Array<{ position: string; externalId: string }>> = missing.map(() => []);
          for (const row of rows)
            nearest[Number(row.i) - 1]!.push({ position: row.position, externalId: row.externalId });
          // The outer ORDER BY keeps requests apart but not the rows within one: put each nearest first.
          nearest.forEach((rows, i) => {
            rows.sort((a, b) =>
              missing[i]!.side === 'after' ? cmp(a.position, b.position) : cmp(b.position, a.position),
            );
            const request = missing[i]!;
            neighbors.set(JSON.stringify([request.position, request.side, request.exclude ?? []]), rows);
          });
          return keys.map(key => neighbors.get(key)!);
        },
      };
      const plan = (items: typeof input.items, onResult?: (result: KnowledgeSequenceItemBatchResult) => void) =>
        planKnowledgeSequenceItemUpserts(sequence, items, reads, { refusals: input.refusals, onResult });
      // A refusal at its turn must not hide an earlier mutation PostgreSQL can't store: check the
      // results planned before it, in input order, from the one pass.
      const before: KnowledgeSequenceItemBatchResult[] = [];
      let planned: Awaited<ReturnType<typeof plan>>;
      try {
        planned = await plan(input.items, result => before.push(result));
      } catch (error) {
        await refuseUnstorable(tx, before);
        throw error;
      }
      if (input.refusals === 'report') {
        const { KnowledgeSequenceItemInvalidError } = await loadCore();
        const refused = new Map<number, KnowledgeSequenceItemBatchResult>();
        const accepted = input.items.map((_, index) => index);
        // Refuse a mutation before replanning: later items must not see a row that cannot be stored.
        for (;;) {
          let rejected = false;
          for (const [index, result] of planned.results.entries()) {
            if ((result.status !== 'created' && result.status !== 'updated') || !mayBeUnstorable(result.item)) continue;
            const field = unstorableField(result.item);
            if (!field) continue;
            refused.set(accepted[index]!, {
              status: 'refused',
              error: new KnowledgeSequenceItemInvalidError(field, unstorableProblem(field)),
            });
            accepted.splice(index, 1);
            rejected = true;
            break;
          }
          if (!rejected) break;
          planned = await plan(accepted.map(index => input.items[index]!));
        }
        const stored = await this.#write(
          tx,
          planned.writes.map(write => write.item),
        );
        await this.#writeItemLinks(tx, sequenceId, this.#linkEntries(planned.writes, stored));
        const results = storedResults(planned.results, stored);
        await this.#logActivity(tx, sequenceId, input.activity, results);
        let index = 0;
        return input.items.map((_, original) => refused.get(original) ?? results[index++]!);
      }
      const { results, writes } = planned;
      await refuseUnstorable(tx, results);
      const stored = await this.#write(
        tx,
        writes.map(write => write.item),
      );
      await this.#writeItemLinks(tx, sequenceId, this.#linkEntries(writes, stored));
      await this.#logActivity(tx, sequenceId, input.activity, results);
      return storedResults(results, stored);
    });
  }

  async removeItem(input: {
    sequenceId: string;
    externalId: string;
    writtenBy: string;
    deletedAt?: Date;
    expectedVersion?: number;
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemRemoveResult> {
    const { sequenceId, activity, ...item } = input;
    return (await this.removeItems({ sequenceId, items: [item], activity }))[0]!;
  }

  async removeItems(input: {
    sequenceId: string;
    items: KnowledgeSequenceItemRemoveInput[];
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemRemoveResult[]> {
    if (input.items.length === 0) return [];
    const { planKnowledgeSequenceItemRemoves, KnowledgeSequenceItemInvalidError } = await loadCore();
    const { sequenceId } = input;
    return this.#client.tx(async tx => {
      await this.#lockLive(tx, sequenceId);
      const before = await this.#items(tx, sequenceId, input.items.map(item => item.externalId).filter(bindable));
      const liveIds = new Set(before.filter(item => !item.deletedAt).map(item => item.externalId));
      for (const [index, item] of input.items.entries()) {
        const invalidId = !bindable(item.externalId);
        const removesLiveItem = liveIds.delete(item.externalId);
        if (!invalidId && (!removesLiveItem || bindable(item.writtenBy))) continue;
        // Plan only through this suspect mutation, so a later refusal cannot hide it.
        const prefix = planKnowledgeSequenceItemRemoves(
          sequenceId,
          input.items.slice(0, index + (invalidId ? 0 : 1)),
          before,
        );
        if (prefix.writes.some(row => !bindable(row.writtenBy))) {
          throw new KnowledgeSequenceItemInvalidError(
            'writtenBy',
            'A sequence item writer cannot contain a NUL character on PostgreSQL.',
          );
        }
        if (invalidId) {
          throw new KnowledgeSequenceItemInvalidError(
            'externalId',
            'A sequence item ID cannot contain a NUL character on PostgreSQL.',
          );
        }
      }
      const { results, writes } = planKnowledgeSequenceItemRemoves(sequenceId, input.items, before);
      const stored = await this.#write(tx, writes);
      await this.#logActivity(tx, sequenceId, input.activity, results);
      return storedResults(results, stored);
    });
  }

  async getItemsByExternalId(input: {
    sequenceId: string;
    externalIds: string[];
  }): Promise<Map<string, KnowledgeSequenceItemRecord>> {
    if (input.externalIds.length === 0) return new Map();
    const items = await this.#items(this.#client, input.sequenceId, input.externalIds);
    return new Map(items.map(item => [item.externalId, item]));
  }

  /** The sequence mark, only when its page is live and readable: checked in the same query as the read. */
  #readableSequence(alias: string, read: KnowledgeReadScope, params: Params): string {
    const filter = new ReadFilter(read, params, this.#t.pages);
    return `JOIN ${this.#t.pages} p ON p."id" = ${alias}."pageId" AND p."deletedAt" IS NULL JOIN ${this.#t.pages} s ON s."id" = p."scopeId" AND ${filter.page('s', 'p')}`;
  }

  /** Item `alias` passes the read's stamps and hidden types; `scope` is its sequence's home scope alias. */
  #itemReadable(alias: string, scope: string, filter: ReadFilter): string {
    const hidden = filter.typeHidden(alias, scope);
    return hidden ? `${this.#stampReadable(alias, filter)} AND NOT ${hidden}` : this.#stampReadable(alias, filter);
  }

  /**
   * Item `alias` is unstamped, or a stamp is a scope page readable under `read`, matched by the
   * same scope rules as pages.
   */
  #stampReadable(alias: string, filter: ReadFilter): string {
    const readable = filter.readable('sp');
    if (readable === 'TRUE') return 'TRUE';
    return `${filter.item(alias)} AND (${alias}."stampScopeIds" IS NULL OR EXISTS (SELECT 1 FROM unnest(${alias}."stampScopeIds") st("id") JOIN ${this.#t.pages} sp ON sp."id" = st."id" AND sp."isScope" AND sp."deletedAt" IS NULL WHERE ${readable}))`;
  }

  async lockEmbeddingItem(sequenceId: string, id: string) {
    await this.#client.query(`SELECT 1 FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "id" = $2 FOR UPDATE`, [
      sequenceId,
      id,
    ]);
  }
  getItem(input: Parameters<KnowledgeSequencesStorage['getItem']>[0]) {
    return this.#checkedProjection(input.read, this.#getItem(input));
  }

  async #getItem(input: {
    sequenceId: string;
    id: string;
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceItemRecord | null> {
    const params = new Params();
    const sequence = params.add(input.sequenceId);
    const id = params.add(input.id);
    const row = await this.#client.oneOrNone(
      `SELECT e.* FROM ${this.#t.items} e JOIN ${this.#t.sequences} t ON t."pageId" = e."sequenceId" ${this.#readableSequence('t', input.read, params)} WHERE e."sequenceId" = ${sequence} AND e."id" = ${id} AND ${this.#itemReadable('e', 's', new ReadFilter(input.read, params, this.#t.pages))}`,
      params.values,
    );
    return row ? toItem(row) : null;
  }

  listItems(input: Parameters<KnowledgeSequencesStorage['listItems']>[0]) {
    return this.#checkedProjection(input.read, this.#listItems(input));
  }

  async #listItems(input: ListKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemsPage> {
    const {
      checkKnowledgeSequenceReadLimit,
      decodeKnowledgeSequenceCursor,
      encodeKnowledgeSequenceCursor,
      knowledgeSequenceTypeFilter,
    } = await loadCore();
    checkKnowledgeSequenceReadLimit(input.limit);
    const typeFilter = knowledgeSequenceTypeFilter(input);
    const params = new Params();
    const sequence = params.add(input.sequenceId);
    const where = [`e."sequenceId" = ${sequence}`];
    const readable = this.#readableSequence('t', input.read, params);
    const marked = await this.#client.oneOrNone(
      `SELECT t."orderBy" FROM ${this.#t.sequences} t ${readable} WHERE t."pageId" = ${sequence}`,
      params.values,
    );
    // Nothing about a sequence the caller can't read is revealed, its ordering included.
    if (!marked) return { items: [], nextCursor: null };
    const orderBy: KnowledgeSequenceOrderBy = marked.orderBy;
    const after = input.cursor ? decodeKnowledgeSequenceCursor(input.cursor, orderBy) : undefined;
    const key = orderBy === 'position' ? 'e."position"' : 'e."occurredAt"';
    const desc = (input.order ?? (orderBy === 'position' ? 'asc' : 'desc')) === 'desc';
    const arg = (value: unknown) => params.add(value);
    if (!input.includeDeleted) where.push(`e."deletedAt" IS NULL`);
    where.push(this.#itemReadable('e', 's', new ReadFilter(input.read, params, this.#t.pages)));
    if (input.since) where.push(`e."occurredAt" >= ${arg(input.since.getTime())}`);
    if (input.until) where.push(`e."occurredAt" < ${arg(input.until.getTime())}`);
    if (typeFilter) where.push(typeSql('e.', typeFilter, arg));
    if (after) {
      const value = after.orderBy === 'position' ? after.position : after.occurredAt;
      where.push(`(${key}, e."id") ${desc ? '<' : '>'} (${arg(value)}, ${arg(after.id)})`);
    }
    const dir = desc ? 'DESC' : 'ASC';
    // Readability is checked again in the item query, so a page moved or deleted since returns nothing.
    const rows = await this.#client.any(
      `SELECT e.* FROM ${this.#t.items} e JOIN ${this.#t.sequences} t ON t."pageId" = e."sequenceId" ${readable} WHERE ${where.join(' AND ')} ORDER BY ${key} ${dir}, e."id" ${dir} LIMIT ${arg(input.limit + 1)}`,
      params.values,
    );
    const items = rows.slice(0, input.limit).map(toItem);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > input.limit && last ? encodeKnowledgeSequenceCursor(last) : null };
  }

  searchItems(input: Parameters<KnowledgeSequencesStorage['searchItems']>[0]) {
    return this.#checkedProjection(input.read, this.#searchItems(input));
  }

  async #searchItems(input: SearchKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemRecord[]> {
    const { checkKnowledgeSequenceReadLimit, knowledgeSequenceTypeFilter } = await loadCore();
    checkKnowledgeSequenceReadLimit(input.limit);
    if (input.properties !== undefined) (await loadCore()).checkKnowledgeSearchProperties(input.properties);
    const typeFilter = knowledgeSequenceTypeFilter(input);
    const words = knowledgeSearchWords(input.query);
    if (!words.length) return [];
    // `jsonb` can't hold such text, so no item has it.
    if (input.properties && REFUSED_ESCAPE.test(JSON.stringify(input.properties))) return [];
    const params = new Params();
    // Visibility is filtered in the query, before the limit, so unreadable hits never crowd out readable ones.
    const filter = new ReadFilter(input.read, params, this.#t.pages);
    const patterns = words.map(word => params.add(`%${escapeLike(word)}%`));
    const where = [
      `e."deletedAt" IS NULL`,
      `p."deletedAt" IS NULL`,
      filter.page('s', 'p'),
      this.#itemReadable('e', 's', filter),
      `(${patterns.map(pattern => `e."searchText" LIKE ${pattern}`).join(' OR ')})`,
    ];
    if (input.sequenceIds) where.push(`e."sequenceId" = ANY(${params.add(input.sequenceIds)}::text[])`);
    if (input.scopeIds) where.push(`p."scopeId" = ANY(${params.add(input.scopeIds)}::text[])`);
    if (input.since) where.push(`e."occurredAt" >= ${params.add(input.since.getTime())}`);
    if (input.until) where.push(`e."occurredAt" < ${params.add(input.until.getTime())}`);
    if (typeFilter) where.push(typeSql('e.', typeFilter, value => params.add(value)));
    if (input.properties) {
      // Compare each value rather than using containment, which can match array elements.
      where.push(
        `NOT EXISTS (SELECT 1 FROM jsonb_each(${params.add(JSON.stringify(input.properties))}::jsonb) f WHERE (e."properties" -> f.key) IS DISTINCT FROM f.value)`,
      );
    }
    const matched = patterns.map(pattern => `(CASE WHEN e."searchText" LIKE ${pattern} THEN 1 ELSE 0 END)`).join(' + ');
    const from = `FROM ${this.#t.items} e JOIN ${this.#t.sequences} t ON t."pageId" = e."sequenceId" JOIN ${this.#t.pages} p ON p."id" = e."sequenceId" JOIN ${this.#t.pages} s ON s."id" = p."scopeId" WHERE ${where.join(' AND ')}`;
    const order = `(${matched}) DESC, CASE WHEN t."orderBy" = 'timeline' THEN e."occurredAt" END DESC NULLS LAST, e."position" ASC NULLS LAST, e."id" ASC`;
    // Locate the anchor only among visible matches. Rank ids, not whole item bodies.
    const sql =
      input.cursor === undefined
        ? `SELECT e.* ${from} ORDER BY ${order}`
        : `WITH ranked AS (SELECT e.id, ROW_NUMBER() OVER (ORDER BY ${order}) AS n ${from})
       SELECT e.* FROM ranked r JOIN ${this.#t.items} e ON e.id = r.id
       WHERE r.n > (SELECT n FROM ranked WHERE id = ${params.add(input.cursor)}) ORDER BY r.n`;
    const rows = await this.#client.any(`${sql} LIMIT ${params.add(input.limit)}`, params.values);
    return rows.map(toItem);
  }

  async listImporterSchemas(): Promise<Record<string, unknown>> {
    const rows = await this.#client.any(`SELECT "name", "schema" FROM ${this.#t.schemas}`);
    return Object.fromEntries(rows.map(row => [String(row.name), row.schema]));
  }

  /** An advisory lock per importer holds off its other saves, including ones adding a first name. */
  async saveImporterSchemas(input: Parameters<KnowledgeSequencesStorage['saveImporterSchemas']>[0]): Promise<void> {
    await this.#client.tx(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `mastra-knowledge-importer-schemas:${this.#schemaName ?? ''}:${input.importer}`,
      ]);
      const prefix = `${input.importer}/`;
      const rows = await tx.any(`SELECT "name", "schema" FROM ${this.#t.schemas} WHERE "importer" = $1`, [
        input.importer,
      ]);
      const stored = Object.fromEntries(rows.map(row => [String(row.name).slice(prefix.length), row.schema]));
      const history = new Map<string, KnowledgePropertySchema[]>();
      for (const name of input.historyFor ?? [])
        history.set(
          name,
          (await listPgSchemaDefinitions(tx, this.#schemaName, name)).map(entry => entry.definition),
        );
      for (const [name, schema] of Object.entries(input.plan(stored, history))) {
        await tx.none(
          `INSERT INTO ${this.#t.schemas} ("name", "importer", "schema") VALUES ($1, $2, $3::jsonb) ON CONFLICT ("name") DO UPDATE SET "schema" = EXCLUDED."schema", "savedAt" = now()`,
          [`${prefix}${name}`, input.importer, JSON.stringify(schema)],
        );
      }
    });
  }

  async purgeItems(input: {
    sequenceId: string;
    deletedBefore: Date;
    limit: number;
  }): Promise<KnowledgeSequencePurgeResult> {
    const { checkKnowledgeSequencePurge, KnowledgeSequencePurgeRefusedError } = await loadCore();
    checkKnowledgeSequencePurge(input);
    return this.#client.tx(async tx => {
      const page = await tx.oneOrNone(`SELECT "deletedAt" FROM ${this.#t.pages} WHERE "id" = $1`, [input.sequenceId]);
      if (page && !(page.deletedAt && new Date(page.deletedAt).getTime() < input.deletedBefore.getTime())) {
        throw new KnowledgeSequencePurgeRefusedError(input.sequenceId);
      }
      await tx.query(`SELECT 1 FROM ${this.#t.sequences} WHERE "pageId" = $1 FOR UPDATE`, [input.sequenceId]);
      const rows = await tx.any(`SELECT "id" FROM ${this.#t.items} WHERE "sequenceId" = $1 ORDER BY "id" LIMIT $2`, [
        input.sequenceId,
        input.limit + 1,
      ]);
      const purgedIds = rows.slice(0, input.limit).map(row => String(row.id));
      if (purgedIds.length > 0) {
        await tx.none(`DELETE FROM ${this.#t.itemLinks} WHERE "sequenceId" = $1 AND "itemId" = ANY($2::text[])`, [
          input.sequenceId,
          purgedIds,
        ]);
        await tx.none(`DELETE FROM ${this.#t.items} WHERE "id" = ANY($1::text[])`, [purgedIds]);
      }
      const done = rows.length <= input.limit;
      if (done) await tx.none(`DELETE FROM ${this.#t.sequences} WHERE "pageId" = $1`, [input.sequenceId]);
      return { purgedIds, done };
    });
  }

  async replaceItemLinks(input: {
    sequenceId: string;
    itemId: string;
    expectedVersion?: number;
    expectedLinkRevision?: number;
    bodyLinks: KnowledgePageBodyLink[];
  }): Promise<boolean> {
    return this.#client.tx(async tx => {
      await tx.oneOrNone(`SELECT "pageId" FROM ${this.#t.sequences} WHERE "pageId" = $1 FOR UPDATE`, [
        input.sequenceId,
      ]);
      if (input.expectedVersion !== undefined || input.expectedLinkRevision !== undefined) {
        const item = await tx.oneOrNone(
          `SELECT "version", "linkRevision" FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "id" = $2`,
          [input.sequenceId, input.itemId],
        );
        if (!item) return false;
        if (input.expectedVersion !== undefined && Number(item.version) !== input.expectedVersion) return false;
        if (input.expectedLinkRevision !== undefined && Number(item.linkRevision) !== input.expectedLinkRevision) {
          return false;
        }
      }
      await this.#writeItemLinks(tx, input.sequenceId, [{ itemId: input.itemId, bodyLinks: input.bodyLinks }]);
      return true;
    });
  }

  async getItemLinkRevisions(input: { sequenceId: string; itemIds: string[] }): Promise<Map<string, number>> {
    if (input.itemIds.length === 0) return new Map();
    const rows = await this.#client.any(
      `SELECT "id", "linkRevision" FROM ${this.#t.items} WHERE "sequenceId" = $1 AND "id" = ANY($2::text[])`,
      [input.sequenceId, input.itemIds],
    );
    return new Map(rows.map(row => [String(row.id), Number(row.linkRevision)]));
  }

  async listItemLinkSources(input: {
    refs?: string[];
    toPageIds?: string[];
    sequenceIds?: string[];
    after?: KnowledgeSequenceItemLinkSource;
    limit?: number;
  }): Promise<KnowledgeSequenceItemLinkSource[]> {
    const refs = [...new Set(input.refs ?? [])];
    const targets = [...new Set(input.toPageIds ?? [])];
    const sequenceIds = [...new Set(input.sequenceIds ?? [])];
    if (!refs.length && !targets.length && !sequenceIds.length) return [];
    // A database provisioned before sequences has no item links. Check before querying: a missing
    // relation would abort the caller's transaction (a page write or an importer flush).
    if (!this.#provisioned.itemLinks && !this.#committed?.itemLinks) {
      const { present } = await this.#client.one(
        'SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS "present"',
        [this.#t.itemLinks, this.#t.items],
      );
      if (present !== true) return [];
      this.#provisioned.itemLinks = true;
    }
    const params: unknown[] = [refs, targets, sequenceIds];
    let after = '';
    if (input.after) {
      params.push(input.after.sequenceId, input.after.itemId);
      after = ` AND (h."sequenceId", h."itemId") > ($4, $5)`;
    }
    let limit = '';
    if (input.limit !== undefined) {
      params.push(input.limit);
      limit = ` LIMIT $${params.length}`;
    }
    // One indexed arm per way an item can match, merged by UNION: an OR across them scans the whole table.
    // A `<page>@<item>` ref starts with `<page>@`; in byte order those are exactly the refs from `<page>@` up to `<page>A`.
    // A removed item keeps its link rows but is never re-resolved, so it must not take a repair slot.
    const rows = await this.#client.any(
      `WITH r AS (SELECT unnest($1::text[]) AS v), hits AS (
        SELECT l."sequenceId", l."itemId" FROM ${this.#t.itemLinks} l JOIN r ON left(l."ref",600) COLLATE "C" = left(r.v,600) AND l."ref" COLLATE "C" = r.v
        UNION SELECT l."sequenceId", l."itemId" FROM ${this.#t.itemLinks} l
          JOIN r ON left(l."ref",600) COLLATE "C" >= left(r.v || '@',600)
          AND left(l."ref",600) COLLATE "C" <= left(r.v || 'A',600)
          AND l."ref" COLLATE "C" >= r.v || '@' AND l."ref" COLLATE "C" < r.v || 'A'
        UNION SELECT "sequenceId", "itemId" FROM ${this.#t.itemLinks} WHERE "toPageId" = ANY($2::text[])
        UNION SELECT "sequenceId", "itemId" FROM ${this.#t.itemLinks} WHERE "sequenceId" = ANY($3::text[])
      ) SELECT h."sequenceId", h."itemId" FROM hits h
        JOIN ${this.#t.items} i ON i."id" = h."itemId" AND i."sequenceId" = h."sequenceId" AND i."deletedAt" IS NULL
        WHERE TRUE${after} ORDER BY h."sequenceId", h."itemId"${limit}`,
      params,
    );
    return rows.map(row => ({ sequenceId: String(row.sequenceId), itemId: String(row.itemId) }));
  }
}

/**
 * A database provisioned from an export older than sequences, with init disabled, has no sequence tables
 * (`42P01`, undefined_table). Its pages hold no sequence, so the page, tree and graph reads that ask for
 * sequence metadata get none instead of failing. Only for reads outside a transaction: the error would abort one.
 */
async function withoutSequenceTables<T>(read: () => Promise<T>, none: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return none;
    throw error;
  }
}
