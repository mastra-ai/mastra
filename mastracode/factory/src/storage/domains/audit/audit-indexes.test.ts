import { PgFactoryStorage } from '@mastra/pg';
import type { Pool } from 'pg';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { isolatedPostgresSchemaForTests } from '../../test-utils.js';

import { AUDIT_EVENTS_SCHEMA, AuditStorage, auditCursorAt } from './base.js';
import type { ListAuditEventsInput } from './base.js';

// Set FACTORY_TEST_POSTGRES_URL to a disposable database to check which indexes audit reads use.
const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

const ORG = 'org-audit-plans';
const PROJECTS = 4;
const ACTIONS = 40;
const ACTORS = 50;
const ROWS = 20_000;

async function seededAudit() {
  const storage = new PgFactoryStorage({
    id: 'audit-index-test',
    connectionString: await isolatedPostgresSchemaForTests(postgresUrl!),
  });
  const audit = storage.registerDomain(new AuditStorage());
  await storage.init();
  onTestFinished(() => storage.close());
  const { pool } = storage.authDatabase() as { pool: Pool };
  // A trail like the one in the report: thousands of events spread over a few projects,
  // many actions and many actors, so any one filter matches a small slice of the org.
  await pool.query(
    `INSERT INTO audit_events (id, org_id, actor_id, actor_type, action, targets, metadata, factory_project_id, context, occurred_at)
     SELECT gen_random_uuid(), $1, 'user:' || (n % ${ACTORS}), 'human', 'factory.action_' || (n % ${ACTIONS}),
            '[]'::jsonb, '{}'::jsonb, 'project-' || (n % ${PROJECTS}), '{}'::jsonb,
            timestamptz '2026-01-01' + n * interval '1 minute'
     FROM generate_series(1, ${ROWS}) AS n`,
    [ORG],
  );
  await pool.query('ANALYZE audit_events');
  return { audit, pool };
}

/** Runs the list read, then EXPLAIN ANALYZEs the exact SQL it sent. */
async function planOf(audit: AuditStorage, pool: Pool, input: ListAuditEventsInput) {
  const query = vi.spyOn(pool, 'query');
  const page = await audit.list(input);
  const call = query.mock.calls.find(([text]) => typeof text === 'string' && /^SELECT .*audit_events/s.test(text));
  query.mockRestore();
  expect(call).toBeDefined();
  const [text, values] = call as unknown as [string, unknown[]];
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${text}`, values);
  return { page, plan: rows.map(row => row['QUERY PLAN']).join('\n') };
}

describe.skipIf(!postgresUrl)('audit event reads on PostgreSQL', () => {
  it('reads a project’s events for an action straight from an index, newest first', async () => {
    const { audit, pool } = await seededAudit();

    const { page, plan } = await planOf(audit, pool, {
      orgId: ORG,
      factoryProjectId: 'project-1',
      actions: ['factory.action_5'],
      limit: 50,
    });

    expect(page.events).toHaveLength(50);
    for (const event of page.events) {
      expect(event.factoryProjectId).toBe('project-1');
      expect(event.action).toBe('factory.action_5');
    }
    const times = page.events.map(event => event.occurredAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(plan).toMatch(/Index Scan.* using audit_events_org_project_action_occurred_idx/);
    expect(plan).not.toMatch(/Seq Scan|Rows Removed by Filter|Sort/);
  });

  it('reads one actor’s events across the org straight from an index, newest first', async () => {
    const { audit, pool } = await seededAudit();

    const { page, plan } = await planOf(audit, pool, { orgId: ORG, actorId: 'user:7', limit: 50 });

    expect(page.events).toHaveLength(50);
    for (const event of page.events) expect(event.actorId).toBe('user:7');
    const times = page.events.map(event => event.occurredAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(plan).toMatch(/Index Scan.* using audit_events_org_actor_occurred_idx/);
    expect(plan).not.toMatch(/Seq Scan|Rows Removed by Filter|Sort/);
  });

  it('pages forward through a project’s action-filtered events from an index', async () => {
    const { audit, pool } = await seededAudit();
    const { page, plan } = await planOf(audit, pool, {
      orgId: ORG,
      factoryProjectId: 'project-2',
      actions: ['factory.action_6'],
      after: auditCursorAt(new Date('2026-01-01T00:00:00.000Z')),
      limit: 20,
    });

    expect(page.events).toHaveLength(20);
    const times = page.events.map(event => event.occurredAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(plan).toMatch(/Index Scan.* using audit_events_org_project_action_occurred_idx/);
    expect(plan).not.toMatch(/Seq Scan|Sort/);
  });

  it('adds the filter indexes to an audit table an earlier version created', async () => {
    const connectionString = await isolatedPostgresSchemaForTests(postgresUrl!);
    const earlier = new PgFactoryStorage({ id: 'audit-index-test-earlier', connectionString });
    await earlier.ensureCollections([
      {
        ...AUDIT_EVENTS_SCHEMA,
        indexes: AUDIT_EVENTS_SCHEMA.indexes!.filter(index =>
          ['audit_events_org_occurred_idx', 'audit_events_org_project_occurred_idx'].includes(index.name),
        ),
      },
    ]);
    await earlier.close();

    const storage = new PgFactoryStorage({ id: 'audit-index-test', connectionString });
    storage.registerDomain(new AuditStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    const { pool } = storage.authDatabase() as { pool: Pool };
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'audit_events'`,
    );
    expect(rows.map(row => row.indexname)).toEqual(
      expect.arrayContaining(['audit_events_org_project_action_occurred_idx', 'audit_events_org_actor_occurred_idx']),
    );
  });
});
