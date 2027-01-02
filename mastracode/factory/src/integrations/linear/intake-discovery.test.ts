import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBoardRegistry } from '../../boards/index.js';
import { fakeRouteAuth } from '../../routes/test-utils.js';
import { createPlaintextFactorySecretEncryption } from '../../secret-encryption.js';
import { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import { createFactoryStorageForTests } from '../../storage/test-utils.js';
import { createIntakeWorkflow } from '../intake-workflow.js';
import { linearIntake } from './event-intake.js';
import { LINEAR_INTAKE_DISCOVERY_MAX_PAGES } from './intake-discovery.js';
import { LinearIntegration } from './integration.js';
import { attachLinearIssueReconciler } from './issue-reconciler.js';

// Real factory storage (LibSQL :memory:) and a real LinearIntegration; only
// Linear's GraphQL endpoint is stubbed.

interface IssueNode {
  id: string;
  identifier: string;
  projectId: string;
  updatedAt?: string;
}

function node(issue: IssueNode) {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: `Issue ${issue.identifier}`,
    url: `https://linear.app/acme/issue/${issue.identifier}`,
    priorityLabel: 'High',
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: issue.updatedAt ?? '2026-07-02T00:00:00Z',
    state: { name: 'Todo', type: 'unstarted' },
    project: { id: issue.projectId },
    assignee: { name: 'Ada' },
    creator: { name: 'Grace' },
    team: { id: 'team-1', key: 'ENG' },
    labels: { nodes: [{ name: 'bug' }] },
  };
}

/** Linear's `issues` query, served one issue per page from `pages`. */
function stubLinear(pages: IssueNode[][]) {
  const intakeQueries: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (!query.includes('query Intake')) throw new Error(`Unexpected Linear query: ${query}`);
      intakeQueries.push(variables);
      const index = variables.after ? Number(String(variables.after).replace('page-', '')) : 0;
      const hasNextPage = index + 1 < pages.length;
      return Response.json({
        data: {
          issues: {
            nodes: (pages[index] ?? []).map(node),
            pageInfo: { hasNextPage, endCursor: hasNextPage ? `page-${index + 1}` : null },
          },
        },
      });
    }),
  );
  return intakeQueries;
}

