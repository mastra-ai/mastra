import { createHmac } from 'node:crypto';
import { AuthStorage } from '@mastra/code-sdk/auth/storage';
import { RequestContext } from '@mastra/core/request-context';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { DispatcherBoardEngine } from '../../board-engine/engine.js';
import { createBoardRegistry } from '../../boards/index.js';

import { ProjectBoardCache } from '../../boards/project-boards.js';
import { createTriageWorkRegistry } from '../../boards/test-utils.js';
import { workSeedWithSelfReview } from '../../boards/work-migrations.js';
import { assembleFactoryApiRoutes } from '../../routes/surface.js';
import { fakeRouteAuth, mountApiRoutes } from '../../routes/test-utils.js';
import { FactoryDecisionDispatcher } from '../../rules/dispatcher.js';
import { exitOutcome } from '../../rules/exit-result.js';
import { ingestToolResult } from '../../rules/test-utils.js';
import { createFactoryOutcomeTools } from '../../rules/tools.js';
import { FactoryTransitionService } from '../../rules/transition-service.js';
import { LiveSessions } from '../../session/live-sessions.js';
import { createStateSigner } from '../../state-signing.js';
import { AuditDomain } from '../../storage/domains/audit/domain.js';
import type { StoredBoardInput } from '../../storage/domains/boards/base.js';
import {
  createFactoryStorageForTests,
  createIsolatedFactoryPostgresForTests,
  finishQueuedRunsForTests,
} from '../../storage/test-utils.js';
import { defaultGithubRules } from './default-rules.js';
import { GithubIntegration } from './integration.js';
import { GithubRules } from './rules.js';

/**
 * The whole pull request loop, driven through the GitHub rules and the real dispatcher, on a
 * board an admin stored with phase names of its own. Nothing about it is Work's: the loop runs
 * because its phases say what they do (who runs them, which outcomes end them, what gates a change
 * request).
 */
const shipBoard: StoredBoardInput = {
  key: 'ship',
  name: 'Ship',
  phases: [
    // Pull requests a route files here go straight on to review, as Work's Intake lets them.
    { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['think', 'make', 'pr', 'dropped'] },
    {
      key: 'think',
      name: 'Think',
      kind: 'working',
      runner: { context: 'triage', skill: 'factory-triage' },
      nextPhases: ['inbox', 'make', 'dropped'],
    },
    {
      key: 'make',
      name: 'Make',
      kind: 'working',
      runner: { context: 'work', skill: 'factory-build' },
      nextPhases: ['check', 'pr', 'dropped'],
    },
    {
      key: 'check',
      name: 'Check',
      kind: 'working',
      runner: { context: 'review', skill: 'factory-self-review' },
      outcomes: [
        { key: 'approve', label: 'Approved', to: 'check' },
        { key: 'request-changes', label: 'Changes requested', to: 'make' },
        { key: 'park', label: 'Needs a person', to: 'inbox' },
      ],
      tools: ['source_control_create_change_request'],
      exitTool: { id: 'factory_self_review', autoApprove: true },
      nextPhases: ['make', 'pr', 'inbox'],
    },
    {
      key: 'pr',
      name: 'PR',
      kind: 'working',
      runner: { context: 'review', skill: 'factory-review' },
      outcomes: [
        { key: 'approve', label: 'Approved', to: 'pr' },
        { key: 'request-changes', label: 'Changes requested', to: 'make' },
      ],
      nextPhases: ['make', 'inbox', 'shipped', 'dropped'],
    },
    { key: 'shipped', name: 'Shipped', kind: 'terminal' },
    { key: 'dropped', name: 'Dropped', kind: 'terminal' },
  ],
};

/** The same parts of the loop on each board, by that board's own keys. */
interface Loop {
  name: string;
  board: string;
  rest: string;
  toBuild: readonly string[];
  build: string;
  /** The board's self-review phase; Work has none. */
  selfReview?: string;
  review: string;
  completed: string;
  canceled: string;
  /** The project's Work row was stored while Work still had its self-review phase. */
  storedWithSelfReview?: true;
}

const work = {
  board: 'work',
  rest: 'intake',
  toBuild: ['planning', 'execute'],
  build: 'execute',
  review: 'pr-review',
  completed: 'done',
  canceled: 'canceled',
} as const;

const LOOPS: readonly Loop[] = [
  {
    name: 'a custom board with its own self-review phase',
    board: 'ship',
    rest: 'inbox',
    toBuild: ['make'],
    build: 'make',
    selfReview: 'check',
    review: 'pr',
    completed: 'shipped',
    canceled: 'dropped',
  },
  { name: "a new project's Work board, which has no self-review phase", ...work },
  {
    name: 'a Work board stored while Work still had its self-review phase',
    ...work,
    selfReview: 'review',
    storedWithSelfReview: true,
  },
];

