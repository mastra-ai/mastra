import { knowledgeSearchWords } from '@internal/core/knowledge-compat';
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

import type { SqliteInValue as InValue, SqliteResultSet as ResultSet } from '../../db/client';
import { escapeLike, itemReadable, KNOWLEDGE_PAGE_TABLES, pageReadable, typeHidden } from './pages';

import { LibSQLKnowledgeSchemaDefinitions } from './schema-definitions';

interface Executor {
  execute(statement: string | { sql: string; args?: InValue[] }): Promise<ResultSet>;
}

export const LIBSQL_KNOWLEDGE_SEQUENCE_TABLES = {
  sequences: 'mastra_knowledge_sequences',
  items: 'mastra_knowledge_sequence_items',
  itemLinks: 'mastra_knowledge_sequence_item_links',
  schemas: 'mastra_knowledge_sequence_schemas',
} as const;

const T = LIBSQL_KNOWLEDGE_SEQUENCE_TABLES;
const PAGES = KNOWLEDGE_PAGE_TABLES.pages;
const ACTIVITY = KNOWLEDGE_PAGE_TABLES.activity;

/**
 * Items carry no scope column: a read joins through the sequence page, so moving or deleting the
 * page reaches every item without rewriting one. Times are epoch milliseconds; `externalId`
 * compares byte for byte (BINARY). `links` and `properties` are JSON text; `searchText` is the
 * lowercased text search matches (`knowledgeSequenceItemSearchText`).
 */
export const KNOWLEDGE_SEQUENCE_DDL = [
  `CREATE TABLE IF NOT EXISTS "${T.sequences}" (
    pageId TEXT PRIMARY KEY,
    createdAt INTEGER NOT NULL,
    "orderBy" TEXT NOT NULL,
    itemSchema TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "${T.items}" (
    id TEXT PRIMARY KEY,
    sequenceId TEXT NOT NULL REFERENCES "${T.sequences}" (pageId),
    externalId TEXT NOT NULL,
    occurredAt INTEGER,
    position TEXT,
    writtenAt INTEGER NOT NULL,
    editedAt INTEGER,
    deletedAt INTEGER,
    type TEXT,
    title TEXT,
    body TEXT,
    links TEXT,
    properties TEXT,
    searchText TEXT NOT NULL,
    version INTEGER NOT NULL,
    writtenBy TEXT NOT NULL,
    placementIdentity TEXT,
    pageId TEXT,
    stampScopeIds TEXT,
    linkRevision INTEGER NOT NULL DEFAULT 0,
    UNIQUE (sequenceId, externalId)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kseq_items_order ON "${T.items}" (sequenceId, occurredAt, id)`,
  `CREATE INDEX IF NOT EXISTS idx_kseq_items_position ON "${T.items}" (sequenceId, position, id) WHERE position IS NOT NULL`,
  // Item body links: one row per (item, ref key), as page body links are per (page, ref key).
  `CREATE TABLE IF NOT EXISTS "${T.itemLinks}" (
    sequenceId TEXT NOT NULL,
    itemId TEXT NOT NULL,
    ref TEXT NOT NULL,
    toPageId TEXT,
    toItemId TEXT,
    count INTEGER NOT NULL,
    PRIMARY KEY (sequenceId, itemId, ref)
  )`,
  // Every row by ref, resolved or not: a page claiming a name finds the item links resolved to a namesake.
  // Both lookups carry (sequenceId, itemId), so a repair's cursor seeks inside them instead of after a full read.
  `CREATE INDEX IF NOT EXISTS idx_kseq_item_links_ref_item ON "${T.itemLinks}" (ref, sequenceId, itemId)`,
  `CREATE INDEX IF NOT EXISTS idx_kseq_item_links_to_item_order ON "${T.itemLinks}" (toPageId, sequenceId, itemId)`,
  // Property schemas importers declared, by `<importer id>/<name>`; `schema` is JSON text.
  `CREATE TABLE IF NOT EXISTS "${T.schemas}" (
    name TEXT PRIMARY KEY,
    importer TEXT NOT NULL,
    schema TEXT NOT NULL,
    savedAt INTEGER NOT NULL
  )`,
  // Replaced by the two above.
  `DROP INDEX IF EXISTS idx_kseq_item_links_by_ref`,
  `DROP INDEX IF EXISTS idx_kseq_item_links_to`,
];

/**
 * Adds the columns an item table from before page items, placement identity, stamps and link
 * revisions lacks.
 */
export async function upgradeKnowledgeSequenceItemColumns(tx: Executor): Promise<void> {
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.items}')`);
  const missing = (column: string) => !columns.rows.some(row => String(row.name) === column);
  for (const column of ['placementIdentity', 'pageId', 'stampScopeIds']) {
    if (missing(column)) await tx.execute(`ALTER TABLE "${T.items}" ADD COLUMN ${column} TEXT`);
  }
  if (missing('linkRevision')) {
    await tx.execute(`ALTER TABLE "${T.items}" ADD COLUMN linkRevision INTEGER NOT NULL DEFAULT 0`);
  }
}

/** An item row `row` (NEW or OLD) that the stored count includes: live and unstamped, as 1 or 0. */
const counted = (row: 'NEW' | 'OLD') => `(${row}.deletedAt IS NULL AND ${row}.stampScopeIds IS NULL)`;
const addToCount = (delta: string, row: 'NEW' | 'OLD') =>
  `UPDATE "${T.sequences}" SET unstampedItemCount = unstampedItemCount + ${delta} WHERE pageId = ${row}.sequenceId;`;

/**
 * `unstampedItemCount` on a sequence: its live items with no stamps, the part of a summary count
 * that is the same for every reader. Triggers keep it, so every writer moves it in the transaction
 * that changes the items. Added after the tables shipped: the first init counts existing items.
 * Run after {@link upgradeKnowledgeSequenceItemColumns}, in the same transaction; idempotent.
 */
