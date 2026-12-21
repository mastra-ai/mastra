import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it, onTestFinished } from 'vitest';

import { createFactoryStorageForTests } from '../../test-utils.js';

import { WorkItemsStorage } from './base.js';

const ORG = 'org-1';
const PROJECT = 'project-1';
const requireFrom = (pkg: string) => createRequire(import.meta.resolve(pkg));

function start(storage: WorkItemsStorage, n: number, kickoffMessage: string | null) {
  return storage.prepareRunStart({
    orgId: ORG,
    userId: 'user-1',
    factoryProjectId: PROJECT,
    workItem: {
      input: {
        externalSource: { integrationId: 'github', type: 'issue', externalId: `github-issue:${n}` },
        title: `Card ${n}`,
        stages: ['intake'],
        sessions: {},
        metadata: { authorTrusted: true },
      },
    },
    role: 'work',
    session: { sessionId: `session-${n}`, branch: `factory/card-${n}`, threadId: `thread-${n}` },
    resourceId: 'resource-1',
    kickoffKey: `kickoff-${n}`,
    kickoffMessage,
  });
}

async function handToHost(storage: WorkItemsStorage, bindingId: string) {
  const now = new Date();
  const claimed = (
    await storage.claimPendingStarts({
      ownerId: 'worker',
      now,
      leaseExpiresAt: new Date(now.getTime() + 30_000),
      limit: 100,
    })
  ).find(kickoff => kickoff.bindingId === bindingId);
  await storage.completePendingStart({ ...claimed!, ownerId: 'worker' }, now);
}

describe("reading a project's open kickoffs", () => {
  it('lists the kickoffs of active bindings that start a run, and none of a card that moved on', async () => {
    const { workItems: storage } = await createFactoryStorageForTests();
    const hosted = await start(storage, 2, 'Build this.');
    await handToHost(storage, hosted.binding.id);
    // Cards that moved on: their kickoffs were handed to the host and their bindings revoked.
    for (let n = 10; n < 30; n += 1) {
      const done = await start(storage, n, 'Done long ago.');
      await handToHost(storage, done.binding.id);
      await storage.revokeRunBinding({
        orgId: ORG,
        factoryProjectId: PROJECT,
        bindingId: done.binding.id,
        revokedAt: new Date(),
      });
    }
    const queued = await start(storage, 1, 'Plan this.');
    // A kickoff with no message starts no run.
    await start(storage, 3, null);

    const open = await storage.listOpenKickoffs(ORG, PROJECT);

    expect(open.map(({ record, binding }) => [record.kickoffKey, record.status, binding.id])).toEqual([
      ['kickoff-2', 'sent', hosted.binding.id],
      ['kickoff-1', 'pending', queued.binding.id],
    ]);
    expect(await storage.listOpenKickoffs(ORG, 'another-project')).toEqual([]);
  });

  it('reads active bindings and their kickoffs through indexes on libsql, not a scan of history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'open-kickoffs-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const url = `file:${join(dir, 'factory.db')}`;
    const storage = new LibSQLFactoryStorage({ id: `open-kickoffs-${randomUUID()}`, url });
    storage.registerDomain(new WorkItemsStorage());
    await storage.init();
    await storage.close();

    const { createClient } = requireFrom('@mastra/libsql')('@libsql/client') as typeof import('@libsql/client');
    const client = createClient({ url });
    onTestFinished(() => client.close());
    const plan = async (sql: string) =>
      (await client.execute(`EXPLAIN QUERY PLAN ${sql}`)).rows.map(row => String(row.detail)).join('\n');

    expect(
      await plan(`SELECT * FROM factory_run_bindings
        WHERE org_id = 'org-1' AND factory_project_id = 'project-1' AND status = 'active'`),
    ).toContain('factory_run_bindings_project_status_idx');
    expect(
      await plan(`SELECT * FROM factory_pending_starts
        WHERE binding_id IN ('b-1', 'b-2') AND org_id = 'org-1' AND factory_project_id = 'project-1'
          AND status IN ('pending', 'retry', 'leased', 'sent', 'running')
        ORDER BY created_at ASC`),
    ).toContain('factory_pending_starts_binding_idx');
    // The board engine reads a reported run's kickoff by its binding or its key, not the project's history.
    expect(
      await plan(`SELECT * FROM factory_pending_starts
        WHERE org_id = 'org-1' AND factory_project_id = 'project-1' AND binding_id = 'b-1'
        ORDER BY created_at ASC`),
    ).toContain('factory_pending_starts_binding_idx');
    expect(
      await plan(`SELECT * FROM factory_pending_starts
        WHERE org_id = 'org-1' AND factory_project_id = 'project-1' AND kickoff_key = 'k-1'
        ORDER BY created_at ASC`),
    ).toContain('factory_pending_starts_tenant_kickoff_unique');
  });
});
