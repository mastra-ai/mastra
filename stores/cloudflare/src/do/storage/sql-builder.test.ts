import { describe, expect, it } from 'vitest';

import { createSqlBuilder } from './sql-builder';

describe('SQL Builder long table names (Durable Objects)', () => {
  // The run-fencing table `mastra_workflow_run_owners` is 26 characters, so any table prefix
  // longer than 37 characters produces a name past PostgreSQL's 63-byte ceiling. SQLite accepts
  // the identifier, so table names must be validated by their character allowlist alone.
  const ownersTable = `${'p'.repeat(39)}mastra_workflow_run_owners`;
  // Deliberately 66 characters, i.e. past the 63-character boundary the old length limit enforced,
  // so the allowlist is proven to reject invalid characters on names that are now accepted.
  const malformedOwnersTable = `${ownersTable};`;

  it('should accept a long table name in from', () => {
    const { sql } = createSqlBuilder().select().from(ownersTable).build();
    expect(sql).toBe(`SELECT * FROM ${ownersTable}`);
  });

  it('should accept a long table name in insert', () => {
    const { sql } = createSqlBuilder().insert(ownersTable, ['id'], [1]).build();
    expect(sql).toBe(`INSERT INTO ${ownersTable} (id) VALUES (?)`);
  });

  it('should accept a long table name in update', () => {
    const { sql } = createSqlBuilder().update(ownersTable, ['generation'], [2]).build();
    expect(sql).toBe(`UPDATE ${ownersTable} SET generation = ?`);
  });

  it('should accept a long table name in delete', () => {
    const { sql } = createSqlBuilder().delete(ownersTable).build();
    expect(sql).toBe(`DELETE FROM ${ownersTable}`);
  });

  it('should accept a long table name in createTable', () => {
    const { sql } = createSqlBuilder().createTable(ownersTable, ['runId TEXT PRIMARY KEY']).build();
    expect(sql).toBe(`CREATE TABLE IF NOT EXISTS ${ownersTable} (runId TEXT PRIMARY KEY)`);
  });

  it('should accept a long table name in createIndex', () => {
    const { sql } = createSqlBuilder().createIndex('idx_owners', ownersTable, 'runId').build();
    expect(sql).toBe(`CREATE INDEX IF NOT EXISTS idx_owners ON ${ownersTable}(runId)`);
  });

  it('should still reject a long table name containing invalid characters in from', () => {
    expect(() => createSqlBuilder().select().from(malformedOwnersTable)).toThrow(/Invalid table name/);
  });

  it('should still reject a long table name containing invalid characters in insert', () => {
    expect(() => createSqlBuilder().insert(malformedOwnersTable, ['id'], [1])).toThrow(/Invalid table name/);
  });

  it('should still reject a long table name containing invalid characters in update', () => {
    expect(() => createSqlBuilder().update(malformedOwnersTable, ['generation'], [2])).toThrow(/Invalid table name/);
  });

  it('should still reject a long table name containing invalid characters in delete', () => {
    expect(() => createSqlBuilder().delete(malformedOwnersTable)).toThrow(/Invalid table name/);
  });

  it('should still reject a long table name containing invalid characters in createTable', () => {
    expect(() => createSqlBuilder().createTable(malformedOwnersTable, ['runId TEXT PRIMARY KEY'])).toThrow(
      /Invalid table name/,
    );
  });

  it('should still reject a long table name containing invalid characters in createIndex', () => {
    expect(() => createSqlBuilder().createIndex('idx_owners', malformedOwnersTable, 'runId')).toThrow(
      /Invalid table name/,
    );
  });

  it('should still enforce the 63-character limit on column names', () => {
    expect(() => createSqlBuilder().insert('users', ['c'.repeat(64)], [1])).toThrow(/Invalid column name/);
  });

  it('should still enforce the 63-character limit on index names', () => {
    expect(() => createSqlBuilder().createIndex('i'.repeat(64), 'users', 'id')).toThrow(/Invalid index name/);
  });
});
