import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { PG_SEQUENCE_ITEM_CHUNK } from './sequences';
import { KnowledgePG } from '.';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_sequence_batch_test';
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  scopeId = scope.id;
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
  Client.prototype.query = query;
});

/** Statements sent to the database, BEGIN and COMMIT excluded. */
let sent: string[] | null = null;
const query = Client.prototype.query;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  sent?.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
  return (query as (...a: unknown[]) => unknown).apply(this, args);
} as never;

async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  sent = [];
  try {
    await write();
    return sent.filter(text => !/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(text)).length;
  } finally {
    sent = null;
  }
}

async function sequence(key: string) {
  const page = await store.createPage({ parentId: scopeId, key, name: key, provenance });
  await store.sequences!.markSequence({ pageId: page.id });
  return page.id;
}

const items = (n: number, label: string) =>
  Array.from({ length: n }, (_, i) => ({
    externalId: `${label}-${i}`,
    occurredAt: new Date(1_700_000_000_000 + i),
    body: `message ${i}`,
    writtenBy: 'slack',
  }));

/** The sequence lock, then one read and one write per chunk. */
const formula = (n: number) => 1 + 2 * Math.ceil(n / PG_SEQUENCE_ITEM_CHUNK);

describe('PostgreSQL bulk sequence item writes', () => {
  it('caps its chunk at 100 rows, far under the 65,535-parameter limit', () => {
    expect(PG_SEQUENCE_ITEM_CHUNK).toBe(100);
  });

  it.each([PG_SEQUENCE_ITEM_CHUNK - 1, PG_SEQUENCE_ITEM_CHUNK, PG_SEQUENCE_ITEM_CHUNK + 1])(
    'writes %i items in the statements the formula gives',
    async n => {
      const sequenceId = await sequence(`edge-${n}`);
      const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId, items: items(n, 'e') }));
      expect(statements).toBe(formula(n));
      const page = await store.sequences!.listItems({ sequenceId, read: 'all', limit: 100 });
      expect(page.items).toHaveLength(Math.min(n, 100));
    },
  );

  it('writes 200 and 500 items in the formula, where one at a time costs a statement set per item', async () => {
    for (const n of [200, 500]) {
      const sequenceId = await sequence(`bulk-${n}`);
      const statements = await statementsFor(() => store.sequences!.upsertItems({ sequenceId, items: items(n, 'b') }));
      expect(statements).toBe(formula(n));
    }
    expect(formula(200)).toBe(5);
    expect(formula(500)).toBe(11);

    const sequenceId = await sequence('one-at-a-time');
    const single = await statementsFor(async () => {
      for (const item of items(200, 's')) await store.sequences!.upsertItem({ sequenceId, ...item });
    });
    expect(single).toBeGreaterThan(formula(200) * 10);
  });

  it('removes 200 items in the formula', async () => {
    const sequenceId = await sequence('remove');
    await store.sequences!.upsertItems({ sequenceId, items: items(200, 'r') });
    const statements = await statementsFor(() =>
      store.sequences!.removeItems({
        sequenceId,
        items: items(200, 'r').map(({ externalId }) => ({ externalId, writtenBy: 'slack' })),
      }),
    );
    expect(statements).toBe(formula(200));
  });
});
