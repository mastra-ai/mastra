/**
 * Child process for runner-kill.test.ts: runs the test migrations and reports each step to the
 * parent over IPC. After the parent lets it continue past its first committed batch, it does the
 * next batch's writes and then hangs inside that transaction until the parent kills it.
 */
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import type { FactoryDataMigration } from '../define.js';
import { runMigrations } from '../runner.js';
import { TEST_SETTINGS_SCHEMA, testMigrations } from './test-fixtures.js';

const url = process.env.KILL_TEST_STORAGE_URL;
if (!url || !process.send) throw new Error('Run this from runner-kill.test.ts.');
const send = (message: Record<string, unknown>) => process.send!(message);

async function open(): Promise<FactoryStorage> {
  if (process.env.KILL_TEST_BACKEND !== 'postgres') return new LibSQLFactoryStorage({ id: 'kill-child', url: url! });
  const { PgFactoryStorage } = await import('@mastra/pg');
  return new PgFactoryStorage({ id: 'kill-child', connectionString: url! });
}

const proceed = new Promise<void>(resolve => process.on('message', message => message === 'continue' && resolve()));
let committed = 0;

const migrations = testMigrations().map(migration => {
  if (migration.kind !== 'data' || migration.scope !== 'project') return migration;
  const backfill: FactoryDataMigration = {
    ...migration,
    async batch(ctx) {
      const next = await migration.batch(ctx);
      if (committed > 0) {
        // What this uncommitted transaction sees, so the parent can prove none of it survives.
        const visible = await ctx.ops.findMany(TEST_SETTINGS_SCHEMA.name, {});
        send({ type: 'in-batch', settingsInBatch: visible.length });
        await new Promise(() => {});
      }
      return next;
    },
  };
  return backfill;
});

await runMigrations({
  storage: await open(),
  migrations,
  mode: 'apply',
  owner: 'kill-child',
  leaseTtlMs: 1_000,
  async afterBatch({ scopeKey }) {
    committed++;
    send({ type: 'committed', scopeKey });
    await proceed;
  },
});
send({ type: 'finished' });
