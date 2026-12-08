import { randomUUID } from 'node:crypto';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished } from 'vitest';

import { FactoryProjectsStorage } from '../projects/base.js';
import { StoredBoardsStorage } from './base.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('a new project’s intake on %s', backend => {
  async function open({ withBoards = true } = {}) {
    const storage =
      backend === 'postgres'
        ? new PgFactoryStorage({ id: `intake-evaluator-${randomUUID()}`, connectionString: postgresUrl! })
        : new LibSQLFactoryStorage({ id: `intake-evaluator-${randomUUID()}`, url: ':memory:' });
    const projects = storage.registerDomain(new FactoryProjectsStorage());
    const boards = withBoards ? storage.registerDomain(new StoredBoardsStorage()) : undefined;
    await storage.init();
    onTestFinished(() => storage.close());
    return { storage, projects, boards: boards! };
  }

  it('still adds the default rules on a new project’s first intake read', async () => {
    const { projects, boards } = await open();
    const orgId = `org-${randomUUID()}`;
    const project = await projects.create({ orgId, userId: 'admin', input: { name: 'New' } });

    expect((await boards.listIntakeRoutes({ orgId, factoryProjectId: project.id })).length).toBeGreaterThan(0);
  });

  it('keeps a new project’s order its own, so a board added later is asked before Work’s catch-all', async () => {
    const { projects, boards } = await open();
    const orgId = `org-${randomUUID()}`;
    const project = await projects.create({ orgId, userId: 'admin', input: { name: 'New' } });
    const scope = { orgId, factoryProjectId: project.id };
    const phases = [
      { key: 'intake', name: 'Intake', kind: 'resting' as const },
      { key: 'done', name: 'Done', kind: 'terminal' as const },
    ];
    await boards.create(scope, { key: 'work', name: 'Work', phases }, 'admin');
    expect(await boards.readIntakeOrder(scope)).toEqual({ boardKeys: ['work'], origin: 'explicit' });

    await boards.create(scope, { key: 'notes', name: 'Notes', phases }, 'admin');
    await boards.createIntakeRoute(
      scope,
      {
        name: 'Notes',
        target: { boardKey: 'notes' },
        when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: 'notes' }] },
      },
      'admin',
    );
    // Derived from the rule list, Work (whose default rules lead it) would come first and take everything.
    expect(await boards.readIntakeOrder(scope)).toEqual({ boardKeys: ['notes', 'work'], origin: 'explicit' });
  });

  it('gives a project its own intake order where the boards domain is not registered', async () => {
    const { storage, projects } = await open({ withBoards: false });
    const orgId = `org-${randomUUID()}`;
    const project = await projects.create({ orgId, userId: 'admin', input: { name: 'Alone' } });

    expect(
      await storage.ops.findOne('factory_intake_route_locks', { org_id: orgId, factory_project_id: project.id }),
    ).toMatchObject({ intake_order: [], intake_order_origin: 'explicit' });
  });
});
