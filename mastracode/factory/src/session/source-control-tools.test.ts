import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FACTORY_SESSION_TOOLS, workItemBranch } from '@internal/factory-contract';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { RequestContext } from '@mastra/core/request-context';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createBoardRegistry } from '../boards/registry.js';
import { selfReviewWorkBoard } from '../boards/test-utils.js';
import type { VersionControl } from '../capabilities/version-control.js';
import { layOutReview } from '../review-layout.js';
import { openChangeRequestWith } from '../rules/self-review-tool.js';
import type { AuditAgentEmitter } from '../storage/domains/audit/domain.js';
import { SourceControlStorageInMemory } from '../storage/domains/source-control/inmemory.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { phaseToolRefusal, recordChangeRequestAuthor } from './self-review-gate.js';
import {
  createSourceControlTools,
  OWN_CHANGE_REQUEST_WARNING,
  resolveReviewedChangeRequest,
} from './source-control-tools.js';

/** The merge risk every verdict in these tests carries. */
const MERGE_RISK = { level: 4, reason: 'Local change with tests.' };
/** The GitHub body of a verdict that carries it, with `rest` below the merge risk. */
const laidOut = (verdict: 'approve' | 'request-changes', rest: string, reviewedHead?: string, notice?: string) =>
  layOutReview({ body: rest, verdict, mergeRisk: MERGE_RISK, reviewedHead, notice, provider: 'github' });

function requestContext({ orgId = 'org-1', userId = 'user-1' } = {}) {
  const requestContext = new RequestContext();
  requestContext.set('user', { workosId: userId, organizationId: orgId });
  requestContext.set('controller', {
    // The session runs under its Factory, so only its session id names the source-control session.
    sessionId: 'session-1',
    resourceId: 'project-1',
    threadId: 'thread-1',
    session: { id: 'session-1', ownerId: userId },
    getState: () => ({ factoryProjectId: 'project-1', projectRepositoryId: 'repo-link-1' }),
  } as unknown as AgentControllerRequestContext);
  return requestContext;
}

async function fixture(integrationId = 'gitlab') {
  const storage = new SourceControlStorageInMemory(integrationId);
  const now = new Date();
  storage.installationsRows.push({
    id: 'install-1',
    integrationId,
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: 'install-external-1',
    accountName: 'acme',
    accountType: 'group',
    providerMetadata: {},
    createdAt: now,
  });
  storage.repositoriesRows.push({
    id: 'repo-1',
    installationId: 'install-1',
    externalId: 'project-1',
    slug: 'acme/repo',
    defaultBranch: 'main',
    providerMetadata: {},
    createdAt: now,
    updatedAt: now,
  });
  storage.connectionsRows.push({
    id: 'connection-1',
    factoryProjectId: 'project-1',
    integrationId,
    installationId: 'install-1',
    createdByUserId: 'user-1',
    createdAt: now,
  });
  storage.repositoriesRows.push({
    id: 'repo-2',
    installationId: 'install-1',
    externalId: 'project-2',
    slug: 'acme/other',
    defaultBranch: 'develop',
    providerMetadata: {},
    createdAt: now,
    updatedAt: now,
  });
  const link = (id: string, repositoryId: string, position: number) => ({
    id,
    connectionId: 'connection-1',
    repositoryId,
    createdByUserId: 'user-1',
    branch: null,
    sandboxWorkdir: '/workspace/repo',
    setupCommand: null,
    teardownCommand: null,
    position,
    inEnvironment: true,
    lastBuildStatus: 'unbuilt' as const,
    lastBuildError: null,
    lastBuiltAt: null,
    createdAt: now,
    updatedAt: now,
  });
  storage.projectRepositoriesRows.push(link('repo-link-1', 'repo-1', 1), link('repo-link-2', 'repo-2', 2));
  await storage.sessions.create({
    sessionId: 'session-1',
    projectRepositoryId: 'repo-link-1',
    orgId: 'org-1',
    userId: 'user-1',
    branch: 'factory/issue-1',
    baseBranch: 'main',
    visibility: 'org',
  });

  const createPullRequest = vi.fn(async (input: { sourceId: string; baseBranch: string }) => ({
    id: input.sourceId === 'acme/other' ? '18' : '17',
    title: 'Ship it',
    url: `https://gitlab.com/${input.sourceId}/-/merge_requests/${input.sourceId === 'acme/other' ? 18 : 17}`,
    author: 'bot',
    body: 'Body',
    state: 'open' as const,
    draft: false,
    merged: false,
    mergeable: true,
    baseBranch: input.baseBranch,
    headBranch: 'factory/issue-1',
    headSha: 'abc',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }));
  const getRepositoryTarget = vi.fn(async ({ repositoryId }: { repositoryId: string }) => ({
    connection: { type: 'oauth' as const, accessToken: 'server-opaque-connection' },
    sourceId: repositoryId === 'repo-2' ? 'acme/other' : 'acme/repo',
  }));
  const getRepositoryAccess = vi.fn(async ({ repositoryId }: { repositoryId: string }) => ({
    cloneUrl: `https://gitlab.com/${repositoryId === 'repo-2' ? 'acme/other' : 'acme/repo'}.git`,
    authorization: { scheme: 'bearer' as const, token: 'glpat-secret', username: 'oauth2' },
  }));
  const createReviewComment = vi.fn(async () => ({
    id: 'discussion-note-1',
    url: 'https://gitlab.com/acme/repo/-/merge_requests/17#note_1',
    author: 'bot',
    body: 'Comment',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    path: 'src/index.ts',
    line: 12,
    side: 'right' as const,
    commitId: 'abc',
    replyToId: null,
  }));
  const resolveReviewThread = vi.fn(async () => undefined);
  const listReviews = vi.fn(async () => ({ reviews: [], nextCursor: null }));
  const getPullRequest = vi.fn(async () => ({
    id: '17',
    author: 'maintainer',
    headSha: 'cd1e5903851234567890abcdef1234567890abcd',
  }));
  const isFactoryAuthor = vi.fn(async ({ login }: { login: string }) => login === 'factory-app[bot]');
  const createReview = vi.fn(async () => ({ id: 'review-1' }));
  const closePullRequest = vi.fn(async () => ({ id: '17', state: 'closed' }));
  const versionControl = {
    closePullRequest,
    getRepositoryTarget,
    getRepositoryAccess,
    getPullRequest,
    isFactoryAuthor,
    createReview,
    createPullRequest,
    createReviewComment,
    resolveReviewThread,
    listReviews,
  } as unknown as VersionControl;
  const emitAgent = vi.fn(async () => undefined);
  const audit = { emitAgent } as unknown as AuditAgentEmitter;
  return {
    storage,
    versionControl,
    createPullRequest,
    closePullRequest,
    createReviewComment,
    resolveReviewThread,
    listReviews,
    getPullRequest,
    isFactoryAuthor,
    createReview,
    getRepositoryTarget,
    getRepositoryAccess,
    audit,
    emitAgent,
  };
}

