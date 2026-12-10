import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { LibSQLStore } from '@mastra/libsql';
import { PostgresStore } from '@mastra/pg';
import { createDatabaseStorage } from '../src/mastra/core/storage.ts';

test('setup_preserves_existing_environment_and_starts_local_storage', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mastra-flags-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const npm = process.env.npm_execpath;
  assert.ok(npm, 'Run the test suite with npm test.');
  const setupScript = 'scripts/setup.mjs';
  const presetsScript = 'scripts/prepare-studio-presets.mjs';
  const profilesConfig = 'src/configs/profiles.ts';
  mkdirSync(join(directory, 'scripts'));
  mkdirSync(join(directory, 'src', 'configs'), { recursive: true });
  for (const file of [setupScript, presetsScript, profilesConfig]) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(directory, file));
  }
  copyFileSync(new URL('../.env.example', import.meta.url), join(directory, '.env.example'));
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { setup: `node ${setupScript}` } }),
  );

  const setup = () =>
    execFileSync(process.execPath, [npm, 'run', 'setup'], {
      cwd: directory,
      env: { ...process.env, npm_config_offline: 'true', npm_config_audit: 'false' },
      encoding: 'utf8',
    });

  const envPath = join(directory, '.env');
  const firstRun = setup();
  if (process.platform !== 'win32') assert.equal(statSync(envPath).mode & 0o777, 0o600);
  const env = parseEnv(readFileSync(envPath, 'utf8'));
  const tokens = [env.DEMO_ALICE_TOKEN, env.DEMO_BOB_TOKEN, env.DEMO_CHARLIE_TOKEN];
  assert.ok(tokens.every(token => token && /^[\w-]{43}$/.test(token) && !firstRun.includes(token)));
  assert.equal(new Set(tokens).size, 3);
  assert.equal(env.OPENAI_API_KEY, '');
  assert.equal(env.POSTHOG_PROJECT_API_KEY, '');

  const existing = [
    '# Local settings',
    'OPENAI_API_KEY="kept # value"',
    'DEMO_ALICE_TOKEN=existing',
    'DEMO_BOB_TOKEN=',
  ];
  writeFileSync(envPath, existing.join('\n'));
  if (process.platform !== 'win32') chmodSync(envPath, 0o644);
  setup();
  if (process.platform !== 'win32') assert.equal(statSync(envPath).mode & 0o777, 0o600);
  const afterSetup = readFileSync(envPath, 'utf8');
  const updated = parseEnv(afterSetup);
  assert.ok(afterSetup.startsWith(existing.join('\n')));
  assert.equal(updated.OPENAI_API_KEY, 'kept # value');
  assert.equal(updated.DEMO_ALICE_TOKEN, 'existing');
  assert.ok(updated.DEMO_BOB_TOKEN && updated.DEMO_CHARLIE_TOKEN);
  setup();
  assert.ok(
    readFileSync(envPath, 'utf8') === afterSetup,
    'Repeated setup should leave the environment file unchanged.',
  );

  writeFileSync(
    join(directory, profilesConfig),
    'export const exampleProfiles = { example: { name: "Example", tokenEnv: "DEMO_EXAMPLE_TOKEN" } };',
  );
  setup();
  const customized = parseEnv(readFileSync(envPath, 'utf8'));
  assert.ok(customized.DEMO_EXAMPLE_TOKEN);
  assert.match(customized.DEMO_EXAMPLE_TOKEN, /^[\w-]{43}$/);
  assert.equal(customized.DEMO_ALICE_TOKEN, 'existing');
  execFileSync(process.execPath, [presetsScript], { cwd: directory });
  const presets = JSON.parse(readFileSync(join(directory, '.mastra/request-context-presets.json'), 'utf8'));
  assert.deepEqual(presets, { Example: { exampleProfile: 'example' } });

  const store = createDatabaseStorage({ NODE_ENV: 'production', MASTRA_DEV: 'true', MASTRA_PROJECT_ROOT: directory });
  assert.ok(store instanceof LibSQLStore);
  try {
    await store.init();
    assert.ok(statSync(join(directory, 'mastra.db')).size > 0);
  } finally {
    await store.close();
  }
});