export async function upgradeKnowledgeSequenceItemCount(tx: Executor): Promise<void> {
  // Summaries add the stamped items a reader can see to the stored count; this keeps that read small.
  // Built here, after the item columns upgrade, since tables from earlier builds lack stampScopeIds.
  await tx.execute(
    `CREATE INDEX IF NOT EXISTS idx_kseq_items_stamped ON "${T.items}" (sequenceId) WHERE stampScopeIds IS NOT NULL AND deletedAt IS NULL`,
  );
  // Summaries subtract the live unstamped items of types a reader can't see (scope `itemTypeAccess`)
  // from the stored count by type.
  await tx.execute(
    `CREATE INDEX IF NOT EXISTS idx_kseq_items_type ON "${T.items}" (sequenceId, type) WHERE deletedAt IS NULL AND stampScopeIds IS NULL`,
  );
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.sequences}')`);
  if (!columns.rows.some(row => String(row.name) === 'unstampedItemCount')) {
    await tx.execute(`ALTER TABLE "${T.sequences}" ADD COLUMN unstampedItemCount INTEGER NOT NULL DEFAULT 0`);
    await tx.execute(
      `UPDATE "${T.sequences}" SET unstampedItemCount = (SELECT COUNT(*) FROM "${T.items}" i WHERE i.sequenceId = "${T.sequences}".pageId AND i.deletedAt IS NULL AND i.stampScopeIds IS NULL)`,
    );
  }
  await tx.execute(
    `CREATE TRIGGER IF NOT EXISTS trg_kseq_items_count_insert AFTER INSERT ON "${T.items}" WHEN ${counted('NEW')} BEGIN ${addToCount('1', 'NEW')} END`,
  );
  await tx.execute(
    `CREATE TRIGGER IF NOT EXISTS trg_kseq_items_count_delete AFTER DELETE ON "${T.items}" WHEN ${counted('OLD')} BEGIN ${addToCount('-1', 'OLD')} END`,
  );
  await tx.execute(
    `CREATE TRIGGER IF NOT EXISTS trg_kseq_items_count_update AFTER UPDATE ON "${T.items}"
      WHEN ${counted('OLD')} <> ${counted('NEW')} OR OLD.sequenceId <> NEW.sequenceId
      BEGIN ${addToCount(`-${counted('OLD')}`, 'OLD')} ${addToCount(counted('NEW'), 'NEW')} END`,
  );
}

/** Loaded when first needed, so this adapter keeps loading on cores without `knowledge-sequences`. */
let core: Promise<typeof import('@mastra/core/storage')> | undefined;
const loadCore = () => (core ??= import('@mastra/core/storage'));

type Row = Record<string, any>;
const date = (value: unknown) => (value === null || value === undefined ? null : new Date(Number(value)));

const toItem = (row: Row): KnowledgeSequenceItemRecord => ({
  id: String(row.id),
  sequenceId: String(row.sequenceId),
  externalId: String(row.externalId),
  occurredAt: date(row.occurredAt),
  position: row.position === null ? null : String(row.position),
  writtenAt: new Date(Number(row.writtenAt)),
  editedAt: date(row.editedAt),
  deletedAt: date(row.deletedAt),
  type: row.type === null ? null : String(row.type),
  title: row.title === null ? null : String(row.title),
  body: row.body === null ? null : String(row.body),
  links: row.links === null ? [] : JSON.parse(String(row.links)),
  properties: row.properties === null ? null : JSON.parse(String(row.properties)),
  version: Number(row.version),
  writtenBy: String(row.writtenBy),
  placementIdentity:
    row.placementIdentity === null || row.placementIdentity === undefined ? null : String(row.placementIdentity),
  pageId: row.pageId === null || row.pageId === undefined ? null : String(row.pageId),
  stampScopeIds:
    row.stampScopeIds === null || row.stampScopeIds === undefined ? null : JSON.parse(String(row.stampScopeIds)),
});

const toSequence = (row: Row): KnowledgeSequenceRecord => ({
  pageId: String(row.pageId),
  orderBy: String(row.orderBy) as KnowledgeSequenceOrderBy,
  itemSchema: row.itemSchema === null || row.itemSchema === undefined ? null : String(row.itemSchema),
});

