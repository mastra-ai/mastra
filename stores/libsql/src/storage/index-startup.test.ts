import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ChannelsLibSQL } from './domains/channels';
import { DatasetsLibSQL } from './domains/datasets';
import { ExperimentsLibSQL } from './domains/experiments';
import { MemoryLibSQL } from './domains/memory';
import { NotificationsLibSQL } from './domains/notifications';
import { SchedulesLibSQL } from './domains/schedules';
import { WorkflowsLibSQL } from './domains/workflows';
import { LibSQLStore } from './index';

let dir: string;
let url: string;
let writer: ReturnType<typeof createClient>;
let reader: ReturnType<typeof createClient>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'index-startup-'));
  url = `file:${join(dir, 'test.db')}`;
  writer = createClient({ url, timeout: 25 });
  await writer.execute('PRAGMA journal_mode=WAL');
  await writer.execute('CREATE TABLE probe(n INTEGER)');
  reader = createClient({ url, timeout: 25 });
});

afterEach(() => {
  reader.close();
  writer.close();
  rmSync(dir, { recursive: true, force: true });
});

const domains = [
  ['ChannelsLibSQL', ChannelsLibSQL, 'idx_channel_installations_webhook'],
  ['DatasetsLibSQL', DatasetsLibSQL, 'idx_dataset_items_dataset_validto'],
  ['ExperimentsLibSQL', ExperimentsLibSQL, 'idx_experiments_datasetid'],
  ['MemoryLibSQL', MemoryLibSQL, 'idx_messages_thread_created_at'],
  ['NotificationsLibSQL', NotificationsLibSQL, 'idx_notifications_thread_status_updated'],
  ['SchedulesLibSQL', SchedulesLibSQL, 'idx_schedules_status_next_fire'],
  ['WorkflowsLibSQL', WorkflowsLibSQL, 'mastra_workflow_runs_name_createdat_idx'],
] as const;

async function underWriterLock(open: () => Promise<void>) {
  const tx = await writer.transaction('write');
  try {
    await tx.execute('INSERT INTO probe VALUES (1)');
    await open();
  } finally {
    await tx.rollback();
  }
}

it.each(domains)('opens %s without a write batch when indexes exist', async (_, Domain) => {
  await new Domain({ client: writer }).init();
  await underWriterLock(() => new Domain({ client: reader, maxRetries: 1, initialBackoffMs: 1 }).init());
});

it.each(domains)('repairs a missing index on %s', async (_, Domain, name) => {
  await new Domain({ client: writer }).init();
  await writer.execute(`DROP INDEX ${name}`);
  await new Domain({ client: reader }).init();
  expect(
    (await reader.execute({ sql: "SELECT name FROM sqlite_master WHERE type='index' AND name=?", args: [name] })).rows,
  ).toHaveLength(1);
});

it('removes a retired experiment index even if all current indexes exist', async () => {
  await new ExperimentsLibSQL({ client: writer }).init();
  await writer.execute('CREATE INDEX idx_experiment_results_exp_item ON probe(n)');
  await new ExperimentsLibSQL({ client: reader }).init();
  expect(
    (await reader.execute("SELECT name FROM sqlite_master WHERE name='idx_experiment_results_exp_item'")).rows,
  ).toHaveLength(0);
});

it('leaves a custom same-name index unchanged', async () => {
  const sql = 'CREATE INDEX idx_messages_thread_created_at ON probe(n)';
  await writer.execute(sql);
  await new MemoryLibSQL({ client: reader }).init();
  expect(
    (await reader.execute("SELECT sql FROM sqlite_master WHERE name='idx_messages_thread_created_at'")).rows[0]?.sql,
  ).toBe(sql);
});

it('lets two connections create indexes concurrently on first start', async () => {
  await Promise.all([writer, reader].map(client => new ChannelsLibSQL({ client }).init()));
  expect(
    (await reader.execute("SELECT name FROM sqlite_master WHERE name='idx_channel_installations_webhook'")).rows,
  ).toHaveLength(1);
});

it('reopens the whole store while another connection writes', async () => {
  const first = new LibSQLStore({ id: 'first', url });
  await first.init();
  await first.close();
  const next = new LibSQLStore({ id: 'next', url, connectionTimeoutMs: 25, maxRetries: 1, initialBackoffMs: 1 });
  try {
    await underWriterLock(() => next.init());
  } finally {
    await next.close();
  }
});
