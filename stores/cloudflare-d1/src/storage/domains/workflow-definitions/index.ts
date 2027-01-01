import { assertNewWorkflowDefinition, parseWorkflowDefinition } from '@internal/core/workflow-storage';
import type {
  CreateWorkflowDefinitionInput,
  ListWorkflowDefinitionsInput,
  ListWorkflowDefinitionsOutput,
  UpdateWorkflowDefinitionInput,
  WorkflowDefinition,
} from '@mastra/core/storage';
import {
  TABLE_WORKFLOW_DEFINITIONS,
  WORKFLOW_DEFINITIONS_SCHEMA,
  WorkflowDefinitionsStorage,
} from '@mastra/core/storage';
import { D1DB, resolveD1Config } from '../../db';
import type { D1DomainConfig } from '../../db';
import { createSqlBuilder } from '../../sql-builder';
import type { SqlParam } from '../../sql-builder';

type Row = Record<string, any>;

/** The columns the store sets itself. */
const OWN_COLUMNS = ['id', 'source', 'createdAt', 'updatedAt'];

/** The columns `input` gives a value for. `null` clears one. */
function givenColumns(input: Row): Record<string, SqlParam> {
  const given: Record<string, SqlParam> = {};
  for (const [column, { type }] of Object.entries(WORKFLOW_DEFINITIONS_SCHEMA)) {
    const value = input[column];
    if (value === undefined || OWN_COLUMNS.includes(column)) continue;
    given[column] = type === 'jsonb' && value !== null ? JSON.stringify(value) : value;
  }
  return given;
}

export class WorkflowDefinitionsStorageD1 extends WorkflowDefinitionsStorage {
  #db: D1DB;
  #table: string;
  #tablePrefix: string;

  constructor(config: D1DomainConfig) {
    super();
    this.#db = new D1DB(resolveD1Config(config));
    this.#table = this.#db.getTableName(TABLE_WORKFLOW_DEFINITIONS);
    this.#tablePrefix = config.tablePrefix ?? '';
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_WORKFLOW_DEFINITIONS,
      schema: WORKFLOW_DEFINITIONS_SCHEMA,
    });
    await this.#db.executeQuery({
      sql: `CREATE INDEX IF NOT EXISTS ${this.#tablePrefix}mastra_workflow_definitions_status_idx ON ${this.#table} (status)`,
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_DEFINITIONS });
  }

  async upsert(input: CreateWorkflowDefinitionInput | UpdateWorkflowDefinitionInput): Promise<WorkflowDefinition> {
    const now = new Date().toISOString();
    const given = { ...givenColumns(input), updatedAt: now };
    const columns = Object.keys(given);

    if (await this.get(input.id)) {
      const update = createSqlBuilder().update(this.#table, columns, Object.values(given)).where('id = ?', input.id);
      const updated = await this.#write(update.build());
      if (!updated) throw new Error(`Failed to update workflow definition "${input.id}".`);
      return updated;
    }

    assertNewWorkflowDefinition(input);
    const record = { status: 'active', ...given, id: input.id, source: 'storage', createdAt: now };
    // Another upsert can create the row after the read above. This one then updates it.
    const overwritten = Object.fromEntries(columns.map(column => [column, `excluded.${column}`]));
    const insert = createSqlBuilder().insert(
      this.#table,
      Object.keys(record),
      Object.values(record),
      ['id'],
      overwritten,
    );
    const created = await this.#write(insert.build());
    if (!created) throw new Error(`Failed to persist workflow definition "${input.id}".`);
    return created;
  }

  async #write({ sql, params }: { sql: string; params: SqlParam[] }): Promise<WorkflowDefinition | null> {
    const rows = (await this.#db.executeQuery({ sql: `${sql} RETURNING *`, params })) as Row[];
    return rows[0] ? parseWorkflowDefinition(rows[0]) : null;
  }

  async get(id: string): Promise<WorkflowDefinition | null> {
    const { sql, params } = createSqlBuilder().select('*').from(this.#table).where('id = ?', id).build();
    const row = (await this.#db.executeQuery({ sql, params, first: true })) as Row | null;
    return row ? parseWorkflowDefinition(row) : null;
  }

  async list(args?: ListWorkflowDefinitionsInput): Promise<ListWorkflowDefinitionsOutput> {
    const query = createSqlBuilder().select('*').from(this.#table);
    if (args?.status) query.whereAnd('status = ?', args.status);
    if (args?.authorId !== undefined) query.whereAnd('authorId = ?', args.authorId);
    const { sql, params } = query.orderBy('updatedAt', 'DESC').build();
    const definitions = ((await this.#db.executeQuery({ sql, params })) as Row[]).map(parseWorkflowDefinition);
    return { definitions, total: definitions.length };
  }

  async delete(id: string): Promise<void> {
    const { sql, params } = createSqlBuilder().delete(this.#table).where('id = ?', id).build();
    await this.#db.executeQuery({ sql, params });
  }
}
