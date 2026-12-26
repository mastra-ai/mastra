import type { DurableObjectStorage, SqlStorage, SqlStorageValue } from '@cloudflare/workers-types';
import { MastraBase } from '@mastra/core/base';
import { MastraError, ErrorDomain, ErrorCategory } from '@mastra/core/error';
import {
  createStorageErrorId,
  getDefaultValue,
  getSqlType,
  isRunFenceConflictError,
  TABLE_WORKFLOW_SNAPSHOT,
} from '@mastra/core/storage';
import type { TABLE_NAMES, StorageColumn } from '@mastra/core/storage';

import { deserializeValue } from '../domains/utils';
import { createSqlBuilder } from '../sql-builder';
import type { SqlParam, SqlQueryOptions } from '../sql-builder';
import type { Row, Statement, TransactionBody } from '../transactions/plan';
import { executeFenced, readRunFence, runFenceGuard, throwUnlessCurrent } from './run-fencing';
import type { RunFenceCheck } from './run-fencing';

/** Where a store keeps its data. */
export type DOConnection =
  | {
      /** `ctx.storage` of a Durable Object with SQLite storage */
      storage: DurableObjectStorage;
      // Tagged here too: editors strike a property through only when every member of the union deprecates it.
      /** @deprecated Pass `storage: ctx.storage`. */
      sql?: undefined;
    }
  | {
      /**
       * `ctx.storage.sql` of a Durable Object
       * @deprecated Pass `storage: ctx.storage`. The SQL API alone has no transactions, so pending signals, storage v2
       * and evented workflows stay off.
       */
      sql: SqlStorage;
      storage?: undefined;
    };

export type DODBConfig = DOConnection & { tablePrefix?: string };

/**
 * Configuration for standalone domain usage with Durable Objects.
 */
export type DODomainConfig = DODBConfig;

export class DODB extends MastraBase {
  private sql: SqlStorage;
  private storage?: DurableObjectStorage;
  private tablePrefix: string;

  constructor(config: DODBConfig) {
    super({
      component: 'STORAGE',
      name: 'DO_DB',
    });
    this.storage = config.storage;
    this.sql = config.storage?.sql ?? config.sql!;
    this.tablePrefix = config.tablePrefix || '';
  }

  /** Whether several statements can be written all or nothing, which takes `ctx.storage`. */
  get atomic(): boolean {
    return !!this.storage;
  }

  private run({ sql, params }: Statement): Row[] {
    return this.sql.exec<Record<string, SqlStorageValue>>(sql, ...this.formatSqlParams(params)).toArray();
  }

  /**
   * Runs `body` and writes its plan in one transaction, behind `check`'s fence. The transaction is synchronous, so no
   * other request of this object runs between what the body reads and what it writes, and the plan's guards aren't
   * needed. An error rolls it back.
   */
  async transact<T>(check: RunFenceCheck | undefined, body: () => TransactionBody<T>): Promise<T> {
    if (!this.storage) throw new Error('This operation needs `storage: ctx.storage` in the store config');
    return this.storage.transactionSync(() => {
      if (check) {
        const [row] = this.run(readRunFence(check));
        throwUnlessCurrent(check, row);
      }
      const steps = body();
      let step = steps.next();
      while (!step.done) step = steps.next(step.value.map(statement => this.run(statement)));
      const { statements = [], result } = step.value;
      return result(statements.map(statement => this.run(statement)));
    });
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    // Validate table and column names against SQL injection
    const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
    if (!identifierPattern.test(table)) {
      throw new Error(`Invalid table name: ${table}`);
    }
    if (!identifierPattern.test(column)) {
      throw new Error(`Invalid column name: ${column}`);
    }
    if (this.tablePrefix && !identifierPattern.test(this.tablePrefix)) {
      throw new Error(`Invalid table prefix: ${this.tablePrefix}`);
    }

    // Handle both prefixed and non-prefixed table names
    const fullTableName = table.startsWith(this.tablePrefix) ? table : `${this.tablePrefix}${table}`;
    const sql = `PRAGMA table_info(${fullTableName});`;
    const result = await this.executeQuery({ sql, params: [] });
    if (!result || !Array.isArray(result)) return false;
    return result.some((col: Record<string, unknown>) => col.name === column || col.name === column.toLowerCase());
  }

