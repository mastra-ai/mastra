import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LIBSQL_SEQUENCE_ITEM_CHUNK } from './sequences';
import { KnowledgeLibSQL } from '.';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-sequence-batch-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const store = new KnowledgeLibSQL({ client });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  scopeId = scope.id;
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Statements run on write transactions. */
async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const open = client.transaction.bind(client);
  const transaction = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await open(mode);
    const execute = tx.execute.bind(tx);
    tx.execute = (statement => {
      count++;
      return execute(statement);
    }) as typeof tx.execute;
    return tx;
  });
  try {
    await write();
    return count;
  } finally {
    transaction.mockRestore();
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

/** The sequence read, then one read and one write per chunk. */
const formula = (n: number) => 1 + 2 * Math.ceil(n / LIBSQL_SEQUENCE_ITEM_CHUNK);

describe('LibSQL bulk sequence item writes', () => {
  it('derives its chunk from the 999-parameter floor and binds a full chunk', async () => {
    expect(LIBSQL_SEQUENCE_ITEM_CHUNK).toBe(52);
    const sequenceId = await sequence('full-chunk');
    const statements = await statementsFor(() =>
      store.sequences!.upsertItems({ sequenceId, items: items(LIBSQL_SEQUENCE_ITEM_CHUNK, 'full') }),
    );
    expect(statements).toBe(3);
  });

  it.each([LIBSQL_SEQUENCE_ITEM_CHUNK - 1, LIBSQL_SEQUENCE_ITEM_CHUNK, LIBSQL_SEQUENCE_ITEM_CHUNK + 1])(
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
    expect(formula(200)).toBe(9);
    expect(formula(500)).toBe(21);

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
