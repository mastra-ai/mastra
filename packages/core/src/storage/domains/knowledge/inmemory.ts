import type {
  KnowledgeIndexCommit,
  KnowledgeIndexList,
  KnowledgeIndexRead,
  KnowledgeIndexRecord,
} from '@internal/core/knowledge-compat';
import { checkIndexRequest, matchesIndexVersions } from '@internal/core/knowledge-compat';
import type { InMemoryDB } from '../inmemory-db';
import { KNOWLEDGE_STORAGE_CONTRACT_VERSION, KNOWLEDGE_STORAGE_SCHEMA_VERSION, KnowledgeStorage } from './base';
import { InMemoryKnowledgeImportersStorage } from './importers-inmemory';
import { EXTENDED_KNOWLEDGE_LIMITS } from './pages';
import type { KnowledgePageStore } from './pages';
import { InMemoryKnowledgePageStore } from './pages-inmemory';
import { InMemoryKnowledgeSequencesStorage } from './sequences-inmemory';
import { KnowledgeWithdrawalLedger } from './withdrawal-ledger';

/** Page store calls that only read. */
const READ_ONLY = /^(get|list|search|count|find)[A-Z]/;

export class InMemoryKnowledgeStorage extends KnowledgeStorage {
  #ledger?: Map<string, Set<string>>;
  #stage?: Map<string, string[]>;
  override get archiveStage() {
    return {
      init: async () => {
        this.#stage ??= new Map();
      },
      read: async (ns: string) => [...(this.#stage!.get(ns) ?? [])],
      append: async (ns: string, i: number, entry: string) => {
        const prior = this.#stage!.get(ns) ?? [];
        if (prior.length !== i) throw Error('Stale archive checkpoint');
        this.#stage!.set(ns, [...prior, entry]);
      },
    };
  }

  readonly #withdrawals = new KnowledgeWithdrawalLedger({
    init: async () => {
      this.#ledger ??= new Map();
    },
    ready: async () => !!this.#ledger,
    lock: async () => {},
    values: async (kind, key) => [...(this.#ledger!.get(kind + key) ?? [])],
    append: async (kind, key, value) => {
      const values = this.#ledger!.get(kind + key) ?? new Set<string>();
      this.#ledger!.set(kind + key, new Set([...values, value]));
    },
  });
  override archiveSnapshot<T>(read: (tx: KnowledgeStorage) => Promise<T>) {
    return this.transaction(read);
  }
  override async getArchiveMetadata() {
    const pages = this.#pageStore.snapshot(),
      sequences = this.#sequences.snapshot();
    const deleted = [
      ...pages.pages.values(),
      ...pages.notes.values(),
      ...[...sequences.items.values()].filter(item => !item.pageId),
    ].filter(v => v.deletedAt).length;
    const links: Awaited<ReturnType<KnowledgeStorage['getArchiveMetadata']>>['links'] = [];
    for (const [fromPageId, rows] of pages.bodyLinks)
      for (const row of rows) links.push({ ...row, fromPageId, fromItemId: null });
    for (const [key, rows] of sequences.itemLinks) {
      const [fromPageId, fromItemId] = JSON.parse(key);
      for (const row of rows) links.push({ ...row, fromPageId, fromItemId });
    }
    const liveChildren = new Map<string, number>();
    const increment = (id: string) => liveChildren.set(id, (liveChildren.get(id) ?? 0) + 1);
    for (const note of pages.notes.values()) if (!note.deletedAt) increment(note.pageId);
    for (const item of sequences.items.values()) if (!item.deletedAt && !item.pageId) increment(item.sequenceId);
    return { deleted, liveChildren, links };
  }
  override get withdrawals() {
    return this.#rootWithdrawals;
  }
  readonly #rootWithdrawals = new KnowledgeWithdrawalLedger({
    init: () => this.#withdrawals.init(),
    ready: async () => !!this.#ledger,
    lock: async () => {
      throw new Error('Withdrawal requires a transaction');
    },
    values: async () => [],
    append: async () => {
      throw new Error('Withdrawal requires a transaction');
    },
  });

