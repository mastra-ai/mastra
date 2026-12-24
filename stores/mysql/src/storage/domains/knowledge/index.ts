import {
  knowledgeDefinitionWarning,
  inspectKnowledgePagesSchema,
  legacyKnowledgeTablesToDrop,
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  KNOWLEDGE_RESETTABLE_TABLE_NAMES,
  KNOWLEDGE_STORAGE_CONTRACT_VERSION,
  KNOWLEDGE_STORAGE_SCHEMA_VERSION,
  TABLE_KNOWLEDGE_PAGES,
  TABLE_KNOWLEDGE_PAGES_STATE,
  knowledgeDefinitionSetupWarning,
  TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
} from '@internal/core/knowledge-compat';
import { coreFeatures } from '@mastra/core/features';
import { KnowledgeSchemaResetRequiredError, KnowledgeStorage } from '@mastra/core/storage';
import type { KnowledgePageStore } from '@mastra/core/storage';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

import type { StoreOperationsMySQL } from '../operations';
import { KNOWLEDGE_PAGE_DDL, KNOWLEDGE_PAGE_UPGRADES, MySQLKnowledgePages } from './pages';
import { KNOWLEDGE_SCHEMA_DEFINITIONS_DDL, MySQLKnowledgeSchemaDefinitions } from './schema-definitions';

export class KnowledgeMySQL extends KnowledgeStorage {
  #warnDefinition = knowledgeDefinitionWarning(message => this.logger.warn(message));

  static getSchemaDefinitionsExportDDL(): string[] {
    return [`${KNOWLEDGE_SCHEMA_DEFINITIONS_DDL};`];
  }

  static getExportDDL(): string[] {
    return [...KNOWLEDGE_PAGE_DDL, KNOWLEDGE_SCHEMA_DEFINITIONS_DDL].map(statement => `${statement};`);
  }

  readonly #pool: Pool;
  readonly #pages: MySQLKnowledgePages;
  readonly #definitions: MySQLKnowledgeSchemaDefinitions;

