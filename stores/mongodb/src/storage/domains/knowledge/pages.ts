import {
  INDEX_MANIFEST,
  createKnowledgePagesCoreLoader,
  inspectKnowledgePagesSchema,
  compareKnowledgeSearchHits,
  KNOWLEDGE_SEARCH_WEIGHTS,
  knowledgeSearchTermWeights,
  knowledgeSearchWords,
  matchesKnowledgeProperties,
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  KNOWLEDGE_RESETTABLE_TABLE_NAMES,
  createKnowledgeInputErrorClass,
  knowledgePageKeyProblem,
  knowledgePagesResetMessage,
  legacyKnowledgeTablesToDrop,
  TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
  KnowledgeInvalidCursorError,
  knowledgeItemLinkLimit,
  checkPageRecordPlacement,
  checkPageRecordMerge,
} from '@internal/core/knowledge-compat';
import type { KnowledgePagesSchemaInspection, KnowledgeSearchRank } from '@internal/core/knowledge-compat';
import { MastraError } from '@mastra/core/error';
import { coreFeatures } from '@mastra/core/features';
import {
  createKnowledgeUlid,
  KnowledgeConflictError,
  KnowledgeNotFoundError,
  KnowledgeUnsupportedCapabilityError,
} from '@mastra/core/storage';
import type {
  AddKnowledgeNoteInput,
  CreateKnowledgePageInput,
  KnowledgeListedPin,
  KnowledgeNote,
  KnowledgeNoteListOutput,
  KnowledgePage,
  KnowledgePageActivityAction,
  KnowledgePageActivityEvent,
  KnowledgePageActivityInput,
  KnowledgePageBodyLink,
  KnowledgePageLinkCounts,
  KnowledgePageLinkEdge,
  KnowledgePageLinkKind,
  KnowledgePageListOutput,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgePageTemplateInput,
  KnowledgePin,
  KnowledgePinKind,
  KnowledgeProvenance,
  KnowledgeReadScope,
  KnowledgeScopeDeclarationCount,
  KnowledgeScopeDeclarationRename,
  MaterializeKnowledgeScopeInput,
  MaterializeKnowledgeScopeResult,
  MergeKnowledgePagesInput,
  MoveKnowledgePageInput,
  SearchKnowledgePagesInput,
  UpdateKnowledgePageInput,
} from '@mastra/core/storage';
import type { ClientSession, Collection, Document, Filter } from 'mongodb';

import type { MongoDBConnector } from '../../connectors/MongoDBConnector';

const KnowledgeToolInputError = createKnowledgeInputErrorClass(MastraError);
const loadPagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));

const DEFAULT_LIST_LIMIT = 50;
const MONGO_DUPLICATE_KEY = 11000;
const DEFAULT_LINK_LIMIT = 1_000;

export const pageRecordProbe = { pageRecord: { $exists: true } };

export const MONGO_KNOWLEDGE_PAGES_COLLECTIONS = {
  pages: 'mastra_knowledge_pages',
  notes: 'mastra_knowledge_notes',
  pins: 'mastra_knowledge_pins',
  activity: 'mastra_knowledge_activity',
  routes: 'mastra_knowledge_page_routes',
  links: 'mastra_knowledge_page_links',
  state: 'mastra_knowledge_access_state',
} as const;

export interface MongoKnowledgePagesBounds {
  assertKnowledgePageDescriptionWithinBound(description: string | undefined): void;
  assertKnowledgeNoteTextWithinBound(text: string): void;
}

/** Thrown when existing Knowledge collections can't be used as schema 4 without a reset. */
export class MongoKnowledgeResetRequiredError extends Error {
  readonly inspection: Extract<KnowledgePagesSchemaInspection, { status: 'incompatible-reset-required' }>;

  constructor(inspection: Extract<KnowledgePagesSchemaInspection, { status: 'incompatible-reset-required' }>) {
    super(knowledgePagesResetMessage(inspection.reason));
    this.name = 'KnowledgeSchemaResetRequiredError';
    this.inspection = inspection;
  }
}

type Session = ClientSession | undefined;
type Row = Document;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === MONGO_DUPLICATE_KEY;
}

function encodeCursor(parts: string[]): string {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const parts: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(parts) && parts.length === 2 && parts.every(part => typeof part === 'string')) {
      return parts as [string, string];
    }
  } catch {
    // fall through
  }
  throw new KnowledgeInvalidCursorError(cursor);
}

function clampLimit(limit: number | undefined, max: number): number {
  const value = limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(value) || value < 1) throw new Error('Knowledge list limit must be a positive integer');
  return Math.min(value, max);
}

const live = { deletedAt: { $exists: false } } as const;
const notScope = { isScope: { $ne: true } } as const;

/** Unique-while-live page key per parent; unset on delete so the key can be reused. */
function activeKeyOf(parentId: string, key: string): string {
  return `${parentId}\u0000${key}`;
}

/** Pipeline stage recomputing `activeKey` for pages that have a live key after their parent changed. */
function recomputeActiveKey(parentId: string): Document {
  return {
    $set: {
      activeKey: {
        $cond: [
          { $and: [{ $eq: [{ $type: '$key' }, 'string'] }, { $eq: [{ $type: '$deletedAt' }, 'missing'] }] },
          { $concat: [parentId, '\u0000', '$key'] },
          '$$REMOVE',
        ],
      },
    },
  };
}

function matchesPageRecord(row: Row, properties: NonNullable<SearchKnowledgePagesInput['properties']>) {
  return matchesKnowledgeProperties(
    row.pageRecord == null ? undefined : JSON.parse(String(row.pageRecord)).properties,
    properties,
  );
}

// pageRecord is serialized JSON, not a BSON document. Stream visible rows until the filtered limit.
async function matchingRows(
  rows: AsyncIterable<Row> & { toArray(): Promise<Row[]> },
  properties: SearchKnowledgePagesInput['properties'],
  limit: number,
) {
  if (properties === undefined) return rows.toArray();
  const found: Row[] = [];
  for await (const row of rows) {
    if (!matchesPageRecord(row, properties)) continue;
    found.push(row);
    if (found.length === limit) break;
  }
  return found;
}

function toPage(row: Row): KnowledgePage {
  return {
    ...(row.pageRecord == null ? {} : JSON.parse(String(row.pageRecord))),
    id: String(row.id),
    scopeId: String(row.scopeId),
    parentId: row.parentId == null ? null : String(row.parentId),
    isScope: row.isScope === true,
    ...(row.address == null ? {} : { address: String(row.address) }),
    ...(row.declaration == null ? {} : { declaration: String(row.declaration) }),
    ...(row.key == null ? {} : { key: String(row.key) }),
    position: String(row.position),
    name: String(row.name),
    ...(row.description == null ? {} : { description: String(row.description) }),
    ...(row.body == null ? {} : { body: String(row.body) }),
    version: Number(row.version),
    ...(row.mergedInto == null ? {} : { mergedInto: String(row.mergedInto) }),
    createdBy: row.createdBy as KnowledgeProvenance,
    updatedBy: row.updatedBy as KnowledgeProvenance,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    ...(row.deletedAt == null ? {} : { deletedAt: new Date(row.deletedAt) }),
    ...(row.deletedBy == null ? {} : { deletedBy: String(row.deletedBy) }),
    ...(row.occurredAt == null ? {} : { occurredAt: new Date(row.occurredAt) }),
  };
}

function toNote(row: Row): KnowledgeNote {
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    text: String(row.text),
    ...(row.when == null ? {} : { when: new Date(row.when) }),
    stampScopeIds: [...((row.stampScopeIds as string[] | undefined) ?? [])].sort(),
    mentions: [...((row.mentions as string[] | undefined) ?? [])].sort(),
    provenance: row.provenance as KnowledgeProvenance,
    version: Number(row.version),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    ...(row.deletedAt == null ? {} : { deletedAt: new Date(row.deletedAt) }),
    ...(row.deletedBy == null ? {} : { deletedBy: String(row.deletedBy) }),
  };
}

function toListedPin(row: Row): KnowledgeListedPin {
  return { ...toPin(row), pageName: String(row.pageName) };
}

/** IndexNotFound, or NamespaceNotFound when the collection doesn't exist yet. */
function isMissingIndex(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 27 || code === 26;
}