describe('createSourceControlTools', () => {
  it('lists reviews through the active repository connection without exposing provider credentials', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });

    await expect(
      (tools.source_control_list_change_request_reviews!.execute as any)({ changeRequestId: 17 }),
    ).resolves.toEqual({
      reviews: [],
      nextCursor: null,
    });
    expect(setup.listReviews).toHaveBeenCalledWith({
      connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
      sourceId: 'acme/repo',
      actingUserId: 'user-1',
      pullRequestId: '17',
    });
  });

  it.each(['card-creator', 'user-1', 'unlinked'])(
    'derives creator %s from the persisted card for creation and guidance',
    async creator => {
      const seed = await createFactoryStorageForTests();
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Test' } });
      await seed.workItems.prepareRunStart({
        orgId: 'org-1',
        userId: creator,
        factoryProjectId: project.id,
        workItem: { input: { board: 'work', title: 'A card', stages: ['execute'], sessions: {}, metadata: {} } },
        role: 'work',
        session: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'thread-1' },
        resourceId: 'project-1',
        kickoffKey: 'creator-test',
        kickoffMessage: null,
      });
      const setup = await fixture();
      const linkedLogins = vi.fn(async () => (creator === 'unlinked' ? [] : ['ada']));
      const versionControl = { ...setup.versionControl, getPullRequestAssigneeLogins: linkedLogins };
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'github', storage: setup.storage, versionControl }],
        audit: setup.audit,
        workItems: seed.workItems,
      });
      expect(linkedLogins).toHaveBeenCalledWith({ orgId: 'org-1', userIds: [creator] });
      expect(tools.source_control_create_change_request!.description.includes('--assignee ada')).toBe(
        creator !== 'unlinked',
      );
      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'user-1',
          assigneeUserId: 'user-1',
          additionalAssigneeUserIds: [creator],
        }),
      );
    },
  );

  describe('in a Factory-scoped stage session', () => {
    const principal = 'factory-project:fp-1';

    async function stageSession(moves: string[], { creator = 'github:intake', sessionUserId = principal } = {}) {
      const seed = await createFactoryStorageForTests();
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Test' } });
      const { item } = await seed.workItems.prepareRunStart({
        orgId: 'org-1',
        userId: creator,
        factoryProjectId: project.id,
        workItem: { input: { board: 'work', title: 'A card', stages: ['triage'], sessions: {}, metadata: {} } },
        role: 'work',
        session: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'thread-1' },
        resourceId: 'project-1',
        kickoffKey: 'stage-test',
        kickoffMessage: null,
      });
      for (const [index, mover] of moves.entries()) {
        await seed.workItems.update({
          orgId: 'org-1',
          id: item.id,
          userId: mover,
          patch: { stages: [`stage-${index}`] },
        });
      }
      const setup = await fixture('github');
      const getPullRequestAssigneeLogins = vi.fn(async ({ userIds: ids }: { orgId: string; userIds: string[] }) =>
        ids.flatMap(id => (id === 'user_01LENNART' ? ['LekoArts'] : id === 'user_01ADA' ? ['ada'] : [])),
      );
      const versionControl = { ...setup.versionControl, getPullRequestAssigneeLogins };
      const tools = await createSourceControlTools({
        requestContext: requestContext({ userId: sessionUserId }),
        providers: [{ id: 'github', storage: setup.storage, versionControl }],
        audit: setup.audit,
        workItems: seed.workItems,
      });
      return { seed, setup, tools, getPullRequestAssigneeLogins };
    }

    it('credits and assigns the person who last moved the card', async () => {
      const { setup, tools, getPullRequestAssigneeLogins } = await stageSession(['user_01LENNART', 'agent:binding-1']);
      expect(getPullRequestAssigneeLogins).toHaveBeenCalledWith({ orgId: 'org-1', userIds: ['user_01LENNART'] });
      expect(tools.source_control_create_change_request!.description).toContain('--assignee LekoArts');

      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'user_01LENNART',
          assigneeUserId: 'user_01LENNART',
          additionalAssigneeUserIds: ['user_01LENNART'],
        }),
      );

      await (tools.source_control_list_change_request_reviews!.execute as any)({ changeRequestId: 17 });
      expect(setup.listReviews).toHaveBeenCalledWith(expect.objectContaining({ actingUserId: 'user_01LENNART' }));
    });

    it('publishes Review commit checks on behalf of that person', async () => {
      const { seed, setup } = await stageSession(['user_01LENNART']);
      const head = 'a'.repeat(40);
      setup.getPullRequest.mockResolvedValue({ id: '17', state: 'open', headSha: head, headBranch: 'b' } as any);
      const publishCommitCheck = vi.fn(async () => ({ id: '9' }));
      const changeRequest = await resolveReviewedChangeRequest({
        requestContext: requestContext({ userId: principal }),
        providers: [
          {
            id: 'github',
            storage: setup.storage,
            versionControl: { ...setup.versionControl, publishCommitCheck } as VersionControl,
          },
        ],
        boundChangeRequestId: async () => '17',
        workItems: seed.workItems,
      });
      await changeRequest!.publishCommitCheck({
        name: 'tests',
        status: 'success',
        title: 'ok',
        summary: 'ok',
        headSha: head,
      });
      expect(publishCommitCheck).toHaveBeenCalledWith(expect.objectContaining({ actingUserId: 'user_01LENNART' }));
    });

    it('credits the last mover and assigns both them and a different creator', async () => {
      const { setup, tools, getPullRequestAssigneeLogins } = await stageSession(['user_01LENNART'], {
        creator: 'user_01ADA',
      });
      expect(getPullRequestAssigneeLogins).toHaveBeenCalledWith({
        orgId: 'org-1',
        userIds: ['user_01LENNART', 'user_01ADA'],
      });
      expect(tools.source_control_create_change_request!.description).toContain('--assignee LekoArts,ada;');

      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'user_01LENNART',
          assigneeUserId: 'user_01LENNART',
          additionalAssigneeUserIds: ['user_01LENNART', 'user_01ADA'],
        }),
      );
    });

    it('credits and assigns people whose ids are not WorkOS-shaped', async () => {
      // A better-auth mover and an Auth0-style creator.
      const { setup, tools } = await stageSession(['kq3VbX9pLmN2', 'agent:binding-1'], { creator: 'auth0|ada' });
      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'kq3VbX9pLmN2',
          assigneeUserId: 'kq3VbX9pLmN2',
          additionalAssigneeUserIds: ['kq3VbX9pLmN2', 'auth0|ada'],
        }),
      );
    });

    it('leaves a personal session assigning the creator, not the last mover', async () => {
      const { setup, tools, getPullRequestAssigneeLogins } = await stageSession(['user_01LENNART'], {
        creator: 'user_01ADA',
        sessionUserId: 'user-1',
      });
      expect(getPullRequestAssigneeLogins).toHaveBeenCalledWith({ orgId: 'org-1', userIds: ['user_01ADA'] });
      expect(tools.source_control_create_change_request!.description).toContain('--assignee ada;');

      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'user-1',
          assigneeUserId: 'user-1',
          additionalAssigneeUserIds: ['user_01ADA'],
        }),
      );
    });

    it('keeps Factory attribution for an intake-routed card no person moved', async () => {
      const { setup, getPullRequestAssigneeLogins, tools } = await stageSession(
        ['factory-intake-route', 'intake-route:route-1'],
        { creator: 'factory-intake-route' },
      );
      expect(getPullRequestAssigneeLogins).not.toHaveBeenCalled();
      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      const input = setup.createPullRequest.mock.calls[0]![0] as Record<string, unknown>;
      expect(input).toMatchObject({ actingUserId: principal, assigneeUserId: principal });
      expect(input).not.toHaveProperty('additionalAssigneeUserIds');
    });

    it('keeps Factory attribution when no person touched the card', async () => {
      const { setup, tools, getPullRequestAssigneeLogins } = await stageSession(['factory-rule-dispatcher']);
      expect(getPullRequestAssigneeLogins).not.toHaveBeenCalled();
      expect(tools.source_control_create_change_request!.description).not.toContain('--assignee');

      await (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      const input = setup.createPullRequest.mock.calls[0]![0] as Record<string, unknown>;
      expect(input).toMatchObject({ actingUserId: principal, assigneeUserId: principal });
      expect(input).not.toHaveProperty('additionalAssigneeUserIds');
    });
  });

  it('creates a change request only for the active persisted session target', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });

    const result = await (tools.source_control_create_change_request!.execute as any)({
      title: 'Ship it',
      body: 'Body',
    });

    expect(result).toMatchObject({ id: '17', title: 'Ship it' });
    expect(setup.getRepositoryTarget).toHaveBeenCalledWith({ orgId: 'org-1', repositoryId: 'repo-1' });
    expect(setup.createPullRequest).toHaveBeenCalledWith({
      connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
      sourceId: 'acme/repo',
      actingUserId: 'user-1',
      assigneeUserId: 'user-1',
      title: 'Ship it',
      body: 'Body',
      baseBranch: 'main',
      headBranch: 'factory/issue-1',
    });
    expect(setup.emitAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: 'factory.agent.pr_opened' }),
      }),
    );
  });

  it('closes a change request that opened at another commit than the one it was to open at, and fails', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });
    const create = tools.source_control_create_change_request!.execute as any;

    await expect(create({ title: 'Ship it', headSha: 'b'.repeat(40) })).rejects.toThrow(
      `The change request was to open at ${'b'.repeat(40)}, but the pushed branch is at abc; it was closed.`,
    );
    expect(setup.closePullRequest).toHaveBeenCalledWith(expect.objectContaining({ pullRequestId: '17' }));
    expect(setup.emitAgent).not.toHaveBeenCalled();

    setup.createPullRequest.mockResolvedValueOnce({
      ...(await setup.createPullRequest({ sourceId: 'acme/repo', baseBranch: 'main' })),
      headSha: 'C'.repeat(40),
    });
    setup.closePullRequest.mockClear();
    await expect(create({ title: 'Ship it', headSha: 'c'.repeat(40) })).resolves.toMatchObject({ id: '17' });
    expect(setup.closePullRequest).not.toHaveBeenCalled();
  });

  it('reports a change request it opened as opened when recording it on the card fails', async () => {
    const setup = await fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
      workItem: {
        phaseToolRefusal: async () => undefined,
        recordRepository: async () => undefined,
        recordChangeRequestAuthor: async () => {
          throw new Error('storage unavailable');
        },
      },
    });

    await expect(
      (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' }),
    ).resolves.toMatchObject({ id: '17' });
    expect(setup.emitAgent).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ action: 'factory.agent.pr_opened' }) }),
    );
    expect(warn).toHaveBeenCalledWith(
      '[Factory] Opened a change request but could not record it on the card',
      expect.objectContaining({ error: 'storage unavailable' }),
    );
  });

  it.each(['user-1', 'slack-requester'])(
    'assigns linked Slack requester %s without changing credentials',
    async senderId => {
      const setup = await fixture();
      const context = requestContext();
      context.set('mastra__factorySlackSender', { userId: senderId, orgId: 'org-1' });
      const getPullRequestAssigneeLogins = vi.fn(async () => ['grace']);
      const tools = await createSourceControlTools({
        requestContext: context,
        providers: [
          {
            id: 'github',
            storage: setup.storage,
            versionControl: { ...setup.versionControl, getPullRequestAssigneeLogins },
          },
        ],
        audit: setup.audit,
      });
      expect(getPullRequestAssigneeLogins).toHaveBeenCalledWith({ orgId: 'org-1', userIds: [senderId] });
      expect(tools.source_control_create_change_request!.description).toContain('--assignee grace');
      await (tools.source_control_create_change_request!.execute as any)({ title: 'Slack request' });
      expect(setup.createPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          actingUserId: 'user-1',
          assigneeUserId: senderId,
        }),
      );
    },
  );

  describe('phase grant', () => {
    const granted = async (refusal: string | undefined) => {
      const setup = await fixture();
      const asked: unknown[] = [];
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
        workItem: {
          phaseToolRefusal: async (tool, target) => {
            asked.push({ tool, target });
            return refusal;
          },
          recordRepository: async () => {},
          recordChangeRequestAuthor: async () => {},
        },
      });
      const run = () => (tools.source_control_create_change_request!.execute as any)({ title: 'Ship it' });
      const handOff = () =>
        (tools.source_control_hand_off_change_request!.execute as any)({
          title: 'Ship it',
          summary: 'Done.',
          headSha: 'a'.repeat(40),
        });
      return { setup, run, handOff, asked, tools };
    };

    it('asks about the hand-off itself when the hand-off opens the change request', async () => {
      const { setup, handOff, asked } = await granted('Make does not grant it.');
      setup.versionControl.listPullRequests = vi.fn(async () => ({ pullRequests: [], nextCursor: null })) as never;
      await expect(handOff()).rejects.toThrow('Make does not grant it.');
      expect(asked).toEqual([expect.objectContaining({ tool: 'source_control_hand_off_change_request' })]);
      expect(setup.createPullRequest).not.toHaveBeenCalled();
    });

    it("refuses to open a change request from a phase that doesn't grant it", async () => {
      const { setup, run, asked } = await granted('Building does not grant source_control_create_change_request.');
      await expect(run()).rejects.toThrow('Building does not grant source_control_create_change_request.');
      expect(asked).toEqual([
        { tool: 'source_control_create_change_request', target: expect.objectContaining({ ownRepository: true }) },
      ]);
      expect(setup.createPullRequest).not.toHaveBeenCalled();
    });

    it('opens the change request from a phase that grants it', async () => {
      const { setup, run } = await granted(undefined);
      await expect(run()).resolves.toMatchObject({ id: '17' });
      expect(setup.createPullRequest).toHaveBeenCalled();
    });

    // The grant as the Factory wires it, reading the bound card and its board from real storage.
    // `olderWork`: the project's Work was stored while Work still had its `review` self-review phase.
    const boundTo = async (
      source: 'github-issue' | 'github-pr',
      role: 'work' | 'review',
      olderWork = true,
      cardRepository?: string,
      stage = olderWork && role === 'review' ? 'review' : 'execute',
    ) => {
      const seeded = await createFactoryStorageForTests();
      const project = await seeded.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Shipyard' } });
      await seeded.workItems.prepareRunStart({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: project.id,
        workItem: {
          input: {
            board: 'work',
            externalSource: {
              integrationId: 'github',
              type: source === 'github-pr' ? 'pull-request' : 'issue',
              externalId: `${source}:1`,
            },
            title: 'Factory item',
            stages: [stage],
            sessions: {},
            metadata: { authorTrusted: true, ...(cardRepository ? { repository: cardRepository } : {}) },
          },
        },
        role,
        session: { sessionId: 'session-1', branch: 'factory/issue-1', threadId: 'thread-1' },
        resourceId: 'project-1',
        kickoffKey: 'kickoff-1',
        kickoffMessage: null,
      });
      const setup = await fixture();
      setup.storage.connectionsRows[0]!.factoryProjectId = project.id;
      for (const row of setup.storage.sessionsRows) row.factoryProjectId = project.id;
      const context = requestContext();
      const controller = context.get('controller') as AgentControllerRequestContext;
      context.set('controller', {
        ...controller,
        getState: () => ({ factoryProjectId: project.id, projectRepositoryId: 'repo-link-1' }),
      } as AgentControllerRequestContext);
      const tools = await createSourceControlTools({
        requestContext: context,
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
        workItem: {
          phaseToolRefusal: (tool, target) =>
            phaseToolRefusal({
              requestContext: context,
              workItems: seeded.workItems,
              boards: olderWork ? new Map([['work', selfReviewWorkBoard]]) : createBoardRegistry(),
              tool,
              target,
            }),
          recordRepository: async () => {},
          recordChangeRequestAuthor: target =>
            recordChangeRequestAuthor({ requestContext: context, workItems: seeded.workItems, target }),
        },
      });
      const authorContext = async () =>
        (await seeded.workItems.list({ orgId: 'org-1', factoryProjectId: project.id }))[0]?.metadata
          .changeRequestAuthorContext;
      return {
        setup,
        authorContext,
        tools,
        run: (repository?: string) =>
          (tools.source_control_create_change_request!.execute as any)({
            title: 'Ship it',
            ...(repository ? { repository } : {}),
          }),
      };
    };

    it("leaves a pull request card's reviewer on Work free to open a change request", async () => {
      const { setup, run, authorContext } = await boundTo('github-pr', 'review');
      await expect(run()).resolves.toMatchObject({ id: '17' });
      expect(setup.createPullRequest).toHaveBeenCalled();
      // A reviewer never becomes the author feedback is sent to.
      expect(await authorContext()).toBeUndefined();
    });

    it("leaves opening an older Work's change request to its self-review phase", async () => {
      const { setup, run } = await boundTo('github-issue', 'work');
      await expect(run()).rejects.toThrow(
        'Building does not grant source_control_create_change_request; only Review may call it.',
      );
      expect(setup.createPullRequest).not.toHaveBeenCalled();

      const review = await boundTo('github-issue', 'review');
      await expect(review.run()).rejects.toThrow(
        'Review opens its change request through factory_self_review: call it with the change request.',
      );
      expect(review.setup.createPullRequest).not.toHaveBeenCalled();
      const open = openChangeRequestWith(review.tools.source_control_create_change_request!);
      await expect(open({ title: 'Ship it' }, {} as never)).resolves.toMatchObject({ id: '17' });
      expect(review.setup.createPullRequest).toHaveBeenCalled();
    });

    it('holds a change request in the repository the card names to self-review, even outside the session repository', async () => {
      const { setup, run } = await boundTo('github-issue', 'work', true, 'acme/other');
      await expect(run('acme/other')).rejects.toThrow('Building does not grant source_control_create_change_request');
      expect(setup.createPullRequest).not.toHaveBeenCalled();
    });

    it("leaves a change request in a repository the card doesn't name ungated", async () => {
      const { setup, run } = await boundTo('github-issue', 'work', true, 'acme/other');
      await expect(run()).resolves.toMatchObject({ id: '17' });
      expect(setup.createPullRequest).toHaveBeenCalled();
    });

    it("lets the builder on a new project's Work, which has no self-review phase, open its change request", async () => {
      const { setup, run, authorContext } = await boundTo('github-issue', 'work', false);
      await expect(run()).resolves.toMatchObject({ id: '17' });
      expect(setup.createPullRequest).toHaveBeenCalled();
      // The card records which session opened it, so feedback finds its way back there.
      expect(await authorContext()).toBe('work');
    });
  });

  it('creates brokered diff discussions and replies without accepting repository credentials', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });

    await (tools.source_control_create_diff_comment!.execute as any)({
      changeRequestId: 17,
      body: 'Please cover this branch.',
      commitId: 'abc',
      path: 'src/index.ts',
      line: 12,
      side: 'right',
    });
    await (tools.source_control_create_diff_comment!.execute as any)({
      changeRequestId: 17,
      body: 'Addressed.',
      replyToId: 'discussion-note-1',
    });

    expect(setup.createReviewComment).toHaveBeenNthCalledWith(1, {
      connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
      sourceId: 'acme/repo',
      actingUserId: 'user-1',
      pullRequestId: '17',
      body: 'Please cover this branch.',
      commitId: 'abc',
      path: 'src/index.ts',
      line: 12,
      side: 'right',
    });
    expect(setup.createReviewComment).toHaveBeenNthCalledWith(2, {
      connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
      sourceId: 'acme/repo',
      actingUserId: 'user-1',
      pullRequestId: '17',
      body: 'Addressed.',
      replyToId: 'discussion-note-1',
    });
    await expect(
      (tools.source_control_resolve_diff_thread!.execute as any)({
        commentId: 'discussion-note-1',
        resolved: true,
      }),
    ).resolves.toEqual({ resolved: true });
    expect(setup.resolveReviewThread).toHaveBeenCalledWith({
      connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
      sourceId: 'acme/repo',
      actingUserId: 'user-1',
      commentId: 'discussion-note-1',
      resolved: true,
    });
  });

  it('publishes diff-comment input as one object schema admitting either mode', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });
    const schema = tools.source_control_create_diff_comment!.inputSchema as {
      safeParse(input: unknown): { success: boolean };
      '~standard': { jsonSchema: { input(options: { target: string }): { type?: unknown } } };
    };

    // Provider function parameters must be an object schema at the root.
    expect(schema['~standard'].jsonSchema.input({ target: 'draft-07' }).type).toBe('object');

    expect(
      schema.safeParse({
        changeRequestId: 17,
        body: 'Please cover this branch.',
        commitId: 'abc',
        path: 'src/index.ts',
        line: 12,
        side: 'right',
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ changeRequestId: 17, body: 'Addressed.', replyToId: 'discussion-note-1' }).success).toBe(
      true,
    );
    expect(schema.safeParse({ changeRequestId: 17, body: 'No target.' }).success).toBe(false);
    expect(
      schema.safeParse({ changeRequestId: 17, body: 'Half an anchor.', commitId: 'abc', path: 'src/index.ts' }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        changeRequestId: 17,
        body: 'Both modes at once.',
        replyToId: 'discussion-note-1',
        commitId: 'abc',
        path: 'src/index.ts',
        line: 12,
        side: 'right',
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        changeRequestId: 17,
        body: 'Unpaired range.',
        commitId: 'abc',
        path: 'src/index.ts',
        line: 12,
        side: 'right',
        startLine: 3,
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        changeRequestId: 17,
        body: 'Paired range.',
        commitId: 'abc',
        path: 'src/index.ts',
        line: 12,
        side: 'right',
        startLine: 3,
        startSide: 'right',
      }).success,
    ).toBe(true);
  });

  it('validates review bodies before execution', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });
    const schema = tools.source_control_review_change_request!.inputSchema as {
      safeParse(input: unknown): { success: boolean };
    };

    expect(schema.safeParse({ changeRequestId: 17, event: 'approve', mergeRisk: MERGE_RISK }).success).toBe(true);
    expect(schema.safeParse({ changeRequestId: 17, event: 'approve' }).success).toBe(false);
    expect(schema.safeParse({ changeRequestId: 17, event: 'comment', body: 'Ship it' }).success).toBe(true);
    expect(schema.safeParse({ changeRequestId: 17, event: 'request-changes', body: '   ' }).success).toBe(false);
    expect(schema.safeParse({ changeRequestId: 17, event: 'comment' }).success).toBe(false);
  });

  it('fails closed before provider access for a cross-organization caller', async () => {
    const setup = await fixture();
    const tools = await createSourceControlTools({
      requestContext: requestContext({ orgId: 'org-2' }),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });

    await expect(
      (tools.source_control_create_change_request!.execute as any)({ title: 'Wrong tenant' }),
    ).rejects.toThrow('not available to the authenticated user');
    expect(setup.getRepositoryTarget).not.toHaveBeenCalled();
    expect(setup.createPullRequest).not.toHaveBeenCalled();
  });

  it('offers checkout refresh only in a bound GitLab merge-request review session', async () => {
    const build = async (integrationId: string, branch?: string) => {
      const setup = await fixture(integrationId);
      if (branch) setup.storage.sessionsRows[0]!.branch = branch;
      return createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: integrationId, storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
    };
    const mrBranch = 'factory/gitlab-mr-17-abc123';

    expect(await build('gitlab')).not.toHaveProperty('source_control_refresh_change_request_checkout');
    expect(await build('github', mrBranch)).not.toHaveProperty('source_control_refresh_change_request_checkout');
    const review = await build('gitlab', mrBranch);
    expect(review).toHaveProperty('source_control_refresh_change_request_checkout');
    expect(review).toHaveProperty('source_control_push_branch');
  });

  it('offers exactly the source control tools the tool catalog lists', async () => {
    const setup = await fixture('gitlab');
    setup.storage.sessionsRows[0]!.branch = 'factory/gitlab-mr-17-abc123';
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });
    const listed = FACTORY_SESSION_TOOLS.filter(tool => tool.group === 'source_control').map(tool => tool.id);
    expect(Object.keys(tools).sort()).toEqual([...listed].sort());
  });

  it('refreshes a bound GitLab merge-request checkout to the provider-reported head', async () => {
    const branch = 'factory/gitlab-mr-17-abc123';
    const newHead = 'b'.repeat(40);
    const setup = await fixture('gitlab');
    setup.storage.sessionsRows[0]!.branch = branch;
    setup.getPullRequest.mockResolvedValue({ id: '17', state: 'open', merged: false, headSha: newHead } as never);
    const executions: string[][] = [];
    const sandbox = {
      id: 'sandbox-1',
      provider: 'custom',
      workingDirectory: '/workspace',
      executeCommand: vi.fn(async (_command: string, args: string[]) => {
        executions.push(args);
        if (args.includes('--show-current')) return { exitCode: 0, stdout: `${branch}\n`, stderr: '' };
        if (args.includes('FETCH_HEAD') && args.includes('rev-parse')) {
          return { exitCode: 0, stdout: `${newHead}\n`, stderr: '' };
        }
        if (args.includes('rev-parse')) return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    };
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
      audit: setup.audit,
    });

    const result = await (tools.source_control_refresh_change_request_checkout!.execute as any)(
      {},
      { workspace: { sandbox } },
    );

    expect(result).toEqual({ headSha: newHead, changed: true });
    expect(setup.getPullRequest).toHaveBeenCalledWith(expect.objectContaining({ pullRequestId: '17' }));
    expect(executions).toContainEqual(expect.arrayContaining(['fetch', 'origin', 'refs/merge-requests/17/head']));
  });

  it('fails closed when a session exists in more than one provider partition', async () => {
    const first = await fixture('gitlab');
    const second = await fixture('github');
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [
        { id: 'gitlab', storage: first.storage, versionControl: first.versionControl },
        { id: 'github', storage: second.storage, versionControl: second.versionControl },
      ],
      audit: first.audit,
    });

    await expect((tools.source_control_get_change_request!.execute as any)({ changeRequestId: 17 })).rejects.toThrow(
      'ambiguous across source-control providers',
    );
    expect(first.getRepositoryTarget).not.toHaveBeenCalled();
    expect(second.getRepositoryTarget).not.toHaveBeenCalled();
  });

  it('offers no tools without an authenticated request context', async () => {
    const setup = await fixture();
    await expect(
      createSourceControlTools({
        requestContext: new RequestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      }),
    ).resolves.toEqual({});
  });

  describe('environment repositories', () => {
    function fakeSandbox(checkouts: { missingBranch?: string[]; remotes?: Record<string, string> } = {}) {
      const executions: Array<{ command: string; args: string[]; options?: { env?: Record<string, string> } }> = [];
      const sandbox = {
        id: 'sandbox-1',
        provider: 'custom',
        workingDirectory: '/home/user',
        executeCommand: vi.fn(async (command: string, args: string[], options?: { env?: Record<string, string> }) => {
          executions.push({ command, args, options });
          const workdir = args[args.indexOf('-C') + 1]!;
          if (args.includes('show-ref')) {
            return { exitCode: checkouts.missingBranch?.includes(workdir) ? 1 : 0, stdout: '', stderr: '' };
          }
          if (args.includes('rev-parse')) return { exitCode: 0, stdout: 'abc123\n', stderr: '' };
          if (args.includes('get-url')) {
            const remote = checkouts.remotes?.[workdir] ?? `https://gitlab.com/acme/${workdir.split('/').pop()}.git`;
            return { exitCode: 0, stdout: `${remote}\n`, stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }),
      };
      const pushes = () => executions.filter(entry => entry.command === 'git' && entry.args.includes('push'));
      return { sandbox, executions, pushes };
    }

    async function tools(setup: Awaited<ReturnType<typeof fixture>>) {
      return createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
    }

    it('lists the environment slugs and the default in the tool descriptions', async () => {
      const setup = await fixture();
      const built = await tools(setup);
      expect(built.source_control_push_branch!.description).toContain('acme/repo, acme/other');
      expect(built.source_control_push_branch!.description).toContain(
        "Defaults to acme/repo, this session's repository",
      );
      expect(built.source_control_create_change_request!.description).toContain('acme/repo, acme/other');
      const pushSchema = built.source_control_push_branch!.inputSchema as any;
      expect(pushSchema.safeParse({}).success).toBe(true);
      expect(Object.keys(pushSchema.shape)).toEqual(['repository', 'workItem']);
      expect(pushSchema.safeParse({ workItem: 'refs/heads/main' }).success).toBe(false);
      const crSchema = built.source_control_create_change_request!.inputSchema as any;
      expect(Object.keys(crSchema.shape).sort()).toEqual(['body', 'draft', 'headSha', 'repository', 'title']);
    });

    it('reads, comments on and merges a change request in another environment repository', async () => {
      const setup = await fixture();
      const built = await tools(setup);

      await (built.source_control_get_change_request!.execute as any)({
        changeRequestId: 18,
        repository: 'acme/other',
      });
      await (built.source_control_list_change_request_reviews!.execute as any)({
        changeRequestId: 18,
        repository: 'acme/other',
      });

      expect(setup.getPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'acme/other', pullRequestId: '18' }),
      );
      expect(setup.listReviews).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 'acme/other', pullRequestId: '18' }),
      );
      expect(setup.getRepositoryTarget).toHaveBeenCalledWith({ orgId: 'org-1', repositoryId: 'repo-2' });
      for (const name of [
        'source_control_get_change_request',
        'source_control_comment_change_request',
        'source_control_merge_change_request',
        'source_control_update_diff_comment',
        'source_control_resolve_diff_thread',
      ] as const) {
        expect(built[name]!.description).toContain('acme/repo, acme/other');
        expect(Object.keys((built[name]!.inputSchema as any).shape)).toContain('repository');
      }
      await expect(
        (built.source_control_get_change_request!.execute as any)({ changeRequestId: 18, repository: 'nope/x' }),
      ).rejects.toThrow("Repository 'nope/x' is not in this Factory's environment.");
    });

    it("pushes the session's own repository by default and records the row", async () => {
      const setup = await fixture();
      const built = await tools(setup);
      const { sandbox, pushes } = fakeSandbox();

      const result = await (built.source_control_push_branch!.execute as any)({}, { workspace: { sandbox } });

      expect(result).toEqual({
        pushed: true,
        branch: 'factory/issue-1',
        repository: 'acme/repo',
        commit: 'abc123',
        upToDate: false,
      });
      expect(pushes()).toHaveLength(1);
      expect(pushes()[0]!.args).toEqual([
        '-C',
        '/home/user/repo',
        'push',
        '--porcelain',
        '-u',
        'origin',
        'factory/issue-1',
      ]);
      expect(setup.getRepositoryAccess).toHaveBeenCalledWith({ orgId: 'org-1', repositoryId: 'repo-1' });
      await expect(setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).resolves.toMatchObject([
        { projectRepositoryId: 'repo-link-1', branch: 'factory/issue-1', changeRequestUrl: null },
      ]);
      expect(setup.emitAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            action: 'factory.agent.push',
            metadata: expect.objectContaining({ repository: 'acme/repo' }),
          }),
        }),
      );
    });

    it('creates and switches to the session branch in another repository that never had it, then pushes it', async () => {
      const setup = await fixture();
      const built = await tools(setup);
      const { sandbox, pushes, executions } = fakeSandbox({ missingBranch: ['/home/user/other'] });

      const result = await (built.source_control_push_branch!.execute as any)(
        { repository: 'acme/other' },
        { workspace: { sandbox } },
      );

      expect(result).toEqual({
        pushed: true,
        branch: 'factory/issue-1',
        repository: 'acme/other',
        commit: 'abc123',
        upToDate: false,
      });
      expect(executions.map(entry => entry.args)).toContainEqual([
        '-C',
        '/home/user/other',
        'switch',
        '-c',
        'factory/issue-1',
      ]);
      expect(pushes()[0]!.args).toEqual([
        '-C',
        '/home/user/other',
        'push',
        '--porcelain',
        '-u',
        'origin',
        'factory/issue-1',
      ]);
      expect(setup.getRepositoryAccess).toHaveBeenCalledWith({ orgId: 'org-1', repositoryId: 'repo-2' });
      expect(JSON.stringify(executions)).not.toContain('glpat-secret');
      await expect(setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).resolves.toMatchObject([
        { projectRepositoryId: 'repo-link-2', branch: 'factory/issue-1' },
      ]);
    });

    it('refuses to push another repository whose directory holds a different checkout', async () => {
      const setup = await fixture();
      const built = await tools(setup);
      // The boot skipped acme/other for a directory-name collision.
      const { sandbox, pushes } = fakeSandbox({
        remotes: { '/home/user/other': 'https://gitlab.com/elsewhere/other.git' },
      });

      await expect(
        (built.source_control_push_branch!.execute as any)({ repository: 'acme/other' }, { workspace: { sandbox } }),
      ).rejects.toThrow('There is no checkout of acme/other in this session.');
      expect(pushes()).toHaveLength(0);
      await expect(setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).resolves.toEqual([]);
    });

    it('rejects a repository outside the environment, naming the valid slugs, and pushes nothing', async () => {
      const setup = await fixture();
      const built = await tools(setup);
      const { sandbox, pushes } = fakeSandbox();

      await expect(
        (built.source_control_push_branch!.execute as any)({ repository: 'nope/x' }, { workspace: { sandbox } }),
      ).rejects.toThrow(
        "Repository 'nope/x' is not in this Factory's environment. Valid repositories: acme/repo, acme/other.",
      );
      expect(pushes()).toHaveLength(0);
      expect(setup.getRepositoryAccess).not.toHaveBeenCalled();
      await expect(setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).resolves.toEqual([]);
    });

    it('opens change requests in two repositories from one session with their own base branches', async () => {
      const setup = await fixture();
      const built = await tools(setup);

      const own = await (built.source_control_create_change_request!.execute as any)({ title: 'Own' });
      const other = await (built.source_control_create_change_request!.execute as any)({
        title: 'Other',
        repository: 'acme/other',
      });

      expect(own.url).toBe('https://gitlab.com/acme/repo/-/merge_requests/17');
      expect(other.url).toBe('https://gitlab.com/acme/other/-/merge_requests/18');
      expect(setup.createPullRequest).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ sourceId: 'acme/repo', baseBranch: 'main', headBranch: 'factory/issue-1' }),
      );
      expect(setup.createPullRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ sourceId: 'acme/other', baseBranch: 'develop', headBranch: 'factory/issue-1' }),
      );
      const rows = await setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' });
      expect(rows).toMatchObject([
        {
          projectRepositoryId: 'repo-link-1',
          changeRequestId: '17',
          changeRequestUrl: 'https://gitlab.com/acme/repo/-/merge_requests/17',
        },
        {
          projectRepositoryId: 'repo-link-2',
          changeRequestId: '18',
          changeRequestUrl: 'https://gitlab.com/acme/other/-/merge_requests/18',
        },
      ]);
      const audited = setup.emitAgent.mock.calls.map(call => (call as any)[0].input);
      expect(
        audited.filter(input => input.action === 'factory.agent.pr_opened').map(i => i.metadata.repository),
      ).toEqual(['acme/repo', 'acme/other']);
    });

    it('keeps the change request on the row when the branch is pushed again', async () => {
      const setup = await fixture();
      const built = await tools(setup);
      const { sandbox } = fakeSandbox();

      await (built.source_control_push_branch!.execute as any)({}, { workspace: { sandbox } });
      const [pushed] = await setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' });
      await new Promise(resolve => setTimeout(resolve, 5));
      await (built.source_control_create_change_request!.execute as any)({ title: 'Own' });
      const [opened] = await setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' });
      // Opening the change request pushes nothing, so the push time stays.
      expect(opened?.pushedAt).toEqual(pushed?.pushedAt);
      expect(opened?.changeRequestUrl).toBe('https://gitlab.com/acme/repo/-/merge_requests/17');

      await (built.source_control_push_branch!.execute as any)({}, { workspace: { sandbox } });

      await expect(setup.storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).resolves.toMatchObject([
        {
          projectRepositoryId: 'repo-link-1',
          branch: 'factory/issue-1',
          changeRequestUrl: 'https://gitlab.com/acme/repo/-/merge_requests/17',
        },
      ]);
    });
  });

  describe('review verdict consistency', () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    async function submit(input: Record<string, unknown>) {
      const setup = await fixture();
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
      const run = (tools.source_control_review_change_request!.execute as any)({
        changeRequestId: 17,
        mergeRisk: MERGE_RISK,
        ...input,
      });
      return { setup, run };
    }

    async function schemaError(input: Record<string, unknown>) {
      const { setup } = await submit({});
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
      const parsed = (tools.source_control_review_change_request!.inputSchema as any).safeParse({
        changeRequestId: 17,
        ...input,
      });
      expect(parsed.success).toBe(false);
      return parsed.error.issues.map((issue: { message: string }) => issue.message).join('\n');
    }

    it('rejects an approval whose body requests changes', async () => {
      expect(await schemaError({ event: 'approve', body: 'Verdict: request changes\n\nFix it.' })).toMatch(
        /Verdict: request changes.*event is "approve"/,
      );
    });

    it('rejects a request-changes review whose body approves', async () => {
      expect(await schemaError({ event: 'request-changes', body: 'Verdict: approve\n\nLGTM.' })).toMatch(
        /Verdict: approve.*event is "request-changes"/,
      );
    });

    it('rejects a comment review whose body approves', async () => {
      expect(await schemaError({ event: 'comment', body: 'Verdict: approve\n\nLGTM.' })).toMatch(/event is "comment"/);
    });

    it.each(['`ce79aaafad`', head.slice(0, 10), 'the latest commit'])(
      'rejects a reviewed head that is not a full SHA: %s',
      async value => {
        expect(await schemaError({ event: 'approve', body: `Verdict: approve\nReviewed head: ${value}\n` })).toMatch(
          /full 40- or 64-character commit SHA/,
        );
      },
    );

    it('rejects a body whose Reviewed head lines disagree', async () => {
      expect(
        await schemaError({
          event: 'approve',
          body: `Verdict: approve\nReviewed head: ${head}\n\nReviewed head: ${'c'.repeat(40)}\n`,
        }),
      ).toMatch(/same full 40- or 64-character commit SHA/);
    });

    it.each([
      '**Verdict: request changes**',
      '**Verdict:** request changes',
      '# Verdict: request changes',
      'Verdict: changes requested',
    ])('rejects an approval whose markdown-wrapped first line requests changes: %s', async firstLine => {
      expect(await schemaError({ event: 'approve', body: `${firstLine}\n\nFindings` })).toMatch(
        /Verdict: request changes.*event is "approve"/,
      );
    });

    it('rejects a request-changes review whose markdown-wrapped first line approves', async () => {
      expect(await schemaError({ event: 'request-changes', body: '**Verdict:** approve\n' })).toMatch(
        /Verdict: approve.*event is "request-changes"/,
      );
    });

    it('accepts consistent verdict and full-SHA bodies in the schema', async () => {
      const { setup } = await submit({});
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
      const schema = tools.source_control_review_change_request!.inputSchema as any;
      for (const input of [
        { event: 'approve', body: `Verdict: approve\nReviewed head: ${head}\n` },
        { event: 'approve', body: `Verdict: approve\nReviewed head: ${'a'.repeat(64)}\n` },
        {
          event: 'approve',
          body: `Verdict: approve\nReviewed head: ${head}\n\nReviewed head: ${head.toUpperCase()}\n`,
        },
        { event: 'comment', body: 'Verdict: request changes\n\nFix it.' },
        { event: 'comment', body: 'Looks fine overall, one question inline.' },
      ]) {
        expect(schema.safeParse({ changeRequestId: 17, mergeRisk: MERGE_RISK, ...input }).success).toBe(true);
      }
    });

    // A review phase that ends with this tool reads the published verdict as its outcome.
    it.each([
      [
        'approve',
        'Verdict: approve\n\nLGTM.',
        { factoryExit: 'outcome', outcome: 'approve' },
        'Verdict: approve\n\n**Merge risk: low** (4/5, 5 is safest). Local change with tests.\n\nLGTM.',
      ],
      [
        'request-changes',
        'Verdict: request changes\n\nFix it.',
        { factoryExit: 'outcome', outcome: 'author-changes' },
        'Verdict: request changes\n\n**Merge risk: low** (4/5, 5 is safest). Local change with tests.\n\nFix it.',
      ],
      [
        'comment',
        'Verdict: request changes\n\nFix it.',
        { factoryExit: 'outcome', outcome: 'author-changes' },
        'Verdict: request changes\n\n**Merge risk: low** (4/5, 5 is safest). Local change with tests.\n\nFix it.',
      ],
      // A comment without a verdict carries no merge risk.
      [
        'comment',
        'Looks fine overall, one question inline.',
        { factoryExit: 'refused' },
        'Looks fine overall, one question inline.',
      ],
    ])('publishes a consistent %s review', async (event, body, exit, posted) => {
      const { setup, run } = await submit({ event, body });
      await expect(run).resolves.toMatchObject({ id: 'review-1', ...exit });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ event, body: posted }));
    });

    it("sends requested changes to Factory's builder only on a change request Factory opened", async () => {
      const setup = await fixture();
      setup.getPullRequest.mockResolvedValue({ id: '17', author: 'factory-app[bot]', headSha: head } as never);
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'gitlab', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'request-changes',
          body: 'Verdict: request changes\n\nFix it.',
          reason: 'The retry loop never stops.',
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({
        factoryExit: 'outcome',
        outcome: 'request-changes',
        reason: 'The retry loop never stops.',
        headSha: head,
      });
      expect(setup.isFactoryAuthor).toHaveBeenCalledWith(expect.objectContaining({ login: 'factory-app[bot]' }));
    });

    it('rejects a body whose reviewed head is not the current head', async () => {
      const { setup, run } = await submit({
        event: 'approve',
        body: `Verdict: approve\nReviewed head: \`${'c'.repeat(40)}\`\n\nLGTM.`,
      });
      await expect(run).rejects.toThrow(/current change-request head/);
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('rejects a body whose reviewed head disagrees with commitId in the schema', async () => {
      expect(
        await schemaError({
          event: 'approve',
          commitId: 'ce79aaafad',
          body: `Verdict: approve\n**Reviewed head:** ${head}\n`,
        }),
      ).toMatch(/commitId is ce79aaafad/);
    });

    it('publishes when the reviewed head matches the current head', async () => {
      const { setup, run } = await submit({
        event: 'approve',
        commitId: head,
        body: `Verdict: approve\nReviewed head: ${head.toUpperCase()}\n`,
      });
      await expect(run).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledOnce();
    });

    it('pins the review to the checked head when commitId is omitted', async () => {
      const { setup, run } = await submit({ event: 'approve', body: `Verdict: approve\nReviewed head: ${head}\n` });
      await expect(run).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ commitId: head }));
    });

    it('posts no verdict whose commitId is not the current head', async () => {
      const { setup, run } = await submit({
        event: 'request-changes',
        commitId: 'b'.repeat(40),
        body: 'Verdict: request changes\nFix it.\n',
      });
      await expect(run).rejects.toThrow(/current change-request head is cd1e5903/);
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('pins a verdict that names no head to the head it read, and reports that head', async () => {
      const { setup, run } = await submit({ event: 'request-changes', body: 'Verdict: request changes\nFix it.\n' });
      await expect(run).resolves.toMatchObject({ headSha: head });
      expect(setup.getPullRequest).toHaveBeenCalledOnce();
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ commitId: head }));
    });
  });

  describe('a verdict that ends a bound Review', () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    const hooks = {
      phaseToolRefusal: async () => undefined,
      recordRepository: async () => undefined,
      recordChangeRequestAuthor: async () => undefined,
      reviewedChangeRequestId: async () => '17',
    };

    async function review(
      input: Record<string, unknown>,
      prepare?: (setup: Awaited<ReturnType<typeof fixture>>) => void,
    ) {
      const setup = await fixture('github');
      prepare?.(setup);
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: 'github', storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
        workItem: hooks,
      });
      const run = (tools.source_control_review_change_request!.execute as any)({ mergeRisk: MERGE_RISK, ...input });
      return { setup, run };
    }

    const ownPullRequest = Object.assign(new Error('Unprocessable Entity: "Can not approve your own pull request"'), {
      status: 422,
    });

    it('posts nothing on a change request other than the bound one', async () => {
      const { setup, run } = await review({ changeRequestId: 18, event: 'approve', body: 'Verdict: approve\n' });
      await expect(run).rejects.toThrow(/bound to change request 17.*Nothing was posted/);
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('still lets a plain comment land on another change request', async () => {
      const { setup, run } = await review({ changeRequestId: 18, event: 'comment', body: 'One question inline.' });
      await expect(run).resolves.toMatchObject({ id: 'review-1', factoryExit: 'refused' });
      expect(setup.createReview).toHaveBeenCalledOnce();
    });

    it('posts an approval GitHub refuses from the author as a comment that says why, and still approves', async () => {
      const { setup, run } = await review(
        {
          changeRequestId: 17,
          event: 'approve',
          body: `## Verdict: approve\n\nReviewed head: ${head}\n\nLooks good.`,
        },
        setup => setup.createReview.mockRejectedValueOnce(ownPullRequest),
      );
      await expect(run).resolves.toMatchObject({
        id: 'review-1',
        publishedAs: 'comment',
        factoryExit: 'outcome',
        outcome: 'approve',
        headSha: head,
      });
      expect(setup.createReview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          event: 'comment',
          commitId: head,
          body: laidOut('approve', 'Looks good.', head, OWN_CHANGE_REQUEST_WARNING),
        }),
      );
    });

    it("sends requested changes GitHub refuses from the author to Factory's builder as a comment", async () => {
      const { setup, run } = await review(
        {
          changeRequestId: 17,
          event: 'request-changes',
          body: `## Verdict: request changes\nReviewed head: ${head}\n\nFix it.`,
        },
        setup => {
          setup.getPullRequest.mockResolvedValue({ id: '17', author: 'factory-app[bot]', headSha: head } as any);
          setup.createReview.mockRejectedValueOnce(ownPullRequest);
        },
      );
      await expect(run).resolves.toMatchObject({ publishedAs: 'comment', outcome: 'request-changes' });
      expect(setup.createReview).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: 'comment', body: expect.stringContaining(OWN_CHANGE_REQUEST_WARNING) }),
      );
    });

    it('names the verdict in the fallback comment when the approval body does not', async () => {
      const { setup, run } = await review({ changeRequestId: 17, event: 'approve', body: 'Looks good.' }, setup =>
        setup.createReview.mockRejectedValueOnce(ownPullRequest),
      );
      await expect(run).resolves.toMatchObject({ publishedAs: 'comment', outcome: 'approve' });
      expect(setup.createReview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: laidOut('approve', 'Looks good.', head, OWN_CHANGE_REQUEST_WARNING),
        }),
      );
    });

    it('names the verdict in the fallback comment when the body leads with one it does not recognize', async () => {
      const { setup, run } = await review(
        { changeRequestId: 17, event: 'request-changes', body: 'Verdict: needs work\nFix it.' },
        setup => setup.createReview.mockRejectedValueOnce(ownPullRequest),
      );
      await expect(run).resolves.toMatchObject({ publishedAs: 'comment', outcome: 'author-changes' });
      expect(setup.createReview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: laidOut('request-changes', 'Verdict: needs work\nFix it.', head, OWN_CHANGE_REQUEST_WARNING),
        }),
      );
    });

    it('does not re-post a verdict GitHub refuses for any other reason', async () => {
      const { setup, run } = await review(
        { changeRequestId: 17, event: 'approve', body: 'Verdict: approve\n' },
        setup =>
          setup.createReview.mockRejectedValueOnce(Object.assign(new Error('Validation Failed'), { status: 422 })),
      );
      await expect(run).rejects.toThrow('Validation Failed');
      expect(setup.createReview).toHaveBeenCalledOnce();
    });
  });

  describe('how a verdict is published', () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    const assets =
      'https://raw.githubusercontent.com/mastra-ai/mastra/main/packages/playground-ui/src/domains/factory/review-status/assets';
    const body = `## Verdict: approve\n\nReviewed head: ${head}\n\nSafe to merge: docs only.\n\nNo findings.`;

    async function reviewTools(providerId: 'github' | 'gitlab') {
      const setup = await fixture(providerId);
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: providerId, storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
      });
      return {
        setup,
        schema: tools.source_control_review_change_request!.inputSchema as any,
        execute: tools.source_control_review_change_request!.execute as any,
      };
    }

    it.each([
      ['level 0', { level: 0, reason: 'Docs only.' }],
      ['level 6', { level: 6, reason: 'Docs only.' }],
      ['a fractional level', { level: 2.5, reason: 'Docs only.' }],
      ['a reason over two lines', { level: 4, reason: 'Local change.\nWell tested.' }],
    ])('rejects a merge risk with %s', async (_, mergeRisk) => {
      const { setup, schema, execute } = await reviewTools('github');
      expect(schema.safeParse({ changeRequestId: 17, event: 'approve', body, mergeRisk }).success).toBe(false);
      await expect(execute({ changeRequestId: 17, event: 'approve', body, mergeRisk })).resolves.toMatchObject({
        error: true,
      });
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it.each([
      ['approve', body],
      ['approve', undefined],
      ['request-changes', 'Verdict: request changes\n\nFix it.'],
      ['comment', 'Verdict: request changes\n\nFix it.'],
    ])('requires a merge risk with a %s verdict and posts nothing without one', async (event, verdictBody) => {
      const { setup, schema, execute } = await reviewTools('gitlab');
      const input = { changeRequestId: 17, event, ...(verdictBody !== undefined ? { body: verdictBody } : {}) };
      const parsed = schema.safeParse(input);
      expect(parsed.success).toBe(false);
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ['mergeRisk'], message: expect.stringMatching(/A verdict needs mergeRisk/) }),
        ]),
      );
      await expect(execute(input)).resolves.toMatchObject({ error: true });
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it.each([
      ['approve', '**Verdict**: request changes\n\nThe retry loop never stops.'],
      ['approve', '## Verdict: request-changes\n\nThe retry loop never stops.'],
      ['request-changes', '## Verdict: approved\n\nLooks good.'],
      ['comment', '## Verdict: approved\n\nLooks good.'],
    ])('refuses a %s review whose body names the other verdict', async (event, contradicting) => {
      const { setup, execute } = await reviewTools('github');
      await expect(
        execute({ changeRequestId: 17, event, body: contradicting, mergeRisk: MERGE_RISK }),
      ).resolves.toMatchObject({ error: true, message: expect.stringContaining(`but event is "${event}"`) });
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('leaves a comment without a verdict as written', async () => {
      const { setup, execute } = await reviewTools('github');
      await expect(
        execute({ changeRequestId: 17, event: 'comment', body: 'One question inline.', mergeRisk: MERGE_RISK }),
      ).resolves.toMatchObject({ id: 'review-1', factoryExit: 'refused' });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ body: 'One question inline.' }));
    });

    it('shows the verdict and the merge risk as pictures on GitHub, with hidden lines on top and the head at the end', async () => {
      const { setup, execute } = await reviewTools('github');
      await expect(
        execute({ changeRequestId: 17, event: 'approve', body, mergeRisk: { level: 5, reason: ' Docs only. ' } }),
      ).resolves.toMatchObject({ id: 'review-1', factoryExit: 'outcome', outcome: 'approve', headSha: head });
      expect(setup.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'approve',
          body: [
            '<!-- Verdict: approve -->',
            `<!-- Reviewed head: ${head} -->`,
            '<!-- Merge risk: minimal (5/5, 5 is safest) -->',
            '<div align="center">',
            '',
            '### Approved',
            '',
            `<picture><source media="(prefers-color-scheme: dark)" srcset="${assets}/review-approved-dark.png"><img src="${assets}/review-approved-light.png" alt="" width="204"></picture>`,
            '',
            `<picture><source media="(prefers-color-scheme: dark)" srcset="${assets}/merge-risk-5-dark.png"><img src="${assets}/merge-risk-5-light.png" alt="" width="204" height="8"></picture><br>Merge risk **minimal**`,
            '',
            'Docs only.',
            '',
            '</div>',
            '',
            'Safe to merge: docs only.',
            '',
            'No findings.',
            '',
            '<h6 align="right">Reviewed head <code>cd1e590</code></h6>',
          ].join('\n'),
        }),
      );
    });

    it('serves the pictures from FACTORY_REVIEW_ASSETS_BASE_URL', async () => {
      vi.stubEnv('FACTORY_REVIEW_ASSETS_BASE_URL', 'https://assets.example.com/review/');
      onTestFinished(() => void vi.unstubAllEnvs());
      const { setup, execute } = await reviewTools('github');
      await execute({ changeRequestId: 17, event: 'approve', body, mergeRisk: MERGE_RISK });
      const posted = (setup.createReview.mock.calls[0] as any)[0].body as string;
      expect(posted).toContain('src="https://assets.example.com/review/review-approved-light.png"');
      expect(posted).toContain('src="https://assets.example.com/review/merge-risk-4-light.png"');
      expect(posted).not.toContain(assets);
    });

    it('lays out an approval submitted without a body', async () => {
      const { setup, execute } = await reviewTools('github');
      await execute({ changeRequestId: 17, event: 'approve', mergeRisk: MERGE_RISK });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ body: laidOut('approve', '', head) }));
    });

    it('leaves the phase going when the comment of an approval fails, and ends it once the call is repeated', async () => {
      const { setup, execute } = await reviewTools('gitlab');
      const input = { changeRequestId: 17, event: 'approve', mergeRisk: MERGE_RISK };
      setup.createReview.mockRejectedValueOnce(new Error('GitLab recorded the approval but not its comment'));
      await expect(execute(input)).rejects.toThrow('recorded the approval but not its comment');
      await expect(execute(input)).resolves.toMatchObject({ factoryExit: 'outcome', outcome: 'approve' });
      const [first, second] = setup.createReview.mock.calls as any[];
      expect(second[0]).toEqual(first[0]);
    });

    it('refuses a body copied from a review Factory already published', async () => {
      const { setup, execute } = await reviewTools('github');
      await execute({ changeRequestId: 17, event: 'approve', body, mergeRisk: MERGE_RISK });
      const copied = (setup.createReview.mock.calls[0] as any)[0].body as string;
      setup.createReview.mockClear();
      for (const repeated of [copied, `> Opened by @someone\n\n${copied}`]) {
        await expect(
          execute({ changeRequestId: 17, event: 'approve', body: repeated, mergeRisk: MERGE_RISK }),
        ).resolves.toMatchObject({ error: true, message: expect.stringContaining('already published') });
      }
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('puts one line of text after the Reviewed head line on GitLab', async () => {
      const { setup, execute } = await reviewTools('gitlab');
      await expect(
        execute({
          changeRequestId: 17,
          event: 'comment',
          body: `## Verdict: request changes\n\nReviewed head: ${head}\n\nThe retry loop never stops.`,
          mergeRisk: { level: 2, reason: 'Changes how jobs retry under load.' },
        }),
      ).resolves.toMatchObject({ factoryExit: 'outcome', outcome: 'author-changes' });
      expect(setup.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          body: `## Verdict: request changes\n\nReviewed head: ${head}\n\n**Merge risk: high** (2/5, 5 is safest). Changes how jobs retry under load.\n\nThe retry loop never stops.`,
        }),
      );
    });
  });

  describe('the review connection a brokered verdict is posted with', () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    const body = `Verdict: approve\nReviewed head: ${head}\n`;
    const repositoryConnection = { type: 'oauth', accessToken: 'server-opaque-connection' };
    const reviewerConnection = { type: 'oauth', accessToken: 'ghp_reviewer' };
    const workItemWithoutReview: Parameters<typeof createSourceControlTools>[0]['workItem'] = {
      phaseToolRefusal: async () => undefined,
      recordRepository: async () => undefined,
      recordChangeRequestAuthor: async () => undefined,
    };

    async function reviewTools(
      providerId: 'github' | 'gitlab',
      workItem?: Parameters<typeof createSourceControlTools>[0]['workItem'],
    ) {
      const setup = await fixture(providerId);
      const tools = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: providerId, storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
        ...(workItem ? { workItem } : {}),
      });
      return { setup, tools };
    }

    it('signs a GitHub verdict with the connection the session resolves, after checking the head', async () => {
      const reviewConnection = vi.fn(async () => reviewerConnection);
      const { setup, tools } = await reviewTools('github', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(reviewConnection).toHaveBeenCalledWith({ providerId: 'github', orgId: 'org-1' });
      // Head validation still reads the repository's own connection; only the
      // final review carries the reviewer credential.
      expect(setup.getPullRequest).toHaveBeenCalledWith(
        expect.objectContaining({ connection: repositoryConnection, pullRequestId: '17' }),
      );
      expect(setup.createReview).toHaveBeenCalledWith(
        expect.objectContaining({ connection: reviewerConnection, event: 'approve', commitId: head }),
      );
    });

    it('posts as the repository connection when the session resolves no reviewer connection', async () => {
      const reviewConnection = vi.fn(async () => undefined);
      const { setup, tools } = await reviewTools('github', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ connection: repositoryConnection }));
    });

    it('posts as the repository connection when the session has no Work item', async () => {
      const { setup, tools } = await reviewTools('github');

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ connection: repositoryConnection }));
    });

    it('posts as the repository connection when the Work item offers no reviewer connection', async () => {
      const { setup, tools } = await reviewTools('github', workItemWithoutReview);

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ connection: repositoryConnection }));
    });

    it('never consults the reviewer connection for a non-GitHub provider', async () => {
      const reviewConnection = vi.fn(async () => reviewerConnection);
      const { setup, tools } = await reviewTools('gitlab', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(reviewConnection).not.toHaveBeenCalled();
      expect(setup.createReview).toHaveBeenCalledWith(expect.objectContaining({ connection: repositoryConnection }));
    });

    it('posts nothing when resolving the reviewer connection fails', async () => {
      const reviewConnection = vi.fn(async () => {
        throw new Error('The active review binding could not be read.');
      });
      const { setup, tools } = await reviewTools('github', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body,
          mergeRisk: MERGE_RISK,
        }),
      ).rejects.toThrow(/review binding could not be read/);
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('never consults the reviewer connection for a stale reviewed head', async () => {
      const reviewConnection = vi.fn(async () => reviewerConnection);
      const { setup, tools } = await reviewTools('github', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'approve',
          body: `Verdict: approve\nReviewed head: ${'c'.repeat(40)}\n`,
          mergeRisk: MERGE_RISK,
        }),
      ).rejects.toThrow(/current change-request head/);
      expect(reviewConnection).not.toHaveBeenCalled();
      expect(setup.createReview).not.toHaveBeenCalled();
    });

    it('signs a request-changes verdict with the resolved reviewer connection too', async () => {
      const reviewConnection = vi.fn(async () => reviewerConnection);
      const { setup, tools } = await reviewTools('github', { ...workItemWithoutReview, reviewConnection });

      await expect(
        (tools.source_control_review_change_request!.execute as any)({
          changeRequestId: 17,
          event: 'request-changes',
          body: `Verdict: request changes\nReviewed head: ${head}\n\nFix it.`,
          mergeRisk: MERGE_RISK,
        }),
      ).resolves.toMatchObject({ id: 'review-1' });
      expect(setup.createReview).toHaveBeenCalledWith(
        expect.objectContaining({ connection: reviewerConnection, event: 'request-changes' }),
      );
    });
  });

  describe('the change request a Review run reviews', () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    const check = {
      name: 'Review / tests',
      status: 'success',
      title: 'All planned tests passed',
      summary: '3 passed',
    } as const;

    async function reviewed(
      overrides: { publishCommitCheck?: unknown; pullRequest?: unknown; boundChangeRequestId?: string } = {},
    ) {
      const setup = await fixture();
      const publishCommitCheck =
        'publishCommitCheck' in overrides
          ? overrides.publishCommitCheck
          : vi.fn(async () => ({ id: '9', name: check.name, headSha: head, status: 'success', url: null }));
      setup.getPullRequest.mockResolvedValue(
        ('pullRequest' in overrides
          ? overrides.pullRequest
          : { id: '17', state: 'open', headSha: head, headBranch: 'factory/issue-1' }) as any,
      );
      const versionControl = { ...setup.versionControl, publishCommitCheck } as VersionControl;
      const providers = [{ id: 'gitlab', storage: setup.storage, versionControl }];
      return {
        setup,
        providers,
        publishCommitCheck: publishCommitCheck as ReturnType<typeof vi.fn>,
        resolve: () =>
          resolveReviewedChangeRequest({
            requestContext: requestContext(),
            providers,
            boundChangeRequestId: async () =>
              'boundChangeRequestId' in overrides ? overrides.boundChangeRequestId : '17',
          }),
      };
    }

    it('offers sessions no tool to publish a test check', async () => {
      const { setup, providers } = await reviewed();
      const tools = await createSourceControlTools({ requestContext: requestContext(), providers, audit: setup.audit });
      expect(tools).not.toHaveProperty('source_control_publish_test_check');
      expect(Object.keys(tools).filter(name => /publish|commit_check/.test(name))).toEqual([]);
    });

    it('is undefined for a run that is not bound to a change request, such as a builder', async () => {
      const { resolve, setup } = await reviewed({ boundChangeRequestId: undefined });
      await expect(resolve()).resolves.toBeUndefined();
      expect(setup.getPullRequest).not.toHaveBeenCalled();
    });

    it('names the repository, change request, and head the run reviews', async () => {
      const { resolve } = await reviewed();
      await expect(resolve()).resolves.toMatchObject({
        provider: 'gitlab',
        repository: 'acme/repo',
        changeRequestId: '17',
        headSha: head,
        headBranch: 'factory/issue-1',
      });
    });

    it('publishes a commit check on the current head', async () => {
      const { resolve, publishCommitCheck } = await reviewed();
      const changeRequest = await resolve();
      await expect(
        changeRequest!.publishCommitCheck({ ...check, headSha: head.toUpperCase(), details: '| cmd | ok |' }),
      ).resolves.toMatchObject({ id: '9' });
      expect(publishCommitCheck).toHaveBeenCalledWith({
        connection: { type: 'oauth', accessToken: 'server-opaque-connection' },
        sourceId: 'acme/repo',
        actingUserId: 'user-1',
        headSha: head,
        ref: 'factory/issue-1',
        ...check,
        details: '| cmd | ok |',
      });
    });

    it('refuses to publish for a head that is no longer current', async () => {
      const { resolve, setup, publishCommitCheck } = await reviewed();
      const changeRequest = await resolve();
      setup.getPullRequest.mockResolvedValue({ id: '17', state: 'open', headSha: 'f'.repeat(40) } as any);
      await expect(changeRequest!.publishCommitCheck({ ...check, headSha: head })).rejects.toThrow(
        /not the current change-request head/,
      );
      expect(publishCommitCheck).not.toHaveBeenCalled();
    });

    it('refuses a change request that is not open', async () => {
      const { resolve } = await reviewed({ pullRequest: { id: '17', state: 'closed', headSha: head } });
      await expect(resolve()).rejects.toThrow(/is not open/);
    });

    it('reports providers that cannot publish commit checks', async () => {
      const { resolve } = await reviewed({ publishCommitCheck: undefined });
      const changeRequest = await resolve();
      await expect(changeRequest!.publishCommitCheck({ ...check, headSha: head })).rejects.toThrow(
        'gitlab does not support publishing commit checks; nothing was published.',
      );
    });
  });
});

