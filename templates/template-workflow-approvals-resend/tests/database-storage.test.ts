import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { inspect } from 'node:util';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { ApprovalRepository, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { RecoveryIO } from '../src/mastra/recovery-io.ts';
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
    ...['file::memory:', 'file:%3Amemory%3A', 'file:temp.db?mode=memory', 'file:%3Amemory%3A%3Fcache=shared'].flatMap(
      url =>
        [
          [{ DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: url }, /persistent file/, []],
          [{ MASTRA_STORAGE_URL: url }, /persistent database/, []],
        ] as const,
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

test(
  'a stalled schema attempt releases waiting calls and the same recovery worker can retry',
  { timeout: 5_000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'approval-schema-deadline-'));
    const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url: `file:${join(root, 'approvals.db')}` });
    t.after(async () => {
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });
    const database = storage.authDatabase();
    assert.equal(database.dialect, 'libsql');
    const client = database.client as {
      execute(input: string | { sql: string }): Promise<{ rows: Array<{ name: string }> }>;
    };
    await new ApprovalRepository(storage).initialize();
    const execute = client.execute.bind(client);
    // The short deadlines cover the injected index stall, not SQLite collection setup or DDL.
    t.mock.method(storage, 'ensureCollections', async () => {});
    let indexAttempts = 0;
    let rejectStale!: (error: Error) => void;
    t.mock.method(client, 'execute', (input: Parameters<typeof execute>[0]) => {
      if (
        typeof input === 'object' &&
        input.sql.startsWith('CREATE INDEX IF NOT EXISTS "approval_unresolved_deadline"')
      ) {
        indexAttempts++;
        if (indexAttempts === 1) return new Promise<never>((_, reject) => (rejectStale = reject));
        return Promise.resolve({ rows: [] });
      }
      return execute(input);
    });

    const repository = new ApprovalRepository(storage, 250);
    const recovery = new RecoveryIO(125);
    await Promise.all([
      assert.rejects(
        recovery.run(() => repository.get('missing')),
        /Approval recovery I\/O timed out/,
      ),
      assert.rejects(repository.initialize(), /Approval schema initialization timed out/),
    ]);
    assert.equal(indexAttempts, 1, 'Concurrent callers should share one attempt');
    await recovery.run(() => repository.initialize());
    assert.equal(await repository.get('missing'), null);
    assert.equal(indexAttempts, 2);
    const index = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'approval_unresolved_deadline'`,
    );
    assert.deepEqual(
      index.rows.map(row => row.name),
      ['approval_unresolved_deadline'],
    );

    rejectStale(new Error('The original connection closed after recovery'));
    await nextTurn();
    await repository.initialize();
    assert.equal(indexAttempts, 2, 'The late failure must leave the successful schema cached');
  },
);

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

test('dev and built launchers reopen the same approval database', async t => {
  const root = await mkdtemp(join(tmpdir(), 'approval-launcher-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const existingDevDatabase of [false, true]) {
    const project = join(root, existingDevDatabase ? 'legacy' : 'fresh');
    const devRoot = join(project, '.mastra');
    await mkdir(devRoot, { recursive: true });
    const env = { DATABASE_PROVIDER: 'local' };
    const dev = createDatabaseStorage({
      ...env,
      MASTRA_PROJECT_ROOT: devRoot,
      ...(existingDevDatabase ? { MASTRA_STORAGE_URL: 'file:' + join(devRoot, 'mastra.db') } : {}),
    });
    const database = dev.authDatabase?.();
    assert.equal(database?.dialect, 'libsql');
    const createMarker = (database.client as { execute(sql: string): Promise<unknown> }).execute(
      'CREATE TABLE launcher_marker (id INTEGER PRIMARY KEY)',
    );
    try {
      await createMarker;
    } finally {
      await dev.close();
    }

    if (existingDevDatabase) {
      const script = fileURLToPath(new URL('../scripts/migrate-local-storage.ts', import.meta.url));
      await promisify(execFile)(process.execPath, ['--experimental-strip-types', script], {
        cwd: project,
        env,
      });
      await rm(devRoot, { recursive: true, force: true });
    }

    for (const launcherRoot of [project, devRoot]) {
      const store = createDatabaseStorage({ ...env, MASTRA_PROJECT_ROOT: launcherRoot });
      try {
        const db = store.authDatabase?.();
        assert.equal(db?.dialect, 'libsql');
        const client = db.client as { execute(sql: string): Promise<{ rows: Array<{ name: string }> }> };
        const result = await client.execute("SELECT name FROM sqlite_master WHERE name = 'launcher_marker'");
        assert.equal(result.rows[0]?.name, 'launcher_marker');
      } finally {
        await store.close();
      }
    }
  }
});