const SHA = 'abc1234def000000000000000000000000000000';
const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

function issueOpened() {
  return {
    event: 'issues',
    deliveryId: 'delivery-issue',
    payload: {
      action: 'opened',
      installation: { id: 7 },
      repository: { id: 10, full_name: 'acme/repo' },
      sender: { login: 'maintainer' },
      issue: {
        number: 42,
        title: 'Issue 42',
        html_url: 'https://github.com/acme/repo/issues/42',
        created_at: '2030-01-01T00:00:00Z',
      },
    },
  };
}

function pullRequest(
  action: 'opened' | 'synchronize' | 'closed',
  deliveryId: string,
  merged = false,
  sender = 'maintainer',
) {
  return {
    event: 'pull_request',
    deliveryId,
    payload: {
      action,
      installation: { id: 7 },
      repository: { id: 10, full_name: 'acme/repo' },
      sender: { login: sender, type: sender.endsWith('[bot]') ? 'Bot' : 'User' },
      pull_request: {
        number: 17,
        title: 'PR 17',
        html_url: 'https://github.com/acme/repo/pull/17',
        created_at: '2030-01-01T00:00:00Z',
        state: action === 'closed' ? 'closed' : 'open',
        merged,
        head: { ref: 'factory/issue-42', sha: SHA },
        base: { ref: 'main' },
      },
    },
  };
}

/** A maintainer's "Request changes" review on the pull request. */
function personRequestingChanges(deliveryId: string) {
  const pull = pullRequest('opened', deliveryId).payload;
  return {
    event: 'pull_request_review',
    deliveryId,
    payload: {
      ...pull,
      action: 'submitted',
      review: {
        id: 100,
        state: 'changes_requested',
        body: 'This needs a different approach.',
        html_url: 'https://github.com/acme/repo/pull/17#pullrequestreview-100',
        user: { login: 'maintainer' },
        commit_id: SHA,
      },
    },
  };
}

/** Factory's reviewer posting its request-changes review, which reaches Factory before the verdict is recorded. */
function factoryReviewRequestingChanges(deliveryId: string) {
  const pull = pullRequest('opened', deliveryId, false, 'factory-app[bot]').payload;
  return {
    event: 'pull_request_review',
    deliveryId,
    payload: {
      ...pull,
      action: 'submitted',
      review: {
        id: 99,
        state: 'commented',
        body: '## Verdict: request changes\n\nReviewed head: ' + SHA,
        html_url: 'https://github.com/acme/repo/pull/17#pullrequestreview-99',
        user: { login: 'factory-app[bot]' },
        commit_id: SHA,
      },
    },
  };
}