// Each test spawns dozens of Git processes, which can exceed the default 5s
// timeout while the rest of the suite saturates the CPU.
describe('source_control_hand_off_change_request', () => {
  const HEAD = 'a'.repeat(40);
  const openPr = (
    id: string,
    headBranch = 'factory/issue-1',
    headRepositoryExternalId: string | null = 'project-1',
  ) => ({
    id,
    url: `https://gitlab.com/acme/repo/-/merge_requests/${id}`,
    state: 'open' as const,
    merged: false,
    headBranch,
    headSha: HEAD,
    ...(headRepositoryExternalId ? { headRepositoryExternalId } : {}),
  });

  async function handOff(listed: ReturnType<typeof openPr>[] = []) {
    const setup = await fixture();
    // The provider opens it at the head the build pushed.
    setup.createPullRequest.mockImplementation(async () => openPr('17') as any);
    const listPullRequests = vi.fn(async () => ({ pullRequests: listed, nextCursor: null }));
    const createComment = vi.fn(async (input: { pullRequestId: string }) => ({
      id: 'note-1',
      url: `https://gitlab.com/acme/repo/-/merge_requests/${input.pullRequestId}#note_1`,
    }));
    // The change request the create call opened is open from the session branch.
    const getPullRequest = vi.fn(async ({ pullRequestId }: { pullRequestId: string }) => openPr(pullRequestId));
    const tools = await createSourceControlTools({
      requestContext: requestContext(),
      providers: [
        {
          id: 'gitlab',
          storage: setup.storage,
          versionControl: { ...setup.versionControl, listPullRequests, createComment, getPullRequest },
        },
      ],
      audit: setup.audit,
    });
    const call = (input: Record<string, unknown>) =>
      (tools.source_control_hand_off_change_request!.execute as any)({
        title: 'Ship it',
        summary: 'Fixed the null check the review found; unit tests pass.',
        headSha: HEAD,
        ...input,
      });
    return { ...setup, createComment, listPullRequests, getPullRequest, call };
  }

  it('opens the change request when none is open from the session branch', async () => {
    const { call, createPullRequest, createComment } = await handOff([openPr('9', 'someone/else')]);

    await expect(call({})).resolves.toMatchObject({ handedOff: 'opened', changeRequestId: '17' });
    expect(createPullRequest).toHaveBeenCalledTimes(1);
    expect(createComment).not.toHaveBeenCalled();
  });

  it('comments what changed on the change request it opened before, instead of opening another', async () => {
    const { call, createPullRequest, createComment } = await handOff();
    await call({});

    await expect(call({})).resolves.toMatchObject({
      handedOff: 'commented',
      changeRequestId: '17',
      commentUrl: 'https://gitlab.com/acme/repo/-/merge_requests/17#note_1',
    });
    expect(createPullRequest).toHaveBeenCalledTimes(1);
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        pullRequestId: '17',
        body: `Updated at ${HEAD}.\n\nFixed the null check the review found; unit tests pass.`,
      }),
    );
  });

  it('finds an open change request from the session branch another session opened', async () => {
    const { call, createPullRequest, createComment } = await handOff([openPr('9', 'someone/else'), openPr('21')]);

    await expect(call({})).resolves.toMatchObject({ handedOff: 'commented', changeRequestId: '21' });
    expect(createPullRequest).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledWith(expect.objectContaining({ pullRequestId: '21' }));
  });

  it('records the change request it found, so the session links it from then on', async () => {
    const { call, storage, listPullRequests } = await handOff([openPr('21')]);

    await call({});
    const rows = await storage.sessionRepositories.listBySession({ sessionId: 'session-1' });
    expect(rows).toEqual([expect.objectContaining({ projectRepositoryId: 'repo-link-1', changeRequestId: '21' })]);
    await call({});
    expect(listPullRequests).toHaveBeenCalledOnce();
  });

  it('checks the head of the change request it found as it is now, not as the list showed it', async () => {
    const { call, getPullRequest, createComment } = await handOff([openPr('21')]);
    const moved = 'b'.repeat(40);
    getPullRequest.mockResolvedValue({ ...openPr('21'), headSha: moved });

    await expect(call({})).rejects.toThrow(`The change request is at ${moved}, not ${HEAD}.`);
    expect(createComment).not.toHaveBeenCalled();
  });

  it('comments nothing when the change request is not at the head the build pushed', async () => {
    const { call, createComment } = await handOff([openPr('21')]);

    await expect(call({ headSha: 'f'.repeat(40) })).rejects.toThrow(
      `The change request is at ${HEAD}, not ${'f'.repeat(40)}. Push your work, then hand it off again.`,
    );
    expect(createComment).not.toHaveBeenCalled();
  });

  it('opens its own change request when the open one from that branch name comes from a fork', async () => {
    const { call, createPullRequest, createComment } = await handOff([openPr('21', 'factory/issue-1', 'fork-1')]);

    await expect(call({})).resolves.toMatchObject({ handedOff: 'opened', changeRequestId: '17' });
    expect(createPullRequest).toHaveBeenCalledTimes(1);
    expect(createComment).not.toHaveBeenCalled();
  });

  it('counts a change request listed on two pages once', async () => {
    const { call, listPullRequests, createComment } = await handOff();
    listPullRequests
      .mockResolvedValueOnce({ pullRequests: [openPr('21')], nextCursor: '2' as never })
      .mockResolvedValueOnce({ pullRequests: [openPr('21')], nextCursor: null });

    await expect(call({})).resolves.toMatchObject({ handedOff: 'commented', changeRequestId: '21' });
    expect(createComment).toHaveBeenCalledOnce();
  });

  it('opens its own change request when the provider names no source repository for a same-branch one', async () => {
    const { call, createComment } = await handOff([openPr('21', 'factory/issue-1', null)]);

    await expect(call({})).resolves.toMatchObject({ handedOff: 'opened', changeRequestId: '17' });
    expect(createComment).not.toHaveBeenCalled();
  });

  it('opens or comments nothing when two open change requests come from the session branch', async () => {
    const { call, createPullRequest, createComment } = await handOff([openPr('21'), openPr('22')]);

    await expect(call({})).rejects.toThrow('2 open change requests come from factory/issue-1');
    expect(createPullRequest).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });

  it('needs the pushed head, so a hand-off always names the commit it hands over', async () => {
    const { call, createPullRequest } = await handOff();

    await expect(call({ headSha: undefined })).resolves.toMatchObject({ error: true });
    expect(createPullRequest).not.toHaveBeenCalled();
  });
});