test('storage_selects_configured_driver_or_rejects_managed_configuration', async () => {
  const platform = { MASTRA_ENVIRONMENT_ID: 'test-environment' };
  const turso = { TURSO_DATABASE_URL: 'https://turso.example.invalid', TURSO_AUTH_TOKEN: 'test-credential' };
  const postgres = { DATABASE_URL: 'postgresql://tester:test-credential%25@postgres.example.invalid/db' };
  const invalidPostgres = { DATABASE_URL: 'postgresql://tester:test-credential%FF@postgres.example.invalid/db' };
  const invalidPostgresPorts = ['not-a-number', '5432suffix', '0', '65536'].map(port => ({
    DATABASE_URL: `${postgres.DATABASE_URL}?port=${port}`,
  }));
  const invalidPostgresTimeouts = ['connectionTimeoutMillis', 'query_timeout', 'statement_timeout'].flatMap(option =>
    ['abc', '30s', '-1', '1.5', '', '%20', '2147483648', `1000&${option}=abc`].map(timeout => ({
      DATABASE_URL: `${postgres.DATABASE_URL}?${option}=${timeout}`,
    })),
  );
  const invalidTurso = { ...turso, TURSO_DATABASE_URL: 'libsql://turso.example.invalid?tls=0' };
  const tursoWithUrlToken = {
    ...turso,
    TURSO_DATABASE_URL: `${turso.TURSO_DATABASE_URL}?authToken=old-test-credential`,
  };
  const supported = [
    { env: { ...platform, ...turso }, driver: LibSQLStore },
    { env: { ...platform, ...turso, ...invalidPostgres }, driver: LibSQLStore },
    ...invalidPostgresPorts.map(env => ({ env: { ...platform, ...turso, ...env }, driver: LibSQLStore })),
    ...invalidPostgresTimeouts.map(env => ({ env: { ...platform, ...turso, ...env }, driver: LibSQLStore })),
    { env: { ...platform, ...postgres, TURSO_AUTH_TOKEN: 'test-credential' }, driver: PostgresStore },
    { env: { ...platform, ...postgres, ...invalidTurso }, driver: PostgresStore },
    { env: { ...platform, ...postgres, ...tursoWithUrlToken }, driver: PostgresStore },
    {
      env: { ...platform, ...postgres, ...turso, TURSO_DATABASE_URL: `${turso.TURSO_DATABASE_URL}?tls=0` },
      driver: PostgresStore,
    },
    { env: { ...platform, ...turso, ...postgres, DATABASE_PROVIDER: 'neon' }, driver: PostgresStore },
    { env: { ...platform, ...turso, ...postgres, DATABASE_PROVIDER: 'turso' }, driver: LibSQLStore },
    { env: { ...platform, ...postgres, DATABASE_PROVIDER: 'postgres' }, driver: PostgresStore },
    {
      env: { ...platform, DATABASE_PROVIDER: 'postgres', DATABASE_URL: 'postgresql:///mydb?host=/var/run/postgresql' },
      driver: PostgresStore,
    },
  ];
  for (const { env, driver } of supported) {
    const store = createDatabaseStorage(env);
    assert.ok(store instanceof driver);
    await store.close();
  }

  const rejected: { env: NodeJS.ProcessEnv; message: RegExp }[] = [
    { env: platform, message: /Configure Turso or PostgreSQL/ },
    { env: { NODE_ENV: 'production' }, message: /Configure Turso or PostgreSQL/ },
    { env: { ...platform, DATABASE_PROVIDER: 'local', MASTRA_DEV: 'true' }, message: /Configure Turso or PostgreSQL/ },
    { env: { ...platform, ...turso, ...postgres }, message: /Both Turso and PostgreSQL/ },
    {
      env: { ...platform, ...turso, DATABASE_URL: `${postgres.DATABASE_URL}?port=5433` },
      message: /Both Turso and PostgreSQL/,
    },
    { env: { ...platform, ...postgres, ...invalidTurso, DATABASE_PROVIDER: 'turso' }, message: /Invalid Turso/ },
    {
      env: { ...platform, ...tursoWithUrlToken, DATABASE_PROVIDER: 'turso' },
      message: /Remove authToken from TURSO_DATABASE_URL and set TURSO_AUTH_TOKEN/,
    },
    {
      env: { ...platform, TURSO_DATABASE_URL: `${turso.TURSO_DATABASE_URL}?%61uthToken=old-test-credential` },
      message: /Remove authToken from TURSO_DATABASE_URL and set TURSO_AUTH_TOKEN/,
    },
    { env: { ...platform, TURSO_AUTH_TOKEN: 'test-credential' }, message: /Turso requires TURSO_DATABASE_URL/ },
    {
      env: { ...platform, TURSO_DATABASE_URL: 'file:test-credential', TURSO_AUTH_TOKEN: 'test-credential' },
      message: /Invalid Turso/,
    },
    { env: { ...platform, DATABASE_URL: 'https://test-credential@example.invalid' }, message: /Invalid PostgreSQL/ },
    { env: { ...platform, ...invalidPostgres }, message: /Invalid PostgreSQL/ },
    { env: { ...platform, DATABASE_URL: 'postgresql:///mydb' }, message: /Invalid PostgreSQL/ },
    ...invalidPostgresPorts.map(env => ({
      env: { ...platform, ...env, DATABASE_PROVIDER: 'postgres' },
      message: /Invalid PostgreSQL/,
    })),
    ...invalidPostgresTimeouts.map(env => ({
      env: { ...platform, ...env, DATABASE_PROVIDER: 'postgres' },
      message: /Invalid PostgreSQL/,
    })),
    {
      env: { ...platform, ...turso, ...invalidPostgres, DATABASE_PROVIDER: 'postgres' },
      message: /Invalid PostgreSQL/,
    },
    { env: { ...platform, DATABASE_PROVIDER: 'postgres' }, message: /PostgreSQL requires DATABASE_URL/ },
    { env: { DATABASE_PROVIDER: 'test-credential' }, message: /Set DATABASE_PROVIDER/ },
    { env: { DATABASE_PROVIDER: 'local', MASTRA_STORAGE_URL: 'file::memory:' }, message: /persistent file/ },
    { env: { MASTRA_STORAGE_URL: 'libsql://test-credential.example.invalid' }, message: /persistent file/ },
  ];
  for (const { env, message } of rejected) {
    assert.throws(
      () => createDatabaseStorage(env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, message);
        assert.ok(!error.message.includes('test-credential'));
        return true;
      },
    );
  }
});