  getTableName(tableName: TABLE_NAMES): string {
    return `${this.tablePrefix}${tableName}`;
  }

  private formatSqlParams(params: SqlParam[]): (string | number | null)[] {
    // SqlStorage binds no booleans.
    return params.map(p => (typeof p === 'boolean' ? Number(p) : (p ?? null)));
  }

  /**
   * Execute a SQL query using Durable Objects SqlStorage.
   * SqlStorage.exec() is synchronous but we wrap in Promise for interface compatibility.
   */
  /**
   * Delete up to `limit` rows keyed by `runId` whose epoch-ms `column` is older
   * than `cutoff`. Used to prune the run fencing tables.
   */
  async pruneRunRows({
    tableName,
    column,
    cutoff,
    limit,
  }: {
    tableName: TABLE_NAMES;
    column: string;
    cutoff: number;
    limit: number;
  }): Promise<number> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) {
      throw new Error(`Invalid retention identifier: ${tableName}.${column}`);
    }
    const table = this.getTableName(tableName);
    const rows = (await this.executeQuery({
      sql: `DELETE FROM ${table} WHERE runId IN (
        SELECT runId FROM ${table} WHERE ${column} < ? ORDER BY ${column} LIMIT ?
      ) RETURNING runId`,
      params: [cutoff, limit],
    })) as Record<string, unknown>[] | null;
    return Array.isArray(rows) ? rows.length : 0;
  }

  async executeQuery(options: SqlQueryOptions): Promise<Record<string, unknown>[] | Record<string, unknown> | null> {
    const { sql, params = [], first = false } = options;

    try {
      const formattedParams = this.formatSqlParams(params);
      // SqlStorage.exec() is synchronous and returns a SqlStorageCursor
      const cursor = this.sql.exec(sql, ...formattedParams);

      if (first) {
        const rows = cursor.toArray();
        return rows[0] || null;
      }

      return cursor.toArray();
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'QUERY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { sql },
        },
        error,
      );
    }
  }

  private async getTableColumns(tableName: string): Promise<{ name: string; type: string }[]> {
    // Validate table name to prevent SQL injection
    const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
    if (!identifierPattern.test(tableName)) {
      this.logger.warn(`Invalid table name in getTableColumns: ${tableName}`);
      return [];
    }

    try {
      const sql = `PRAGMA table_info(${tableName})`;
      const result = await this.executeQuery({ sql });

      if (!result || !Array.isArray(result)) {
        return [];
      }

      return result.map(row => ({
        name: row.name as string,
        type: row.type as string,
      }));
    } catch (error) {
      this.logger.warn(`Failed to get table columns for ${tableName}:`, error);
      return [];
    }
  }

  private serializeValue(value: unknown): unknown {
    if (value === null || value === undefined) {
      return null;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value === 'object') {
      return JSON.stringify(value);
    }
    return value;
  }

  protected getSqlType(type: StorageColumn['type']): string {
    switch (type) {
      case 'bigint':
        return 'INTEGER'; // SQLite uses INTEGER for all integer sizes
      case 'jsonb':
        return 'TEXT'; // Store JSON as TEXT in SQLite
      case 'boolean':
        return 'INTEGER'; // SQLite uses 0/1 for booleans
      default:
        return getSqlType(type);
    }
  }

  protected getDefaultValue(type: StorageColumn['type']): string {
    return getDefaultValue(type);
  }

  async createTable({
    tableName,
    schema,
    compositePrimaryKey,
  }: {
    tableName: TABLE_NAMES;
    schema: Record<string, StorageColumn>;
    compositePrimaryKey?: string[];
  }): Promise<void> {
    try {
      const fullTableName = this.getTableName(tableName);

      // Build SQL columns from schema
      const columnDefinitions = Object.entries(schema).map(([colName, colDef]) => {
        const type = this.getSqlType(colDef.type);
        const nullable = colDef.nullable === false ? 'NOT NULL' : '';
        const primaryKey = colDef.primaryKey ? 'PRIMARY KEY' : '';
        return `${colName} ${type} ${nullable} ${primaryKey}`.trim();
      });

      // Add table-level constraints if needed
      const tableConstraints: string[] = [];
      if (tableName === TABLE_WORKFLOW_SNAPSHOT) {
        tableConstraints.push('UNIQUE (workflow_name, run_id)');
      }
      if (compositePrimaryKey) {
        tableConstraints.push(`PRIMARY KEY (${compositePrimaryKey.join(', ')})`);
      }

      const query = createSqlBuilder().createTable(fullTableName, columnDefinitions, tableConstraints);
      const { sql, params } = query.build();
      await this.executeQuery({ sql, params });
      this.logger.debug(`Created table ${fullTableName}`);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'CREATE_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async clearTable({ tableName }: { tableName: TABLE_NAMES }): Promise<void> {
    try {
      const fullTableName = this.getTableName(tableName);
      const query = createSqlBuilder().delete(fullTableName);
      const { sql, params } = query.build();
      await this.executeQuery({ sql, params });
      this.logger.debug(`Cleared table ${fullTableName}`);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'CLEAR_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async dropTable({ tableName }: { tableName: TABLE_NAMES }): Promise<void> {
    try {
      const fullTableName = this.getTableName(tableName);
      const sql = `DROP TABLE IF EXISTS ${fullTableName}`;
      await this.executeQuery({ sql });
      this.logger.debug(`Dropped table ${fullTableName}`);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'DROP_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async alterTable(args: {
    tableName: TABLE_NAMES;
    schema: Record<string, StorageColumn>;
    ifNotExists: string[];
  }): Promise<void> {
    // Validate identifier pattern
    const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

    try {
      const fullTableName = this.getTableName(args.tableName);

      // Validate full table name (may include prefix)
      if (!identifierPattern.test(fullTableName)) {
        throw new Error(`Invalid table name: ${fullTableName}`);
      }

      const existingColumns = await this.getTableColumns(fullTableName);
      const existingColumnNames = new Set(existingColumns.map(col => col.name));

      for (const [columnName, column] of Object.entries(args.schema)) {
        // Validate column name before using in SQL
        if (!identifierPattern.test(columnName)) {
          throw new Error(`Invalid column name: ${columnName}`);
        }

        if (!existingColumnNames.has(columnName) && args.ifNotExists.includes(columnName)) {
          const sqlType = this.getSqlType(column.type);
          // Nullable columns start out NULL; a type default would give existing rows a value they never had.
          const defaultValue = column.nullable ? 'DEFAULT NULL' : this.getDefaultValue(column.type);
          const sql = `ALTER TABLE ${fullTableName} ADD COLUMN ${columnName} ${sqlType} ${defaultValue}`;
          try {
            await this.executeQuery({ sql });
            this.logger.debug(`Added column ${columnName} to table ${fullTableName}`);
          } catch (error) {
            // Another store in this object can add the column between the check above and this statement.
            if (!/duplicate column name/i.test(String(error))) throw error;
          }
        }
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'ALTER_TABLE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName: args.tableName },
        },
        error,
      );
    }
  }

  async insert({ tableName, record }: { tableName: TABLE_NAMES; record: Record<string, unknown> }): Promise<void> {
    try {
      const fullTableName = this.getTableName(tableName);
      const processedRecord = await this.processRecord(record);
      const columns = Object.keys(processedRecord);
      const values = Object.values(processedRecord);

      const query = createSqlBuilder().insert(fullTableName, columns, values as SqlParam[]);
      const { sql, params } = query.build();

      await this.executeQuery({ sql, params });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'INSERT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async batchInsert({
    tableName,
    records,
  }: {
    tableName: TABLE_NAMES;
    records: Record<string, unknown>[];
  }): Promise<void> {
    try {
      if (records.length === 0) return;

      const fullTableName = this.getTableName(tableName);
      const processedRecords = await Promise.all(records.map(record => this.processRecord(record)));
      const columns = Object.keys(processedRecords[0] || {});

      // For batch insert, we need to create multiple INSERT statements
      for (const record of processedRecords) {
        const values = Object.values(record);
        const query = createSqlBuilder().insert(fullTableName, columns, values as SqlParam[]);
        const { sql, params } = query.build();
        await this.executeQuery({ sql, params });
      }
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'BATCH_INSERT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async load<R>({
    tableName,
    keys,
    orderBy,
  }: {
    tableName: TABLE_NAMES;
    keys: Record<string, string>;
    orderBy?: { column: string; direction: 'ASC' | 'DESC' };
  }): Promise<R | null> {
    try {
      const fullTableName = this.getTableName(tableName);
      const query = createSqlBuilder().select('*').from(fullTableName);

      // Add WHERE conditions for each key
      let firstKey = true;
      for (const [key, value] of Object.entries(keys)) {
        if (firstKey) {
          query.where(`${key} = ?`, value);
          firstKey = false;
        } else {
          query.andWhere(`${key} = ?`, value);
        }
      }

      // Only apply orderBy if explicitly provided
      if (orderBy) {
        query.orderBy(orderBy.column, orderBy.direction);
      }

      query.limit(1);
      const { sql, params } = query.build();

      const result = await this.executeQuery({ sql, params, first: true });

      if (!result) {
        return null;
      }

      // Deserialize JSON fields
      const deserializedResult: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(result)) {
        deserializedResult[key] = deserializeValue(value);
      }

      return deserializedResult as R;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'LOAD', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
  }

  async processRecord(record: Record<string, unknown>): Promise<Record<string, unknown>> {
    const processed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      processed[key] = this.serializeValue(value);
    }
    return processed;
  }

  /**
   * Upsert multiple records in a batch operation
   * @param tableName The table to insert into
   * @param records The records to insert
   * @param conflictKeys The columns to use for conflict detection (defaults to ['id'])
   * @param check Run fence every upsert must hold; a refused upsert throws and stops the batch
   */
  async batchUpsert({
    tableName,
    records,
    conflictKeys = ['id'],
    check,
  }: {
    tableName: TABLE_NAMES;
    records: Record<string, unknown>[];
    conflictKeys?: string[];
    check?: RunFenceCheck;
  }): Promise<void> {
    if (records.length === 0) return;

    const fullTableName = this.getTableName(tableName);
    const guard = runFenceGuard(check);

    try {
      // Process records in batches for better performance
      const batchSize = 50; // Adjust based on performance testing

      for (let i = 0; i < records.length; i += batchSize) {
        const batch = records.slice(i, i + batchSize);

        const recordsToInsert = batch;

        // For bulk insert, we need to determine the columns from the first record
        if (recordsToInsert.length > 0) {
          const firstRecord = recordsToInsert[0];
          // Ensure firstRecord is not undefined before calling Object.keys
          const columns = Object.keys(firstRecord || {});

          // Create a bulk insert statement
          for (const record of recordsToInsert) {
            // Use type-safe approach to extract values
            const values = columns.map(col => {
              if (!record) return null;
              // Safely access the record properties
              const value = typeof col === 'string' ? record[col as keyof typeof record] : null;
              return this.serializeValue(value);
            });

            const recordToUpsert = columns.reduce<Record<string, string>>((acc, col) => {
              // Don't update conflict keys or createdAt on conflict
              if (col !== 'createdAt' && !conflictKeys.includes(col)) {
                acc[col] = `excluded.${col}`;
              }
              return acc;
            }, {});

            const query = createSqlBuilder().insert(
              fullTableName,
              columns,
              values as SqlParam[],
              conflictKeys,
              recordToUpsert,
              guard,
            );

            await executeFenced(this, check, query.build());
          }
        }

        this.logger.debug(
          `Processed batch ${Math.floor(i / batchSize) + 1} of ${Math.ceil(records.length / batchSize)}`,
        );
      }

      this.logger.debug(`Successfully batch upserted ${records.length} records into ${tableName}`);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_DO', 'BATCH_UPSERT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to batch upsert into ${tableName}: ${error instanceof Error ? error.message : String(error)}`,
          details: { tableName },
        },
        error,
      );
    }
  }
}
