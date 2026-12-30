import type {
  KnowledgeIndexCommit,
  KnowledgeIndexList,
  KnowledgeIndexRead,
  KnowledgeIndexRecord,
} from '@internal/core/knowledge-compat';
import {
  checkIndexRequest,
  matchesIndexVersions,
  INDEX_MANIFEST,
  createKnowledgePagesCoreLoader,
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
} from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import { KnowledgeConflictError, KnowledgeStorage, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import type { KnowledgePageStore, KnowledgeReadScope } from '@mastra/core/storage';

import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import type { MongoDBDomainConfig } from '../../types';
import { MONGO_KNOWLEDGE_PAGES_COLLECTIONS, MongoKnowledgePages } from './pages';

const loadKnowledgePagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));

/** @experimental Knowledge APIs are experimental and may change without notice. */
export class KnowledgeMongoDB extends KnowledgeStorage {
  override async usePlainPageFilter(read: Exclude<KnowledgeReadScope, 'all'>) {
    if (await this.#pages.hasPageRecords()) return false;
    read.plainPagesOnly = true;
    return true;
  }

  protected override checkedProjection<T>(read: KnowledgeReadScope | undefined, result: Promise<T>): Promise<T> {
    // Older core versions have no projection hook. Only ordinary reads can run without it.
    if (!read || read === 'all') return result;
    if (read.plainPagesOnly)
      return result.then(async value => {
        if (await this.#pages.hasPageRecords()) throw new KnowledgeConflictError('page placement');
        return value;
      });
    if (!read.projectionEdges) return result;
    if (!super.checkedProjection)
      return result.then(() => {
        throw new Error('Page projections require a compatible core version.');
      });
    return super.checkedProjection(read, result);
  }

  static readonly MANAGED_COLLECTIONS = [
    ...Object.values(MONGO_KNOWLEDGE_PAGES_COLLECTIONS),
    INDEX_MANIFEST,
    TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
  ];

  readonly #connector: MongoDBConnector;
  readonly #pages: MongoKnowledgePages;
  #supportsExpectedParent = false;

  constructor(config: MongoDBDomainConfig) {
    super();
    this.#connector = resolveMongoDBConfig(config);
    this.#pages = new MongoKnowledgePages({
      connector: this.#connector,
      bounds: async () => {
        const core = await loadKnowledgePagesCore();
        return {
          assertKnowledgePageDescriptionWithinBound: core.assertKnowledgePageDescriptionWithinBound,
          assertKnowledgeNoteTextWithinBound: core.assertKnowledgeNoteTextWithinBound,
        };
      },
    });
  }

