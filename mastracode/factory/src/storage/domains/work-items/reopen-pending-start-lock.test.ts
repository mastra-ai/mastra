/**
 * A host's kickoff opens again only on an active seat. On Postgres the seat check runs under READ
 * COMMITTED, so it holds the binding's row lock to commit: a seat given up meanwhile can't leave
 * its kickoff queued to start again.
 */

import { describe, expect, it, onTestFinished } from 'vitest';

import { createFactoryStorageForTests, isolatedPostgresSchemaForTests } from '../../test-utils.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
const SCOPE = { orgId: 'org-1', factoryProjectId: 'project-1' };

describe.runIf(postgresUrl)('opening a kickoff again on Postgres', () => {
  it('leaves a kickoff settled when its seat is given up while the reopen waited for it', async () => {
    const { PgFactoryStorage, PostgresStore } = await import('@mastra/pg');
    const connectionString = await isolatedPostgresSchemaForTests(postgresUrl!);
    const { workItems } = await createFactoryStorageForTests(
      new PgFactoryStorage({ id: 'reopen-pending-start-lock', connectionString }),
    );
    const { binding } = await workItems.prepareRunStart({
      ...SCOPE,
      userId: 'user-1',
      workItem: { input: { title: 'Plan it', stages: ['planning'], sessions: {}, metadata: {} } },
      role: 'work',
      session: { sessionId: 'session-1', branch: 'factory/plan', threadId: 'thread-1' },
      resourceId: 'resource-1',
      kickoffKey: 'kickoff-1',
      kickoffMessage: 'Plan this.',
    });
    const [claimed] = await workItems.claimPendingStarts({
      ownerId: 'host',
      now: new Date(),
      leaseExpiresAt: new Date(Date.now() + 30_000),
      limit: 10,
    });
    await workItems.completePendingStart({ id: claimed!.id, ...SCOPE, ownerId: 'host' }, new Date());
    const raw = new PostgresStore({ id: 'reopen-pending-start-lock-raw', connectionString, disableInit: true });
    const writer = await raw.pool.connect();
    onTestFinished(async () => {
      writer.release();
      await raw.close();
    });

    // Another process gives the seat up, and holds its row until it commits.
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM factory_run_bindings WHERE id = $1 FOR UPDATE', [binding.id]);
    let settled = false;
    const reopen = workItems
      .reopenPendingStart({ ...SCOPE, bindingId: binding.id, attempt: 1, availableAt: new Date(), now: new Date() })
      .finally(() => (settled = true));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    await writer.query("UPDATE factory_run_bindings SET status = 'revoked', revoked_at = now() WHERE id = $1", [
      binding.id,
    ]);
    await writer.query('COMMIT');

    await expect(reopen).resolves.toBeNull();
    const [kickoff] = await workItems.listPendingStarts(SCOPE.orgId, SCOPE.factoryProjectId);
    expect(kickoff).toMatchObject({ status: 'sent', attempts: 1 });
  });
});
