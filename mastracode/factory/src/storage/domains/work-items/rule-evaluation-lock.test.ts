/**
 * A rule evaluation records its result only for the card revision it saw. On Postgres the
 * evaluation's revision check runs under READ COMMITTED, so it holds the card's row lock to commit:
 * a card write can't land between the check and the ingress and claim it records.
 */

import { describe, expect, it, onTestFinished } from 'vitest';

import { createFactoryStorageForTests, isolatedPostgresSchemaForTests } from '../../test-utils.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
const SCOPE = { orgId: 'org-1', factoryProjectId: 'project-1' };

describe.runIf(postgresUrl)('a rule evaluation on Postgres', () => {
  it('records nothing for a card a concurrent write moved on while the evaluation waited for it', async () => {
    const { PgFactoryStorage, PostgresStore } = await import('@mastra/pg');
    const connectionString = await isolatedPostgresSchemaForTests(postgresUrl!);
    const { workItems } = await createFactoryStorageForTests(
      new PgFactoryStorage({ id: 'rule-evaluation-lock', connectionString }),
    );
    const { item } = await workItems.upsert({
      ...SCOPE,
      userId: 'user-1',
      input: { title: 'Ship it', stages: ['shipping'], sessions: {}, metadata: {} },
    });
    const raw = new PostgresStore({ id: 'rule-evaluation-lock-raw', connectionString, disableInit: true });
    const writer = await raw.pool.connect();
    onTestFinished(async () => {
      writer.release();
      await raw.close();
    });

    // Another process writes the card, and holds its row until it commits.
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM factory_board_items WHERE id = $1 FOR UPDATE', [item.id]);
    let settled = false;
    const evaluation = workItems
      .commitRuleEvaluation({
        ...SCOPE,
        workItemId: item.id,
        ingress: { identity: 'binding-a:call-1' },
        claim: 'call-1',
        expectedRevision: item.revision,
        actor: { type: 'agent', bindingId: 'binding-a', role: 'publisher' },
        outcome: { status: 'accepted' },
        decisions: [{ type: 'transition', board: 'work', stage: 'done', idempotencyKey: 'call-1:published' }],
        causalChain: [],
        now: new Date(),
      })
      .finally(() => (settled = true));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    await writer.query('UPDATE factory_board_items SET revision = revision + 1 WHERE id = $1', [item.id]);
    await writer.query('COMMIT');

    await expect(evaluation).resolves.toEqual({ status: 'stale' });
    await expect(workItems.getTransitionResultByIngress(SCOPE.orgId, SCOPE.factoryProjectId, 'call-1')).resolves.toBe(
      null,
    );
    expect(await workItems.listDeferredDecisions(SCOPE.orgId, SCOPE.factoryProjectId)).toEqual([]);
  });
});