  async #manifest() {
    if (!this.#supportsExpectedParent)
      throw new KnowledgeUnsupportedCapabilityError(
        'index records',
        'Knowledge index records require MongoDB transactions.',
      );
    const collection = await this.#connector.getCollection(INDEX_MANIFEST);
    return collection.db.collection<KnowledgeIndexRecord & { _id: string }>(collection.collectionName);
  }
  override async readIndexRecords(input: KnowledgeIndexRead): Promise<KnowledgeIndexRecord[]> {
    checkIndexRequest(input);
    const collection = await this.#manifest();
    const rows = await collection
      .find({ _id: { $in: input.keys.map(key => `${input.namespace}/${key}`) } }, { projection: { _id: 0 } })
      .toArray();
    const byKey = new Map(rows.map(row => [row.key, row]));
    return input.keys.flatMap(key => byKey.get(key) ?? []);
  }
  override async listIndexRecords(input: KnowledgeIndexList): Promise<KnowledgeIndexRecord[]> {
    checkIndexRequest(input);
    const collection = await this.#manifest();
    const start = `${input.namespace}/${input.prefix}`;
    return collection
      .find(
        { _id: { $gte: start, $lt: start + '~', $gt: `${input.namespace}/${input.after ?? ''}` } },
        { projection: { _id: 0 } },
      )
      .sort({ _id: 1 })
      .limit(input.limit)
      .toArray();
  }
  override async commitIndexRecords(input: KnowledgeIndexCommit) {
    checkIndexRequest(input);
    const collection = await this.#manifest();
    return this.#connector.withTransaction(async session => {
      if (!session) throw new KnowledgeUnsupportedCapabilityError('index records');
      const prefix = `${input.namespace}/`;
      // Serialize absent-key checks as well as updates. The lock row is outside the key range.
      await collection.updateOne(
        { _id: prefix },
        { $set: { version: crypto.randomUUID(), key: '', value: '' } },
        { upsert: true, session },
      );
      const rows = await collection
        .find({ _id: { $in: input.changes.map(c => prefix + c.key) } }, { session })
        .toArray();
      if (!matchesIndexVersions(input, rows)) return false;
      if (!input.changes.length) return true;
      await collection.bulkWrite(
        input.changes.map(({ key, value }) => {
          const filter = { _id: prefix + key };
          return value === null
            ? { deleteOne: { filter } }
            : {
                updateOne: { filter, update: { $set: { key, value, version: crypto.randomUUID() } }, upsert: true },
              };
        }),
        { session },
      );
      return true;
    });
  }
  override getCapabilities() {
    return {
      ...super.getCapabilities(),
      schemaVersion: KNOWLEDGE_PAGES_SCHEMA_VERSION,
      supportsSchemaInspection: true,
      supportsExplicitReset: true,
      supportsPinKinds: true,
      pageRecordsV1: coreFeatures.has('knowledge-page-records-v1'),
      supportsIndexRecords: this.#supportsExpectedParent,
      pagePlacementGuard: this.#supportsExpectedParent && coreFeatures.has('knowledge-page-placement-guard'),
      pageProjectionsV1: coreFeatures.has('knowledge-page-projections-v1'),
      supportsExpectedParent: this.#supportsExpectedParent,
    } as const;
  }

  async init(): Promise<void> {
    this.#supportsExpectedParent = false;
    await this.#pages.init();
    this.#supportsExpectedParent = await this.#connector.probeTransactions();
  }

  override async inspectSchema() {
    return this.#pages.inspectSchema();
  }

  override async dangerouslyReset(): Promise<void> {
    await this.#pages.reset();
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#pages.clearAll();
    if (this.#supportsExpectedParent) await (await this.#manifest()).deleteMany({});
  }

  override saveSchemaDefinition(input: Parameters<NonNullable<KnowledgeStorage['saveSchemaDefinition']>>[0]) {
    return this.#pages.saveSchemaDefinition(input);
  }

  override getSchemaDefinition(input: { name: string; fingerprint: string }) {
    return this.#pages.getSchemaDefinition(input);
  }

  override listSchemaDefinitions(input: { name: string }) {
    return this.#pages.listSchemaDefinitions(input);
  }

  override materializeScope(
    input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return this.#pages.materializeScope(input);
  }

  override getScopesByAddress(
    input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return this.#pages.getScopesByAddress(input);
  }

  override listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return this.#pages.listScopeDeclarations();
  }

  override renameScopeDeclaration(
    input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return this.#pages.renameScopeDeclaration(input);
  }

  override listChildScopes(
    input: Parameters<KnowledgePageStore['listChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['listChildScopes']> {
    return this.checkedProjection(input.read, this.#pages.listChildScopes(input));
  }

  override countChildScopes(
    input: Parameters<KnowledgePageStore['countChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['countChildScopes']> {
    return this.checkedProjection(input.read, this.#pages.countChildScopes(input));
  }

  override getPages(input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return this.checkedProjection(input.read, this.#pages.getPages(input));
  }

  override getPage(input: Parameters<KnowledgePageStore['getPage']>[0]): ReturnType<KnowledgePageStore['getPage']> {
    return this.checkedProjection(input.read, this.#pages.getPage(input));
  }

  override getPageByPath(
    input: Parameters<KnowledgePageStore['getPageByPath']>[0],
  ): ReturnType<KnowledgePageStore['getPageByPath']> {
    return this.checkedProjection(input.read, this.#pages.getPageByPath(input));
  }

  override findPagesByName(
    input: Parameters<KnowledgePageStore['findPagesByName']>[0],
  ): ReturnType<KnowledgePageStore['findPagesByName']> {
    return this.checkedProjection(input.read, this.#pages.findPagesByName(input));
  }

  override listChildPages(
    input: Parameters<KnowledgePageStore['listChildPages']>[0],
  ): ReturnType<KnowledgePageStore['listChildPages']> {
    return this.checkedProjection(input.read, this.#pages.listChildPages(input));
  }

  override listPages(
    input: Parameters<KnowledgePageStore['listPages']>[0],
  ): ReturnType<KnowledgePageStore['listPages']> {
    return this.checkedProjection(input.read, this.#pages.listPages(input));
  }

  override createPage(
    input: Parameters<KnowledgePageStore['createPage']>[0],
  ): ReturnType<KnowledgePageStore['createPage']> {
    return this.#pages.createPage(input);
  }

  override updatePage(
    input: Parameters<KnowledgePageStore['updatePage']>[0],
  ): ReturnType<KnowledgePageStore['updatePage']> {
    return this.#pages.updatePage(input);
  }

  override movePage(input: Parameters<KnowledgePageStore['movePage']>[0]): ReturnType<KnowledgePageStore['movePage']> {
    return this.#pages.movePage(input);
  }

  override mergePages(
    input: Parameters<KnowledgePageStore['mergePages']>[0],
  ): ReturnType<KnowledgePageStore['mergePages']> {
    return this.#pages.mergePages(input);
  }

  override deletePage(
    input: Parameters<KnowledgePageStore['deletePage']>[0],
  ): ReturnType<KnowledgePageStore['deletePage']> {
    return this.#pages.deletePage(input);
  }

  override getNote(input: Parameters<KnowledgePageStore['getNote']>[0]): ReturnType<KnowledgePageStore['getNote']> {
    return this.checkedProjection(input.read, this.#pages.getNote(input));
  }

  override listNotes(
    input: Parameters<KnowledgePageStore['listNotes']>[0],
  ): ReturnType<KnowledgePageStore['listNotes']> {
    return this.checkedProjection(input.read, this.#pages.listNotes(input));
  }

  override get routes() {
    return this.#pages.routes;
  }

  override replacePageBodyLinks(
    input: Parameters<KnowledgePageStore['replacePageBodyLinks']>[0],
  ): ReturnType<KnowledgePageStore['replacePageBodyLinks']> {
    return this.#pages.replacePageBodyLinks(input);
  }

  override listPageBodyLinkSources(
    input: Parameters<KnowledgePageStore['listPageBodyLinkSources']>[0],
  ): ReturnType<KnowledgePageStore['listPageBodyLinkSources']> {
    return this.#pages.listPageBodyLinkSources(input);
  }
  override listPageBodyLinkSourcesByRef(
    input: Parameters<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>> {
    return this.#pages.listPageBodyLinkSourcesByRef(input);
  }

  override countPageLinks(
    input: Parameters<KnowledgePageStore['countPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['countPageLinks']> {
    return this.checkedProjection(input.read, this.#pages.countPageLinks(input));
  }

  override listPageLinks(
    input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    return this.checkedProjection(input.read, this.#pages.listPageLinks(input));
  }

  override countChildPages(
    input: Parameters<KnowledgePageStore['countChildPages']>[0],
  ): ReturnType<KnowledgePageStore['countChildPages']> {
    return this.checkedProjection(input.read, this.#pages.countChildPages(input));
  }

  override listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    return this.checkedProjection(input.read, this.#pages.listItemLinkWindow(input));
  }

  override listItemLinksTo(
    input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    return this.checkedProjection(input.read, this.#pages.listItemLinksTo(input));
  }

  override countNotes(
    input: Parameters<KnowledgePageStore['countNotes']>[0],
  ): ReturnType<KnowledgePageStore['countNotes']> {
    return this.checkedProjection(input.read, this.#pages.countNotes(input));
  }

  override listNotesMentioning(
    input: Parameters<KnowledgePageStore['listNotesMentioning']>[0],
  ): ReturnType<KnowledgePageStore['listNotesMentioning']> {
    return this.checkedProjection(input.read, this.#pages.listNotesMentioning(input));
  }

  override addNote(input: Parameters<KnowledgePageStore['addNote']>[0]): ReturnType<KnowledgePageStore['addNote']> {
    return this.#pages.addNote(input);
  }

  override restampNote(
    input: Parameters<KnowledgePageStore['restampNote']>[0],
  ): ReturnType<KnowledgePageStore['restampNote']> {
    return this.#pages.restampNote(input);
  }

  override removeNote(
    input: Parameters<KnowledgePageStore['removeNote']>[0],
  ): ReturnType<KnowledgePageStore['removeNote']> {
    return this.#pages.removeNote(input);
  }

  override restoreNote(
    input: Parameters<KnowledgePageStore['restoreNote']>[0],
  ): ReturnType<KnowledgePageStore['restoreNote']> {
    return this.#pages.restoreNote(input);
  }

  override searchPages(
    input: Parameters<KnowledgePageStore['searchPages']>[0],
  ): ReturnType<KnowledgePageStore['searchPages']> {
    return this.checkedProjection(input.read, this.#pages.searchPages(input));
  }

  override listPageActivity(
    input: Parameters<KnowledgePageStore['listPageActivity']>[0],
  ): ReturnType<KnowledgePageStore['listPageActivity']> {
    return this.checkedProjection(input.read, this.#pages.listPageActivity(input));
  }

  override addPinAudience(
    input: Parameters<KnowledgePageStore['addPinAudience']>[0],
  ): ReturnType<KnowledgePageStore['addPinAudience']> {
    return this.#pages.addPinAudience(input);
  }

  override removePinAudience(
    input: Parameters<KnowledgePageStore['removePinAudience']>[0],
  ): ReturnType<KnowledgePageStore['removePinAudience']> {
    return this.#pages.removePinAudience(input);
  }

  override listPins(input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return this.checkedProjection(input.read, this.#pages.listPins(input));
  }
}