  override get knowledgeLimits() {
    return EXTENDED_KNOWLEDGE_LIMITS;
  }
  #manifest = new Map<string, KnowledgeIndexRecord>();
  override async readIndexRecords(input: KnowledgeIndexRead) {
    checkIndexRequest(input);
    return input.keys.flatMap(key => {
      const row = this.#manifest.get(`${input.namespace}/${key}`);
      return row ? [{ ...row }] : [];
    });
  }
  override async listIndexRecords(input: KnowledgeIndexList) {
    checkIndexRequest(input);
    return [...this.#manifest.keys()]
      .filter(
        id => id.startsWith(`${input.namespace}/${input.prefix}`) && id > `${input.namespace}/${input.after ?? ''}`,
      )
      .sort()
      .slice(0, input.limit)
      .map(id => ({ ...this.#manifest.get(id)! }));
  }
  override async commitIndexRecords(input: KnowledgeIndexCommit) {
    checkIndexRequest(input);
    const rows = input.changes.flatMap(({ key }) => this.#manifest.get(`${input.namespace}/${key}`) ?? []);
    if (!matchesIndexVersions(input, rows)) return false;
    for (const { key, value } of input.changes) {
      const id = `${input.namespace}/${key}`;
      if (value === null) this.#manifest.delete(id);
      else this.#manifest.set(id, { key, value, version: crypto.randomUUID() });
    }
    return true;
  }
  readonly #pageStore = new InMemoryKnowledgePageStore();
  readonly #importers = new InMemoryKnowledgeImportersStorage();
  readonly #sequences = new InMemoryKnowledgeSequencesStorage((id, read) => this.#pageStore.sequencePage(id, read), {
    children: parentId => this.#pageStore.sequenceChildren(parentId),
    reposition: (pageId, position) => this.#pageStore.repositionForSequence(pageId, position),
    logSequenceUpdated: (pageId, provenance) => this.#pageStore.logSequenceUpdated(pageId, provenance),
  });

  override get importers(): InMemoryKnowledgeImportersStorage {
    return this.#importers;
  }

  override get sequences(): InMemoryKnowledgeSequencesStorage {
    return this.#sequences;
  }

  // Schema-4 page store.
  override materializeScope(
    input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return this.#pageStore.materializeScope(input);
  }
  override getScopesByAddress(
    input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return this.#pageStore.getScopesByAddress(input);
  }
  override listChildScopes(
    input: Parameters<KnowledgePageStore['listChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['listChildScopes']> {
    return this.#pageStore.listChildScopes(input);
  }
  override countChildScopes(
    input: Parameters<KnowledgePageStore['countChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['countChildScopes']> {
    return this.#pageStore.countChildScopes(input);
  }
  override getPage(input: Parameters<KnowledgePageStore['getPage']>[0]): ReturnType<KnowledgePageStore['getPage']> {
    return this.#pageStore.getPage(input);
  }
  override getPageParents(
    input: Parameters<KnowledgeStorage['getPageParents']>[0],
  ): ReturnType<KnowledgeStorage['getPageParents']> {
    return this.#pageStore.getPageParents(input);
  }

  override getPageChains(
    input: Parameters<NonNullable<KnowledgeStorage['getPageChains']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPageChains']>> {
    return this.#pageStore.getPageChains(input);
  }

  override getPagesByPaths(
    input: Parameters<NonNullable<KnowledgeStorage['getPagesByPaths']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPagesByPaths']>> {
    return this.#pageStore.getPagesByPaths(input);
  }

  override getPagesAtPaths(
    input: Parameters<NonNullable<KnowledgeStorage['getPagesAtPaths']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPagesAtPaths']>> {
    return this.#pageStore.getPagesAtPaths(input);
  }

  override listPinsByTier(
    input: Parameters<NonNullable<KnowledgeStorage['listPinsByTier']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listPinsByTier']>> {
    return this.#pageStore.listPinsByTier(input);
  }

  override getLastChildPositions(
    input: Parameters<NonNullable<KnowledgeStorage['getLastChildPositions']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getLastChildPositions']>> {
    return this.#pageStore.getLastChildPositions(input);
  }

  override getPageSubtrees(
    input: Parameters<NonNullable<KnowledgeStorage['getPageSubtrees']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['getPageSubtrees']>> {
    return this.#pageStore.getPageSubtrees(input);
  }

  override listNotesByPages(
    input: Parameters<NonNullable<KnowledgeStorage['listNotesByPages']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listNotesByPages']>> {
    return this.#pageStore.listNotesByPages(input);
  }
  override applyPageWrites(
    input: Parameters<NonNullable<KnowledgeStorage['applyPageWrites']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['applyPageWrites']>> {
    // The batch's sequence placements roll back with its pages.
    return this.#savepoint(() => this.#pageStore.applyPageWrites(input));
  }
  override listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return this.#pageStore.listScopeDeclarations();
  }

  override renameScopeDeclaration(
    input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return this.#pageStore.renameScopeDeclaration(input);
  }

  override getPages(input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return this.#pageStore.getPages(input);
  }

  override getPageByPath(
    input: Parameters<KnowledgePageStore['getPageByPath']>[0],
  ): ReturnType<KnowledgePageStore['getPageByPath']> {
    return this.#pageStore.getPageByPath(input);
  }
  override findPagesByNames(
    input: Parameters<NonNullable<KnowledgeStorage['findPagesByNames']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['findPagesByNames']>> {
    return this.#pageStore.findPagesByNames(input);
  }
  override listPageBodyLinkSourcesByRef(
    input: Parameters<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>>[0],
  ): ReturnType<NonNullable<KnowledgeStorage['listPageBodyLinkSourcesByRef']>> {
    return this.#pageStore.listPageBodyLinkSourcesByRef(input);
  }

  override findPagesByName(
    input: Parameters<KnowledgePageStore['findPagesByName']>[0],
  ): ReturnType<KnowledgePageStore['findPagesByName']> {
    return this.#pageStore.findPagesByName(input);
  }
  override listChildPages(
    input: Parameters<KnowledgePageStore['listChildPages']>[0],
  ): ReturnType<KnowledgePageStore['listChildPages']> {
    return this.#pageStore.listChildPages(input);
  }
  override listPages(
    input: Parameters<KnowledgePageStore['listPages']>[0],
  ): ReturnType<KnowledgePageStore['listPages']> {
    return this.#pageStore.listPages(input);
  }
  override createPage(
    input: Parameters<KnowledgePageStore['createPage']>[0],
  ): ReturnType<KnowledgePageStore['createPage']> {
    return this.#pageStore.createPage(input);
  }
  override updatePage(
    input: Parameters<KnowledgePageStore['updatePage']>[0],
  ): ReturnType<KnowledgePageStore['updatePage']> {
    return this.#pageStore.updatePage(input);
  }
  override movePage(input: Parameters<KnowledgePageStore['movePage']>[0]): ReturnType<KnowledgePageStore['movePage']> {
    return this.#pageStore.movePage(input);
  }
  override mergePages(
    input: Parameters<KnowledgePageStore['mergePages']>[0],
  ): ReturnType<KnowledgePageStore['mergePages']> {
    return this.#pageStore.mergePages(input);
  }
  override async lockScopeDeletion(_input: { address: string; scopeId: string }): Promise<void> {}

  override retireScope(input: Parameters<KnowledgePageStore['deletePage']>[0]) {
    return this.#pageStore.retireScope(input);
  }

  override deletePage(
    input: Parameters<KnowledgePageStore['deletePage']>[0],
  ): ReturnType<KnowledgePageStore['deletePage']> {
    return this.#pageStore.deletePage(input);
  }
  override getNote(input: Parameters<KnowledgePageStore['getNote']>[0]): ReturnType<KnowledgePageStore['getNote']> {
    return this.#pageStore.getNote(input);
  }
  override countChildPages(
    input: Parameters<KnowledgePageStore['countChildPages']>[0],
  ): ReturnType<KnowledgePageStore['countChildPages']> {
    return this.#pageStore.countChildPages(input);
  }
  override replacePageBodyLinks(
    input: Parameters<KnowledgePageStore['replacePageBodyLinks']>[0],
  ): ReturnType<KnowledgePageStore['replacePageBodyLinks']> {
    return this.#pageStore.replacePageBodyLinks(input);
  }
  override listPageBodyLinkSources(
    input: Parameters<KnowledgePageStore['listPageBodyLinkSources']>[0],
  ): ReturnType<KnowledgePageStore['listPageBodyLinkSources']> {
    return this.#pageStore.listPageBodyLinkSources(input);
  }
  override countPageLinks(
    input: Parameters<KnowledgePageStore['countPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['countPageLinks']> {
    return this.#pageStore.countPageLinks(input);
  }
  override listPageLinks(
    input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    return this.#pageStore.listPageLinks(input);
  }
  override listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    return this.#pageStore.listItemLinkWindow(input);
  }

  override listItemLinksTo(
    input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    return this.#pageStore.listItemLinksTo(input);
  }
  override countNotes(
    input: Parameters<KnowledgePageStore['countNotes']>[0],
  ): ReturnType<KnowledgePageStore['countNotes']> {
    return this.#pageStore.countNotes(input);
  }

  override listNotes(
    input: Parameters<KnowledgePageStore['listNotes']>[0],
  ): ReturnType<KnowledgePageStore['listNotes']> {
    return this.#pageStore.listNotes(input);
  }
  override listNotesMentioning(
    input: Parameters<KnowledgePageStore['listNotesMentioning']>[0],
  ): ReturnType<KnowledgePageStore['listNotesMentioning']> {
    return this.#pageStore.listNotesMentioning(input);
  }
  override addNote(input: Parameters<KnowledgePageStore['addNote']>[0]): ReturnType<KnowledgePageStore['addNote']> {
    return this.#pageStore.addNote(input);
  }
  override restampNote(
    input: Parameters<KnowledgePageStore['restampNote']>[0],
  ): ReturnType<KnowledgePageStore['restampNote']> {
    return this.#pageStore.restampNote(input);
  }
  override removeNote(
    input: Parameters<KnowledgePageStore['removeNote']>[0],
  ): ReturnType<KnowledgePageStore['removeNote']> {
    return this.#pageStore.removeNote(input);
  }
  override restoreNote(
    input: Parameters<KnowledgePageStore['restoreNote']>[0],
  ): ReturnType<KnowledgePageStore['restoreNote']> {
    return this.#pageStore.restoreNote(input).then(async note => {
      await this.commitIndexRecords({
        namespace: 'knowledgerestores',
        changes: [
          {
            key: 'restore:' + crypto.randomUUID(),
            expected: null,
            value: JSON.stringify({ id: note.id, version: note.version }),
          },
        ],
      });
      return note;
    });
  }
  override searchPages(
    input: Parameters<KnowledgePageStore['searchPages']>[0],
  ): ReturnType<KnowledgePageStore['searchPages']> {
    return this.#pageStore.searchPages(input);
  }
  override listPageActivity(
    input: Parameters<KnowledgePageStore['listPageActivity']>[0],
  ): ReturnType<KnowledgePageStore['listPageActivity']> {
    return this.#pageStore.listPageActivity(input);
  }
  override addPinAudience(
    input: Parameters<KnowledgePageStore['addPinAudience']>[0],
  ): ReturnType<KnowledgePageStore['addPinAudience']> {
    return this.#pageStore.addPinAudience(input);
  }
  override removePinAudience(
    input: Parameters<KnowledgePageStore['removePinAudience']>[0],
  ): ReturnType<KnowledgePageStore['removePinAudience']> {
    return this.#pageStore.removePinAudience(input);
  }
  override listPins(input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return this.#pageStore.listPins(input);
  }

  #transactionTail: Promise<unknown> = Promise.resolve();

  constructor(_config: { db: InMemoryDB }) {
    super();
    this.#pageStore.placement = this.#sequences;
  }

  /**
   * In memory there is no second connection: transactions run one at a time and roll back by
   * restoring a snapshot of pages and importer rows, and a read on this store (or a write from
   * outside the transaction) while one runs sees and shares its state: an outside write made during
   * a transaction that rolls back is rolled back with it. Each store call
   * on the view, and each nested `transaction`, undoes its own writes when it fails.
   */
  override transaction<T>(operation: (tx: KnowledgeStorage) => Promise<T>): Promise<T> {
    const run = this.#transactionTail.then(() => this.#savepoint(() => operation(this.#view())));
    this.#transactionTail = run.catch(() => undefined);
    return run;
  }

  async #savepoint<T>(operation: () => Promise<T>): Promise<T> {
    const stageBefore = this.#stage && new Map(this.#stage);
    const ledgerBefore = this.#ledger && new Map(this.#ledger);
    const manifestBefore = new Map(this.#manifest);
    const before = this.#pageStore.snapshot();
    const importersBefore = this.#importers.snapshot();
    const sequencesBefore = this.#sequences.snapshot();
    try {
      return await operation();
    } catch (error) {
      this.#stage = stageBefore;
      this.#ledger = ledgerBefore;
      this.#manifest = manifestBefore;
      this.#pageStore.restore(before);
      this.#importers.restore(importersBefore);
      this.#sequences.restore(sequencesBefore);
      throw error;
    }
  }

  #view(): KnowledgeStorage {
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (property === 'getStorageIsolationKey') return target.getStorageIsolationKey.bind(target);
        if (property === 'getArchiveMetadata') return target.getArchiveMetadata.bind(target);
        if (property === 'withdrawals') return target.#withdrawals;
        if (property === 'transaction') {
          return <T>(operation: (tx: KnowledgeStorage) => Promise<T>) => target.#savepoint(() => operation(receiver));
        }
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (property === 'readIndexRecords' || property === 'listIndexRecords') return value.bind(target);
        if (property !== 'commitIndexRecords' && !(property in target.#pageStore)) return value;
        // A read changes nothing, so it needs no snapshot to roll back.
        if (typeof property === 'string' && READ_ONLY.test(property)) return value.bind(target);
        return (...args: unknown[]) => target.#savepoint(() => value.apply(target, args));
      },
    });
  }

  async lockEmbeddingSource() {
    // The storage transaction already serializes writers.
  }

  override getCapabilities() {
    return {
      contractVersion: KNOWLEDGE_STORAGE_CONTRACT_VERSION,
      schemaVersion: KNOWLEDGE_STORAGE_SCHEMA_VERSION,
      supportsIndexRecords: true,
      supportsSchemaInspection: true,
      supportsExplicitReset: true,
      supportsPinKinds: true,
      supportsExpectedParent: true,
      supportsTransactions: true,
      supportsActivityDateRange: true,
      supportsItemSearchOptions: true,
      supportsActivityAscending: true,
      pageRecordsV1: true,
      supportsPageRekey: true,
      // Transactions run one at a time. A write made on the store outside any transaction runs at
      // once and is seen by an open one (see `transaction`); `lockPages` doesn't hold it off either,
      // so reading again under the lock would add no isolation from it.
      serializedWriteTransactions: true,
    } as const;
  }

  override async inspectSchema() {
    return { status: 'compatible', schemaVersion: KNOWLEDGE_STORAGE_SCHEMA_VERSION } as const;
  }

  override async dangerouslyReset(): Promise<void> {
    await this.dangerouslyClearAll();
    this.#importers.clearOnReset();
  }

  async dangerouslyClearAll(): Promise<void> {
    this.#manifest.clear();
    this.#pageStore.clear();
    this.#sequences.clear();
  }
}