  constructor({ pool }: { pool: Pool; operations: StoreOperationsMySQL }) {
    super();
    this.#pool = pool;
    const rawExecutor = (client: Pick<Pool, 'query'> | Pick<PoolConnection, 'query'>) => ({
      async execute(statement: { sql: string; args?: (string | number | null)[] }) {
        const [result] = await client.query(statement.sql, statement.args ?? []);
        return { rows: Array.isArray(result) ? (result as RowDataPacket[]) : [] };
      },
    });
    this.#definitions = new MySQLKnowledgeSchemaDefinitions(rawExecutor(pool));
    this.#pages = new MySQLKnowledgePages({
      read: rawExecutor(pool),
      transaction: async operation => {
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          const result = await operation(rawExecutor(connection));
          await connection.commit();
          return result;
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally {
          connection.release();
        }
      },
    });
  }

  override readIndexRecords(input: Parameters<KnowledgeStorage['readIndexRecords']>[0]) {
    return this.#pages.readIndexRecords(input);
  }
  override listIndexRecords(input: Parameters<KnowledgeStorage['listIndexRecords']>[0]) {
    return this.#pages.listIndexRecords(input);
  }
  override commitIndexRecords(input: Parameters<KnowledgeStorage['commitIndexRecords']>[0]) {
    return this.#pages.commitIndexRecords(input);
  }
  override getCapabilities() {
    return {
      contractVersion: KNOWLEDGE_STORAGE_CONTRACT_VERSION,
      schemaVersion: KNOWLEDGE_STORAGE_SCHEMA_VERSION,
      supportsIndexRecords: true,
      supportsSchemaInspection: true,
      supportsExplicitReset: true,
      supportsPinKinds: true,
      pageRecordsV1: coreFeatures.has('knowledge-page-records-v1'),
      supportsExpectedParent: true,
    } as const;
  }

  // Schema-4 page store: delegates to MySQLKnowledgePages.
  async #inspectPages(client: Pick<Pool, 'query'> | Pick<PoolConnection, 'query'> = this.#pool) {
    return inspectKnowledgePagesSchema(await this.#pagesSnapshot(client));
  }

  async #pagesSnapshot(client: Pick<Pool, 'query'> | Pick<PoolConnection, 'query'>) {
    const exec = async (sql: string) => {
      const [rows] = await client.query(sql);
      return rows as RowDataPacket[];
    };
    const tables = await exec(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE 'mastra\\_knowledge\\_%'",
    );
    const tableNames = tables.map(row => String(row.name));
    let schemaVersion: number | undefined;
    if (tableNames.includes(TABLE_KNOWLEDGE_PAGES_STATE)) {
      const state = await exec(`SELECT schemaVersion FROM \`${TABLE_KNOWLEDGE_PAGES_STATE}\` WHERE id = 'knowledge'`);
      if (state[0]) schemaVersion = Number(state[0].schemaVersion);
    }
    return { tableNames, schemaVersion };
  }

  override async inspectSchema() {
    return this.#inspectPages();
  }

  /** Runs the earlier-alpha upgrades under a named lock so processes starting together don't race their ALTERs. */
  async #upgrade(): Promise<void> {
    const connection = await this.#pool.getConnection();
    try {
      await connection.query("SELECT GET_LOCK('mastra_knowledge_upgrade', 60)");
      for (const upgrade of KNOWLEDGE_PAGE_UPGRADES) {
        const [rows] = await connection.query<RowDataPacket[]>(upgrade.needed, upgrade.args);
        if (rows.length > 0) for (const statement of upgrade.apply) await connection.query(statement);
      }
    } finally {
      await connection.query("SELECT RELEASE_LOCK('mastra_knowledge_upgrade')").catch(() => {});
      connection.release();
    }
  }

  override async init(): Promise<void> {
    // DDL commits on its own in MySQL, so a named lock keeps processes starting together from
    // dropping tables another one has just created.
    const connection = await this.#pool.getConnection();
    try {
      const [locked] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK('mastra_knowledge_init', 60) AS ok");
      if (Number(locked[0]?.ok) !== 1) throw new Error('Timed out waiting for the Knowledge schema lock');
      // Knowledge before schema 4 was experimental and is not migrated: drop its tables, rows included.
      const before = await this.#pagesSnapshot(connection);
      for (const table of legacyKnowledgeTablesToDrop(before)) {
        await connection.query(`DROP TABLE IF EXISTS \`${table}\``);
      }
      const inspection = await this.#inspectPages(connection);
      if (inspection.status === 'incompatible-reset-required') throw new KnowledgeSchemaResetRequiredError(inspection);
      // MySQL checks CREATE privileges even for IF NOT EXISTS on an existing table.
      const current = await this.#pagesSnapshot(connection);
      for (const statement of KNOWLEDGE_PAGE_DDL) {
        const table = /^CREATE TABLE IF NOT EXISTS `?(\w+)`? /i.exec(statement)?.[1];
        if (!table || !current.tableNames.includes(table)) await connection.query(statement);
      }
      if (!current.tableNames.includes(TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS)) {
        try {
          await connection.query(KNOWLEDGE_SCHEMA_DEFINITIONS_DDL);
        } catch (error) {
          if (!current.tableNames.includes(TABLE_KNOWLEDGE_PAGES)) throw error;
          this.#warnDefinition(
            knowledgeDefinitionSetupWarning(error, `the SQL from KnowledgeMySQL.getSchemaDefinitionsExportDDL()`),
          );
        }
      }
      await connection.query(
        `INSERT IGNORE INTO \`${TABLE_KNOWLEDGE_PAGES_STATE}\` (id, schemaVersion) VALUES ('knowledge', ?)`,
        [KNOWLEDGE_PAGES_SCHEMA_VERSION],
      );
    } finally {
      await connection.query("SELECT RELEASE_LOCK('mastra_knowledge_init')").catch(() => {});
      connection.release();
    }
    await this.#upgrade();
  }

  override async dangerouslyReset(): Promise<void> {
    for (const table of [
      ...KNOWLEDGE_RESETTABLE_TABLE_NAMES,
      'mastra_knowledge_pin_audiences',
      'mastra_knowledge_page_links',
    ])
      await this.#pool.query(`DROP TABLE IF EXISTS \`${table}\``);
    await this.init();
  }

  override materializeScope(
    input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return this.#pages.materializeScope(input);
  }

  override listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return this.#pages.listScopeDeclarations();
  }

  override renameScopeDeclaration(
    input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return this.#pages.renameScopeDeclaration(input);
  }

  override getScopesByAddress(
    input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return this.#pages.getScopesByAddress(input);
  }

  override listChildScopes(
    input: Parameters<KnowledgePageStore['listChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['listChildScopes']> {
    return this.#pages.listChildScopes(input);
  }

  override countChildScopes(
    input: Parameters<KnowledgePageStore['countChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['countChildScopes']> {
    return this.#pages.countChildScopes(input);
  }

  override getPage(input: Parameters<KnowledgePageStore['getPage']>[0]): ReturnType<KnowledgePageStore['getPage']> {
    return this.#pages.getPage(input);
  }

  override getPageByPath(
    input: Parameters<KnowledgePageStore['getPageByPath']>[0],
  ): ReturnType<KnowledgePageStore['getPageByPath']> {
    return this.#pages.getPageByPath(input);
  }

  override findPagesByName(
    input: Parameters<KnowledgePageStore['findPagesByName']>[0],
  ): ReturnType<KnowledgePageStore['findPagesByName']> {
    return this.#pages.findPagesByName(input);
  }

  override listChildPages(
    input: Parameters<KnowledgePageStore['listChildPages']>[0],
  ): ReturnType<KnowledgePageStore['listChildPages']> {
    return this.#pages.listChildPages(input);
  }

  override listPages(
    input: Parameters<KnowledgePageStore['listPages']>[0],
  ): ReturnType<KnowledgePageStore['listPages']> {
    return this.#pages.listPages(input);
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
    return this.#pages.getNote(input);
  }

  override listNotes(
    input: Parameters<KnowledgePageStore['listNotes']>[0],
  ): ReturnType<KnowledgePageStore['listNotes']> {
    return this.#pages.listNotes(input);
  }

  override countChildPages(
    input: Parameters<KnowledgePageStore['countChildPages']>[0],
  ): ReturnType<KnowledgePageStore['countChildPages']> {
    return this.#pages.countChildPages(input);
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
    return this.#pages.countPageLinks(input);
  }

  override listPageLinks(
    input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    return this.#pages.listPageLinks(input);
  }

  override listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    return this.#pages.listItemLinkWindow(input);
  }

  override listItemLinksTo(
    input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    return this.#pages.listItemLinksTo(input);
  }

  override countNotes(
    input: Parameters<KnowledgePageStore['countNotes']>[0],
  ): ReturnType<KnowledgePageStore['countNotes']> {
    return this.#pages.countNotes(input);
  }

  override listNotesMentioning(
    input: Parameters<KnowledgePageStore['listNotesMentioning']>[0],
  ): ReturnType<KnowledgePageStore['listNotesMentioning']> {
    return this.#pages.listNotesMentioning(input);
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
    return this.#pages.searchPages(input);
  }

  override listPageActivity(
    input: Parameters<KnowledgePageStore['listPageActivity']>[0],
  ): ReturnType<KnowledgePageStore['listPageActivity']> {
    return this.#pages.listPageActivity(input);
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

  override getPages(input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return this.#pages.getPages(input);
  }

  override listPins(input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return this.#pages.listPins(input);
  }

  override async dangerouslyClearAll(): Promise<void> {
    await this.#pages.clearAll();
    await this.#definitions.clear();
  }

  override async saveSchemaDefinition(input: Parameters<NonNullable<KnowledgeStorage['saveSchemaDefinition']>>[0]) {
    const saved = await this.#definitions.save(input);
    if (!saved) this.#warnDefinition();
    return saved;
  }

  override getSchemaDefinition(input: { name: string; fingerprint: string }) {
    return this.#definitions.get(input);
  }

  override listSchemaDefinitions(input: { name: string }) {
    return this.#definitions.list(input);
  }
}