function toPin(row: Row): KnowledgePin {
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    kind: (row.kind ?? 'page') as KnowledgePinKind,
    ...(row.depth == null ? {} : { depth: Number(row.depth) }),
    audience: [...((row.audience as string[] | undefined) ?? [])],
    createdBy: String(row.createdBy),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

const noProjection = { projection: { _id: 0 } } as const;

/**
 * MongoDB implementation of the schema-4 {@link KnowledgePageStore}.
 *
 * Notes embed their stamps and mentions and carry two denormalized copies of page scope
 * (`pageScopeId`, `mentionScopeIds`); activity events carry `pageScopeId`. Moves and merges rewrite
 * those copies in the same transaction as the page rows, so a read is one indexed filter against the
 * set of readable scope ids resolved from the read scope (never a per-address query).
 */
export class MongoKnowledgePages implements KnowledgePageStore {
  readonly #connector: MongoDBConnector;
  readonly #bounds: () => Promise<MongoKnowledgePagesBounds>;

  constructor(options: { connector: MongoDBConnector; bounds: () => Promise<MongoKnowledgePagesBounds> }) {
    this.#connector = options.connector;
    this.#bounds = options.bounds;
  }

  #c(name: keyof typeof MONGO_KNOWLEDGE_PAGES_COLLECTIONS): Promise<Collection<Document>> {
    return this.#connector.getCollection(MONGO_KNOWLEDGE_PAGES_COLLECTIONS[name]) as Promise<Collection<Document>>;
  }

  #tx<T>(operation: (session: Session) => Promise<T>): Promise<T> {
    return this.#connector.withTransaction(operation);
  }

  // Schema ---------------------------------------------------------------------------------------

  async inspectSchema(): Promise<KnowledgePagesSchemaInspection> {
    return inspectKnowledgePagesSchema(await this.#snapshot());
  }

  async #snapshot(): Promise<{ tableNames: string[]; schemaVersion?: number }> {
    const tableNames: string[] = [];
    for (const name of KNOWLEDGE_RESETTABLE_TABLE_NAMES) {
      if (await this.#connector.collectionExists(name)) tableNames.push(name);
    }
    let schemaVersion: number | undefined;
    if (tableNames.includes(MONGO_KNOWLEDGE_PAGES_COLLECTIONS.state)) {
      const state = await (await this.#c('state')).findOne({ id: 'knowledge' });
      schemaVersion = typeof state?.schemaVersion === 'number' ? state.schemaVersion : undefined;
    }
    return { tableNames, schemaVersion };
  }

  async #drop(name: string): Promise<void> {
    const collection = (await this.#connector.getCollection(name)) as Collection<Document>;
    try {
      await collection.drop();
    } catch (error) {
      if ((error as { codeName?: string }).codeName !== 'NamespaceNotFound') throw error;
    }
  }

  async #definitions(): Promise<Collection<Document>> {
    return (await this.#connector.getCollection(TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS)) as Collection<Document>;
  }

  /** Definitions are only added, never changed. */
  async saveSchemaDefinition(input: { name: string; fingerprint: string; definition: object }): Promise<void> {
    const { name, fingerprint } = input;
    try {
      await (
        await this.#definitions()
      ).updateOne(
        { name, fingerprint },
        // As JSON: MongoDB gives property names with "." or "$" a meaning of their own.
        { $setOnInsert: { name, fingerprint, definition: JSON.stringify(input.definition), savedAt: new Date() } },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }

  async getSchemaDefinition(input: { name: string; fingerprint: string }) {
    const { name, fingerprint } = input;
    const row = await (await this.#definitions()).findOne({ name, fingerprint });
    return row ? JSON.parse(String(row.definition)) : null;
  }

  async listSchemaDefinitions(input: { name: string }) {
    const rows = await (await this.#definitions()).find({ name: input.name }).toArray();
    return rows.map(row => ({ fingerprint: String(row.fingerprint), definition: JSON.parse(String(row.definition)) }));
  }

  async init(): Promise<void> {
    // Knowledge before schema 4 was experimental and is not migrated: drop its collections, documents
    // included. Mongo has no DDL lock, so processes starting together may act on each other's
    // snapshots: the reused state collection is emptied of non-schema-4 rows rather than dropped, and
    // the state row is claimed before any schema-4 collection exists, so no process ever sees pages
    // without a version. A stale drop of the reused activity collection only loses activity written in
    // that window. Pages, notes and pins are never dropped.
    const stateName = MONGO_KNOWLEDGE_PAGES_COLLECTIONS.state;
    const before = await this.#snapshot();
    for (const name of legacyKnowledgeTablesToDrop(before)) {
      if (name === stateName) {
        await (await this.#c('state')).deleteMany({ schemaVersion: { $ne: KNOWLEDGE_PAGES_SCHEMA_VERSION } });
      } else {
        await this.#drop(name);
      }
    }
    await (
      await this.#c('state')
    ).updateOne(
      { id: 'knowledge' },
      { $setOnInsert: { id: 'knowledge', schemaVersion: KNOWLEDGE_PAGES_SCHEMA_VERSION } },
      { upsert: true },
    );
    const inspection = await this.inspectSchema();
    if (inspection.status === 'incompatible-reset-required') throw new MongoKnowledgeResetRequiredError(inspection);
    await (await this.#definitions()).createIndex({ name: 1, fingerprint: 1 }, { unique: true });
    const [pages, notes, pins, activity, links, routes] = await Promise.all([
      this.#c('pages'),
      this.#c('notes'),
      this.#c('pins'),
      this.#c('activity'),
      this.#c('links'),
      this.#c('routes'),
    ]);
    // Pin kinds arrived after schema 4 shipped: pins from before stay page pins, and a page now holds
    // one pin per kind, so the one-pin-per-page index goes.
    await pins.updateMany({ kind: { $exists: false } }, { $set: { kind: 'page' } });
    await pins.dropIndex('pageId_1').catch((error: unknown) => {
      if (!isMissingIndex(error)) throw error;
    });
    await Promise.all([
      routes.createIndex({ id: 1 }, { unique: true }),
      pages.createIndex({ id: 1 }, { unique: true }),
      pages.createIndex({ isScope: 1 }, { name: 'idx_kpages_record', partialFilterExpression: pageRecordProbe }),
      pages.createIndex({ address: 1 }, { unique: true, partialFilterExpression: { isScope: true } }),
      pages.createIndex(
        { activeKey: 1 },
        { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } },
      ),
      pages.createIndex({ parentId: 1, position: 1, id: 1 }),
      pages.createIndex({ scopeId: 1, name: 1, id: 1 }),
      pages.createIndex({ canonicalName: 1, scopeId: 1 }),
      pages.createIndex({ isScope: 1, declaration: 1, parentId: 1 }),
      notes.createIndex({ id: 1 }, { unique: true }),
      notes.createIndex({ pageId: 1, createdAt: 1, id: 1 }),
      notes.createIndex({ mentions: 1 }),
      notes.createIndex({ pageScopeId: 1 }),
      notes.createIndex({ stampScopeIds: 1 }),
      pins.createIndex({ id: 1 }, { unique: true }),
      pins.createIndex({ pageId: 1, kind: 1 }, { unique: true }),
      pins.createIndex({ audience: 1 }),
      activity.createIndex({ id: 1 }, { unique: true }),
      activity.createIndex({ pageScopeId: 1, createdAt: -1, id: -1 }),
      activity.createIndex({ pageId: 1, createdAt: -1, id: -1 }),
      links.createIndex({ fromPageId: 1, ref: 1 }, { unique: true }),
      links.createIndex({ toPageId: 1 }),
      links.createIndex({ ref: 1 }),
    ]);
  }

  /** Drops exactly the Knowledge collections (never Memory's) and recreates schema 4. */
  async reset(): Promise<void> {
    for (const name of KNOWLEDGE_RESETTABLE_TABLE_NAMES) await this.#drop(name);
    await this.#drop(MONGO_KNOWLEDGE_PAGES_COLLECTIONS.routes);
    await this.#drop(MONGO_KNOWLEDGE_PAGES_COLLECTIONS.links);
    await this.init();
  }

  // Read scope -------------------------------------------------------------------------------------

  /** The ids of every scope page the read scope can see; `null` means everything. */
  async #readable(read: KnowledgeReadScope, session?: Session): Promise<string[] | null> {
    if (read === 'all') return null;
    const any = this.#readableClauses(read);
    if (!any.length) return [];
    const pages = await this.#c('pages');
    const rows = await pages.find({ isScope: true, $or: any }, { projection: { _id: 0, id: 1 }, session }).toArray();
    return rows.map(row => String(row.id));
  }

  #readableClauses(read: Exclude<KnowledgeReadScope, 'all'>): Filter<Document>[] {
    const any: Filter<Document>[] = [];
    if (read.addresses.length) any.push({ address: { $in: read.addresses } });
    // Anchored, case-sensitive and escaped: a binary prefix match, never a case-folded one.
    for (const entry of read.prefixes) {
      any.push({ declaration: entry.declaration, address: { $regex: `^${escapeRegex(entry.prefix)}` } });
    }
    for (const entry of read.children) any.push({ declaration: entry.declaration, parentId: entry.parentId });
    return any;
  }

  /**
   * Whether one scope page is readable, answered by a single indexed lookup instead of resolving the
   * whole frontier. Use it when a call targets one scope; the frontier can be thousands of scopes.
   */
  async #scopeReadable(read: KnowledgeReadScope, scopeId: string): Promise<boolean> {
    if (read === 'all') return true;
    const any = this.#readableClauses(read);
    if (!any.length) return false;
    const pages = await this.#c('pages');
    return (await pages.countDocuments({ id: scopeId, isScope: true, $or: any }, { limit: 1 })) > 0;
  }

  #inScopes(field: string, ids: string[] | null): Filter<Document> {
    return ids === null ? {} : { [field]: { $in: ids } };
  }

  #pageCeiling(read: KnowledgeReadScope): Filter<Document> {
    return read !== 'all' && read.visiblePageIds
      ? { $and: [{ $or: [{ isScope: true }, { id: { $in: read.visiblePageIds } }] }] }
      : {};
  }

  #visibleNotes(ids: string[] | null, read: KnowledgeReadScope): Filter<Document> {
    if (ids === null) return {};
    return {
      ...(read !== 'all' && read.visiblePageIds
        ? {
            $and: [
              { pageId: { $in: [...ids, ...read.visiblePageIds] } },
              { mentions: { $not: { $elemMatch: { $nin: [...ids, ...read.visiblePageIds] } } } },
            ],
          }
        : {}),
      pageScopeId: { $in: ids },
      stampScopeIds: { $in: ids },
      mentionScopeIds: { $not: { $elemMatch: { $nin: ids } } },
    };
  }

  // Helpers --------------------------------------------------------------------------------------

  async #page(id: string, session?: Session): Promise<KnowledgePage | null> {
    const row = await (await this.#c('pages')).findOne({ id }, { ...noProjection, session });
    return row ? toPage(row) : null;
  }

  async #requireLivePage(id: string, session?: Session): Promise<KnowledgePage> {
    const page = await this.#page(id, session);
    if (!page || page.deletedAt) throw new KnowledgeNotFoundError('page', id);
    return page;
  }

  async #log(
    session: Session,
    event: {
      action: KnowledgePageActivityAction;
      scopeId: string;
      pageScopeId?: string;
      pageId: string;
      noteId?: string;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<void> {
    await (
      await this.#c('activity')
    ).insertOne(
      {
        id: createKnowledgeUlid(),
        action: event.action,
        scopeId: event.scopeId,
        pageScopeId: event.pageScopeId ?? event.scopeId,
        pageId: event.pageId,
        ...(event.noteId ? { noteId: event.noteId } : {}),
        provenance: event.provenance,
        createdAt: event.at,
      },
      { session },
    );
  }

  async #lastPosition(parentId: string | null, session?: Session): Promise<string | undefined> {
    const row = await (
      await this.#c('pages')
    )
      .find({ parentId, ...live }, { projection: { _id: 0, position: 1 }, session })
      .sort({ position: -1 })
      .limit(1)
      .next();
    return row ? String(row.position) : undefined;
  }

  /**
   * Ordinary descendants of `rootId`, level by level. Stops counting once the live total passes the
   * move cap, so an oversize subtree is reported without being walked to the end.
   */
  async #subtree(
    rootId: string,
    session?: Session,
    find?: string,
  ): Promise<{
    ids: string[];
    live: number;
    maxDepth: number;
    found: boolean;
    truncated: boolean;
  }> {
    const core = await loadPagesCore();
    const pages = await this.#c('pages');
    const ids: string[] = [];
    let liveCount = 0;
    let maxDepth = 0;
    let frontier = [rootId];
    while (frontier.length) {
      const rows = await pages
        .find(
          { parentId: { $in: frontier }, ...notScope },
          { projection: { _id: 0, id: 1, depth: 1, deletedAt: 1 }, session },
        )
        .toArray();
      frontier = [];
      for (const row of rows) {
        const id = String(row.id);
        if (find !== undefined && id === find) return { ids, live: liveCount, maxDepth, found: true, truncated: false };
        ids.push(id);
        frontier.push(id);
        if (row.deletedAt == null) {
          liveCount++;
          maxDepth = Math.max(maxDepth, Number(row.depth));
        }
      }
      if (liveCount > core.MAX_KNOWLEDGE_MOVE_PAGES)
        return { ids, live: liveCount, maxDepth, found: false, truncated: true };
    }
    return { ids, live: liveCount, maxDepth, found: false, truncated: false };
  }

  /** Refuses before any write when a live arriving page's key is already live under `parentId`. */
  async #assertNoKeyConflicts(keys: string[], parentId: string, session?: Session, exceptId?: string): Promise<void> {
    const core = await loadPagesCore();
    if (!keys.length) return;
    const clash = await (
      await this.#c('pages')
    ).findOne(
      { ...live, parentId, key: { $in: keys }, ...(exceptId ? { id: { $ne: exceptId } } : {}) },
      { projection: { _id: 0, key: 1 }, session },
    );
    if (clash) throw new core.KnowledgePageKeyConflictError(String(clash.key), parentId);
  }

  /** Recomputes the denormalized scope of every page a note mentions, for notes touching `pageIds`. */
  async #refreshMentionScopes(pageIds: string[], session?: Session): Promise<void> {
    if (!pageIds.length) return;
    const notes = await this.#c('notes');
    const pages = await this.#c('pages');
    const affected = await notes
      .find({ mentions: { $in: pageIds } }, { projection: { _id: 0, id: 1, mentions: 1 }, session })
      .toArray();
    for (const note of affected) {
      const mentioned = await pages
        .find({ id: { $in: note.mentions as string[] } }, { projection: { _id: 0, scopeId: 1 }, session })
        .toArray();
      await notes.updateOne(
        { id: note.id },
        { $set: { mentionScopeIds: [...new Set(mentioned.map(page => String(page.scopeId)))] } },
        { session },
      );
    }
  }

  // Scopes ---------------------------------------------------------------------------------------

  async materializeScope(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
    // A racing materialization can lose a unique-index or write-conflict race; the retry re-reads
    // what the winner created and only adds what is still missing.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#materializeScopeOnce(input);
      } catch (error) {
        const core = await loadPagesCore();
        const raced =
          error instanceof core.KnowledgePageKeyConflictError ||
          error instanceof KnowledgeConflictError ||
          isDuplicateKey(error) ||
          (error as { hasErrorLabel?: (label: string) => boolean })?.hasErrorLabel?.('TransientTransactionError');
        if (!raced || attempt >= 4) throw error;
      }
    }
  }

  async #materializeScopeOnce(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    for (const child of input.children ?? []) bounds.assertKnowledgePageDescriptionWithinBound(child.description);
    const checkTemplates = (templates: KnowledgePageTemplateInput[]) => {
      for (const template of templates) {
        bounds.assertKnowledgePageDescriptionWithinBound(template.description);
        checkTemplates(template.pages ?? []);
      }
    };
    checkTemplates(input.pages ?? []);

    return this.#tx(async session => {
      if (input.expectedParentId !== undefined && !session) {
        throw new KnowledgeUnsupportedCapabilityError(
          'atomic scope placement',
          `Placing scope "${input.address}" needs a transaction because its parent must be checked. ` +
            'Run MongoDB as a replica set or another transaction-capable deployment.',
        );
      }
      // Every transactional placement of this address takes one lock record. A checked placement and
      // a plain late link to the same scope must not interleave: a null-parent check could pass
      // while a link commits, and the checked placement's templates would land under the old parent.
      // A second transaction writing the record conflicts and retries.
      const lockId = `scope-lock:${input.address}`;
      let locks: Collection<{ _id: string; n: number }> | null = null;
      if (session) {
        const state = await this.#c('state');
        locks = state.db.collection<{ _id: string; n: number }>(state.collectionName);
        await locks.updateOne({ _id: lockId }, { $inc: { n: 1 } }, { upsert: true, session });
      }
      // The lock document is deleted inside the same transaction, so it serializes this placement
      // without leaving a record behind; a rolled-back transaction rolls back the record too.
      const release = async (result: MaterializeKnowledgeScopeResult) => {
        if (locks) await locks.deleteOne({ _id: lockId }, { session });
        return result;
      };
      const now = new Date();
      let scope = await this.#scopeByAddress(input.address, session);
      let created = false;
      let parentConflict: MaterializeKnowledgeScopeResult['parentConflict'];

      if (!scope) {
        if (input.parentId) await this.#requireLivePage(input.parentId, session);
        scope = await this.#insertScope(session, {
          address: input.address,
          declaration: input.declaration,
          name: input.name,
          description: input.description,
          parentId: input.parentId ?? null,
          provenance: input.provenance,
          at: now,
        });
        created = true;
      } else if (input.parentId && scope.parentId === null) {
        // Late link: the first non-null parent wins; the conditional update makes it atomic.
        await this.#requireLivePage(input.parentId, session);
        const linked = await (
          await this.#c('pages')
        ).findOneAndUpdate(
          { id: scope.id, parentId: null },
          { $set: { parentId: input.parentId } },
          { returnDocument: 'after', projection: { _id: 0 }, session },
        );
        const current = linked ?? (await this.#scopeByAddress(input.address, session))!;
        scope = toPage(current);
        if (!linked && input.parentId !== scope.parentId) {
          parentConflict = { existingParentId: scope.parentId, requestedParentId: input.parentId };
        }
      } else if (input.parentId !== undefined && (input.parentId ?? null) !== scope.parentId) {
        parentConflict = { existingParentId: scope.parentId, requestedParentId: input.parentId ?? null };
      }

      if (input.expectedParentId !== undefined && input.expectedParentId !== scope.parentId) {
        return release({
          scope,
          created,
          parentConflict: { existingParentId: scope.parentId, requestedParentId: input.expectedParentId },
        });
      }

      for (const child of input.children ?? []) {
        if (await this.#scopeByAddress(child.address, session)) continue;
        await this.#insertScope(session, {
          address: child.address,
          declaration: child.declaration,
          name: child.name,
          description: child.description,
          parentId: scope.id,
          provenance: input.provenance,
          at: now,
        });
      }

      await this.#materializeTemplates(session, scope, input.pages ?? [], input.provenance, now);

      return release({ scope, created, ...(parentConflict ? { parentConflict } : {}) });
    });
  }

  async #materializeTemplates(
    session: Session,
    parent: KnowledgePage,
    templates: KnowledgePageTemplateInput[],
    provenance: KnowledgeProvenance,
    at: Date,
  ): Promise<void> {
    const pages = await this.#c('pages');
    for (const template of templates) {
      const problem = knowledgePageKeyProblem(template.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      const existing = await pages.findOne(
        { parentId: parent.id, key: template.key, ...live },
        { ...noProjection, session },
      );
      const page = existing
        ? toPage(existing)
        : await this.#insertPage(session, {
            parent,
            key: template.key,
            name: template.name,
            description: template.description,
            provenance,
            at,
          });
      if (template.pages?.length) await this.#materializeTemplates(session, page, template.pages, provenance, at);
    }
  }

  async #scopeByAddress(address: string, session?: Session): Promise<KnowledgePage | null> {
    const row = await (await this.#c('pages')).findOne({ isScope: true, address }, { ...noProjection, session });
    return row ? toPage(row) : null;
  }

  async #insertScope(
    session: Session,
    input: {
      address: string;
      declaration: string;
      name: string;
      description?: string;
      parentId: string | null;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    const id = createKnowledgeUlid();
    const doc = {
      id,
      scopeId: id,
      parentId: input.parentId,
      isScope: true,
      address: input.address,
      declaration: input.declaration,
      position: core.knowledgePositionBetween(await this.#lastPosition(input.parentId, session)),
      name: input.name,
      canonicalName: core.canonicalKnowledgeName(input.name),
      ...(input.description === undefined ? {} : { description: input.description }),
      depth: 0,
      version: 1,
      createdBy: input.provenance,
      updatedBy: input.provenance,
      createdAt: input.at,
      updatedAt: input.at,
    };
    try {
      await (await this.#c('pages')).insertOne({ ...doc }, { session });
    } catch (error) {
      if (isDuplicateKey(error)) throw new KnowledgeConflictError(input.address);
      throw error;
    }
    await this.#log(session, {
      action: 'scope-created',
      scopeId: id,
      pageId: id,
      provenance: input.provenance,
      at: input.at,
    });
    return toPage(doc);
  }

  async getScopesByAddress(addresses: string[]): Promise<KnowledgePage[]> {
    if (addresses.length === 0) return [];
    const rows = await (
      await this.#c('pages')
    )
      .find({ isScope: true, address: { $in: addresses } }, noProjection)
      .toArray();
    const byAddress = new Map(rows.map(row => [String(row.address), toPage(row)]));
    return [...new Set(addresses)].flatMap(address => byAddress.get(address) ?? []);
  }

  async listScopeDeclarations(): Promise<KnowledgeScopeDeclarationCount[]> {
    const rows = await (
      await this.#c('pages')
    )
      .aggregate([
        { $match: { isScope: true, deletedAt: null, declaration: { $type: 'string' } } },
        { $group: { _id: '$declaration', scopes: { $sum: 1 } } },
      ])
      .toArray();
    return rows
      .map(row => ({ declaration: String(row._id), scopes: Number(row.scopes) }))
      .sort((a, b) => (a.declaration < b.declaration ? -1 : a.declaration > b.declaration ? 1 : 0));
  }

  async renameScopeDeclaration(input: {
    from: string;
    to: string;
    check: (scopes: KnowledgeScopeDeclarationRename[]) => void;
  }): Promise<number> {
    return this.#tx(async session => {
      const pages = await this.#c('pages');
      const rows = await pages
        .find(
          {
            isScope: true,
            deletedAt: null,
            $or: [{ declaration: input.from }, { declaration: { $regex: `^${escapeRegex(`${input.from}/`)}` } }],
          },
          { projection: { _id: 0, id: 1, address: 1, declaration: 1 }, session },
        )
        .toArray();
      if (rows.length === 0) return 0;
      const renames = rows.map(row => ({
        address: String(row.address),
        from: String(row.declaration),
        to: input.to + String(row.declaration).slice(input.from.length),
      }));
      input.check(renames);
      const result = await pages.bulkWrite(
        rows.map((row, index) => ({
          updateOne: { filter: { id: row.id, isScope: true }, update: { $set: { declaration: renames[index]!.to } } },
        })),
        { session },
      );
      if (result.matchedCount < rows.length) {
        throw new KnowledgeConflictError('Knowledge scope declarations changed while renaming; retry the rename');
      }
      return rows.length;
    });
  }

  async listChildScopes(input: {
    parentId: string | null;
    read?: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const readable = input.read ? await this.#readable(input.read) : null;
    const filter: Filter<Document> = {
      isScope: true,
      parentId: input.parentId,
      ...live,
      ...this.#inScopes('id', readable),
    };
    if (input.cursor) {
      const [position, id] = decodeCursor(input.cursor);
      filter.$or = [{ position: { $gt: position } }, { position, id: { $gt: id } }];
    }
    const rows = await (
      await this.#c('pages')
    )
      .find(filter, noProjection)
      .sort({ position: 1, id: 1 })
      .limit(limit + 1)
      .toArray();
    return this.#pageOutput(rows, limit, page => [page.position, page.id]);
  }

  #pageOutput(rows: Row[], limit: number, cursorOf: (page: KnowledgePage) => string[]): KnowledgePageListOutput {
    const pages = rows.slice(0, limit).map(toPage);
    const last = pages[pages.length - 1];
    return { pages, ...(rows.length > limit && last ? { nextCursor: encodeCursor(cursorOf(last)) } : {}) };
  }

  // Pages ----------------------------------------------------------------------------------------

  async hasPageRecords() {
    return !!(await (
      await this.#c('pages')
    ).findOne(pageRecordProbe, { hint: 'idx_kpages_record', projection: { _id: 1 } }));
  }

  async getPage(input: { id: string; read: KnowledgeReadScope }): Promise<KnowledgePage | null> {
    const row = await (
      await this.#c('pages')
    ).findOne({ id: input.id, ...this.#pageCeiling(input.read) }, noProjection);
    return row && (await this.#scopeReadable(input.read, String(row.scopeId))) ? toPage(row) : null;
  }

  async getPageByPath(input: {
    scopeId: string;
    path: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgePage | null> {
    if (!input.path.length) return null;
    // Every page under a parent shares its scope, so readability is checked once, on the scope.
    if (!(await this.#scopeReadable(input.read, input.scopeId))) return null;
    const pages = await this.#c('pages');
    let page: KnowledgePage | undefined;
    let parentId = input.scopeId;
    for (const key of input.path) {
      const row = await pages.findOne(
        { parentId, key, scopeId: input.scopeId, ...live, ...notScope, ...this.#pageCeiling(input.read) },
        noProjection,
      );
      if (!row) return null;
      page = toPage(row);
      parentId = page.id;
    }
    return page ?? null;
  }

  async findPagesByName(input: {
    name: string;
    read: KnowledgeReadScope;
    scopeId?: string;
    limit?: number;
  }): Promise<KnowledgePage[]> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const filter: Filter<Document> = { canonicalName: core.canonicalKnowledgeName(input.name), ...live };
    if (!(await this.#scopeFilter(filter, input.read, input.scopeId))) return [];
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      filter.$and = [
        ...(filter.$and ?? []),
        {
          $or: [
            { isScope: false },
            { id: { $in: published } },
            { address: { $in: legacy } },
            { address: { $nin: routed }, declaration: { $nin: routed } },
          ],
        },
      ];
    }
    const rows = await (
      await this.#c('pages')
    )
      .find(filter, noProjection)
      .sort({ createdAt: -1, id: -1 })
      .limit(limit)
      .toArray();
    return rows.map(toPage);
  }

  /**
   * Adds the home-scope constraint: the explicit scope when given (one indexed readability check),
   * otherwise the readable frontier. Returns false when nothing can match.
   */
  async #scopeFilter(
    filter: Filter<Document>,
    read: KnowledgeReadScope,
    scopeId: string | undefined,
  ): Promise<boolean> {
    Object.assign(filter, this.#pageCeiling(read));
    if (scopeId !== undefined) {
      if (!(await this.#scopeReadable(read, scopeId))) return false;
      filter.scopeId = scopeId;
      return true;
    }
    const ids = await this.#readable(read);
    if (ids !== null) filter.scopeId = { $in: ids };
    return true;
  }

  async listChildPages(input: {
    parentId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const ids = await this.#readable(input.read);
    const filter: Filter<Document> = {
      parentId: input.parentId,
      ...notScope,
      ...live,
      ...this.#inScopes('scopeId', ids),
      ...this.#pageCeiling(input.read),
    };
    if (input.cursor) {
      const [position, id] = decodeCursor(input.cursor);
      filter.$or = [{ position: { $gt: position } }, { position, id: { $gt: id } }];
    }
    const rows = await (
      await this.#c('pages')
    )
      .find(filter, noProjection)
      .sort({ position: 1, id: 1 })
      .limit(limit + 1)
      .toArray();
    return this.#pageOutput(rows, limit, page => [page.position, page.id]);
  }

  async listPages(input: {
    read: KnowledgeReadScope;
    scopeId?: string;
    namePrefix?: string;
    properties?: SearchKnowledgePagesInput['properties'];
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    if (input.properties !== undefined)
      (await import('@mastra/core/storage')).checkKnowledgeSearchProperties(input.properties);
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const filter: Filter<Document> = { ...notScope, ...live };
    if (!(await this.#scopeFilter(filter, input.read, input.scopeId))) return { pages: [] };
    if (input.namePrefix) {
      filter.canonicalName = { $regex: `^${escapeRegex(core.canonicalKnowledgeName(input.namePrefix))}` };
    }
    if (input.cursor) {
      const [name, id] = decodeCursor(input.cursor);
      filter.$or = [{ name: { $gt: name } }, { name, id: { $gt: id } }];
    }
    const rows = await matchingRows(
      (await this.#c('pages'))
        .find(filter, noProjection)
        .sort({ name: 1, id: 1 })
        .limit(input.properties ? 0 : limit + 1),
      input.properties,
      limit + 1,
    );
    return this.#pageOutput(rows, limit, page => [page.name, page.id]);
  }

  async createPage(input: CreateKnowledgePageInput): Promise<KnowledgePage> {
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
    }
    return this.#tx(async session => {
      const parent = await this.#requireLivePage(input.parentId, session);
      return this.#insertPage(session, {
        id: input.id,
        parent,
        key: input.key,
        name: input.name,
        description: input.description,
        body: input.body,
        record: input.record,
        position: input.position,
        occurredAt: input.occurredAt,
        provenance: input.provenance,
        at: new Date(),
      });
    });
  }

  async #insertPage(
    session: Session,
    input: {
      id?: string;
      parent: KnowledgePage;
      key?: string;
      name: string;
      description?: string;
      body?: string;
      record?: CreateKnowledgePageInput['record'];
      position?: string;
      occurredAt?: Date;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    checkPageRecordPlacement(input.record, input.parent);
    const id = input.id ?? createKnowledgeUlid();
    const scopeId = input.parent.isScope ? input.parent.id : input.parent.scopeId;
    const depth = input.parent.isScope ? 1 : (await this.#depthOf(input.parent.id, session)) + 1;
    if (depth > core.MAX_KNOWLEDGE_PAGE_DEPTH) throw new core.KnowledgePageDepthError(id);
    const doc = {
      id,
      scopeId,
      parentId: input.parent.id,
      isScope: false,
      ...(input.key === undefined ? {} : { key: input.key, activeKey: activeKeyOf(input.parent.id, input.key) }),
      position: input.position ?? core.knowledgePositionBetween(await this.#lastPosition(input.parent.id, session)),
      name: input.name,
      canonicalName: core.canonicalKnowledgeName(input.name),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.record && { pageRecord: JSON.stringify(input.record) }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
      depth,
      version: 1,
      createdBy: input.provenance,
      updatedBy: input.provenance,
      createdAt: input.at,
      updatedAt: input.at,
    };
    try {
      await (await this.#c('pages')).insertOne({ ...doc }, { session });
    } catch (error) {
      if (isDuplicateKey(error)) {
        if (input.key) throw new core.KnowledgePageKeyConflictError(input.key, input.parent.id);
        throw new KnowledgeConflictError(id);
      }
      throw error;
    }
    await this.#log(session, {
      action: 'page-created',
      scopeId,
      pageId: id,
      provenance: input.provenance,
      at: input.at,
    });
    return toPage(doc);
  }

  async #depthOf(id: string, session?: Session): Promise<number> {
    const row = await (await this.#c('pages')).findOne({ id }, { projection: { _id: 0, depth: 1 }, session });
    return Number(row?.depth ?? 0);
  }

  async updatePage(input: UpdateKnowledgePageInput): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#tx(async session => {
      const page = await this.#requireLivePage(input.id, session);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const parentId = page.parentId;
      checkPageRecordPlacement(
        input.record,
        parentId ? await this.#requireLivePage(parentId, session) : undefined,
        page,
      );
      const now = new Date();
      const set: Document = { updatedAt: now, updatedBy: input.provenance };
      const unset: Document = {};
      if (input.name !== undefined) {
        set.name = input.name;
        set.canonicalName = core.canonicalKnowledgeName(input.name);
      }
      if (input.description !== undefined) {
        if (input.description === '') unset.description = '';
        else set.description = input.description;
      }
      if (input.record) set.pageRecord = JSON.stringify(input.record);
      if (input.body !== undefined) set.body = input.body;
      if (input.occurredAt === null) unset.occurredAt = '';
      else if (input.occurredAt !== undefined) set.occurredAt = input.occurredAt;
      const updated = await (
        await this.#c('pages')
      ).findOneAndUpdate(
        { id: input.id, version: input.expectedVersion, ...live },
        { $set: set, $inc: { version: 1 }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { returnDocument: 'after', projection: { _id: 0 }, session },
      );
      if (!updated) throw new KnowledgeConflictError(input.id);
      await this.#log(session, {
        action: 'page-updated',
        scopeId: page.scopeId,
        pageId: page.id,
        provenance: input.provenance,
        at: now,
      });
      return toPage(updated);
    });
  }

  /** Rewrites everything that follows a page's home scope to `scopeId`, for the pages in `moved`. */
  async #rehome(moved: string[], scopeId: string, depthDelta: number, session: Session): Promise<void> {
    const pages = await this.#c('pages');
    const descendants = moved.slice(1);
    if (descendants.length) {
      await pages.updateMany(
        { id: { $in: descendants } },
        [{ $set: { scopeId, depth: { $add: ['$depth', depthDelta] } } }],
        { session },
      );
    }
    await (
      await this.#c('notes')
    ).updateMany({ pageId: { $in: moved } }, { $set: { pageScopeId: scopeId } }, { session });
    await (
      await this.#c('activity')
    ).updateMany({ pageId: { $in: moved } }, { $set: { pageScopeId: scopeId } }, { session });
  }

  async #checkGuard(session: Session, guard: MoveKnowledgePageInput['guard']) {
    if (!guard) return;
    if (!session) throw new Error('Atomic placement requires a transaction.');
    for (const expected of guard.rows) {
      const row = await this.#requireLivePage(expected.id, session);
      if (row.version !== expected.version || row.parentId !== expected.parentId || row.scopeId !== expected.scopeId)
        throw new KnowledgeConflictError(expected.id);
    }
  }

  async movePage(input: MoveKnowledgePageInput): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#tx(async session => {
      await this.#checkGuard(session, input.guard);
      const page = await this.#requireLivePage(input.id, session);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      if (page.isScope)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Knowledge scope page ${input.id} can't be moved`,
        );
      if (input.parentId === input.id)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MOVE_CYCLE',
          `Knowledge page ${input.id} can't move under itself or its own subtree`,
        );
      const tree = await this.#subtree(input.id, session, input.parentId);
      if (input.guard && tree.live !== input.guard.descendants) throw new KnowledgeConflictError(input.id);
      if (tree.found)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MOVE_CYCLE',
          `Knowledge page ${input.id} can't move under itself or its own subtree`,
        );
      const parent = await this.#requireLivePage(input.parentId, session);
      checkPageRecordPlacement(input.record, parent, page);
      if (tree.live + 1 > core.MAX_KNOWLEDGE_MOVE_PAGES)
        throw new core.KnowledgeMoveTooLargeError(input.id, tree.live + 1);
      const newScopeId = parent.isScope ? parent.id : parent.scopeId;
      const newDepth = parent.isScope ? 1 : (await this.#depthOf(parent.id, session)) + 1;
      const delta = newDepth - (await this.#depthOf(page.id, session));
      if (page.key) await this.#assertNoKeyConflicts([page.key], parent.id, session, page.id);
      if (tree.maxDepth + delta > core.MAX_KNOWLEDGE_PAGE_DEPTH || newDepth > core.MAX_KNOWLEDGE_PAGE_DEPTH) {
        throw new core.KnowledgePageDepthError(input.id);
      }
      const position = input.position ?? core.knowledgePositionBetween(await this.#lastPosition(parent.id, session));
      const now = new Date();
      let updated: Row | null;
      try {
        await this.#rehome([page.id, ...tree.ids], newScopeId, delta, session);
        updated = await (
          await this.#c('pages')
        ).findOneAndUpdate(
          { id: input.id, version: input.expectedVersion },
          {
            $set: {
              parentId: parent.id,
              scopeId: newScopeId,
              ...(page.key ? { activeKey: activeKeyOf(parent.id, page.key) } : {}),
              depth: newDepth,
              position,
              updatedAt: now,
              updatedBy: input.provenance,
            },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', projection: { _id: 0 }, session },
        );
      } catch (error) {
        if (isDuplicateKey(error)) throw new KnowledgeConflictError(page.key ? `${parent.id}#${page.key}` : input.id);
        throw error;
      }
      if (!updated) throw new KnowledgeConflictError(input.id);
      await this.#refreshMentionScopes([page.id, ...tree.ids], session);
      await this.#log(session, {
        action: 'page-moved',
        scopeId: newScopeId,
        pageId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return toPage(updated);
    });
  }

  async mergePages(input: MergeKnowledgePagesInput): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#tx(async session => {
      await this.#checkGuard(session, input.guard);
      if (input.sourceId === input.targetId)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_CYCLE',
          `Knowledge page ${input.sourceId} can't merge into itself or its own subtree`,
        );
      const source = await this.#requireLivePage(input.sourceId, session);
      const target = await this.#requireLivePage(input.targetId, session);
      checkPageRecordMerge(source, target);
      if (source.version !== input.sourceVersion) throw new KnowledgeConflictError(input.sourceId);
      if (source.isScope || target.isScope)
        throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', "Knowledge scope pages can't be merged");
      const tree = await this.#subtree(source.id, session, target.id);
      if (input.guard && tree.live !== input.guard.descendants) throw new KnowledgeConflictError(source.id);
      if (tree.found) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_CYCLE',
          `Knowledge page ${source.id} can't merge into itself or its own subtree`,
        );
      }
      if (tree.live > core.MAX_KNOWLEDGE_MOVE_PAGES) throw new core.KnowledgeMoveTooLargeError(source.id, tree.live);
      // Source's children become target's children, one level below the target.
      const delta = (await this.#depthOf(target.id, session)) - (await this.#depthOf(source.id, session));
      const arriving = await (
        await this.#c('pages')
      )
        .find(
          { parentId: source.id, ...live, ...notScope, key: { $type: 'string' } },
          { projection: { _id: 0, key: 1 }, session },
        )
        .toArray();
      await this.#assertNoKeyConflicts(
        arriving.map(row => String(row.key)),
        target.id,
        session,
        source.id,
      );
      if (tree.maxDepth > 0 && tree.maxDepth + delta > core.MAX_KNOWLEDGE_PAGE_DEPTH) {
        throw new core.KnowledgePageDepthError(source.id);
      }
      const now = new Date();
      const pages = await this.#c('pages');
      const notes = await this.#c('notes');
      // Retire the source first: its key may equal a child's, which must be free under the target.
      const deleted = await pages.updateOne(
        { id: source.id, version: input.sourceVersion },
        {
          $set: {
            deletedAt: now,
            deletedBy: input.provenance.author,
            mergedInto: target.id,
            scopeId: target.scopeId,
            updatedAt: now,
            updatedBy: input.provenance,
          },
          $unset: { activeKey: '' },
          $inc: { version: 1 },
        },
        { session },
      );
      if (deleted.matchedCount === 0) throw new KnowledgeConflictError(input.sourceId);
      try {
        if (tree.ids.length) {
          await pages.updateMany(
            { id: { $in: tree.ids } },
            [{ $set: { scopeId: target.scopeId, depth: { $add: ['$depth', delta] } } }],
            { session },
          );
          await notes.updateMany({ pageId: { $in: tree.ids } }, { $set: { pageScopeId: target.scopeId } }, { session });
          await (
            await this.#c('activity')
          ).updateMany({ pageId: { $in: tree.ids } }, { $set: { pageScopeId: target.scopeId } }, { session });
        }
        await pages.updateMany(
          { parentId: source.id, ...notScope },
          [{ $set: { parentId: target.id } }, recomputeActiveKey(target.id)],
          { session },
        );
      } catch (error) {
        if (isDuplicateKey(error)) throw new KnowledgeConflictError(source.id);
        throw error;
      }
      await notes.updateMany(
        { pageId: source.id },
        { $set: { pageId: target.id, pageScopeId: target.scopeId } },
        { session },
      );
      await notes.updateMany(
        { mentions: source.id },
        [
          {
            $set: {
              mentions: {
                $setUnion: [
                  {
                    $map: { input: '$mentions', in: { $cond: [{ $eq: ['$$this', source.id] }, target.id, '$$this'] } },
                  },
                ],
              },
            },
          },
        ],
        { session },
      );
      await this.#refreshMentionScopes([target.id, ...tree.ids], session);

      const pins = await this.#c('pins');
      const sourcePins = await pins
        .find({ pageId: source.id }, { ...noProjection, session })
        .sort({ kind: 1 })
        .toArray();
      for (const sourcePin of sourcePins) {
        await this.#upsertPinAudience(session, {
          pageId: target.id,
          kind: (sourcePin.kind ?? 'page') as KnowledgePinKind,
          depth: sourcePin.depth == null ? null : Number(sourcePin.depth),
          audience: (sourcePin.audience as string[]) ?? [],
          createdBy: String(sourcePin.createdBy),
          now,
          keepDepth: true,
        });
        await pins.deleteOne({ id: sourcePin.id }, { session });
      }

      await (
        await this.#c('activity')
      ).updateMany({ pageId: source.id }, { $set: { pageScopeId: target.scopeId } }, { session });
      await this.#log(session, {
        action: 'page-merged',
        scopeId: target.scopeId,
        pageScopeId: target.scopeId,
        pageId: source.id,
        provenance: input.provenance,
        at: now,
      });
      return (await this.#page(target.id, session))!;
    });
  }

  async deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#tx(async session => {
      await this.#checkGuard(session, input.guard);
      const page = await this.#requireLivePage(input.id, session);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      if (page.isScope)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Knowledge scope page ${input.id} can't be deleted`,
        );
      const pages = await this.#c('pages');
      if (await pages.findOne({ parentId: input.id, ...live }, { projection: { id: 1 }, session })) {
        throw new core.KnowledgePageHasChildrenError(input.id);
      }
      const now = new Date();
      const updated = await pages.findOneAndUpdate(
        { id: input.id, version: input.expectedVersion, ...live },
        {
          $set: { deletedAt: now, deletedBy: input.deletedBy, updatedAt: now, updatedBy: { author: input.deletedBy } },
          $unset: { activeKey: '' },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', projection: { _id: 0 }, session },
      );
      if (!updated) throw new KnowledgeConflictError(input.id);
      await (await this.#c('pins')).deleteOne({ pageId: input.id }, { session });
      await this.#log(session, {
        action: 'page-deleted',
        scopeId: page.scopeId,
        pageId: page.id,
        provenance: { author: input.deletedBy },
        at: now,
      });
      return toPage(updated);
    });
  }

  // Notes ----------------------------------------------------------------------------------------

  async getNote(input: {
    id: string;
    read: KnowledgeReadScope;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNote | null> {
    const ids = await this.#readable(input.read);
    const filter: Filter<Document> = { id: input.id, ...this.#visibleNotes(ids, input.read) };
    if (!input.includeDeleted) Object.assign(filter, live);
    const row = await (await this.#c('notes')).findOne(filter, noProjection);
    return row ? toNote(row) : null;
  }

  async listNotes(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const ids = await this.#readable(input.read);
    const filter: Filter<Document> = { pageId: input.pageId, ...this.#visibleNotes(ids, input.read) };
    if (!input.includeDeleted) Object.assign(filter, live);
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor);
      const at = new Date(createdAt);
      filter.$or = [{ createdAt: { $gt: at } }, { createdAt: at, id: { $gt: id } }];
    }
    const rows = await (
      await this.#c('notes')
    )
      .find(filter, noProjection)
      .sort({ createdAt: 1, id: 1 })
      .limit(limit + 1)
      .toArray();
    return this.#noteOutput(rows, limit);
  }

  async countChildScopes(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const readable = await this.#readable(input.read);
    const rows = await (
      await this.#c('pages')
    )
      .aggregate([
        { $match: { parentId: { $in: ids }, isScope: true, ...live, ...this.#inScopes('id', readable) } },
        { $group: { _id: '$parentId', count: { $sum: 1 } } },
      ])
      .toArray();
    for (const row of rows) counts[row._id as string] = row.count as number;
    return counts;
  }

  async countChildPages(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const readable = await this.#readable(input.read);
    const rows = await (
      await this.#c('pages')
    )
      .aggregate([
        {
          $match: {
            parentId: { $in: ids },
            ...notScope,
            ...live,
            ...this.#inScopes('scopeId', readable),
            ...this.#pageCeiling(input.read),
          },
        },
        { $group: { _id: '$parentId', count: { $sum: 1 } } },
      ])
      .toArray();
    for (const row of rows) counts[row._id as string] = row.count as number;
    return counts;
  }

  readonly routes: NonNullable<KnowledgePageStore['routes']> = {
    publish: async edge => {
      await (await this.#c('routes')).insertOne({ ...edge });
    },
    remove: async id => {
      await (await this.#c('routes')).deleteOne({ id });
    },
    list: async () =>
      (await (await this.#c('routes')).find({}).toArray()).map(row => ({
        id: String(row.id),
        sourceId: String(row.sourceId),
        targetId: String(row.targetId),
      })),
  };

  async replacePageBodyLinks(input: { pageId: string; links: KnowledgePageBodyLink[] }): Promise<void> {
    await this.#tx(async session => {
      const links = await this.#c('links');
      await links.deleteMany({ fromPageId: input.pageId }, { session });
      if (!input.links.length) return;
      await links.insertMany(
        input.links.map(link => ({
          fromPageId: input.pageId,
          ref: link.ref,
          toPageId: link.toPageId,
          count: link.count,
        })),
        { session },
      );
    });
  }

  async listPageBodyLinkSources(input: { refs?: string[]; toPageIds?: string[] }): Promise<string[]> {
    const any: Filter<Document>[] = [];
    if (input.refs?.length) any.push({ toPageId: null, ref: { $in: input.refs } });
    if (input.toPageIds?.length) any.push({ toPageId: { $in: input.toPageIds } });
    if (!any.length) return [];
    const ids = await (await this.#c('links')).distinct('fromPageId', { $or: any });
    return ids.map(String);
  }

  async listPageBodyLinkSourcesByRef(input: { refs: string[]; toPageIds: string[] }): Promise<string[]> {
    if (!input.refs.length || !input.toPageIds.length) return [];
    const ids = await (
      await this.#c('links')
    ).distinct('fromPageId', {
      toPageId: { $in: input.toPageIds },
      ref: { $in: input.refs },
    });
    return ids.map(String);
  }

  /** Resolved links touching `pageIds`, both ends live and readable, notes only through visible notes. */
  async #visibleLinks(
    pageIds: string[],
    read: KnowledgeReadScope,
    direction: 'in' | 'out' | 'both',
    kinds: KnowledgePageLinkKind[] | undefined,
  ): Promise<KnowledgePageLinkEdge[]> {
    const ids = [...new Set(pageIds)];
    if (!ids.length) return [];
    const wanted = new Set(kinds ?? ['body', 'note']);
    const touching = (from: string, to: string | null | undefined) =>
      (direction !== 'in' && ids.includes(from)) || (direction !== 'out' && !!to && ids.includes(to));
    const readable = await this.#readable(read);
    const raw = new Map<string, KnowledgePageLinkEdge>();
    const add = (fromPageId: string, toPageId: string, kind: KnowledgePageLinkKind, count: number) => {
      if (fromPageId === toPageId) return;
      const key = `${fromPageId}\u0000${toPageId}\u0000${kind}`;
      const edge = raw.get(key);
      if (edge) edge.count += count;
      else raw.set(key, { fromPageId, toPageId, kind, count });
    };
    const side: Filter<Document>[] = [];
    if (direction !== 'in') side.push({ fromPageId: { $in: ids } });
    if (direction !== 'out') side.push({ toPageId: { $in: ids } });
    if (wanted.has('body')) {
      const rows = await (
        await this.#c('links')
      )
        .find({ toPageId: { $ne: null }, $or: side }, { projection: { _id: 0, fromPageId: 1, toPageId: 1, count: 1 } })
        .toArray();
      for (const row of rows) {
        if (touching(String(row.fromPageId), String(row.toPageId))) {
          add(String(row.fromPageId), String(row.toPageId), 'body', Number(row.count));
        }
      }
    }
    if (wanted.has('note')) {
      const noteSide: Filter<Document>[] = [];
      if (direction !== 'in') noteSide.push({ pageId: { $in: ids } });
      if (direction !== 'out') noteSide.push({ mentions: { $in: ids } });
      const rows = await (
        await this.#c('notes')
      )
        .find(
          { ...live, ...this.#visibleNotes(readable, read), mentions: { $exists: true, $ne: [] }, $or: noteSide },
          { projection: { _id: 0, pageId: 1, mentions: 1 } },
        )
        .toArray();
      for (const row of rows) {
        for (const mentioned of new Set((row.mentions as string[]) ?? [])) {
          if (touching(String(row.pageId), mentioned)) add(String(row.pageId), mentioned, 'note', 1);
        }
      }
    }
    if (!raw.size) return [];
    const ends = [...new Set([...raw.values()].flatMap(edge => [edge.fromPageId, edge.toPageId]))];
    const visible = new Set(
      (
        await (
          await this.#c('pages')
        )
          .find(
            { id: { $in: ends }, ...live, ...this.#inScopes('scopeId', readable), ...this.#pageCeiling(read) },
            { projection: { _id: 0, id: 1 } },
          )
          .toArray()
      ).map(row => String(row.id)),
    );
    return [...raw.values()].filter(edge => visible.has(edge.fromPageId) && visible.has(edge.toPageId));
  }

  async countPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    kinds?: KnowledgePageLinkKind[];
  }): Promise<Record<string, KnowledgePageLinkCounts>> {
    const linked = new Map(input.pageIds.map(id => [id, { in: new Set<string>(), out: new Set<string>() }]));
    for (const edge of await this.#visibleLinks(input.pageIds, input.read, 'both', input.kinds)) {
      linked.get(edge.fromPageId)?.out.add(edge.toPageId);
      linked.get(edge.toPageId)?.in.add(edge.fromPageId);
    }
    return Object.fromEntries([...linked].map(([id, sets]) => [id, { in: sets.in.size, out: sets.out.size }]));
  }

  // This store keeps no sequences, so no link can name a timeline item.
  async listItemLinkWindow(input: {
    pageId: string;
    itemIds: string[];
    read: KnowledgeReadScope;
    limit?: number;
  }): Promise<never[]> {
    knowledgeItemLinkLimit(input.limit);
    return [];
  }

  // No sequences here either, so no item links a page.
  async listItemLinksTo(input: {
    pageId: string;
    read: KnowledgeReadScope;
    limit?: number;
  }): Promise<{ edges: never[]; more: false }> {
    knowledgeItemLinkLimit(input.limit);
    return { edges: [], more: false };
  }

  async listPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    direction?: 'in' | 'out' | 'both';
    kinds?: KnowledgePageLinkKind[];
    limit?: number;
  }): Promise<KnowledgePageLinkEdge[]> {
    const limit = input.limit ?? DEFAULT_LINK_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Knowledge link limit must be a positive integer');
    const core = await loadPagesCore();
    const kindOrder = (kind: KnowledgePageLinkKind) => (kind === 'body' ? 0 : 1);
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return (await this.#visibleLinks(input.pageIds, input.read, input.direction ?? 'both', input.kinds))
      .sort(
        (a, b) =>
          compare(a.fromPageId, b.fromPageId) ||
          compare(a.toPageId, b.toPageId) ||
          kindOrder(a.kind) - kindOrder(b.kind),
      )
      .slice(0, Math.min(limit, core.MAX_KNOWLEDGE_PAGE_LINKS));
  }

  async countNotes(input: { pageIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.pageIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const readable = await this.#readable(input.read);
    const rows = await (
      await this.#c('notes')
    )
      .aggregate([
        { $match: { pageId: { $in: ids }, ...live, ...this.#visibleNotes(readable, input.read) } },
        { $group: { _id: '$pageId', count: { $sum: 1 } } },
      ])
      .toArray();
    for (const row of rows) counts[row._id as string] = row.count as number;
    return counts;
  }

  async listNotesMentioning(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const ids = await this.#readable(input.read);
    const match: Filter<Document> = {
      mentions: input.pageId,
      pageId: { $ne: input.pageId },
      ...live,
      ...this.#visibleNotes(ids, input.read),
    };
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor);
      const at = new Date(createdAt);
      match.$or = [{ createdAt: { $lt: at } }, { createdAt: at, id: { $lt: id } }];
    }
    const rows = await (
      await this.#c('notes')
    )
      .aggregate([
        { $match: match },
        {
          $lookup: {
            from: MONGO_KNOWLEDGE_PAGES_COLLECTIONS.pages,
            localField: 'pageId',
            foreignField: 'id',
            as: 'page',
          },
        },
        { $match: { 'page.deletedAt': { $exists: false } } },
        { $project: { _id: 0, page: 0 } },
        { $sort: { createdAt: -1, id: -1 } },
        { $limit: limit + 1 },
      ])
      .toArray();
    return this.#noteOutput(rows, limit);
  }

  #noteOutput(rows: Row[], limit: number): KnowledgeNoteListOutput {
    const notes = rows.slice(0, limit).map(toNote);
    const last = notes[notes.length - 1];
    return {
      notes,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor([last.createdAt.toISOString(), last.id]) } : {}),
    };
  }

  async #assertScopePages(ids: string[], session: Session): Promise<void> {
    const rows = await (
      await this.#c('pages')
    )
      .find({ id: { $in: ids }, isScope: true }, { projection: { _id: 0, id: 1 }, session })
      .toArray();
    const found = new Set(rows.map(row => String(row.id)));
    const missing = ids.find(id => !found.has(id));
    if (missing)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_INVALID',
        `Knowledge note stamp ${missing} is not a scope page`,
      );
  }

  async addNote(input: AddKnowledgeNoteInput): Promise<KnowledgeNote> {
    const bounds = await this.#bounds();
    bounds.assertKnowledgeNoteTextWithinBound(input.text);
    if (input.stampScopeIds.length === 0)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_REQUIRED',
        'A Knowledge note needs at least one stamp scope',
      );
    return this.#tx(async session => {
      const page = await this.#requireLivePage(input.pageId, session);
      const stampIds = [...new Set(input.stampScopeIds)];
      await this.#assertScopePages(stampIds, session);
      const mentionIds = [...new Set(input.mentions)];
      let mentionScopeIds: string[] = [];
      if (mentionIds.length) {
        const found = await (
          await this.#c('pages')
        )
          .find({ id: { $in: mentionIds } }, { projection: { _id: 0, id: 1, scopeId: 1 }, session })
          .toArray();
        const known = new Set(found.map(row => String(row.id)));
        const missing = mentionIds.find(id => !known.has(id));
        if (missing) throw new KnowledgeNotFoundError('page', missing);
        mentionScopeIds = [...new Set(found.map(row => String(row.scopeId)))];
      }
      const id = input.id ?? createKnowledgeUlid();
      const now = new Date();
      const doc = {
        id,
        pageId: page.id,
        pageScopeId: page.scopeId,
        text: input.text,
        ...(input.when ? { when: input.when } : {}),
        stampScopeIds: stampIds,
        mentions: mentionIds,
        mentionScopeIds,
        provenance: input.provenance,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await (await this.#c('notes')).insertOne({ ...doc }, { session });
      } catch (error) {
        if (isDuplicateKey(error)) throw new KnowledgeConflictError(id);
        throw error;
      }
      await this.#log(session, {
        action: 'note-added',
        scopeId: page.scopeId,
        pageId: page.id,
        noteId: id,
        provenance: input.provenance,
        at: now,
      });
      return toNote(doc);
    });
  }

  async #requireNote(id: string, session: Session): Promise<Row> {
    const row = await (await this.#c('notes')).findOne({ id }, { ...noProjection, session });
    if (!row) throw new KnowledgeNotFoundError('note', id);
    return row;
  }

  async restampNote(input: {
    id: string;
    expectedVersion: number;
    stampScopeIds: string[];
    provenance: KnowledgeProvenance;
  }): Promise<KnowledgeNote> {
    if (input.stampScopeIds.length === 0)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_REQUIRED',
        'A Knowledge note needs at least one stamp scope',
      );
    return this.#tx(async session => {
      const note = await this.#requireNote(input.id, session);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      if (Number(note.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const stampIds = [...new Set(input.stampScopeIds)];
      await this.#assertScopePages(stampIds, session);
      const now = new Date();
      const updated = await (
        await this.#c('notes')
      ).findOneAndUpdate(
        { id: input.id, version: input.expectedVersion },
        { $set: { stampScopeIds: stampIds, updatedAt: now }, $inc: { version: 1 } },
        { returnDocument: 'after', projection: { _id: 0 }, session },
      );
      if (!updated) throw new KnowledgeConflictError(input.id);
      await this.#log(session, {
        action: 'note-restamped',
        scopeId: String(note.pageScopeId),
        pageId: String(note.pageId),
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return toNote(updated);
    });
  }

  async removeNote(input: { id: string; deletedBy: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    return this.#tx(async session => {
      const note = await this.#requireNote(input.id, session);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date();
      const updated = await (
        await this.#c('notes')
      ).findOneAndUpdate(
        { id: input.id },
        { $set: { deletedAt: now, deletedBy: input.deletedBy, updatedAt: now }, $inc: { version: 1 } },
        { returnDocument: 'after', projection: { _id: 0 }, session },
      );
      await this.#log(session, {
        action: 'note-removed',
        scopeId: String(note.pageScopeId),
        pageId: String(note.pageId),
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return toNote(updated!);
    });
  }

  async restoreNote(input: { id: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    return this.#tx(async session => {
      const note = await this.#requireNote(input.id, session);
      if (!note.deletedAt) return toNote(note);
      const now = new Date();
      const updated = await (
        await this.#c('notes')
      ).findOneAndUpdate(
        { id: input.id },
        { $set: { updatedAt: now }, $unset: { deletedAt: '', deletedBy: '' }, $inc: { version: 1 } },
        { returnDocument: 'after', projection: { _id: 0 }, session },
      );
      await this.#log(session, {
        action: 'note-restored',
        scopeId: String(note.pageScopeId),
        pageId: String(note.pageId),
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      if (session) {
        const key = 'restore:' + crypto.randomUUID();
        const collection = await this.#connector.getCollection(INDEX_MANIFEST);
        await collection.db
          .collection<{ _id: string; key: string; value: string; version: string }>(collection.collectionName)
          .insertOne(
            {
              _id: `knowledgerestores/${key}`,
              key,
              value: JSON.stringify({ id: input.id, version: updated!.version }),
              version: crypto.randomUUID(),
            },
            { session },
          );
      }
      return toNote(updated!);
    });
  }

  // Search and activity ----------------------------------------------------------------------------

  async searchPages(input: SearchKnowledgePagesInput): Promise<KnowledgePageSearchHit[]> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    if (input.properties !== undefined)
      (await import('@mastra/core/storage')).checkKnowledgeSearchProperties(input.properties);
    if (input.scopeIds?.length === 0) return [];
    const words = knowledgeSearchWords(input.query);
    if (!words.length && !input.properties) return [];
    const phrase = input.query.trim().toLowerCase().replace(/\s+/g, ' ');
    const ids = await this.#readable(input.read);
    const scopes = input.scopeIds?.length ? input.scopeIds : undefined;
    const inScope = (field: string): Filter<Document> => {
      if (ids === null) return scopes ? { [field]: { $in: scopes } } : {};
      const allowed = scopes ? scopes.filter(id => ids.includes(id)) : ids;
      return { [field]: { $in: allowed } };
    };
    const matcher = (word: string) => ({ $regex: escapeRegex(word), $options: 'i' });
    const has = (field: string, word: string) => ({
      $regexMatch: { input: { $ifNull: [`$${field}`, ''] }, regex: escapeRegex(word), options: 'i' },
    });
    const pageHas = (word: string) => ({ $or: [has('name', word), has('description', word), has('body', word)] });
    const pages = await this.#c('pages');
    const notes = await this.#c('notes');
    const searchablePages = { ...live, ...notScope, ...inScope('scopeId'), ...this.#pageCeiling(input.read) };
    if (!words.length) {
      const rows = await matchingRows(
        pages.find(searchablePages, noProjection).sort({ name: 1, id: 1 }),
        input.properties,
        limit,
      );
      return rows.map(row => ({ type: 'page', page: toPage(row) }));
    }
    const searchableNotes = {
      ...live,
      ...this.#visibleNotes(ids, input.read),
      ...(scopes ? { pageScopeId: { $in: ids === null ? scopes : scopes.filter(id => ids.includes(id)) } } : {}),
    };
    // Notes count only while their page is live, as in the SQL stores' join on live pages.
    const liveParent = [
      {
        $lookup: {
          from: MONGO_KNOWLEDGE_PAGES_COLLECTIONS.pages,
          localField: 'pageId',
          foreignField: 'id',
          pipeline: [{ $match: { ...live, ...inScope('scopeId') } }, { $project: { _id: 1, pageRecord: 1 } }],
          as: 'livePage',
        },
      },
      { $match: { livePage: { $ne: [] } } },
      ...(input.properties ? [{ $set: { pageRecord: { $first: '$livePage.pageRecord' } } }] : []),
      { $project: { livePage: 0 } },
    ];

    // How many searchable documents (pages and notes) there are, and how many contain each word.
    const count = async (collection: Collection, pipeline: Document[], hasWord: (word: string) => Document) => {
      const matches = words.map(word => ({ $cond: [hasWord(word), 1, 0] }));
      if (input.properties === undefined) {
        const [stats] = await collection
          .aggregate([
            ...pipeline,
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                ...Object.fromEntries(matches.map((match, i) => [`df${i}`, { $sum: match }])),
              },
            },
          ])
          .toArray();
        return stats;
      }
      // Keep Mongo's word matching, but only transfer the serialized record and per-word counts.
      const stats: { total: number; [key: string]: number } = { total: 0 };
      const rows = collection.aggregate<{ pageRecord?: string; matches: number[] }>([
        ...pipeline,
        { $project: { _id: 0, pageRecord: 1, matches } },
      ]);
      for await (const row of rows) {
        if (!matchesPageRecord(row, input.properties)) continue;
        stats.total++;
        for (const [i, match] of row.matches.entries()) {
          stats[`df${i}`] = (stats[`df${i}`] ?? 0) + match;
        }
      }
      return stats;
    };
    const pageStats = await count(pages, [{ $match: searchablePages }], pageHas);
    const noteStats = await count(notes, [{ $match: searchableNotes }, ...liveParent], word => has('text', word));
    const stat = (row: Document | undefined, key: string) => Number(row?.[key] ?? 0);
    const weights = knowledgeSearchTermWeights(
      words.map((_, i) => stat(pageStats, `df${i}`) + stat(noteStats, `df${i}`)),
      stat(pageStats, 'total') + stat(noteStats, 'total'),
    );

    const rows = await matchingRows(
      pages.aggregate([
        {
          $match: {
            ...searchablePages,
            $or: words.flatMap(word => [
              { name: matcher(word) },
              { description: matcher(word) },
              { body: matcher(word) },
            ]),
          },
        },
        {
          $addFields: {
            searchTier: { $cond: [{ $regexMatch: { input: '$canonicalName', regex: escapeRegex(phrase) } }, 0, 1] },
            searchScore: { $add: words.map((word, i) => ({ $cond: [pageHas(word), weights[i], 0] })) },
            searchMatched: { $add: words.map(word => ({ $cond: [pageHas(word), 1, 0] })) },
            searchPoints: {
              $add: words.map(word => ({
                $switch: {
                  branches: [
                    { case: has('name', word), then: KNOWLEDGE_SEARCH_WEIGHTS.name },
                    { case: has('description', word), then: KNOWLEDGE_SEARCH_WEIGHTS.description },
                    { case: has('body', word), then: KNOWLEDGE_SEARCH_WEIGHTS.body },
                  ],
                  default: 0,
                },
              })),
            },
          },
        },
        { $sort: { searchTier: 1, searchScore: -1, searchMatched: -1, searchPoints: -1, updatedAt: -1, id: 1 } },
        ...(input.properties ? [] : [{ $limit: limit }]),
        { $project: { _id: 0 } },
      ]),
      input.properties,
      limit,
    );
    const noteRows = await matchingRows(
      notes.aggregate([
        { $match: { ...searchableNotes, $or: words.map(word => ({ text: matcher(word) })) } },
        ...liveParent,
        {
          $addFields: {
            searchScore: { $add: words.map((word, i) => ({ $cond: [has('text', word), weights[i], 0] })) },
            searchMatched: { $add: words.map(word => ({ $cond: [has('text', word), 1, 0] })) },
          },
        },
        { $sort: { searchScore: -1, searchMatched: -1, updatedAt: -1, id: 1 } },
        ...(input.properties ? [] : [{ $limit: limit }]),
        { $project: { _id: 0 } },
      ]),
      input.properties,
      limit,
    );
    const notePages = new Map(
      (
        await pages
          // Parents are read again, so check their scope again: a page moved out of the reader's scopes
          // since the note query must not come back with its note.
          .find(
            { id: { $in: [...new Set(noteRows.map(row => String(row.pageId)))] }, ...live, ...inScope('scopeId') },
            noProjection,
          )
          .toArray()
      ).map(row => [String(row.id), toPage(row)]),
    );

    const ranked: (KnowledgeSearchRank & { hit: KnowledgePageSearchHit })[] = [];
    for (const row of rows) {
      const { searchTier, searchScore, searchMatched, searchPoints, ...pageRow } = row;
      const page = toPage(pageRow);
      ranked.push({
        tier: Number(searchTier),
        score: Number(searchScore),
        matched: Number(searchMatched),
        points: Number(searchPoints),
        updatedAt: page.updatedAt,
        type: 'page',
        id: page.id,
        hit: { type: 'page', page },
      });
    }
    for (const row of noteRows) {
      const { searchScore, searchMatched, ...noteRow } = row;
      const page = notePages.get(String(noteRow.pageId));
      if (!page || !matchesKnowledgeProperties(page.properties, input.properties)) continue;
      const note = toNote(noteRow);
      ranked.push({
        tier: 1,
        score: Number(searchScore),
        matched: Number(searchMatched),
        points: Number(searchMatched) * KNOWLEDGE_SEARCH_WEIGHTS.body,
        updatedAt: note.updatedAt,
        type: 'note',
        id: note.id,
        hit: { type: 'note', note, page },
      });
    }
    return ranked
      .sort(compareKnowledgeSearchHits)
      .slice(0, limit)
      .map(rank => rank.hit);
  }

  async listPageActivity(
    input: KnowledgePageActivityInput,
  ): Promise<{ events: KnowledgePageActivityEvent[]; nextCursor?: string }> {
    // This store doesn't report supportsActivityAscending: refuse rather than answer newest first.
    if (input.order === 'asc' || input.after !== undefined || input.folderId !== undefined) {
      throw new RangeError('This Knowledge store does not support oldest-first activity (supportsActivityAscending)');
    }
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const ids = await this.#readable(input.read);
    const activity = await this.#c('activity');
    const notes = await this.#c('notes');
    const filter: Filter<Document> = {};
    if (ids !== null) filter.pageScopeId = { $in: ids };
    if (ids && input.read !== 'all' && input.read.visiblePageIds)
      filter.$and = [{ pageId: { $in: [...ids, ...input.read.visiblePageIds] } }];
    delete filter.scopeId;
    if (input.scopeId) {
      if (ids !== null && !ids.includes(input.scopeId)) filter.pageScopeId = { $in: [] };
      else filter.pageScopeId = input.scopeId;
    }
    if (input.pageId) filter.pageId = input.pageId;
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor);
      const at = new Date(createdAt);
      filter.$or = [{ createdAt: { $lt: at } }, { createdAt: at, id: { $lt: id } }];
    }

    // Events about a note appear only while that note is visible, so filter in batches until the page is full.
    const events: Row[] = [];
    let cursorFilter = filter;
    for (;;) {
      const batch = await activity
        .find(cursorFilter, noProjection)
        .sort({ createdAt: -1, id: -1 })
        .limit(limit * 4 + 1)
        .toArray();
      const noteIds = [...new Set(batch.flatMap(row => (row.noteId ? [String(row.noteId)] : [])))];
      const visible = new Set(
        noteIds.length
          ? (
              await notes
                .find(
                  { id: { $in: noteIds }, ...this.#visibleNotes(ids, input.read) },
                  { projection: { _id: 0, id: 1 } },
                )
                .toArray()
            ).map(row => String(row.id))
          : [],
      );
      for (const row of batch) {
        if (row.noteId && !visible.has(String(row.noteId))) continue;
        events.push(row);
        if (events.length > limit) break;
      }
      if (events.length > limit || batch.length <= limit * 4) break;
      const last = batch[batch.length - 1]!;
      cursorFilter = {
        ...filter,
        $or: [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, id: { $lt: last.id } }],
      };
    }

    const page = events.slice(0, limit).map(
      (row): KnowledgePageActivityEvent => ({
        id: String(row.id),
        action: String(row.action) as KnowledgePageActivityAction,
        scopeId: String(row.scopeId),
        pageId: String(row.pageId),
        ...(row.noteId == null ? {} : { noteId: String(row.noteId) }),
        provenance: row.provenance as KnowledgeProvenance,
        createdAt: new Date(row.createdAt),
      }),
    );
    const last = page[page.length - 1];
    return {
      events: page,
      ...(events.length > limit && last ? { nextCursor: encodeCursor([last.createdAt.toISOString(), last.id]) } : {}),
    };
  }

  // Pins -----------------------------------------------------------------------------------------

  /** Deletes every document but keeps the collections, indexes and schema-version marker. */
  async clearAll(): Promise<void> {
    const hasDefinitions = await this.#connector.collectionExists(TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS);
    await this.#tx(async session => {
      const state = await this.#c('state');
      await state.db
        .collection<{ _id: string; n: number }>(state.collectionName)
        .deleteMany({ _id: /^scope-lock:/ }, { session });
      for (const name of ['activity', 'pins', 'notes', 'routes', 'links', 'pages'] as const) {
        await (await this.#c(name)).deleteMany({}, { session });
      }
      if (hasDefinitions) await (await this.#definitions()).deleteMany({}, { session });
    });
  }

  async addPinAudience(input: Parameters<KnowledgePageStore['addPinAudience']>[0]): Promise<KnowledgePin> {
    const kind = input.kind ?? 'page';
    return this.#tx(async session => {
      const page = await this.#requireLivePage(input.pageId, session);
      const now = new Date();
      const { pin, changed } = await this.#upsertPinAudience(session, {
        pageId: page.id,
        kind,
        depth: kind === 'list' ? (input.depth ?? 1) : null,
        audience: input.audience,
        createdBy: input.createdBy,
        now,
      });
      if (changed) {
        await this.#log(session, {
          action: 'pin-added',
          scopeId: page.scopeId,
          pageId: page.id,
          provenance: { author: input.createdBy },
          at: now,
        });
      }
      return pin;
    });
  }

  /** `keepDepth` (merges) leaves an existing pin's depth as it is instead of setting `depth`. */
  async #upsertPinAudience(
    session: Session,
    input: {
      pageId: string;
      kind: KnowledgePinKind;
      depth: number | null;
      audience: string[];
      createdBy: string;
      now: Date;
      keepDepth?: boolean;
    },
  ): Promise<{ pin: KnowledgePin; changed: boolean }> {
    const { pageId, kind, audience, now } = input;
    const pins = await this.#c('pins');
    const existing = await pins.findOne({ pageId, kind }, { ...noProjection, session });
    if (!existing) {
      const doc = {
        id: createKnowledgeUlid(),
        pageId,
        kind,
        ...(input.depth === null ? {} : { depth: input.depth }),
        audience: [...new Set(audience)],
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await pins.insertOne({ ...doc }, { session });
      } catch (error) {
        if (isDuplicateKey(error)) throw new KnowledgeConflictError(pageId);
        throw error;
      }
      return { pin: toPin(doc), changed: true };
    }
    const current = (existing.audience as string[]) ?? [];
    const merged = [...new Set([...current, ...audience])];
    const currentDepth = existing.depth == null ? null : Number(existing.depth);
    const depth = input.keepDepth ? currentDepth : input.depth;
    if (merged.length === current.length && depth === currentDepth) return { pin: toPin(existing), changed: false };
    const updated = await pins.findOneAndUpdate(
      { id: existing.id },
      depth === null
        ? { $set: { audience: merged, updatedAt: now }, $unset: { depth: '' } }
        : { $set: { audience: merged, depth, updatedAt: now } },
      { returnDocument: 'after', projection: { _id: 0 }, session },
    );
    return { pin: toPin(updated!), changed: true };
  }

  async removePinAudience(input: Parameters<KnowledgePageStore['removePinAudience']>[0]): Promise<KnowledgePin | null> {
    return this.#tx(async session => {
      const pins = await this.#c('pins');
      const existing = await pins.findOne(
        { pageId: input.pageId, kind: input.kind ?? 'page' },
        { ...noProjection, session },
      );
      if (!existing) return null;
      const current = (existing.audience as string[]) ?? [];
      const remaining = current.filter(entry => !input.audience.includes(entry));
      if (remaining.length === current.length) return toPin(existing);
      const now = new Date();
      let pin: KnowledgePin | null = null;
      if (remaining.length === 0) {
        await pins.deleteOne({ id: existing.id }, { session });
      } else {
        const updated = await pins.findOneAndUpdate(
          { id: existing.id },
          { $set: { audience: remaining, updatedAt: now } },
          { returnDocument: 'after', projection: { _id: 0 }, session },
        );
        pin = toPin(updated!);
      }
      const page = await this.#page(input.pageId, session);
      await this.#log(session, {
        action: 'pin-removed',
        scopeId: page?.scopeId ?? input.pageId,
        pageId: input.pageId,
        provenance: { author: input.removedBy },
        at: now,
      });
      return pin;
    });
  }

  async getPages(input: { ids: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    if (!input.ids.length) return [];
    const rows = await (
      await this.#c('pages')
    )
      .find({ id: { $in: [...new Set(input.ids)] }, ...live, ...this.#pageCeiling(input.read) }, noProjection)
      .toArray();
    if (input.read === 'all') return rows.map(toPage);
    const read = input.read;
    const scopeIds = [...new Set(rows.map(row => String(row.scopeId)))];
    const readable = new Set<string>();
    const any = this.#readableClauses(read);
    if (scopeIds.length && any.length) {
      const scopes = await (
        await this.#c('pages')
      )
        .find({ id: { $in: scopeIds }, isScope: true, $or: any }, { projection: { _id: 0, id: 1 } })
        .toArray();
      for (const scope of scopes) readable.add(String(scope.id));
    }
    return rows.filter(row => readable.has(String(row.scopeId))).map(toPage);
  }

  async listPins(input: {
    audience: string[] | 'all';
    read: KnowledgeReadScope;
    kind?: KnowledgePinKind;
    pageIds?: string[];
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<{ pins: KnowledgeListedPin[]; nextCursor?: string; total?: number }> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const ids = await this.#readable(input.read);
    const match: Filter<Document> = {};
    if (input.audience !== 'all') match.audience = { $in: input.audience };
    if (input.kind) match.kind = input.kind;
    if (input.pageIds) match.pageId = { $in: input.pageIds };
    // Page exclusions and the body check concern page pins; a listing pin stands for the tree below.
    const pageOnly: Document[] = [];
    if (input.read !== 'all' && input.read.visiblePageIds)
      pageOnly.push({ $or: [{ 'page.isScope': true }, { pageId: { $in: input.read.visiblePageIds } }] });
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      pageOnly.push({
        $or: [
          { 'page.isScope': false },
          { pageId: { $in: published } },
          { 'page.address': { $in: legacy } },
          { 'page.address': { $nin: routed }, 'page.declaration': { $nin: routed } },
        ],
      });
    }
    if (input.excludePageIds?.length) {
      pageOnly.push({ $or: [{ kind: { $ne: 'page' } }, { pageId: { $nin: input.excludePageIds } }] });
    }
    if (input.withBody) pageOnly.push({ $or: [{ kind: { $ne: 'page' } }, { 'page.body': { $regex: '\\S' } }] });
    const pins = await this.#c('pins');
    // Every condition except the cursor and the limit, so `total` counts the same pins.
    const base: Document[] = [
      { $match: match },
      {
        $lookup: {
          from: MONGO_KNOWLEDGE_PAGES_COLLECTIONS.pages,
          localField: 'pageId',
          foreignField: 'id',
          as: 'page',
        },
      },
      {
        $match: {
          'page.deletedAt': { $exists: false },
          ...(ids === null ? {} : { 'page.scopeId': { $in: ids } }),
          ...(pageOnly.length ? { $and: pageOnly } : {}),
        },
      },
    ];
    const pageMatch: Document[] = [];
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor);
      const at = new Date(createdAt);
      pageMatch.push({ $match: { $or: [{ createdAt: { $lt: at } }, { createdAt: at, id: { $lt: id } }] } });
    }
    const rows = await pins
      .aggregate([
        ...base,
        ...pageMatch,
        { $addFields: { pageName: { $arrayElemAt: ['$page.name', 0] } } },
        { $project: { _id: 0, page: 0 } },
        { $sort: { createdAt: -1, id: -1 } },
        { $limit: limit + 1 },
      ])
      .toArray();
    let total: number | undefined;
    if (input.count) {
      const counted = await pins.aggregate([...base, { $count: 'total' }]).toArray();
      total = Number(counted[0]?.total ?? 0);
    }
    const listed = rows.slice(0, limit).map(toListedPin);
    const last = listed[listed.length - 1];
    return {
      pins: listed,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor([last.createdAt.toISOString(), last.id]) } : {}),
      ...(total === undefined ? {} : { total }),
    };
  }
}