test('PostgreSQL honors connection and query timeouts during delayed responses', async t => {
  const ready = Buffer.from('5a0000000549', 'hex'); // ReadyForQuery (idle)
  const startupResponse = Buffer.concat([
    Buffer.from('520000000800000000', 'hex'), // AuthenticationOk
    ready,
  ]);
  const queryResponse = Buffer.concat([
    Buffer.from('430000000853455400', 'hex'), // CommandComplete (SET)
    ready,
  ]);
  const server = createServer(socket => {
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    const reply = (response: Buffer) => {
      const timer = setTimeout(() => socket.write(response), 25);
      socket.once('close', () => clearTimeout(timer));
    };
    let buffered = Buffer.alloc(0);
    let awaitingStartup = true;
    function readMessages(data: Buffer) {
      buffered = Buffer.concat([buffered, data]);
      if (awaitingStartup) {
        if (buffered.length < 4) return;
        const startupLength = buffered.readUInt32BE(0);
        if (buffered.length < startupLength) return;

        buffered = buffered.subarray(startupLength);
        awaitingStartup = false;
        reply(startupResponse);
      }

      // The query length excludes the message type byte.
      if (buffered.length < 5) return;
      const queryLength = 1 + buffered.readUInt32BE(1);
      if (buffered.length < queryLength) return;

      socket.off('data', readMessages);
      if (buffered[0] === 0x51) reply(queryResponse); // Simple Query
    }
    socket.on('data', readMessages);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `postgresql://tester:test-credential@127.0.0.1:1/db?port=${address.port}&sslmode=disable`;

  for (const [options, connectionTimeout, queryTimeout] of [
    ['&connectionTimeoutMillis=0&query_timeout=0', 0, 0],
    ['&connectionTimeoutMillis=1&connectionTimeoutMillis=0&query_timeout=1&query_timeout=0', 0, 0],
    ['', 30_000, 30_000],
    ['&connectionTimeoutMillis=1000&query_timeout=0&query_timeout=1500&statement_timeout=1500', 1000, 1500],
    ['&connectionTimeoutMillis=abc&connectionTimeoutMillis=2147483647', 2_147_483_647, 30_000],
  ] as const) {
    const store = createDatabaseStorage({ DATABASE_URL: `${url}${options}` });
    assert.ok(store instanceof PostgresStore);
    try {
      const result = await store.pool.query("SET application_name = 'template-test'");
      assert.equal(result.command, 'SET');
      assert.equal(Number(store.pool.options.connectionTimeoutMillis ?? 0), connectionTimeout);
      assert.equal(Number(store.pool.options.query_timeout ?? 0), queryTimeout);
    } finally {
      await store.close();
    }
  }
});
