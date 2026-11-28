import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { ApprovalRepository, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { createDatabaseStorage } from '../src/mastra/storage.ts';

const platform = { MASTRA_ENVIRONMENT_ID: 'test-environment' };
const tursoToken = 'SYNTHETIC_TURSO_TOKEN_CANARY';
const postgresPassword = 'SYNTHETIC_POSTGRES_PASSWORD_CANARY';
const turso = { TURSO_DATABASE_URL: 'https://db.example.test', TURSO_AUTH_TOKEN: tursoToken };
const postgres = { DATABASE_URL: `postgresql://test:${postgresPassword}@db.example.test/approvals?sslmode=require` };

test('explicit selection wins and one usable managed configuration is auto-detected', async t => {
  for (const [env, dialect] of [
    [{ ...platform, ...turso, ...postgres, DATABASE_PROVIDER: 'turso' }, 'libsql'],
    [{ ...platform, ...turso, ...postgres, DATABASE_PROVIDER: 'neon' }, 'postgres'],
    [{ ...platform, ...turso, ...postgres, DATABASE_PROVIDER: 'postgres' }, 'postgres'],
    [{ ...platform, ...turso, DATABASE_URL: 'invalid' }, 'libsql'],
    [{ ...platform, ...postgres, TURSO_DATABASE_URL: turso.TURSO_DATABASE_URL, DATABASE_PROVIDER: '' }, 'postgres'],
  ] as const) {
    const storage = createDatabaseStorage(env);
    t.after(() => storage.close());
    assert.equal(storage.authDatabase?.().dialect, dialect);
    assert.ok(storage.getMastraStorage().stores?.workflows);
    assert.ok(storage.getMastraStorage().stores?.memory);
    assert.ok(storage.getMastraStorage().stores?.knowledge);
  }
});

test('configuration errors name variables and never echo credential values', () => {
  const invalidDatabaseUrl = 'SYNTHETIC_INVALID_DATABASE_URL_CANARY';
  const invalidProvider = 'SYNTHETIC_INVALID_PROVIDER_CANARY';
  const redisUrl = 'SYNTHETIC_REDIS_URL_CANARY';
  const scenarios = [
    [{ ...platform, ...turso, ...postgres }, /DATABASE_PROVIDER explicitly/, [tursoToken, postgresPassword]],
    [
      { ...platform, ...postgres, DATABASE_PROVIDER: 'turso' },
      /TURSO_DATABASE_URL.*TURSO_AUTH_TOKEN/,
      [postgresPassword],
    ],
    [{ TURSO_AUTH_TOKEN: tursoToken }, /Missing database variables: TURSO_DATABASE_URL/, [tursoToken]],
    [{ TURSO_DATABASE_URL: turso.TURSO_DATABASE_URL }, /Missing database variables: TURSO_AUTH_TOKEN/, []],
    ...['file::memory:', 'file:%3Amemory%3A', 'file:temp.db?mode=memory', 'file:%3Amemory%3A%3Fcache=shared'].map(
      url => [{ DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: url }, /persistent file/, []] as const,
    ),
    [{ DATABASE_PROVIDER: 'neon' }, /Missing database variables: DATABASE_URL/, []],
    [{ DATABASE_URL: invalidDatabaseUrl }, /Invalid database variables: DATABASE_URL/, [invalidDatabaseUrl]],
    [{ DATABASE_PROVIDER: invalidProvider }, /Set DATABASE_PROVIDER/, [invalidProvider]],
    [{ DATABASE_PROVIDER: 'redis', REDIS_URL: redisUrl }, /Redis lacks.*approval storage/, [redisUrl]],
    [{ ...platform, REDIS_URL: redisUrl }, /Redis lacks.*approval storage/, [redisUrl]],
    [{ ...platform, MASTRA_STORAGE_URL: 'file:./mastra.db' }, /No managed database configured/, []],
    [
      { ...platform, ...postgres, DATABASE_PROVIDER: 'local' },
      /DATABASE_PROVIDER=local.*outside Mastra Platform/,
      [postgresPassword],
    ],
  ] as const;
  for (const [env, expected, canaries] of scenarios) {
    assert.throws(
      () => createDatabaseStorage(env),
      error =>
        error instanceof Error &&
        expected.test(error.message) &&
        canaries.every(
          canary => !inspect(error, { depth: null, maxArrayLength: null, maxStringLength: null }).includes(canary),
        ),
    );
  }
});

test('local mode reopens a database created with the legacy setting and keeps the approval rows', async t => {
  const root = await mkdtemp(join(tmpdir(), 'approval-database-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const url = `file:${join(root, 'existing:memory:.db')}`;
  const row = {
    id: 'existing-approval',
    workflowId: 'existing-workflow',
    runId: 'existing-run',
    stepId: 'review',
    proposal: { title: 'An existing approval' },
    proposalDigest: 'proposal',
    operationDigest: 'operation',
    createdAt: 1_800_000_000_000,
    expiresAt: 1_800_000_060_000,
    state: 'pending',
    tokenVersion: 1,
    nonce: 'nonce',
    approveIdHash: 'approve',
    declineIdHash: 'decline',
    origin: 'https://approvals.example.test',
  };
  const before = new LibSQLFactoryStorage({ id: 'mastra-storage', url });
  try {
    await new ApprovalRepository(before).initialize();
    await before.ops.insertOne(REQUESTS, row);
    // Model the approval table before reviewer attribution was added.
    const database = before.authDatabase();
    assert.equal(database.dialect, 'libsql');
    await (database.client as { execute(sql: string): Promise<unknown> }).execute(
      `ALTER TABLE ${REQUESTS} DROP COLUMN verifiedReviewerId`,
    );
  } finally {
    await before.close();
  }

  for (const env of [
    { MASTRA_STORAGE_URL: url, MASTRA_PROJECT_ID: 'deploy-cli-project' },
    { MASTRA_STORAGE_URL: url, DATABASE_PROVIDER: 'local', ...turso, ...postgres },
  ]) {
    const storage = createDatabaseStorage(env);
    try {
      const request = await new ApprovalRepository(storage).get(row.id);
      assert.deepEqual(request, { ...row, decidedAt: null, decisionSource: null, verifiedReviewerId: null });
    } finally {
      await storage.close();
    }
  }
});
