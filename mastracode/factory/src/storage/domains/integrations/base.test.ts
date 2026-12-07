import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UniqueViolationError } from '@mastra/core/storage';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage, PostgresStore } from '@mastra/pg';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createFactorySecretEncryption } from '../../../secret-encryption.js';
import type { FactorySecretEncryption } from '../../../secret-encryption.js';
import {
  INTEGRATION_CONNECTIONS_SCHEMA,
  INTEGRATION_SETTINGS_SCHEMA,
  INTEGRATION_SUBSCRIPTIONS_SCHEMA,
  IntegrationStorage,
} from './base.js';
import type { IntegrationStorageHandle } from './base.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

interface TestConnection {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number | null;
}

describe('IntegrationStorage', () => {
  let backend: LibSQLFactoryStorage;
  let domain: IntegrationStorage;
  let store: IntegrationStorageHandle<TestConnection, { projectIds: string[] }, { note: string }>;

  beforeEach(async () => {
    backend = new LibSQLFactoryStorage({ id: 'integrations-test', url: ':memory:' });
    domain = backend.registerDomain(new IntegrationStorage());
    await backend.init();
    store = domain.forIntegration('incidentio');
  });

  afterEach(async () => {
    await backend.close();
  });

  it('throws before init', async () => {
    const fresh = new IntegrationStorage();
    await expect(fresh.forIntegration('x').connections.get('org-1')).rejects.toThrow(/has not been registered/);
  });

  describe('connections', () => {
    it('upserts one connection per org, preserving created_at on update', async () => {
      await store.connections.upsert('org-1', {
        userId: 'user-1',
        data: { accessToken: 'tok-1', refreshToken: null, expiresAtMs: null },
      });
      const first = await store.connections.get('org-1');
      expect(first).not.toBeNull();
      expect(first!.userId).toBe('user-1');
      expect(first!.data.accessToken).toBe('tok-1');

      await store.connections.upsert('org-1', {
        userId: 'user-2',
        data: { accessToken: 'tok-2', refreshToken: 'ref', expiresAtMs: 123 },
      });
      const second = await store.connections.get('org-1');
      expect(second!.id).toBe(first!.id);
      expect(second!.userId).toBe('user-2');
      expect(second!.data).toEqual({ accessToken: 'tok-2', refreshToken: 'ref', expiresAtMs: 123 });
      expect(second!.createdAt.getTime()).toBe(first!.createdAt.getTime());
    });

    it('scopes by integration and org', async () => {
      await store.connections.upsert('org-1', { data: { accessToken: 'a', refreshToken: null, expiresAtMs: null } });
      const other = domain.forIntegration<TestConnection>('linear');
      expect(await other.connections.get('org-1')).toBeNull();
      expect(await store.connections.get('org-2')).toBeNull();
    });

    it('updates data atomically and returns null for missing connections', async () => {
      expect(await store.connections.update('org-1', d => d)).toBeNull();
      await store.connections.upsert('org-1', {
        data: { accessToken: 'old', refreshToken: 'r1', expiresAtMs: null },
      });
      const updated = await store.connections.update('org-1', data => ({ ...data, accessToken: 'new' }));
      expect(updated!.data).toEqual({ accessToken: 'new', refreshToken: 'r1', expiresAtMs: null });
      expect((await store.connections.get('org-1'))!.data.accessToken).toBe('new');
    });

    it('deletes only the scoped connection', async () => {
      await store.connections.upsert('org-1', { data: { accessToken: 'a', refreshToken: null, expiresAtMs: null } });
      const other = domain.forIntegration<TestConnection>('linear');
      await other.connections.upsert('org-1', { data: { accessToken: 'b', refreshToken: null, expiresAtMs: null } });
      expect(await store.connections.delete('org-1')).toBe(true);
      expect(await store.connections.delete('org-1')).toBe(false);
      expect(await other.connections.get('org-1')).not.toBeNull();
    });
  });

  describe('subscriptions', () => {
    it('creates and lists by target key in creation order', async () => {
      const a = await store.subscriptions.create({
        orgId: 'org-1',
        targetKey: 'incident:1',
        sessionId: 'sess-1',
        threadId: 'thread-1',
        data: { note: 'first' },
      });
      await store.subscriptions.create({ orgId: 'org-1', targetKey: 'incident:2', sessionId: 'sess-1' });
      await store.subscriptions.create({ orgId: 'org-2', targetKey: 'incident:1', status: 'paused' });

      expect(a.status).toBe('active');
      const byTarget = await store.subscriptions.listByTarget('incident:1');
      expect(byTarget.map(s => s.orgId)).toEqual(['org-1', 'org-2']);
      const activeOnly = await store.subscriptions.listByTarget('incident:1', { status: 'active' });
      expect(activeOnly).toHaveLength(1);
      expect(activeOnly[0]!.data).toEqual({ note: 'first' });

      const bySession = await store.subscriptions.listBySession('sess-1');
      expect(bySession.map(s => s.targetKey)).toEqual(['incident:1', 'incident:2']);
    });

    it('is scoped per integration', async () => {
      await store.subscriptions.create({ orgId: 'org-1', targetKey: 'incident:1' });
      const other = domain.forIntegration('linear');
      expect(await other.subscriptions.listByTarget('incident:1')).toEqual([]);
    });

    it('updates status and deletes by id and by org-scoped where', async () => {
      const sub = await store.subscriptions.create({ orgId: 'org-1', targetKey: 'incident:1', sessionId: 'sess-1' });
      await store.subscriptions.updateStatus(sub.id, 'paused');
      const [row] = await store.subscriptions.listByTarget('incident:1');
      expect(row!.status).toBe('paused');

      expect(await store.subscriptions.delete(sub.id)).toBe(true);
      expect(await store.subscriptions.delete(sub.id)).toBe(false);

      await store.subscriptions.create({ orgId: 'org-1', targetKey: 'incident:2', sessionId: 'sess-2' });
      await store.subscriptions.create({ orgId: 'org-1', targetKey: 'incident:3', sessionId: 'sess-2' });
      expect(await store.subscriptions.deleteWhere({ orgId: 'org-1', sessionId: 'sess-2' })).toBe(2);
    });
  });

  describe('settings', () => {
    it('returns null before save and round-trips per (org, user)', async () => {
      expect(await store.settings.get('org-1', 'user-1')).toBeNull();
      await store.settings.save('org-1', 'user-1', { projectIds: ['p1'] });
      await store.settings.save('org-1', 'user-2', { projectIds: ['p2'] });
      expect(await store.settings.get('org-1', 'user-1')).toEqual({ projectIds: ['p1'] });
      expect(await store.settings.get('org-1', 'user-2')).toEqual({ projectIds: ['p2'] });

      await store.settings.save('org-1', 'user-1', { projectIds: ['p1', 'p3'] });
      expect(await store.settings.get('org-1', 'user-1')).toEqual({ projectIds: ['p1', 'p3'] });
    });

    it('is scoped per integration', async () => {
      await store.settings.save('org-1', 'user-1', { projectIds: ['p1'] });
      expect(await domain.forIntegration('linear').settings.get('org-1', 'user-1')).toBeNull();
    });
  });
});

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('IntegrationStorage subscriptions on %s', backend => {
  /**
   * An empty database that several storage instances (replicas, restarts) open in turn. When the
   * test ends, every instance is closed before the database is dropped.
   */
  async function emptyDatabase(): Promise<() => FactoryStorage> {
    const opened: FactoryStorage[] = [];
    let create: () => FactoryStorage;
    let drop: () => Promise<void>;
    if (backend === 'postgres') {
      const admin = new PostgresStore({ id: 'integrations-admin', connectionString: postgresUrl!, disableInit: true });
      const schema = `integrations_test_${randomUUID().replaceAll('-', '')}`;
      await admin.pool.query(`CREATE SCHEMA "${schema}"`);
      const url = new URL(postgresUrl!);
      url.searchParams.set('options', `-c search_path=${schema}`);
      create = () => new PgFactoryStorage({ id: 'integrations-test', connectionString: url.toString() });
      drop = async () => {
        await admin.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.close();
      };
    } else {
      const dir = mkdtempSync(join(tmpdir(), 'factory-integrations-'));
      create = () => new LibSQLFactoryStorage({ id: 'integrations-test', url: `file:${join(dir, 'factory.db')}` });
      // The temp directory is left to the OS, as in the encryption test below: on Windows libSQL
      // keeps the database file locked until the process exits, so removing it here throws EPERM.
      drop = async () => {};
    }
    onTestFinished(async () => {
      await Promise.all(opened.map(storage => storage.close()));
      await drop();
    });
    return () => {
      const storage = create();
      opened.push(storage);
      return storage;
    };
  }

  const target = 'change-request:17:99:42';

  /**
   * A database written by a release before the unique index, with a way to insert subscription
   * rows the index would reject. Postgres can fail two replicas that both create a missing table,
   * so the old release creates every table, as it does in production.
   */
  async function legacyDatabase() {
    const open = await emptyDatabase();
    const legacy = open();
    await legacy.init();
    await legacy.ensureCollections([
      INTEGRATION_CONNECTIONS_SCHEMA,
      { ...INTEGRATION_SUBSCRIPTIONS_SCHEMA, uniqueIndexes: [] },
      INTEGRATION_SETTINGS_SCHEMA,
    ]);

    /**
     * Insert one GitHub subscription row on `target` and return its id. The thread is the session,
     * as for Factory sessions, so a null session also leaves the thread null like provenance rows.
     * `data` holds payload fields besides `source`.
     */
    const insert = async (row: {
      session: string | null;
      status: string;
      createdAt: number;
      orgId?: string;
      source?: string;
      data?: Record<string, unknown>;
    }) =>
      (
        await legacy.ops.insertOne<{ id: string }>('integration_subscriptions', {
          integration_id: 'github',
          org_id: row.orgId ?? 'org-1',
          target_key: target,
          session_id: row.session,
          resource_id: 'resource-1',
          thread_id: row.session,
          status: row.status,
          data: { ...row.data, ...(row.source ? { source: row.source } : {}) },
          created_at: new Date(row.createdAt),
          updated_at: new Date(row.createdAt),
        })
      ).id;
    return { open, insert };
  }

  it('boots over duplicate session rows, keeping the open, then managed, then newest row and any managed source, and then enforces one row', async () => {
    const { open, insert } = await legacyDatabase();
    const openRow = await insert({ session: 'session-1', status: 'open', createdAt: 1_000 });
    await insert({ session: 'session-1', status: 'closed', createdAt: 2_000 });
    await insert({ session: 'session-1', status: 'closed', createdAt: 3_000 });
    await insert({ session: 'session-2', status: 'closed', createdAt: 1_000 });
    const newestRow = await insert({ session: 'session-2', status: 'merged', createdAt: 2_000 });
    const managedRow = await insert({
      session: 'session-3',
      status: 'open',
      createdAt: 1_000,
      source: 'auto-gh-pr-create',
    });
    await insert({ session: 'session-3', status: 'open', createdAt: 2_000, source: 'explicit-tool' });
    await insert({ session: 'session-4', status: 'closed', createdAt: 1_000, source: 'factory-pr-create' });
    const explicitRow = await insert({
      session: 'session-4',
      status: 'open',
      createdAt: 2_000,
      source: 'explicit-tool',
      data: { repositorySlug: 'octo/hello', subscribedByUserId: 'user-4' },
    });
    const provenanceRows = [
      await insert({ session: null, status: 'open', createdAt: 1_000 }),
      await insert({ session: null, status: 'open', createdAt: 2_000 }),
    ];

    // Replicas of one deployment start together and race each other on the same duplicates.
    const replicas = [open(), open()];
    const domains = replicas.map(replica => replica.registerDomain(new IntegrationStorage()));
    await Promise.all(replicas.map(replica => replica.init()));

    expect(replicas.map(replica => replica.isDomainReady('integrations'))).toEqual([true, true]);
    const github = domains[0]!.forIntegration('github');
    const kept = await github.subscriptions.listByTarget(target);
    expect(kept.map(row => row.id).sort()).toEqual(
      [openRow, newestRow, managedRow, explicitRow, ...provenanceRows].sort(),
    );
    // The open row wins over a closed managed one, but must keep the managed handling of reviews.
    expect(kept.find(row => row.id === explicitRow)).toMatchObject({
      status: 'open',
      data: { source: 'factory-pr-create', repositorySlug: 'octo/hello', subscribedByUserId: 'user-4' },
    });

    await expect(
      github.subscriptions.create({ orgId: 'org-1', targetKey: target, sessionId: 'session-1', threadId: 'session-1' }),
    ).rejects.toBeInstanceOf(UniqueViolationError);
    await github.subscriptions.create({ orgId: 'org-1', targetKey: target });
    expect(await github.subscriptions.listByTarget(target)).toHaveLength(7);
  });

  it('keeps integrations available without the index when duplicates span organizations', async () => {
    const { open, insert } = await legacyDatabase();
    const crossOrganization = [
      await insert({ session: 'session-1', status: 'open', createdAt: 1_000, orgId: 'org-1' }),
      await insert({ session: 'session-1', status: 'open', createdAt: 2_000, orgId: 'org-2' }),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    const storage = open();
    const github = storage.registerDomain(new IntegrationStorage()).forIntegration('github');
    await storage.init();

    expect(storage.isDomainReady('integrations')).toBe(true);
    expect((await github.subscriptions.listByTarget(target)).map(row => row.id).sort()).toEqual(
      [...crossOrganization].sort(),
    );
    await github.subscriptions.create({
      orgId: 'org-1',
      targetKey: target,
      sessionId: 'session-1',
      threadId: 'session-1',
    });
    expect(await github.subscriptions.listByTarget(target)).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without their unique index'));
  });
});

describe('IntegrationStorage enabling secretEncryption', () => {
  it('encrypts settings and connections written without encryption and reads back the original objects', async () => {
    const url = `file:${join(mkdtempSync(join(tmpdir(), 'factory-integrations-')), 'enable-encryption.db')}`;
    const connection = { accessToken: 'fake-token', refreshToken: null, expiresAtMs: null };
    const boot = async (encryption?: FactorySecretEncryption) => {
      const backend = new LibSQLFactoryStorage({ id: 'integrations-migration-test', url });
      const domain = backend.registerDomain(new IntegrationStorage(encryption));
      await backend.init();
      return { backend, store: domain.forIntegration<TestConnection, { pat: string }>('github') };
    };

    {
      const { backend, store } = await boot();
      await store.settings.save('org-1', '__org__', { pat: 'ghp_fake' });
      await store.connections.upsert('org-1', { data: connection });
      await backend.close();
    }

    const encryption = createFactorySecretEncryption({ primary: { id: 'v1', key: new Uint8Array(32).fill(7) } });
    for (let i = 0; i < 2; i++) {
      const { backend, store } = await boot(encryption);
      expect(await store.settings.get('org-1', '__org__')).toEqual({ pat: 'ghp_fake' });
      expect((await store.connections.get('org-1'))!.data).toEqual(connection);
      const settingsRow = await backend.ops.findOne<{ config: string }>('integration_settings', { org_id: 'org-1' });
      const connectionRow = await backend.ops.findOne<{ data: string }>('integration_connections', { org_id: 'org-1' });
      expect(settingsRow!.config).toMatch(/^mastra:factory-secret:v1:/);
      expect(connectionRow!.data).toMatch(/^mastra:factory-secret:v1:/);
      await backend.close();
    }
  });
});