async function harness(
  backend: string,
  loop: Loop,
  ship: StoredBoardInput = shipBoard,
  /** The phase the project's route files issues in; the board's initial phase when unset. */
  issuePhase?: string,
) {
  const storage: FactoryStorage =
    backend === 'postgres'
      ? await createIsolatedFactoryPostgresForTests(postgresUrl!)
      : new LibSQLFactoryStorage({ id: `any-board-pr-loop-${loop.board}-${loop.selfReview}`, url: ':memory:' });
  const seeded = await createFactoryStorageForTests(storage);
  const workItems = seeded.workItems;
  const sourceControl = seeded.sourceControl.forIntegration('github');
  const integrationStorage = seeded.integrations.forIntegration<
    Record<string, unknown>,
    Record<string, unknown>,
    { kind: 'factory-pr-provenance'; factoryProjectId: string; workItemId: string }
  >('github');
  const project = await seeded.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Loop' } });
  const scope = { orgId: 'org-1', factoryProjectId: project.id };
  const installation = await sourceControl.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: '7',
  });
  const repository = await sourceControl.repositories.upsert({
    orgId: 'org-1',
    input: { installationId: installation.id, externalId: '10', slug: 'acme/repo', defaultBranch: 'main' },
  });
  const connection = await sourceControl.connections.create({
    orgId: 'org-1',
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: 'user-1',
  });
  await sourceControl.projectRepositories.link({
    orgId: 'org-1',
    connectionId: connection.id,
    repositoryId: repository.id,
  });
  await seeded.intake.saveConfig({ orgId: 'org-1', config: { github: { enabled: true, sourceIds: ['acme/repo'] } } });

  if (loop.storedWithSelfReview) {
    // The project's Work row as Factory stored it back then: its row is its board from then on.
    await seeded.boards.insertIfMissing(scope, workSeedWithSelfReview(), 'factory');
  }
  // Factory's own registry, as production runs; the stored-with-self-review loop walks that old row,
  // Triage included.
  const codeRegistry = loop.storedWithSelfReview ? createTriageWorkRegistry() : createBoardRegistry();
  const boards = new ProjectBoardCache({ codeRegistry, storage: seeded.boards, recheckMs: 0 });
  if (loop.board === 'work' && !loop.storedWithSelfReview) {
    // A project created now: the create route stores today's Work, which has no Triage.
    await boards.seedNewProject(scope);
    const work = await seeded.boards.get(scope, 'work');
    expect(work!.phases.map(phase => phase.key)).not.toContain('triage');
  }
  if (loop.board === 'ship') {
    // An admin adds Ship to a project that already stored Factory's boards: the board API
    // stores them before a project's first board of its own, so Work sits beside Ship.
    await boards.load(scope);
    expect(await seeded.boards.get(scope, 'work')).not.toBeNull();
    // The board goes in through the same write path the API and the UI use, and the
    // project's routes send its issues and pull requests there, ahead of Work's defaults.
    await seeded.boards.create(scope, ship, 'admin');
    const issues = await seeded.boards.createIntakeRoute(
      scope,
      {
        name: 'Issues go to Ship',
        when: { operator: 'AND', conditions: [{ field: 'source.kind', operator: 'equals', value: 'issue' }] },
        target: { boardKey: 'ship', ...(issuePhase ? { phaseKey: issuePhase } : {}) },
      },
      'admin',
    );
    const pullRequests = await seeded.boards.createIntakeRoute(
      scope,
      {
        name: 'Pull requests go to Ship review',
        when: { operator: 'AND', conditions: [{ field: 'source.kind', operator: 'equals', value: 'pull_request' }] },
        target: { boardKey: 'ship', phaseKey: 'pr' },
      },
      'admin',
    );
    // Only routes move a card on a pull request event that doesn't settle it, and Factory's default
    // ones are Work's: the admin writes Ship's, trusting only people with write access (or Factory).
    const trustedActor = { field: 'actor.trusted', operator: 'equals', value: true } as const;
    await seeded.boards.createIntakeRoute(
      scope,
      {
        name: "Ship's builds go out for review",
        on: ['pull_request.opened'],
        when: {
          operator: 'AND',
          conditions: [
            { field: 'source.kind', operator: 'not_equals', value: 'pull_request' },
            { field: 'card.phase', operator: 'in', value: ['make', 'check'] },
            trustedActor,
          ],
        },
        target: { boardKey: 'ship', phaseKey: 'pr' },
      },
      'admin',
    );
    await seeded.boards.createIntakeRoute(
      scope,
      {
        name: 'Pushes re-review on Ship',
        on: ['pull_request.synchronized'],
        when: { operator: 'AND', conditions: [{ field: 'card.phase', operator: 'in', value: ['pr'] }, trustedActor] },
        target: { boardKey: 'ship', phaseKey: 'pr' },
      },
      'admin',
    );
    // Merges and closes move a card only where a route sends it: Ship's own settle its cards.
    await seeded.boards.createIntakeRoute(
      scope,
      {
        name: 'Merged pull requests ship',
        on: ['pull_request.merged'],
        when: null,
        target: { boardKey: 'ship', phaseKey: 'shipped' },
      },
      'admin',
    );
    await seeded.boards.createIntakeRoute(
      scope,
      {
        name: "Ship's pull requests closed unmerged drop",
        on: ['pull_request.closed'],
        when: { operator: 'AND', conditions: [{ field: 'source.kind', operator: 'equals', value: 'pull_request' }] },
        target: { boardKey: 'ship', phaseKey: 'dropped' },
      },
      'admin',
    );
    await seeded.boards.createIntakeRoute(
      scope,
      {
        name: "Ship's issues whose pull request closed unmerged go back to the inbox",
        on: ['pull_request.closed'],
        when: {
          operator: 'AND',
          conditions: [
            { field: 'source.kind', operator: 'not_equals', value: 'pull_request' },
            { field: 'pullRequest.working', operator: 'equals', value: true },
          ],
        },
        target: { boardKey: 'ship', phaseKey: 'inbox' },
      },
      'admin',
    );
    const routes = await seeded.boards.listIntakeRoutes(scope);
    await seeded.boards.reorderIntakeRoutes(
      scope,
      [
        issues.id,
        pullRequests.id,
        ...routes.map(route => route.id).filter(id => id !== issues.id && id !== pullRequests.id),
      ],
      'admin',
    );
  }

  const configVersion = 'any-board-pr-loop-v1';
  const transitionService = new FactoryTransitionService({ storage: workItems, configVersion, boards });
  const rules = new GithubRules({
    github: {
      rules: defaultGithubRules,
      slug: 'factory-app',
      // GitHub never lists an app bot as a collaborator: its permission lookup answers nothing.
      getRepositoryCollaboratorPermission: vi.fn(async (_installationId: number, _repository: string, login: string) =>
        login.endsWith('[bot]') ? undefined : 'write',
      ),
    } as never,
    sourceControl,
    integrationStorage,
    projects: seeded.projects,
    intake: seeded.intake,
    storage: workItems,
    boards,
    configVersion,
  });
  /** Threads whose agent run is live, as the session controller would list them. */
  const liveThreads = new Set<string>();
  const dispatcher = new FactoryDecisionDispatcher({
    controller: {
      getSession: vi.fn(async () => undefined),
      listActiveThreadRuns: () => [...liveThreads].map(threadId => ({ threadId })),
    } as never,
    transitionService,
    storage: workItems,
    boards,
    intakeRoutes: seeded.boards,
    // Runs stay queued: the test plays every agent itself, through the tools agents get.
    ownerId: 'worker-loop',
  });
  let tick = 0;
  const deliver = async (delivery: unknown) => {
    await rules.ingest(delivery as never);
    for (let pass = 0; pass < 3; pass++) {
      await dispatcher.runOnce(new Date(Date.parse('2030-01-01T00:00:00Z') + 1000 * tick++));
    }
  };
  const card = async (id: string) => (await workItems.get({ orgId: 'org-1', id }))!;
  const cards = () => workItems.list(scope);
  /** The runs the card's phases asked for: role and skill, oldest first. */
  const runs = async (id: string) =>
    (await workItems.listDeferredDecisions('org-1', project.id))
      .filter(entry => entry.workItemId === id && entry.decision.type === 'invokeSkill')
      .map(entry => {
        const decision = entry.decision as { role: string; skillName: string };
        return `${decision.role}:${decision.skillName}`;
      });
  /** A person moving the card, the way the board UI does, once what was queued for it has run. */
  const move = async (id: string, stage: string) => {
    await finishQueuedRunsForTests(workItems, new Date(Date.parse('2030-01-01T00:00:00Z') + 1000 * tick++));
    const current = await card(id);
    return transitionService.transition({
      ...scope,
      workItemId: id,
      board: loop.board,
      stage,
      expectedRevision: current.revision,
      actor: { type: 'human', id: 'user-1' },
      ingress: { type: 'human', identity: `move-${id}-${stage}-${tick++}` },
      cause: 'board_move',
    });
  };
  let sessions = 0;
  /** Binds a fresh agent session in `role` to the card and hands back the tools it would get. */
  const agent = async (id: string, role: string) => {
    sessions += 1;
    const current = await card(id);
    await workItems.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: project.id,
      workItem: {
        id,
        input: { title: current.title, stages: [...current.stages], sessions: {}, metadata: {} },
      },
      role,
      session: { sessionId: `resource-${sessions}`, branch: 'factory/issue-42', threadId: `thread-${sessions}` },
      resourceId: `resource-${sessions}`,
      kickoffKey: `kickoff-${sessions}`,
      kickoffMessage: null,
    });
    const requestContext = new RequestContext();
    requestContext.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    requestContext.set('controller', {
      resourceId: `resource-${sessions}`,
      threadId: `thread-${sessions}`,
      sessionId: `resource-${sessions}`,
      session: { id: `session-${sessions}`, ownerId: 'code', modeId: 'build' },
      getState: () => ({ factoryProjectId: project.id }),
    });
    const tools = await createFactoryOutcomeTools({ requestContext, storage: workItems, boards });
    const report = tools.factory_report_outcome as unknown as {
      execute: (input: unknown, context: unknown) => Promise<unknown>;
    };
    const binding = async () =>
      (await workItems.findActiveRunBindingForSession({
        orgId: 'org-1',
        factoryProjectId: project.id,
        sessionId: `resource-${session}`,
      }))!;
    const session = sessions;
    return {
      tools,
      threadId: `thread-${session}`,
      /** The agent reports how its phase ended, through the tool it is given. */
      report: (outcome: string) =>
        report.execute(
          { outcome, reason: 'Maintenance: ready to plan.' },
          { requestContext, agent: { toolCallId: `report-${session}` } },
        ),
      /** The agent's run ends: Factory applies the outcome it reported through the board engine. */
      runEnds: async () => {
        const engine = new DispatcherBoardEngine({ transitionService, workItems, boards });
        return engine.runEnded(await binding(), engine);
      },
      /** A self-reviewer ends its pass with the phase's exit tool, whose result the session's processor records. */
      selfReview: async (input: { outcome: string; details?: string }) => {
        const toolCallId = `self-review-${session}`;
        const result = await (tools.factory_self_review as unknown as typeof report).execute(
          { ...input, reason: `Self-review: ${input.outcome}.`, headSha: SHA },
          { requestContext, agent: { toolCallId } },
        );
        await ingestToolResult({
          storage: workItems,
          boards,
          requestContext,
          toolCallId,
          toolName: 'factory_self_review',
          result,
        });
        return result;
      },
      /**
       * A reviewer ends its pass the way the review skills do. A review phase that ends with the
       * review it publishes (Work's Review) gets approve from source_control_review_change_request,
       * request-changes on a pull request Factory opened (`author`, Factory's app by default), or
       * author-changes on anyone else's, and the session's processor records it. Other review
       * phases report their outcome with factory_report_outcome.
       */
      verdict: async ({
        verdict,
        findings,
        author = 'factory-app[bot]',
      }: {
        verdict: 'approve' | 'request changes';
        findings?: string;
        author?: string;
      }) => {
        const toolCallId = `verdict-${sessions}-${tick++}`;
        const exitTool = (await boards.load(scope)).get(loop.board)?.phases[loop.review]?.exitTool;
        if (exitTool?.id !== 'source_control_review_change_request') {
          return report.execute(
            {
              outcome: verdict === 'approve' ? 'approve' : 'request-changes',
              reason: `Review: ${verdict}.`,
              ...(findings ? { details: findings } : {}),
              headSha: SHA,
            },
            { requestContext, agent: { toolCallId } },
          );
        }
        const outcome =
          verdict === 'approve'
            ? 'approve'
            : author.toLowerCase() === 'factory-app[bot]'
              ? 'request-changes'
              : 'author-changes';
        const result = {
          id: 'review-1',
          ...exitOutcome({
            outcome,
            reason: `Review: ${verdict}.`,
            ...(findings ? { details: findings } : {}),
            headSha: SHA,
          }),
        };
        await ingestToolResult({
          storage: workItems,
          boards,
          requestContext,
          toolCallId,
          toolName: 'source_control_review_change_request',
          result,
        });
        return result;
      },
    };
  };
  /** What `source_control_create_change_request` leaves behind: the pull request names the card that opened it. */
  const authored = (workItemId: string) =>
    integrationStorage.subscriptions.create({
      orgId: 'org-1',
      targetKey: 'factory-pr-provenance:10:17',
      threadId: 'thread-pr',
      status: 'active',
      data: { kind: 'factory-pr-provenance', factoryProjectId: project.id, workItemId },
    });
  const phases = async () => (await seeded.boards.get(scope, loop.board))!.phases.map(phase => phase.key);
  /** Lets the dispatcher work through what is queued. */
  const settle = async () => {
    for (let pass = 0; pass < 3; pass++) {
      await dispatcher.runOnce(new Date(Date.parse('2030-01-01T00:00:00Z') + 1000 * tick++));
    }
  };
  const decisions = () => workItems.listDeferredDecisions('org-1', project.id);
  const webhook = () => {
    const secret = 'test-webhook-secret';
    const github = new GithubIntegration({
      appId: '1',
      privateKey: 'unused',
      clientId: 'unused',
      clientSecret: 'unused',
      slug: 'factory-app',
      webhookSecret: secret,
    });
    vi.spyOn(github, 'getRepositoryCollaboratorPermission').mockResolvedValue('write');
    const auth = fakeRouteAuth();
    const app = new Hono();
    mountApiRoutes(
      app,
      assembleFactoryApiRoutes({
        controllerId: 'factory-test',
        controller: {} as never,
        liveSessions: new LiveSessions({ onSessionCreated: vi.fn(), onSessionDeleted: vi.fn() }),
        auth,
        authStorage: new AuthStorage('/dev/null'),
        audit: new AuditDomain({ auth, audit: seeded.audit, projects: seeded.projects }),
        publicOrigin: 'http://localhost',
        stateSigner: createStateSigner(secret),
        factoryStorage: storage,
        integrationStorage: seeded.integrations,
        sourceControlStorage: seeded.sourceControl,
        domains: { ...seeded, modelCredentials: seeded.credentials },
        integrations: [{ integration: github, ready: true, ensureReady: async () => {} }],
        intakeReady: true,
        factoryReady: true,
        knowledgeEnabled: false,
        mcpEnabled: false,
        configVersion,
        boardRegistry: boards,
        storedBoards: { storage: seeded.boards, cache: boards },
        factoryTransitionService: transitionService,
      }),
    );
    return async (delivery: ReturnType<typeof pullRequest>) => {
      const body = JSON.stringify(delivery.payload);
      const response = await app.request('/web/github/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': delivery.event,
          'x-github-delivery': delivery.deliveryId,
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
        },
        body,
      });
      expect(response.status).toBe(202);
      await settle();
    };
  };
  return { decisions, deliver, settle, card, cards, runs, move, agent, authored, phases, liveThreads, webhook };
}

