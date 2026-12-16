import { expect, it } from 'vitest';
import { TABLE_SCHEMAS, TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS } from '../../index';

it.each([
  {
    table: TABLE_VAULT_SESSIONS,
    key: 'sessionId',
    nullable: ['projectId', 'environmentId', 'bindingId', 'inactiveReason', 'metadata'],
  },
  { table: TABLE_VAULT_GRANTS, key: 'id', nullable: ['projectId', 'environmentId', 'secretCiphertext', 'revokedAt'] },
])('$table exposes its primary key and nullable columns to storage adapters', ({ table, key, nullable }) => {
  const columns = Object.entries(TABLE_SCHEMAS[table]);
  expect(columns.filter(([, column]) => column.primaryKey).map(([name]) => name)).toEqual([key]);
  expect(TABLE_SCHEMAS[table][key]).toMatchObject({ type: 'text', nullable: false });
  expect(
    columns
      .filter(([, column]) => column.nullable)
      .map(([name]) => name)
      .sort(),
  ).toEqual(nullable.sort());
});