async function setup() {
  const seed = await createFactoryStorageForTests();
  const linear = new LinearIntegration({ clientId: 'lin_client', clientSecret: 'lin_secret' });
  linear.initialize({
    storage: seed.integrations.forIntegration('linear'),
    projects: seed.projects,
    auth: fakeRouteAuth(),
  });
  const boards = createBoardRegistry();
  const context = {
    auth: fakeRouteAuth({ enabled: true }),
    stateSigner: { stable: true, sign: () => 'state', verify: () => null },
    baseUrl: 'http://localhost:4111',
    storage: { intake: seed.intake, projects: seed.projects },
    runtime: { configVersion: 'factory-config-v1', workItems: seed.workItems, boards },
  };

  const connect = (orgId: string, overrides: Partial<Parameters<LinearIntegration['upsertConnection']>[0]> = {}) =>
    linear.upsertConnection({
      orgId,
      userId: 'u1',
      accessToken: `token-${orgId}`,
      refreshToken: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scope: 'read',
      workspaceName: 'Acme',
      workspaceUrlKey: 'acme',
      ...overrides,
    });

  const project = async (orgId: string, sourceIds: string[], bound: string[] = sourceIds) => {
    const created = await seed.projects.create({ orgId, userId: 'u1', input: { name: `${orgId}/repo` } });
    await seed.intake.saveConfig({ orgId, config: { linear: { enabled: true, sourceIds } } });
    for (const sourceId of bound) {
      await seed.intake.setBinding({ orgId, integrationId: 'linear', sourceId, factoryProjectId: created.id });
    }
    return created;
  };

  const filed = async (orgId: string, factoryProjectId: string) =>
    (await seed.workItems.listDeferredDecisions(orgId, factoryProjectId)).map(record => {
      const decision = record.decision as { type: string; sourceKey?: string };
      return { type: decision.type, sourceKey: decision.sourceKey };
    });

  const sweep = () => {
    const reconcile = attachLinearIssueReconciler(linear, context);
    if (!reconcile) throw new Error('Linear reconciler did not attach');
    return reconcile();
  };

  return { seed, linear, context, connect, project, filed, sweep };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Linear intake discovery', () => {
  it.each(['binding', 'connection', 'older Connect event'])('checks %s after listing acceptance', async change => {
    const { seed, linear, context, connect, project, filed } = await setup();
    const orgId = 'org-1';
    await connect(orgId);
    const board = await project(orgId, ['proj-1']);
    stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);
    const receipts = new IntakeDeliveries(seed.storage, createPlaintextFactorySecretEncryption());
    const adapter = linearIntake(linear, context, receipts)!;
    await adapter.source.scan('issues', (await adapter.source.targets())[0]!, async () => {}, 'test');
    const [id] = await receipts.claim(2);
    const { event } = (await receipts.resolve(id!))!;
    const binding = { orgId, integrationId: 'linear', factoryProjectId: board.id, sourceId: event.sourceId };
    if (change === 'binding') {
      await seed.intake.clearBinding(binding);
      await seed.intake.setBinding(binding);
    } else if (change === 'connection') {
      vi.spyOn(linear, 'loadConnection').mockResolvedValue({
        ...(await linear.loadConnection(orgId))!,
        id: 'replacement',
      });
    } else {
      const revision = '2001-01-01T00:00:00.000Z';
      await receipts.accept({
        ...event,
        sourceId: 'workspace',
        installationId: 'connect',
        deliveryId: 'webhook',
        revision,
        linear: { ...event.linear!, connect: true, updatedAt: revision },
      });
      expect(await receipts.claim(2)).toEqual([]);
    }
    const workflow = createIntakeWorkflow(receipts, adapter.evaluate);
    const process = async (id: string) => (await workflow.createRun({ runId: id })).start({ inputData: { id } });
    const active = change === 'older Connect event';
    expect(await process(id!)).toMatchObject({ result: active ? 'committed' : 'missing' });
    if (active) expect(await process((await receipts.claim(1))[0]!)).toMatchObject({ result: 'stale' });
    expect(await filed(orgId, board.id)).toHaveLength(active ? 1 : 0);
  });

  it('files a new issue on a bound source with no board open', async () => {
    const { connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const board = await project('org-1', ['proj-1']);
    const queries = stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);

    const summary = await sweep();

    expect(summary).toMatchObject({ observed: 1, failed: 0, errors: [] });
    expect(queries).toMatchObject([{ projectIds: ['proj-1'] }]);
    expect(await filed('org-1', board.id)).toEqual([{ type: 'upsertLinkedWorkItem', sourceKey: 'linear:ENG-1' }]);
  });

  it('files nothing twice when the issue has not changed between sweeps', async () => {
    const { connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const board = await project('org-1', ['proj-1']);
    stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);

    await sweep();
    await sweep();

    expect(await filed('org-1', board.id)).toEqual([{ type: 'upsertLinkedWorkItem', sourceKey: 'linear:ENG-1' }]);
  });

  it.each([
    { name: 'a selected source no project is bound to', selected: ['proj-1'], bound: [] as string[] },
    { name: 'a bound source the org no longer selects', selected: ['proj-2'], bound: ['proj-1'] },
  ])('does not list or file issues from $name', async ({ selected, bound }) => {
    const { connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const board = await project('org-1', selected, bound);
    const queries = stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);

    expect(await sweep()).toMatchObject({ observed: 0, failed: 0 });
    expect(queries).toEqual([]);
    expect(await filed('org-1', board.id)).toEqual([]);
  });

  it('files a project issue only where its project is bound, not through a team bound elsewhere', async () => {
    const { linear, connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const teamSourceId = 'linear-team:team-1';
    const selected = ['proj-1', teamSourceId];
    const projectBoard = await project('org-1', selected, ['proj-1']);
    const teamBoard = await project('org-1', selected, [teamSourceId]);
    const projectIssue = {
      id: 'issue-1',
      identifier: 'ENG-42',
      title: 'Project issue',
      url: 'https://linear.app/acme/issue/ENG-42',
      author: 'grace',
      state: 'Todo',
      stateType: 'unstarted',
      priority: 'High',
      assignee: null,
      source: 'ENG',
      sourceId: 'proj-1',
      labels: [],
      commentCount: null,
      createdAt: '2026-07-01T00:00:00Z',
      updatedAt: '2026-07-02T00:00:00Z',
    };
    const teamIssue = { ...projectIssue, id: 'issue-2', identifier: 'ENG-43', sourceId: teamSourceId };
    // Linear answers a team's listing with every issue of the team, the project's included.
    const listIssues = vi
      .spyOn(linear.intake, 'listIssues')
      .mockResolvedValue({ issues: [projectIssue, teamIssue], nextCursor: null });

    expect(await sweep()).toMatchObject({ observed: 2, failed: 0 });

    expect(listIssues).toHaveBeenCalledWith(
      expect.objectContaining({ sourceIds: [teamSourceId], attributionSourceIds: selected }),
    );
    expect(await filed('org-1', projectBoard.id)).toEqual([
      { type: 'upsertLinkedWorkItem', sourceKey: 'linear:ENG-42' },
    ]);
    expect(await filed('org-1', teamBoard.id)).toEqual([{ type: 'upsertLinkedWorkItem', sourceKey: 'linear:ENG-43' }]);
  });

  it('does not list Linear for an org that turned Linear intake off', async () => {
    const { seed, connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const board = await project('org-1', ['proj-1']);
    await seed.intake.saveConfig({ orgId: 'org-1', config: { linear: { enabled: false, sourceIds: ['proj-1'] } } });
    const queries = stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);

    expect(await sweep()).toMatchObject({ observed: 0, failed: 0 });
    expect(queries).toEqual([]);
    expect(await filed('org-1', board.id)).toEqual([]);
  });

  it(`files issues from at most ${LINEAR_INTAKE_DISCOVERY_MAX_PAGES} pages per project`, async () => {
    const { connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const board = await project('org-1', ['proj-1']);
    const pages = Array.from({ length: LINEAR_INTAKE_DISCOVERY_MAX_PAGES + 2 }, (_, index) => [
      { id: `issue-${index}`, identifier: `ENG-${index}`, projectId: 'proj-1' },
    ]);
    const queries = stubLinear(pages);

    expect(await sweep()).toMatchObject({ observed: LINEAR_INTAKE_DISCOVERY_MAX_PAGES });
    expect(queries).toHaveLength(LINEAR_INTAKE_DISCOVERY_MAX_PAGES);
    expect((await filed('org-1', board.id)).map(decision => decision.sourceKey).sort()).toEqual(
      pages.slice(0, LINEAR_INTAKE_DISCOVERY_MAX_PAGES).map(([issue]) => `linear:${issue!.identifier}`),
    );
  });

  it("files new issues when another project's cards cannot be read", async () => {
    const { seed, connect, project, filed, sweep } = await setup();
    await connect('org-1');
    const broken = await seed.projects.create({ orgId: 'org-2', userId: 'u2', input: { name: 'org-2/repo' } });
    const board = await project('org-1', ['proj-1']);
    stubLinear([[{ id: 'issue-1', identifier: 'ENG-1', projectId: 'proj-1' }]]);
    const listShared = seed.workItems.listShared.bind(seed.workItems);
    vi.spyOn(seed.workItems, 'listShared').mockImplementation(async input => {
      if (input.factoryProjectId === broken.id) throw new Error('cards unreadable');
      return listShared(input);
    });

    const summary = await sweep();

    expect(summary).toMatchObject({
      observed: 1,
      failed: 1,
      errors: [{ projectId: broken.id, error: 'cards unreadable' }],
    });
    expect(await filed('org-1', board.id)).toEqual([{ type: 'upsertLinkedWorkItem', sourceKey: 'linear:ENG-1' }]);
  });

  it('keeps filing for other orgs when one org must reconnect Linear', async () => {
    const { connect, project, filed, sweep } = await setup();
    // Expired with no refresh token: the org has to go through OAuth again.
    await connect('org-1', { expiresAt: new Date(Date.now() - 60_000) });
    await connect('org-2');
    const stale = await project('org-1', ['proj-1']);
    const healthy = await project('org-2', ['proj-2']);
    stubLinear([[{ id: 'issue-2', identifier: 'OPS-2', projectId: 'proj-2' }]]);

    const summary = await sweep();

    expect(summary).toMatchObject({ observed: 1, failed: 1, errors: [{ projectId: 'org:org-1' }] });
    expect(await filed('org-1', stale.id)).toEqual([]);
    expect(await filed('org-2', healthy.id)).toEqual([{ type: 'upsertLinkedWorkItem', sourceKey: 'linear:OPS-2' }]);
  });
});