/** The `types`/`untyped` filter as a predicate on `type`. */
/** Columns a light item binds per row; `pageId` is NULL for them. */
const LIBSQL_SEQUENCE_ITEM_COLUMNS = [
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

/** Anchor lookups per grouped read: three parameters each, and well under SQLite's 500-member compound select. */
export const LIBSQL_SEQUENCE_NEAREST_CHUNK = 100;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Rows per chunk, so a chunk binds no more than SQLite's oldest 999-parameter limit. */
export const LIBSQL_SEQUENCE_ITEM_CHUNK = Math.floor(999 / LIBSQL_SEQUENCE_ITEM_COLUMNS.length);

/** The results with each item's last written state replaced by its row as stored. */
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

/** Joins `alias`'s sequence page, only when it is live and readable under `read`. */
function readableSequence(alias: string, read: KnowledgeReadScope): { sql: string; args: InValue[] } {
  const readable = pageReadable('p', read);
  return {
    sql: `JOIN "${PAGES}" p ON p.id = ${alias}.pageId AND p.deletedAt IS NULL AND ${readable.sql}`,
    args: readable.args,
  };
}

function typeSql(alias: string, filter: { types: string[]; untyped: boolean }): { sql: string; args: InValue[] } {
  const terms: string[] = [];
  const args: InValue[] = [];
  if (filter.types.length > 0) {
    terms.push(`${alias}type IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(filter.types));
  }
  if (filter.untyped) terms.push(`${alias}type IS NULL`);
  return { sql: `(${terms.join(' OR ')})`, args };
}

/**
 * Sequences on LibSQL, over the same executor as the page store: on a transaction view the view's
 * write transaction, so item writes commit with the page writes. Writes go through `transaction`
 * (a savepoint inside a view), so a refusal writes nothing.
 */
export class LibSQLKnowledgeSequences implements KnowledgeSequencesStorage {
  readonly #read: Executor;
  readonly #transaction: <R>(operation: (tx: Executor) => Promise<R>) => Promise<R>;

  /** Whether the sequence tables exist; shared by a store and its transaction views, cleared on reset. */
  readonly #provisioned: { sequences: boolean };

  readonly #checkedProjection: <T>(read: KnowledgeReadScope, result: Promise<T>) => Promise<T>;
  constructor(config: {
    checkedProjection: <T>(read: KnowledgeReadScope, result: Promise<T>) => Promise<T>;
    read: Executor;
    transaction: <R>(operation: (tx: Executor) => Promise<R>) => Promise<R>;
    provisioned?: { sequences: boolean };
  }) {
    this.#checkedProjection = config.checkedProjection;
    this.#read = config.read;
    this.#transaction = config.transaction;
    this.#provisioned = config.provisioned ?? { sequences: false };
  }

  /** Statements for the Knowledge store's reset batch: drop the sequence tables. */
  static resetStatements(): string[] {
    return [
      `DROP TABLE IF EXISTS "${T.schemas}"`,
      `DROP TABLE IF EXISTS "${T.itemLinks}"`,
      `DROP TABLE IF EXISTS "${T.items}"`,
      `DROP TABLE IF EXISTS "${T.sequences}"`,
    ];
  }

  /** Tables a clear-all empties in the same transaction as the page tables. */
  readonly clearTables: string[] = [`"${T.schemas}"`, `"${T.itemLinks}"`, `"${T.items}"`, `"${T.sequences}"`];

  /**
   * Replaces the body-link rows of each item in `entries`: at most one delete and one insert. An item
   * stored for the first time by this call (`stored: false`) has no rows to delete; each other item's
   * link revision goes up by one.
   */
  async #writeItemLinks(
    tx: Executor,
    sequenceId: string,
    entries: Array<{ itemId: string; bodyLinks: KnowledgePageBodyLink[]; stored?: boolean }>,
  ): Promise<void> {
    const replaced = entries.filter(entry => entry.stored !== false).map(entry => entry.itemId);
    if (replaced.length > 0) {
      await tx.execute({
        sql: `DELETE FROM "${T.itemLinks}" WHERE sequenceId = ? AND itemId IN (SELECT value FROM json_each(?))`,
        args: [sequenceId, JSON.stringify(replaced)],
      });
      await tx.execute({
        sql: `UPDATE "${T.items}" SET linkRevision = linkRevision + 1 WHERE sequenceId = ? AND id IN (SELECT value FROM json_each(?))`,
        args: [sequenceId, JSON.stringify(replaced)],
      });
    }
    const rows = entries.flatMap(({ itemId, bodyLinks }) =>
      bodyLinks.map(({ ref, toPageId, toItemId, count }) => [itemId, ref, toPageId, toItemId ?? null, count]),
    );
    if (rows.length === 0) return;
    await tx.execute({
      sql: `INSERT INTO "${T.itemLinks}" (sequenceId, itemId, ref, toPageId, toItemId, count) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), json_extract(value, '$[4]') FROM json_each(?)`,
      args: [sequenceId, JSON.stringify(rows)],
    });
  }

  async #page(tx: Executor, pageId: string): Promise<{ deletedAt: number | null } | undefined> {
    const row = (await tx.execute({ sql: `SELECT deletedAt FROM "${PAGES}" WHERE id = ?`, args: [pageId] })).rows[0];
    // Pages keep `deletedAt` as ISO text.
    return row ? { deletedAt: row.deletedAt ? Date.parse(String(row.deletedAt)) : null } : undefined;
  }

  async #liveSequence(tx: Executor, sequenceId: string): Promise<KnowledgeSequenceRecord> {
    const { rows } = await tx.execute({
      sql: `SELECT t.* FROM "${T.sequences}" t JOIN "${PAGES}" p ON p.id = t.pageId WHERE t.pageId = ? AND p.deletedAt IS NULL`,
      args: [sequenceId],
    });
    if (rows.length === 0) throw new (await loadCore()).KnowledgeSequenceNotFoundError(sequenceId);
    return toSequence(rows[0]!);
  }

  async #item(tx: Executor, sequenceId: string, externalId: string): Promise<KnowledgeSequenceItemRecord | undefined> {
    const row = (
      await tx.execute({
        sql: `SELECT * FROM "${T.items}" WHERE sequenceId = ? AND externalId = ?`,
        args: [sequenceId, externalId],
      })
    ).rows[0];
    return row ? toItem(row) : undefined;
  }

  /** Rows of the sequence among `externalIds`, read in chunks. */
  async #items(tx: Executor, sequenceId: string, externalIds: string[]): Promise<KnowledgeSequenceItemRecord[]> {
    const { chunkKnowledgeSequenceValues } = await loadCore();
    const items: KnowledgeSequenceItemRecord[] = [];
    for (const chunk of chunkKnowledgeSequenceValues([...new Set(externalIds)], LIBSQL_SEQUENCE_ITEM_CHUNK)) {
      const { rows } = await tx.execute({
        sql: `SELECT * FROM "${T.items}" WHERE sequenceId = ? AND externalId IN (SELECT value FROM json_each(?))`,
        args: [sequenceId, JSON.stringify(chunk)],
      });
      items.push(...rows.map(toItem));
    }
    return items;
  }

  /**
   * Writes the final row of each item, one multi-row insert per chunk: new items insert, stored ones
   * take the new fields and keep their id and `writtenAt`. Returns the rows as stored.
   */
  async #write(tx: Executor, items: KnowledgeSequenceItemRecord[]): Promise<Map<string, KnowledgeSequenceItemRecord>> {
    const { chunkKnowledgeSequenceValues, knowledgeSequenceItemSearchText, KnowledgeSequenceItemInvalidError } =
      await loadCore();
    const written = new Map<string, KnowledgeSequenceItemRecord>();
    const columns = LIBSQL_SEQUENCE_ITEM_COLUMNS;
    const row = `(${columns.map(() => '?').join(', ')}, NULL)`;
    const update = columns
      .filter(column => !['id', 'sequenceId', 'externalId', 'writtenAt'].includes(column))
      .map(column => `"${column}" = excluded."${column}"`)
      .join(', ');
    for (const chunk of chunkKnowledgeSequenceValues(items, LIBSQL_SEQUENCE_ITEM_CHUNK)) {
      const args = chunk.flatMap((item): InValue[] => [
        item.id,
        item.sequenceId,
        item.externalId,
        item.occurredAt ? item.occurredAt.getTime() : null,
        item.position,
        item.writtenAt.getTime(),
        item.editedAt ? item.editedAt.getTime() : null,
        item.deletedAt ? item.deletedAt.getTime() : null,
        item.type,
        item.title,
        item.body,
        item.links.length > 0 ? JSON.stringify(item.links) : null,
        item.properties ? JSON.stringify(item.properties) : null,
        knowledgeSequenceItemSearchText(item),
        item.version,
        item.writtenBy,
        item.placementIdentity,
        item.stampScopeIds ? JSON.stringify(item.stampScopeIds) : null,
      ]);
      for (const [index, value] of args.entries()) {
        if (typeof value === 'string' && value.includes('\u0000')) {
          throw new KnowledgeSequenceItemInvalidError(columns[index % columns.length]!, 'must not contain a NUL byte.');
        }
      }
      const { rows } = await tx.execute({
        sql: `INSERT INTO "${T.items}" (${columns.map(column => `"${column}"`).join(', ')}, pageId)
          VALUES ${chunk.map(() => row).join(', ')}
          ON CONFLICT (sequenceId, externalId) DO UPDATE SET ${update}
          RETURNING *`,
        args,
      });
      for (const stored of rows) written.set(String(stored.externalId), toItem(stored));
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
    return this.#transaction(async tx => {
      const page = await this.#page(tx, pageId);
      if (!page || page.deletedAt !== null) throw new KnowledgeNotFoundError('page', pageId);
      const row = (await tx.execute({ sql: `SELECT * FROM "${T.sequences}" WHERE pageId = ?`, args: [pageId] }))
        .rows[0];
      if (row) {
        const marked = toSequence(row);
        if (marked.orderBy !== orderBy) throw new KnowledgeSequenceOrderByChangeError(pageId, marked.orderBy);
        if (marked.itemSchema === itemSchema) return { status: 'unchanged' as const };
        await tx.execute({
          sql: `UPDATE "${T.sequences}" SET itemSchema = ? WHERE pageId = ?`,
          args: [itemSchema, pageId],
        });
        return { status: 'updated' as const };
      }
      const children = (
        await tx.execute({
          sql: `SELECT id, position FROM "${PAGES}" WHERE parentId = ? AND isScope = 0 AND deletedAt IS NULL LIMIT ?`,
          args: [pageId, MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN + 1],
        })
      ).rows.map(row => ({ id: String(row.id), position: String(row.position) }));
      if (children.length > MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN) {
        const { rows } = await tx.execute({
          sql: `SELECT COUNT(*) AS n FROM "${PAGES}" WHERE parentId = ? AND isScope = 0 AND deletedAt IS NULL`,
          args: [pageId],
        });
        throw new KnowledgeSequenceTooManyChildrenError(pageId, Number(rows[0]!.n));
      }
      await tx.execute({
        sql: `INSERT INTO "${T.sequences}" (pageId, createdAt, "orderBy", itemSchema) VALUES (?, ?, ?, ?)`,
        args: [pageId, Date.now(), orderBy, itemSchema],
      });
      if (orderBy === 'position') {
        for (const [id, position] of knowledgeSequenceMarkPositions(children)) {
          if (children.find(child => child.id === id)!.position === position) continue;
          await tx.execute({ sql: `UPDATE "${PAGES}" SET position = ? WHERE id = ?`, args: [position, id] });
        }
      }
      for (const child of children) await this.#writePageItem(tx, pageId, orderBy, child.id);
      return { status: 'created' as const };
    });
  }

  /** Whether any page a batch wrote is, or was, under a sequence page, so a sequence would place it. */
  async pagesPlaced(tx: Executor, placements: { pageId: string; from: string | null }[]): Promise<boolean> {
    if (!placements.length) return false;
    // Sequence tables, once there, stay; until then (init disabled) no page is placed.
    if (!this.#provisioned.sequences) {
      const tables = await tx.execute({
        sql: `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
        args: [T.sequences],
      });
      if (tables.rows.length === 0) return false;
      this.#provisioned.sequences = true;
    }
    const placed = await tx.execute({
      sql: `SELECT 1 FROM json_each(?) AS v JOIN "${PAGES}" p ON p.id = json_extract(v.value, '$.id')
        WHERE EXISTS (SELECT 1 FROM "${T.sequences}" s WHERE s.pageId = p.parentId OR s.pageId = json_extract(v.value, '$.from'))
        LIMIT 1`,
      args: [JSON.stringify(placements.map(each => ({ id: each.pageId, from: each.from })))],
    });
    return placed.rows.length > 0;
  }

  /**
   * Brings page items in line with page `pageId` after the page store wrote it in `tx`: created,
   * renamed, moved from `from`, merged away or deleted. Tombstones its item in a sequence it left and
   * writes (or revives) the one in the sequence it is now a live child of. On a `position` sequence
   * `reposition` (no position was asked for) appends the page after every item, writing the key to the
   * page too; otherwise its key must be one no other item holds. Throwing rolls the page write back.
   */
  async pagePlaced(
    tx: Executor,
    pageId: string,
    from: string | null,
    options: { reposition?: boolean; actor?: string } = {},
  ) {
    const page = (
      await tx.execute({
        sql: `SELECT parentId, isScope, deletedAt, updatedBy FROM "${PAGES}" WHERE id = ?`,
        args: [pageId],
      })
    ).rows[0];
    if (!page) return;
    // A database provisioned before sequences (init disabled) has no sequence to place the page in.
    const provisioned = await tx.execute({
      sql: `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
      args: [T.sequences],
    });
    if (provisioned.rows.length === 0) return;
    const { knowledgeSequencePageItemId } = await loadCore();
    const externalId = knowledgeSequencePageItemId(pageId);
    const parentId = page.parentId === null ? null : String(page.parentId);
    const live = page.deletedAt === null && Number(page.isScope) === 0;
    for (const sequenceId of new Set([from, parentId])) {
      if (sequenceId === null) continue;
      const marked = (
        await tx.execute({ sql: `SELECT "orderBy" FROM "${T.sequences}" WHERE pageId = ?`, args: [sequenceId] })
      ).rows[0];
      if (!marked) continue;
      if (live && sequenceId === parentId) {
        await this.#writePageItem(tx, sequenceId, String(marked.orderBy) as KnowledgeSequenceOrderBy, pageId, options);
        continue;
      }
      const deletedAt = page.deletedAt === null ? Date.now() : Date.parse(String(page.deletedAt));
      await tx.execute({
        sql: `UPDATE "${T.items}" SET title = NULL, deletedAt = ?, writtenBy = ?, version = version + 1 WHERE sequenceId = ? AND externalId = ? AND deletedAt IS NULL`,
        args: [deletedAt, options.actor ?? String(JSON.parse(String(page.updatedBy)).author), sequenceId, externalId],
      });
    }
  }

  async #writePageItem(
    tx: Executor,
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
    const page = (
      await tx.execute({
        // `*`: a pages table from before page times has no `occurredAt`.
        sql: `SELECT * FROM "${PAGES}" WHERE id = ?`,
        args: [pageId],
      })
    ).rows[0]!;
    let position: string | null = null;
    if (orderBy === 'position') {
      const others = `sequenceId = ? AND externalId != ? AND position IS NOT NULL`;
      if (options.reposition) {
        const last = (
          await tx.execute({
            sql: `SELECT MAX(position) AS position FROM "${T.items}" WHERE ${others}`,
            args: [sequenceId, externalId],
          })
        ).rows[0];
        position = knowledgePositionBetween(last?.position == null ? undefined : String(last.position));
        await tx.execute({ sql: `UPDATE "${PAGES}" SET position = ? WHERE id = ?`, args: [position, pageId] });
      } else {
        position = String(page.position);
        checkKnowledgeSequencePagePosition(position);
        const taken = await tx.execute({
          sql: `SELECT 1 FROM "${T.items}" WHERE ${others} AND position = ? LIMIT 1`,
          args: [sequenceId, externalId, position],
        });
        if (taken.rows.length > 0) refuseKnowledgeSequencePagePosition(position);
      }
    }
    const occurredAt = orderBy === 'timeline' ? Date.parse(String(page.occurredAt ?? page.createdAt)) : null;
    const title = String(page.name);
    // A page item is found by its page's name, like any item by its title.
    const searchText = knowledgeSequenceItemSearchText({ title, body: null, links: [], properties: null });
    const writtenBy = options.actor ?? String(JSON.parse(String(page.updatedBy)).author);
    const stored = await this.#item(tx, sequenceId, externalId);
    if (!stored) {
      await tx.execute({
        sql: `INSERT INTO "${T.items}" (id, sequenceId, externalId, writtenAt, version, occurredAt, position, title, searchText, writtenBy, pageId)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        args: [
          createKnowledgeUlid(),
          sequenceId,
          externalId,
          Date.now(),
          occurredAt,
          position,
          title,
          searchText,
          writtenBy,
          pageId,
        ],
      });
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
    await tx.execute({
      sql: `UPDATE "${T.items}" SET occurredAt = ?, position = ?, title = ?, searchText = ?, writtenBy = ?, deletedAt = NULL, version = version + 1 WHERE id = ?`,
      args: [occurredAt, position, title, searchText, writtenBy, stored.id],
    });
  }

  async getSequence({ pageId }: { pageId: string }): Promise<KnowledgeSequenceRecord | null> {
    const row = await withoutSequenceTables(
      async () =>
        (await this.#read.execute({ sql: `SELECT * FROM "${T.sequences}" WHERE pageId = ?`, args: [pageId] })).rows[0],
      undefined,
    );
    return row ? toSequence(row) : null;
  }

  /** A LibSQL write transaction holds the database's one write lock, so it already holds off the others. */
  async lockSequence({ sequenceId }: { sequenceId: string }): Promise<KnowledgeSequenceRecord | null> {
    const { rows } = await this.#read.execute({
      sql: `SELECT t.* FROM "${T.sequences}" t JOIN "${PAGES}" p ON p.id = t.pageId WHERE t.pageId = ? AND p.deletedAt IS NULL`,
      args: [sequenceId],
    });
    return rows[0] ? toSequence(rows[0]) : null;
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
    const stamped = itemReadable('i', read);
    const readable = read === 'all' ? { sql: '', args: [] } : readableSequence('s', read);
    // Hidden unstamped items are in the stored count; take them back out through the type index.
    const hidden = typeHidden('u', read, 's.pageId');
    const visible = read !== 'all' && read.visiblePageIds;
    const unstamped = visible
      ? `(SELECT COUNT(*) FROM "${T.items}" u WHERE u.sequenceId = s.pageId AND u.deletedAt IS NULL AND u.stampScopeIds IS NULL AND (u.pageId IS NULL OR u.pageId IN (SELECT value FROM json_each(?)))${hidden ? ` AND NOT ${hidden.sql}` : ''})`
      : hidden
        ? `s.unstampedItemCount - (SELECT COUNT(*) FROM "${T.items}" u WHERE u.sequenceId = s.pageId AND u.deletedAt IS NULL AND u.type IS NOT NULL AND u.stampScopeIds IS NULL AND ${hidden.sql})`
        : 's.unstampedItemCount';
    const rows = await withoutSequenceTables(
      async () =>
        (
          await this.#read.execute({
            sql: `SELECT s.pageId, s.orderBy,
        ${unstamped} + (SELECT COUNT(*) FROM "${T.items}" i WHERE i.sequenceId = s.pageId AND i.stampScopeIds IS NOT NULL AND i.deletedAt IS NULL AND ${stamped.sql}) AS itemCount
      FROM "${T.sequences}" s ${readable.sql} WHERE s.pageId IN (SELECT value FROM json_each(?))`,
            args: [
              ...(visible ? [JSON.stringify(visible)] : []),
              ...(hidden?.args ?? []),
              ...stamped.args,
              ...readable.args,
              JSON.stringify(pageIds),
            ],
          })
        ).rows,
      [],
    );
    const found = new Map(rows.map(row => [String(row.pageId), row]));
    return pageIds.flatMap(pageId => {
      const row = found.get(pageId);
      return row
        ? [{ pageId, orderBy: String(row.orderBy) as KnowledgeSequenceOrderBy, itemCount: Number(row.itemCount) }]
        : [];
    });
  }

  /** One `sequence-updated` event on the sequence page when the call changed an item and asked to be logged. */
  async #logActivity(
    tx: Executor,
    sequenceId: string,
    activity: KnowledgeProvenance | undefined,
    results: ReadonlyArray<{ status: string }>,
  ): Promise<void> {
    const { createKnowledgeUlid, knowledgeSequenceWriteChanged } = await loadCore();
    if (!activity || !knowledgeSequenceWriteChanged(results)) return;
    // seq numbered inside the write transaction, as the page store numbers it.
    await tx.execute({
      sql: `INSERT INTO "${ACTIVITY}" (id, action, scopeId, pageId, noteId, provenance, createdAt, seq) SELECT ?, 'sequence-updated', scopeId, id, NULL, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM "${ACTIVITY}") FROM "${PAGES}" WHERE id = ?`,
      args: [createKnowledgeUlid(), JSON.stringify(activity), new Date().toISOString(), sequenceId],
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
    const {
      planKnowledgeSequenceItemUpserts,
      KnowledgeSequenceItemInvalidError,
      checkKnowledgeSequenceItemInput,
      knowledgeSequenceItemContent,
      knowledgeSequenceItemSearchText,
    } = await loadCore();
    const { sequenceId } = input;
    return this.#transaction(async tx => {
      const sequence = await this.#liveSequence(tx, sequenceId);
      // libSQL truncates bound TEXT at NUL, including derived search text.
      const refused = new Map<number, KnowledgeSequenceItemBatchResult>();
      const accepted: typeof input.items = [];
      let firstError: Error | undefined;
      for (const [index, item] of input.items.entries()) {
        const full = { sequenceId, ...item };
        try {
          checkKnowledgeSequenceItemInput(full, sequence);
        } catch {
          // Let the planner report invalid input at its own turn before deriving text from it.
          accepted.push(item);
          continue;
        }
        const field = Object.entries({
          ...item,
          searchText: knowledgeSequenceItemSearchText(knowledgeSequenceItemContent(full)),
        }).find(([, value]) => typeof value === 'string' && value.includes('\u0000'))?.[0];
        if (field) {
          const error = new KnowledgeSequenceItemInvalidError(field, 'must not contain a NUL byte.');
          if (input.refusals !== 'report') {
            firstError = error;
            break;
          }
          refused.set(index, { status: 'refused', error });
        } else {
          accepted.push(item);
        }
      }
      const { results, writes } = await planKnowledgeSequenceItemUpserts(
        sequence,
        accepted,
        {
          items: externalIds => this.#items(tx, sequenceId, externalIds),
          holders: async positions =>
            (
              await tx.execute({
                sql: `SELECT position, externalId FROM "${T.items}" WHERE sequenceId = ? AND position IN (SELECT value FROM json_each(?))`,
                args: [sequenceId, JSON.stringify(positions)],
              })
            ).rows.map(row => ({ position: String(row.position), externalId: String(row.externalId) })),
          last: async () => {
            const row = (
              await tx.execute({
                sql: `SELECT MAX(position) AS position FROM "${T.items}" WHERE sequenceId = ? AND position IS NOT NULL`,
                args: [sequenceId],
              })
            ).rows[0];
            return row?.position == null ? null : String(row.position);
          },
          scopes: async ids =>
            (
              await tx.execute({
                sql: `SELECT id FROM "${PAGES}" WHERE id IN (SELECT value FROM json_each(?)) AND isScope = 1 AND deletedAt IS NULL`,
                args: [JSON.stringify(ids)],
              })
            ).rows.map(row => String(row.id)),
          nearest: async requests => {
            const nearest: Array<Array<{ position: string; externalId: string }>> = requests.map(() => []);
            for (let start = 0; start < requests.length; start += LIBSQL_SEQUENCE_NEAREST_CHUNK) {
              const chunk = requests.slice(start, start + LIBSQL_SEQUENCE_NEAREST_CHUNK);
              const sql = chunk
                .map(({ side }) => {
                  const [op, order] = side === 'after' ? ['>', 'ASC'] : ['<', 'DESC'];
                  return `SELECT * FROM (SELECT ? AS i, position, externalId FROM "${T.items}" WHERE sequenceId = ? AND position ${op} ? AND position NOT IN (SELECT value FROM json_each(?)) ORDER BY position ${order} LIMIT 2)`;
                })
                .join(' UNION ALL ');
              // Exclusions travel as one JSON argument per request, so the argument count stays fixed.
              const args = chunk.flatMap(({ position, exclude = [] }, i) => [
                start + i,
                sequenceId,
                position,
                JSON.stringify(exclude),
              ]);
              const rows = (await tx.execute({ sql, args })).rows;
              // UNION ALL keeps no order across members; re-sort each request's rows nearest first.
              for (const row of rows) {
                nearest[Number(row.i)]!.push({ position: String(row.position), externalId: String(row.externalId) });
              }
              for (let i = start; i < start + chunk.length; i++) {
                const side = requests[i]!.side;
                nearest[i]!.sort((a, b) =>
                  side === 'after' ? cmp(a.position, b.position) : cmp(b.position, a.position),
                );
              }
            }
            return nearest;
          },
        },
        { refusals: input.refusals },
      );
      if (firstError) throw firstError;
      const written = await this.#write(
        tx,
        writes.map(write => write.item),
      );
      await this.#writeItemLinks(
        tx,
        sequenceId,
        writes.flatMap(({ item, bodyLinks, stored }) =>
          bodyLinks ? [{ itemId: written.get(item.externalId)?.id ?? item.id, bodyLinks, stored }] : [],
        ),
      );
      const stored = storedResults(results, written);
      await this.#logActivity(tx, sequenceId, input.activity, stored);
      let next = 0;
      return input.items.map((_, index) => refused.get(index) ?? stored[next++]!);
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
    const { planKnowledgeSequenceItemRemoves } = await loadCore();
    const { sequenceId } = input;
    return this.#transaction(async tx => {
      await this.#liveSequence(tx, sequenceId);
      const before = await this.#items(
        tx,
        sequenceId,
        input.items.map(item => item.externalId),
      );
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
    const items = await this.#items(this.#read, input.sequenceId, input.externalIds);
    return new Map(items.map(item => [item.externalId, item]));
  }

  getItem(input: Parameters<KnowledgeSequencesStorage['getItem']>[0]) {
    return this.#checkedProjection(input.read, this.#getItem(input));
  }

  async #getItem(input: {
    sequenceId: string;
    id: string;
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceItemRecord | null> {
    const readable = readableSequence('t', input.read);
    const stamped = itemReadable('e', input.read);
    const { rows } = await this.#read.execute({
      sql: `SELECT e.* FROM "${T.items}" e JOIN "${T.sequences}" t ON t.pageId = e.sequenceId ${readable.sql} WHERE e.sequenceId = ? AND e.id = ? AND ${stamped.sql}`,
      args: [...readable.args, input.sequenceId, input.id, ...stamped.args],
    });
    return rows[0] ? toItem(rows[0]) : null;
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
    const readable = readableSequence('t', input.read);
    const marked = (
      await this.#read.execute({
        sql: `SELECT t."orderBy" FROM "${T.sequences}" t ${readable.sql} WHERE t.pageId = ?`,
        args: [...readable.args, input.sequenceId],
      })
    ).rows[0];
    // Nothing about a sequence the caller can't read is revealed, its ordering included.
    if (!marked) return { items: [], nextCursor: null };
    const orderBy = String(marked.orderBy) as KnowledgeSequenceOrderBy;
    const after = input.cursor ? decodeKnowledgeSequenceCursor(input.cursor, orderBy) : undefined;
    const key = orderBy === 'position' ? 'e.position' : 'e.occurredAt';
    const desc = (input.order ?? (orderBy === 'position' ? 'asc' : 'desc')) === 'desc';
    const where = ['e.sequenceId = ?'];
    const args: InValue[] = [...readable.args, input.sequenceId];
    if (!input.includeDeleted) where.push('e.deletedAt IS NULL');
    const stamped = itemReadable('e', input.read);
    where.push(stamped.sql);
    args.push(...stamped.args);
    if (input.since) {
      where.push('e.occurredAt >= ?');
      args.push(input.since.getTime());
    }
    if (input.until) {
      where.push('e.occurredAt < ?');
      args.push(input.until.getTime());
    }
    if (typeFilter) {
      const filter = typeSql('e.', typeFilter);
      where.push(filter.sql);
      args.push(...filter.args);
    }
    if (after) {
      const op = desc ? '<' : '>';
      const value = after.orderBy === 'position' ? after.position : after.occurredAt;
      where.push(`(${key} ${op} ? OR (${key} = ? AND e.id ${op} ?))`);
      args.push(value, value, after.id);
    }
    const dir = desc ? 'DESC' : 'ASC';
    // Readability is checked again in the item query, so a page moved or deleted since returns nothing.
    const { rows } = await this.#read.execute({
      sql: `SELECT e.* FROM "${T.items}" e JOIN "${T.sequences}" t ON t.pageId = e.sequenceId ${readable.sql} WHERE ${where.join(' AND ')} ORDER BY ${key} ${dir}, e.id ${dir} LIMIT ?`,
      args: [...args, input.limit + 1],
    });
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
    const likes = words.map(word => `%${escapeLike(word)}%`);
    const has = `e.searchText LIKE ? ESCAPE '='`;
    // Visibility is filtered in the query, before the limit, so unreadable hits never crowd out readable ones.
    const readable = pageReadable('p', input.read);
    const where = [
      'e.deletedAt IS NULL',
      'p.deletedAt IS NULL',
      readable.sql,
      `(${words.map(() => has).join(' OR ')})`,
    ];
    const args: InValue[] = [...readable.args, ...likes];
    const stamped = itemReadable('e', input.read);
    where.push(stamped.sql);
    args.push(...stamped.args);
    if (input.sequenceIds) {
      where.push('e.sequenceId IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify(input.sequenceIds));
    }
    if (input.scopeIds) {
      where.push('p.scopeId IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify(input.scopeIds));
    }
    if (input.since) {
      where.push('e.occurredAt >= ?');
      args.push(input.since.getTime());
    }
    if (input.until) {
      where.push('e.occurredAt < ?');
      args.push(input.until.getTime());
    }
    if (typeFilter) {
      const filter = typeSql('e.', typeFilter);
      where.push(filter.sql);
      args.push(...filter.args);
    }
    if (input.properties) {
      // json_each keeps literal keys and distinguishes missing, JSON null, false and zero.
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) f WHERE NOT EXISTS (
        SELECT 1 FROM json_each(e.properties) v WHERE v.key = f.key AND v.atom IS f.atom
        AND (v.type = f.type OR (v.type IN ('integer','real') AND f.type IN ('integer','real')))
      ))`);
      args.push(JSON.stringify(input.properties));
    }
    const matched = words.map(() => `(CASE WHEN ${has} THEN 1 ELSE 0 END)`).join(' + ');
    const from = `FROM "${T.items}" e JOIN "${T.sequences}" t ON t.pageId = e.sequenceId JOIN "${PAGES}" p ON p.id = e.sequenceId WHERE ${where.join(' AND ')}`;
    const order = `(${matched}) DESC, CASE WHEN t."orderBy" = 'timeline' THEN e.occurredAt END DESC, e.position IS NULL, e.position ASC, e.id ASC`;
    // Locate the anchor only among visible matches. Rank ids, not whole item bodies.
    const sql =
      input.cursor === undefined
        ? `SELECT e.* ${from} ORDER BY ${order}`
        : `WITH ranked AS (SELECT e.id, ROW_NUMBER() OVER (ORDER BY ${order}) AS n ${from})
       SELECT e.* FROM ranked r JOIN "${T.items}" e ON e.id = r.id
       WHERE r.n > (SELECT n FROM ranked WHERE id = ?) ORDER BY r.n`;
    const { rows } = await this.#read.execute({
      sql: `${sql} LIMIT ?`,
      args:
        input.cursor === undefined ? [...args, ...likes, input.limit] : [...likes, ...args, input.cursor, input.limit],
    });
    return rows.map(toItem);
  }

  async listImporterSchemas(): Promise<Record<string, unknown>> {
    const rows = await withoutSequenceTables(
      async () => (await this.#read.execute(`SELECT name, schema FROM "${T.schemas}"`)).rows,
      [],
    );
    return Object.fromEntries(rows.map(row => [String(row.name), JSON.parse(String(row.schema))]));
  }

  /** A LibSQL write transaction holds the database's one write lock, so saves already serialize. */
  async saveImporterSchemas(input: Parameters<KnowledgeSequencesStorage['saveImporterSchemas']>[0]): Promise<void> {
    await this.#transaction(async tx => {
      const { rows } = await tx.execute({
        sql: `SELECT name, schema FROM "${T.schemas}" WHERE importer = ?`,
        args: [input.importer],
      });
      const prefix = `${input.importer}/`;
      const stored = Object.fromEntries(
        rows.map(row => [String(row.name).slice(prefix.length), JSON.parse(String(row.schema))]),
      );
      const savedAt = Date.now();
      const history = new Map<string, KnowledgePropertySchema[]>();
      for (const name of input.historyFor ?? [])
        history.set(
          name,
          (await new LibSQLKnowledgeSchemaDefinitions(tx).list({ name })).map(entry => entry.definition),
        );
      for (const [name, schema] of Object.entries(input.plan(stored, history))) {
        await tx.execute({
          sql: `INSERT INTO "${T.schemas}" (name, importer, schema, savedAt) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET schema = excluded.schema, savedAt = excluded.savedAt`,
          args: [`${prefix}${name}`, input.importer, JSON.stringify(schema), savedAt],
        });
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
    return this.#transaction(async tx => {
      const page = await this.#page(tx, input.sequenceId);
      if (page && !(page.deletedAt !== null && page.deletedAt < input.deletedBefore.getTime())) {
        throw new KnowledgeSequencePurgeRefusedError(input.sequenceId);
      }
      const { rows } = await tx.execute({
        sql: `SELECT id FROM "${T.items}" WHERE sequenceId = ? ORDER BY id LIMIT ?`,
        args: [input.sequenceId, input.limit + 1],
      });
      const purgedIds = rows.slice(0, input.limit).map(row => String(row.id));
      if (purgedIds.length > 0) {
        await tx.execute({
          sql: `DELETE FROM "${T.itemLinks}" WHERE sequenceId = ? AND itemId IN (SELECT value FROM json_each(?))`,
          args: [input.sequenceId, JSON.stringify(purgedIds)],
        });
        await tx.execute({
          sql: `DELETE FROM "${T.items}" WHERE id IN (SELECT value FROM json_each(?))`,
          args: [JSON.stringify(purgedIds)],
        });
      }
      const done = rows.length <= input.limit;
      if (done) await tx.execute({ sql: `DELETE FROM "${T.sequences}" WHERE pageId = ?`, args: [input.sequenceId] });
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
    return this.#transaction(async tx => {
      if (input.expectedVersion !== undefined || input.expectedLinkRevision !== undefined) {
        const [item] = (
          await tx.execute({
            sql: `SELECT version, linkRevision FROM "${T.items}" WHERE sequenceId = ? AND id = ?`,
            args: [input.sequenceId, input.itemId],
          })
        ).rows;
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
    const { rows } = await this.#read.execute({
      sql: `SELECT id, linkRevision FROM "${T.items}" WHERE sequenceId = ? AND id IN (SELECT value FROM json_each(?))`,
      args: [input.sequenceId, JSON.stringify(input.itemIds)],
    });
    return new Map(rows.map(row => [String(row.id), Number(row.linkRevision)]));
  }

  async listItemLinkSources(input: {
    refs?: string[];
    toPageIds?: string[];
    sequenceIds?: string[];
    after?: KnowledgeSequenceItemLinkSource;
    limit?: number;
  }): Promise<KnowledgeSequenceItemLinkSource[]> {
    const refs = input.refs ?? [];
    const targets = input.toPageIds ?? [];
    const sequenceIds = input.sequenceIds ?? [];
    if (refs.length === 0 && targets.length === 0 && sequenceIds.length === 0) return [];
    // Each arm applies the cursor and the limit itself, live items only, so a repair paging through many
    // matches reads about one page per arm instead of every match after the cursor. An item can match
    // through several link rows, so each arm limits distinct items, not rows.
    const cursor = input.after ? ' AND (l.sequenceId, l.itemId) > (?, ?)' : '';
    const at = input.after ? [input.after.sequenceId, input.after.itemId] : [];
    const bound = input.limit !== undefined ? ' LIMIT ?' : '';
    const cap = input.limit !== undefined ? [input.limit] : [];
    const arm = (from: string, where: string) =>
      `SELECT * FROM (SELECT DISTINCT l.sequenceId, l.itemId FROM ${from}
          JOIN "${T.items}" i ON i.id = l.itemId AND i.sequenceId = l.sequenceId AND i.deletedAt IS NULL
          WHERE ${where}${cursor} ORDER BY l.sequenceId, l.itemId${bound})`;
    const args: Array<string | number> = [
      JSON.stringify(refs),
      ...at,
      ...cap,
      JSON.stringify(refs),
      ...at,
      ...cap,
      JSON.stringify(targets),
      ...at,
      ...cap,
      JSON.stringify(sequenceIds),
      ...at,
      ...cap,
      ...cap,
    ];
    return withoutSequenceTables(async () => {
      const { rows } = await this.#read.execute({
        sql: `${arm(`json_each(?) r CROSS JOIN "${T.itemLinks}" l`, 'l.ref = r.value')}
        UNION ${arm(`json_each(?) r CROSS JOIN "${T.itemLinks}" l`, "l.ref >= r.value || '@' AND l.ref < r.value || 'A'")}
        UNION ${arm(`"${T.itemLinks}" l`, 'l.toPageId IN (SELECT value FROM json_each(?))')}
        UNION ${arm(`"${T.itemLinks}" l`, 'l.sequenceId IN (SELECT value FROM json_each(?))')}
        ORDER BY 1, 2${bound}`,
        args,
      });
      return rows.map(row => ({ sequenceId: String(row.sequenceId), itemId: String(row.itemId) }));
    }, []);
  }
}

/**
 * A database provisioned before sequences, with init disabled, has no sequence tables. Its pages hold
 * no sequence, so the page, tree and graph reads that ask for sequence metadata get none instead of failing.
 */
async function withoutSequenceTables<T>(read: () => Promise<T>, none: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (/no such table: mastra_knowledge_sequence/.test(String((error as Error)?.message))) return none;
    throw error;
  }
}