describe.each(['github', 'gitlab'])('source_control_push_branch with real Git (%s)', { timeout: 10_000 }, provider => {
  const roots: string[] = [];
  const templates = new Map<string, { root: string; base: string }>();
  const branch = 'factory/issue-1';
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  // Spawning bare `git` makes libuv try every PATH entry, which costs tens of
  // milliseconds per call with a long PATH and pushes these tests past their timeout.
  const gitBinary = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git');
  const gitIn =
    (checkout: string) =>
    (...args: string[]) =>
      execFileSync(gitBinary, ['-C', checkout, ...args], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
  const commitIn = (checkout: string) => (text: string) => {
    const git = gitIn(checkout);
    writeFileSync(path.join(checkout, 'tracked.txt'), text);
    git('add', 'tracked.txt');
    git('commit', '-m', text);
    return git('rev-parse', 'HEAD');
  };

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const { root } of templates.values()) rmSync(root, { recursive: true, force: true });
    templates.clear();
  });

  // Every test starts from the same seeded origin and checkout, so build it once
  // per repository and copy it instead of spawning the same Git setup per test.
  function seedTemplate(repository: string) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'factory-push-template-'));
    const origin = path.join(root, 'origin.git');
    const checkout = path.join(root, repository.split('/')[1]!);
    const git = gitIn(checkout);
    execFileSync(gitBinary, ['init', '--bare', '--initial-branch=main', origin], { env, stdio: 'pipe' });
    execFileSync(gitBinary, ['init', '--initial-branch=main', checkout], { env, stdio: 'pipe' });
    // Commits and receive-pack otherwise spawn `git maintenance run --auto`.
    git('--git-dir', origin, 'config', 'maintenance.auto', 'false');
    git('config', 'maintenance.auto', 'false');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('remote', 'add', 'origin', `https://${provider}.com/${repository}.git`);
    // Keep provider checkout validation real, but push to a hermetic local remote.
    git('remote', 'set-url', '--push', 'origin', origin);
    const base = commitIn(checkout)('base');
    git('push', 'origin', 'main');
    templates.set(repository, { root, base });
  }

  async function checkoutFixture(repository: string) {
    const setup = await fixture(provider);
    const template = templates.get(repository)!;
    const root = mkdtempSync(path.join(os.tmpdir(), 'factory-push-'));
    roots.push(root);
    cpSync(template.root, root, { recursive: true });
    const origin = path.join(root, 'origin.git');
    const checkout = path.join(root, repository.split('/')[1]!);
    const config = path.join(checkout, '.git', 'config');
    writeFileSync(config, readFileSync(config, 'utf8').replaceAll(template.root, root));
    const cloneUrl = `https://${provider}.com/${repository}.git`;
    const git = gitIn(checkout);
    const commit = commitIn(checkout);
    const base = template.base;
    setup.getRepositoryAccess.mockResolvedValue({
      cloneUrl,
      authorization: { scheme: 'bearer', token: 'test-token', username: 'test' },
    });
    const hooks: { afterCommand?: (args: string[]) => void } = {};
    const sandbox = {
      id: 'real-git',
      provider: 'custom',
      workingDirectory: root,
      async executeCommand(command: string, args: string[] = [], options?: { env?: Record<string, string> }) {
        const localArgs =
          args[2] === 'push' && args.includes(cloneUrl) ? ['-c', `url.${origin}.insteadOf=${cloneUrl}`, ...args] : args;
        const result = spawnSync(command === 'git' ? gitBinary : command, localArgs, {
          encoding: 'utf8',
          env: { ...env, ...options?.env },
          timeout: 10_000,
        });
        if (result.error) throw result.error;
        hooks.afterCommand?.(args);
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const push = async (
      workItem?: string,
      cardStorage?: Pick<Awaited<ReturnType<typeof createFactoryStorageForTests>>, 'workItems' | 'intake'>,
    ) => {
      const built = await createSourceControlTools({
        requestContext: requestContext(),
        providers: [{ id: provider, storage: setup.storage, versionControl: setup.versionControl }],
        audit: setup.audit,
        ...cardStorage,
      });
      return (built.source_control_push_branch!.execute as any)(
        { ...(repository === 'acme/repo' ? {} : { repository }), ...(workItem ? { workItem } : {}) },
        { workspace: { sandbox } },
      );
    };
    const remote = (...args: string[]) => git('--git-dir', origin, ...args);
    return { ...setup, root, checkout, git, commit, base, push, remote, hooks };
  }

  if (provider === 'github') {
    describe('followed Work card', () => {
      beforeAll(() => seedTemplate('acme/repo'));

      async function followedCard({ followed = true, cardRepo = 'acme/repo', recorded = true, linear = false } = {}) {
        const setup = await checkoutFixture('acme/repo');
        const { workItems, intake } = await createFactoryStorageForTests();
        const orgId = 'org-1';
        const factoryProjectId = 'project-1';
        if (linear) {
          await intake.saveConfig({
            orgId,
            config: {
              linear: { enabled: true, sourceIds: null, repositoryByLinearProject: { 'linear-project': cardRepo } },
            },
          });
        }
        const { item } = await workItems.upsert({
          orgId,
          userId: 'user-1',
          factoryProjectId,
          input: {
            board: 'work',
            title: 'Followed fix',
            stages: ['pr-review'],
            ...(linear ? { externalSource: { integrationId: 'linear', type: 'issue', externalId: 'ENG-1' } } : {}),
            metadata: {
              ...(linear ? { linearProjectId: 'linear-project', identifier: 'ENG-1' } : { repository: cardRepo }),
              ...(recorded ? { openPullRequestNumber: 17 } : {}),
            },
          },
        });
        if (followed) {
          await workItems.subscribeToWorkItem({
            orgId,
            factoryProjectId,
            workItemId: item.id,
            sessionId: 'session-1',
            threadId: 'thread-1',
            resourceId: factoryProjectId,
            userId: 'user-1',
            reason: 'subscribed',
          });
        }
        const target = linear ? 'factory/linear-eng-1' : workItemBranch({ id: item.id, source: 'manual' });
        const ref = 'refs/heads/' + target;
        const pr = {
          id: '17',
          state: 'open',
          merged: false,
          headSha: setup.base,
          headRepositoryExternalId: 'project-1',
          headBranch: target,
        };
        setup.getPullRequest.mockResolvedValue(pr);
        setup.remote('update-ref', ref, setup.base);
        return { ...setup, ref, pr, target, run: () => setup.push(item.id, { workItems, intake }) };
      }

      it('pushes a followed card fix without moving the caller branch or changing its state (#29811)', async () => {
        const { git, commit, base, target, ref, remote, run, storage, emitAgent } = await followedCard();
        const head = commit('review fix');
        const before = structuredClone(await storage.sessionRepositories.listBySession({ sessionId: 'session-1' }));
        await expect(run()).resolves.toMatchObject({ branch: target, commit: head });
        expect(remote('rev-parse', ref)).toBe(head);
        expect(remote('rev-parse', 'refs/heads/main')).toBe(base);
        expect(git('branch', '--show-current')).toBe('main');
        expect(git('branch', '--list')).not.toContain(target);
        expect(await storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).toEqual(before);
        expect(emitAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({
              metadata: expect.objectContaining({ branch: target, commit: head, workItemId: expect.any(String) }),
            }),
          }),
        );
      });

      it('updates the PR in the Linear project’s mapped repository', async () => {
        const { commit, ref, remote, run } = await followedCard({ linear: true });
        const head = commit('review fix');
        await expect(run()).resolves.toMatchObject({ commit: head, upToDate: false });
        expect(remote('rev-parse', ref)).toBe(head);
      });

      it('updates the PR even when checkout config would push only submodules', async () => {
        const { git, commit, ref, remote, run } = await followedCard();
        git('config', 'push.recurseSubmodules', 'only');
        const head = commit('review fix');
        await run();
        expect(remote('rev-parse', ref)).toBe(head);
      });

      it('reports that the PR already has the commit', async () => {
        const { base, ref, remote, run, emitAgent } = await followedCard();
        await expect(run()).resolves.toMatchObject({ commit: base, upToDate: true });
        expect(remote('rev-parse', ref)).toBe(base);
        expect(emitAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            input: expect.objectContaining({ metadata: expect.objectContaining({ upToDate: true }) }),
          }),
        );
      });

      it('refuses a card with no recorded PR without looking up a PR', async () => {
        const { base, commit, ref, remote, run, getPullRequest, emitAgent } = await followedCard({ recorded: false });
        commit('review fix');
        await expect(run()).rejects.toThrow('The work item has no recorded open pull request.');
        expect(getPullRequest).not.toHaveBeenCalled();
        expect(remote('rev-parse', ref)).toBe(base);
        expect(emitAgent).not.toHaveBeenCalled();
      });

      it.each(['not followed', 'different repository', 'missing PR', 'closed', 'fork', 'different branch'])(
        'refuses to push when the destination is %s',
        async condition => {
          const setup = await followedCard({
            followed: condition !== 'not followed',
            cardRepo: condition === 'different repository' ? 'acme/other' : 'acme/repo',
          });
          if (condition === 'missing PR') setup.getPullRequest.mockResolvedValue(null);
          if (condition === 'closed') setup.pr.state = 'closed';
          if (condition === 'fork') setup.pr.headRepositoryExternalId = 'fork';
          if (condition === 'different branch') setup.pr.headBranch = 'main';
          setup.commit('review fix');
          await expect(setup.run()).rejects.toThrow(/does not follow|selected repository|does not match/);
          expect(setup.remote('rev-parse', setup.ref)).toBe(setup.base);
          expect(setup.emitAgent).not.toHaveBeenCalled();
        },
      );

      it('pushes the verified commit even if local HEAD advances before the push', async () => {
        const { git, commit, ref, remote, run, hooks } = await followedCard();
        const head = commit('verified fix');
        hooks.afterCommand = args => {
          if (args.includes('merge-base')) commit('later local change');
        };
        await expect(run()).resolves.toMatchObject({ commit: head });
        expect(remote('rev-parse', ref)).toBe(head);
        expect(git('rev-parse', 'HEAD')).not.toBe(head);
      });

      it.each(['diverged', 'grafted', 'deleted', 'updated'])(
        'leaves the remote alone when the PR branch %s',
        async condition => {
          const { git, commit, base, checkout, ref, remote, pr, run } = await followedCard();
          git('switch', '-c', 'other-change', base);
          const moved = commit('other fix');
          if (condition === 'deleted') remote('update-ref', '-d', ref);
          else git('push', 'origin', `HEAD:${ref}`);
          if (condition !== 'updated') git('switch', 'main');
          const head = commit('review fix');
          if (condition === 'grafted')
            writeFileSync(path.join(checkout, '.git', 'info', 'grafts'), `${head} ${moved}\n`);
          const diverged = condition === 'diverged' || condition === 'grafted';
          if (diverged) pr.headSha = moved;
          await expect(run()).rejects.toThrow(diverged ? /Update your checkout/ : /stale info/);
          expect(remote('for-each-ref', '--format=%(objectname)', ref)).toBe(condition === 'deleted' ? '' : moved);
        },
      );
    });
  }

  describe.each(['acme/repo', 'acme/other'])('%s', repository => {
    beforeAll(() => seedTemplate(repository));

    // A session ref left at the base used to push no agent commits. (#27667)
    it('pushes the active commit from an existing stale session branch without losing dirty work', async () => {
      const { checkout, git, commit, base, push, remote } = await checkoutFixture(repository);
      git('branch', branch);
      git('switch', '-c', 'agent-work');
      const head = commit('agent change');
      writeFileSync(path.join(checkout, 'staged.txt'), 'staged work');
      git('add', 'staged.txt');
      writeFileSync(path.join(checkout, 'tracked.txt'), 'unstaged work');
      writeFileSync(path.join(checkout, 'untracked.txt'), 'untracked work');
      const status = git('status', '--porcelain');
      const diff = git('diff');
      const staged = git('diff', '--cached');

      await push();

      expect(remote('rev-parse', `refs/heads/${branch}`)).toBe(head);
      expect(remote('show', `${branch}:tracked.txt`)).toBe('agent change');
      expect(git('symbolic-ref', '--short', 'HEAD')).toBe(branch);
      expect(git('rev-parse', 'main')).toBe(base);
      expect(git('rev-parse', 'agent-work')).toBe(head);
      expect(git('status', '--porcelain')).toBe(status);
      expect(git('diff')).toBe(diff);
      expect(git('diff', '--cached')).toBe(staged);
    });

    it.each(['missing', 'same-tip', 'detached'])('keeps subsequent commits on the session branch (%s)', async state => {
      const { git, commit, push, remote } = await checkoutFixture(repository);
      if (state !== 'missing') git('branch', branch);
      if (state === 'detached') git('switch', '--detach');
      await push();
      expect(git('symbolic-ref', '--short', 'HEAD')).toBe(branch);
      const next = commit('next change');
      await expect(push()).resolves.toMatchObject({ commit: next, upToDate: false });
      expect(remote('rev-parse', `refs/heads/${branch}`)).toBe(next);
    });

    it('reports a push that sent nothing new as up to date', async () => {
      const { commit, push } = await checkoutFixture(repository);
      const head = commit('agent change');
      await expect(push()).resolves.toMatchObject({ commit: head, upToDate: false });
      await expect(push()).resolves.toEqual({ pushed: true, branch, repository, commit: head, upToDate: true });
    });

    it('pushes an ahead session branch without moving the active checkout', async () => {
      const { checkout, git, commit, base, push, remote, storage } = await checkoutFixture(repository);
      git('switch', '-c', branch);
      const sessionHead = commit('session work');
      git('switch', 'main');
      writeFileSync(path.join(checkout, 'tracked.txt'), 'uncommitted main work');
      const dirty = git('status', '--porcelain');

      await expect(push()).resolves.toEqual({ pushed: true, branch, repository, commit: sessionHead, upToDate: false });

      expect(remote('rev-parse', `refs/heads/${branch}`)).toBe(sessionHead);
      expect(remote('show', `${branch}:tracked.txt`)).toBe('session work');
      expect(git('rev-parse', branch)).toBe(sessionHead);
      expect(git('rev-parse', 'HEAD')).toBe(base);
      expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main');
      expect(git('status', '--porcelain')).toBe(dirty);
      expect(git('diff')).toContain('+uncommitted main work');
      expect(await storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).toMatchObject([{ branch }]);
    });

    it('refuses to discard divergent session commits or publish a stale ref', async () => {
      const { git, commit, push, remote, storage } = await checkoutFixture(repository);
      git('switch', '-c', branch);
      const sessionHead = commit('session work');
      git('switch', 'main');
      const activeHead = commit('other work');

      await expect(push()).rejects.toMatchObject({ code: 'push-failed' });

      expect(git('rev-parse', branch)).toBe(sessionHead);
      expect(git('rev-parse', 'HEAD')).toBe(activeHead);
      expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main');
      expect(remote('for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).toBe('');
      expect(await storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).toEqual([]);
    });

    it.each(['--is-ancestor', '--porcelain'])(
      'preserves concurrent session commits and refuses to publish after %s',
      async checkpoint => {
        const { git, commit, base, push, remote, storage, hooks } = await checkoutFixture(repository);
        git('branch', branch);
        const activeHead = commit('active work');
        const concurrentHead = git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'concurrent session work');
        // Schedule a real ref update between validation and materialization. (#27667)
        hooks.afterCommand = args => {
          if (args.includes(checkpoint)) {
            git('update-ref', `refs/heads/${branch}`, concurrentHead, base);
            hooks.afterCommand = undefined;
          }
        };

        const outcome = await push().catch((error: unknown) => error);

        expect(git('rev-parse', branch)).toBe(concurrentHead);
        expect(outcome).toMatchObject({ code: 'push-failed' });
        expect(git('rev-parse', 'HEAD')).toBe(activeHead);
        expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main');
        expect(remote('for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).toBe('');
        expect(await storage.sessionRepositories.listBySession({ sessionId: 'session-1' })).toEqual([]);
      },
    );

    it('refuses to reset a session branch checked out in another worktree', async () => {
      const { root, git, commit, base, push, remote } = await checkoutFixture(repository);
      git('branch', branch);
      git('worktree', 'add', path.join(root, 'other-worktree'), branch);
      const head = commit('active work');
      await expect(push()).rejects.toMatchObject({ code: 'push-failed' });
      expect(git('rev-parse', branch)).toBe(base);
      expect(git('rev-parse', 'HEAD')).toBe(head);
      expect(remote('for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).toBe('');
    });
  });
});
