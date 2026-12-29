import type {
  CreateWorkflowDefinitionInput,
  ListWorkflowDefinitionsInput,
  ListWorkflowDefinitionsOutput,
  UpdateWorkflowDefinitionInput,
  WorkflowDefinition,
} from '@mastra/core/storage';
import { TABLE_SCHEMAS, TABLE_WORKFLOW_DEFINITIONS, WorkflowDefinitionsStorage } from '@mastra/core/storage';
import { D1DB, resolveD1Config } from '../../db';
import type { D1DomainConfig } from '../../db';
import { createSqlBuilder } from '../../sql-builder';
import type { SqlParam } from '../../sql-builder';

type Row = Record<string, any>;

const JSON_COLUMNS = [
  'metadata',
  'inputSchema',
  'outputSchema',
  'stateSchema',
  'requestContextSchema',
  'graph',
  'schedule',
] as const;
const TEXT_COLUMNS = ['description', 'status', 'authorId'] as const;

function parseJson(row: Row, column: (typeof JSON_COLUMNS)[number]): any {
  if (row[column] == null) return undefined;
  try {
    return JSON.parse(row[column]);
  } catch {
    throw new Error(`Workflow definition row "${row.id}" has malformed JSON in column "${column}".`);
  }
}

function rowToDefinition(row: Row): WorkflowDefinition {
  const inputSchema = parseJson(row, 'inputSchema');
  const outputSchema = parseJson(row, 'outputSchema');
  const graph = parseJson(row, 'graph');
  if (inputSchema === undefined || outputSchema === undefined || graph === undefined) {
    throw new Error(`Workflow definition row "${row.id}" is missing required JSON columns.`);
  }
  const definition: WorkflowDefinition = {
    id: row.id,
    inputSchema,
    outputSchema,
    graph,
    status: row.status,
    source: row.source,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
  if (row.description != null) definition.description = row.description;
  if (row.authorId != null) definition.authorId = row.authorId;
  for (const column of ['metadata', 'stateSchema', 'requestContextSchema'] as const) {
    const value = parseJson(row, column);
    if (value !== undefined) definition[column] = value;
  }
  try {
    const schedule = parseJson(row, 'schedule');
    if (schedule != null) definition.schedule = schedule;
  } catch {
    // Kept as it is: Mastra reports it and still loads the workflow, without a schedule.
    definition.schedule = row.schedule;
  }
  return definition;
}

/** The columns `input` gives a value for. `null` clears one. */
function givenColumns(input: Row): Record<string, SqlParam> {
  const given: Record<string, SqlParam> = {};
  for (const column of TEXT_COLUMNS) {
    if (input[column] !== undefined) given[column] = input[column];
  }
  for (const column of JSON_COLUMNS) {
    if (input[column] !== undefined) given[column] = input[column] === null ? null : JSON.stringify(input[column]);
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
      schema: TABLE_SCHEMAS[TABLE_WORKFLOW_DEFINITIONS],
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

    for (const field of ['inputSchema', 'outputSchema', 'graph'] as const) {
      // `false` is a valid JSON Schema.
      if (input[field] == null)
        throw new Error(`Cannot create workflow definition "${input.id}": ${field} is required.`);
    }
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
    return rows[0] ? rowToDefinition(rows[0]) : null;
  }

  async get(id: string): Promise<WorkflowDefinition | null> {
    const { sql, params } = createSqlBuilder().select('*').from(this.#table).where('id = ?', id).build();
    const row = (await this.#db.executeQuery({ sql, params, first: true })) as Row | null;
    return row ? rowToDefinition(row) : null;
  }

  async list(args?: ListWorkflowDefinitionsInput): Promise<ListWorkflowDefinitionsOutput> {
    const query = createSqlBuilder().select('*').from(this.#table);
    if (args?.status) query.whereAnd('status = ?', args.status);
    if (args?.authorId !== undefined) query.whereAnd('authorId = ?', args.authorId);
    const { sql, params } = query.orderBy('updatedAt', 'DESC').build();
    const definitions = ((await this.#db.executeQuery({ sql, params })) as Row[]).map(rowToDefinition);
    return { definitions, total: definitions.length };
  }

  async delete(id: string): Promise<void> {
    const { sql, params } = createSqlBuilder().delete(this.#table).where('id = ?', id).build();
    await this.#db.executeQuery({ sql, params });
  }
}