it('attaches a pull request opened by webhook to its existing stored-board card', async () => {
  const h = await harness('libsql', LOOPS[0]!);
  await h.deliver(issueOpened());
  const [issue] = await h.cards();
  expect(issue).toMatchObject({ board: 'ship', stages: ['inbox'] });
  for (const stage of LOOPS[0]!.toBuild) {
    await expect(h.move(issue!.id, stage)).resolves.toMatchObject({ status: 'accepted' });
  }
  await h.authored(issue!.id);

  await h.webhook()(pullRequest('opened', 'delivery-opened', false, 'factory-app[bot]'));

  expect(await h.cards()).toMatchObject([{ id: issue!.id, board: 'ship', stages: [LOOPS[0]!.review] }]);
});

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('the pull request loop on %s', backend => {
  describe.each(LOOPS)('on $name', loop => {
    async function cardInBuild(h: Awaited<ReturnType<typeof harness>>) {
      await h.deliver(issueOpened());
      const [issue, ...rest] = await h.cards();
      expect(rest).toEqual([]);
      expect(issue).toMatchObject({ board: loop.board, stages: [loop.rest] });
      for (const stage of loop.toBuild) {
        await expect(h.move(issue!.id, stage)).resolves.toMatchObject({ status: 'accepted' });
      }
      return issue!.id;
    }

    async function cardInReview(h: Awaited<ReturnType<typeof harness>>) {
      const id = await cardInBuild(h);
      await h.authored(id);
      await h.deliver(pullRequest('opened', 'delivery-opened'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      return id;
    }

    it('builds (self-reviewing where the board has a self-review phase), attaches the pull request it opens, reviews it, re-reviews a push and finishes on merge', async () => {
      const h = await harness(backend, loop);
      const id = await cardInBuild(h);

      if (loop.selfReview) {
        // Self-review: the reviewer's requested changes send the card back to its build phase.
        await h.move(id, loop.selfReview);
        const selfReviewer = await h.agent(id, 'review');
        await expect(
          selfReviewer.selfReview({ outcome: 'request-changes', details: 'Missing test.' }),
        ).resolves.toMatchObject({ factoryExit: 'outcome', outcome: 'request-changes' });
        // The result reports the outcome it names; the card moves once the reviewer's run ends.
        expect(await h.card(id)).toMatchObject({ stages: [loop.selfReview] });
        await expect(selfReviewer.runEnds()).resolves.toBe(true);
        expect(await h.card(id)).toMatchObject({
          stages: [loop.build],
          metadata: expect.objectContaining({
            outcomeRecords: {
              [loop.selfReview]: expect.objectContaining({ outcome: 'request-changes', sentBack: true }),
            },
            outcomeCounts: { [loop.selfReview]: { 'request-changes': 1 } },
          }),
        });
      } else {
        // No phase to self-review in: the builder opens the change request itself.
        expect(await h.phases()).not.toContain('review');
        await expect(h.move(id, 'review')).resolves.toMatchObject({ status: 'rejected' });
      }

      // The builder opens the pull request: it joins the card, which goes out for review.
      await h.authored(id);
      await h.deliver(pullRequest('opened', 'delivery-opened'));
      expect(await h.cards()).toHaveLength(1);
      const reviewed = await h.card(id);
      expect(reviewed).toMatchObject({ board: loop.board, stages: [loop.review] });
      expect(reviewed.metadata).toMatchObject({ openPullRequestNumber: 17 });
      expect(await h.runs(id)).toContain('review:factory-review');

      // A push re-enters the review phase, which queues a fresh review pass.
      const before = (await h.runs(id)).filter(run => run === 'review:factory-review').length;
      await h.deliver(pullRequest('synchronize', 'delivery-push'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      expect((await h.runs(id)).filter(run => run === 'review:factory-review')).toHaveLength(before + 1);

      // The reviewer posts its review on the pull request, then records its verdict: the posted
      // review waits out the live review run, so the verdict still lands.
      const reviewer = await h.agent(id, 'review');
      h.liveThreads.add(reviewer.threadId);
      await h.deliver(factoryReviewRequestingChanges('delivery-review'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      await reviewer.verdict({ verdict: 'request changes' });
      expect(await h.card(id)).toMatchObject({
        stages: [loop.review],
        metadata: expect.objectContaining({
          outcomeRecords: expect.objectContaining({
            [loop.review]: expect.objectContaining({ outcome: 'request-changes', sentBack: true, headSha: SHA }),
          }),
        }),
      });
      // Requested changes send the card back to its build phase once the review run ends; the
      // posted review then finds it there and only hands its message to the build pass.
      h.liveThreads.delete(reviewer.threadId);
      await expect(reviewer.runEnds()).resolves.toBe(true);
      await h.settle();
      expect(await h.card(id)).toMatchObject({ stages: [loop.build] });
      expect((await h.runs(id)).filter(run => run === 'work:factory-build').length).toBeGreaterThan(0);

      // The builder pushes its fixes and hands the card on, which reviews them again.
      const rounds = (await h.runs(id)).filter(run => run === 'review:factory-review').length;
      const builder = await h.agent(id, 'work');
      // Work names its outcome to PR review 'review'; a stored Work board, whose Building still has
      // its self-review phase, and Ship name it after the phase itself.
      await builder.report(loop.board === 'work' && !loop.storedWithSelfReview ? 'review' : loop.review);
      await expect(builder.runEnds()).resolves.toBe(true);
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      expect((await h.runs(id)).filter(run => run === 'review:factory-review')).toHaveLength(rounds + 1);

      // The merge finishes the card in the board's completing phase.
      await h.deliver(pullRequest('closed', 'delivery-merged', true));
      expect(await h.card(id)).toMatchObject({ board: loop.board, stages: [loop.completed] });
    });

    it("sends the card back to Building when the reviewer's run ends after its review but before its verdict", async () => {
      const h = await harness(backend, loop);
      const id = await cardInReview(h);
      const reviewer = await h.agent(id, 'review');
      h.liveThreads.add(reviewer.threadId);
      await h.deliver(factoryReviewRequestingChanges('delivery-review'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      h.liveThreads.delete(reviewer.threadId);
      await h.settle();
      await h.settle();
      await h.settle();
      await h.settle();
      expect(await h.card(id)).toMatchObject({ stages: [loop.build] });
    });

    it('keeps the card in Review when the reviewer approves after first requesting changes', async () => {
      const h = await harness(backend, loop);
      const id = await cardInReview(h);
      const reviewer = await h.agent(id, 'review');
      await reviewer.verdict({ verdict: 'request changes' });
      await reviewer.verdict({ verdict: 'approve' });
      await reviewer.runEnds();
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
    });

    // Factory's builder works only on pull requests Factory's app opened: on Work, the reviewer's
    // requested changes on a maintainer's pull request that closes the issue leave the card in review.
    it.runIf(loop.board === 'work' && !loop.storedWithSelfReview)(
      "keeps the card in review when the reviewer requests changes on a maintainer's pull request",
      async () => {
        const h = await harness(backend, loop);
        const id = await cardInBuild(h);
        const opened = pullRequest('opened', 'delivery-opened');
        await h.deliver({
          ...opened,
          payload: {
            ...opened.payload,
            pull_request: {
              ...opened.payload.pull_request,
              head: { ref: 'maintainer/fix-42', sha: SHA },
              body: 'Fixes #42',
              user: { login: 'maintainer', type: 'User' },
            },
          },
        });
        expect(await h.cards()).toHaveLength(1);
        // A board that routes the maintainer's pull request into review has it there already;
        // otherwise a person sends the card on to review it.
        if ((await h.card(id)).stages[0] !== loop.review) {
          await expect(h.move(id, loop.review)).resolves.toMatchObject({ status: 'accepted' });
        }

        const reviewer = await h.agent(id, 'review');
        await reviewer.verdict({ verdict: 'request changes', author: 'maintainer' });
        expect(await h.card(id)).toMatchObject({
          metadata: expect.objectContaining({
            outcomeRecords: expect.objectContaining({
              [loop.review]: expect.objectContaining({ outcome: 'author-changes', headSha: SHA }),
            }),
          }),
        });
        await reviewer.runEnds();
        await h.settle();
        expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      },
    );

    it('sends the card back to Building at once when a person requests changes with no run in flight', async () => {
      const h = await harness(backend, loop);
      const id = await cardInReview(h);
      await h.deliver(personRequestingChanges('delivery-person'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.build] });
    });

    it("waits out the live review run before a person's change request sends the card back", async () => {
      const h = await harness(backend, loop);
      const id = await cardInReview(h);
      const reviewer = await h.agent(id, 'review');
      h.liveThreads.add(reviewer.threadId);
      await h.deliver(personRequestingChanges('delivery-person'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });
      await reviewer.verdict({ verdict: 'approve' });
      h.liveThreads.delete(reviewer.threadId);
      await h.settle();
      await h.settle();
      await h.settle();
      await h.settle();
      expect(await h.card(id)).toMatchObject({ stages: [loop.build] });
    });

    // Factory's app bot is never a collaborator, so its permission lookup answers nothing: its
    // authorship is its trust signal. The reviews its own opened pull request and pushes queue
    // start without a person, like a maintainer's.
    it("reviews Factory's own pull request and its pushes without a person when Factory's app sends the events", async () => {
      const h = await harness(backend, loop);
      const id = await cardInBuild(h);
      await h.authored(id);
      const reviews = async () =>
        (await h.decisions()).filter(
          entry =>
            entry.workItemId === id &&
            entry.decision.type === 'invokeSkill' &&
            (entry.decision as { skillName?: string }).skillName === 'factory-review',
        );

      await h.deliver(pullRequest('opened', 'delivery-opened', false, 'factory-app[bot]'));
      expect(await h.card(id)).toMatchObject({ board: loop.board, stages: [loop.review] });
      const opened = await reviews();
      expect(opened.length).toBeGreaterThanOrEqual(1);
      expect(opened.map(entry => entry.status)).not.toContain('proposed');

      await h.deliver(pullRequest('synchronize', 'delivery-push', false, 'factory-app[bot]'));
      const pushed = await reviews();
      expect(pushed).toHaveLength(opened.length + 1);
      expect(pushed.map(entry => entry.status)).not.toContain('proposed');
    });

    it('sends the card back to rest when its pull request closes unmerged', async () => {
      const h = await harness(backend, loop);
      const id = await cardInBuild(h);
      await h.authored(id);
      await h.deliver(pullRequest('opened', 'delivery-opened'));
      expect(await h.card(id)).toMatchObject({ stages: [loop.review] });

      await h.deliver(pullRequest('closed', 'delivery-closed'));
      expect(await h.card(id)).toMatchObject({ board: loop.board, stages: [loop.rest] });
    });

    it("files a maintainer's pull request in the board's review phase and cancels it when it closes unmerged", async () => {
      const h = await harness(backend, loop);
      await h.deliver(pullRequest('opened', 'delivery-opened'));
      const [card, ...rest] = await h.cards();
      expect(rest).toEqual([]);
      expect(card).toMatchObject({ board: loop.board, stages: [loop.review] });
      expect(await h.runs(card!.id)).toContain('review:factory-review');

      await h.deliver(pullRequest('closed', 'delivery-closed'));
      expect(await h.card(card!.id)).toMatchObject({ board: loop.board, stages: [loop.canceled] });
    });
  });
});

/**
 * A board meant to run without approval gates: its triage agent moves a card straight on to
 * planning, a phase of another context. That move is the agent's say-so, so the planning run it
 * queues starts without a person, whether or not planning starts on its own: neither the move
 * nor its run is held for approval, and nothing about it is Work's.
 */
describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])("a triage agent's move to planning on %s", backend => {
  function autonomousShip(planAutoStart: boolean): StoredBoardInput {
    return {
      ...shipBoard,
      phases: [
        ...shipBoard.phases.map(phase =>
          phase.key === 'think'
            ? { ...phase, autoStart: true, nextPhases: ['inbox', 'plan', 'make', 'dropped'] }
            : phase,
        ),
        {
          key: 'plan',
          name: 'Plan',
          kind: 'working' as const,
          runner: { context: 'work', skill: 'factory-plan' },
          autoStart: planAutoStart,
          nextPhases: ['make', 'think', 'inbox', 'dropped'],
        },
      ],
    };
  }

  it.each([true, false])(
    'is accepted, and starts the planning run without a person (planning autoStart: %s)',
    async planAutoStart => {
      // The project's route files the issue in triage itself, as Ship's did; no person moves it.
      const h = await harness(backend, LOOPS[0]!, autonomousShip(planAutoStart), 'think');
      await h.deliver(issueOpened());
      const [issue] = await h.cards();
      expect(issue).toMatchObject({ board: 'ship', stages: ['think'], autonomyArmedAt: null });

      const triage = await h.agent(issue!.id, 'triage');
      await expect(triage.report('plan')).resolves.toMatchObject({ status: 'reported', outcome: 'plan', to: 'Plan' });
      expect(await h.card(issue!.id)).toMatchObject({ stages: ['think'] });
      await expect(triage.runEnds()).resolves.toBe(true);
      await h.settle();

      expect(await h.card(issue!.id)).toMatchObject({ board: 'ship', stages: ['plan'] });
      const [plan, ...others] = (await h.decisions()).filter(
        entry =>
          entry.workItemId === issue!.id &&
          entry.decision.type === 'invokeSkill' &&
          (entry.decision as { skillName: string }).skillName === 'factory-plan',
      );
      expect(others).toEqual([]);
      // Started (it only waits for the session this test never opens), never parked for a person.
      expect(plan!.status).not.toBe('proposed');
      expect(plan!.approvedBy).toMatch(/^agent:/);
    },
  );
});
