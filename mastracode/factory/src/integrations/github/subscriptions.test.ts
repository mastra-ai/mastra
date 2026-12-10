import { randomUUID } from 'node:crypto';

import { UniqueViolationError } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { IntegrationStorage } from '../../storage/domains/integrations/base.js';
import { createIsolatedFactoryPostgresForTests } from '../../storage/test-utils.js';
import {
  changeRequestTargetKey,
  retirePullRequestSubscription,
  subscribeToPullRequest,
  unsubscribeFromPullRequest,
} from './subscriptions.js';
import type { GithubSubscriptionStorage, SubscribeToPullRequestInput } from './subscriptions.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

describe('GitHub signal subscription store', () => {
  let backend: LibSQLFactoryStorage;
  let storage: GithubSubscriptionStorage;
  let baseInput: SubscribeToPullRequestInput;

  beforeEach(async () => {
    backend = new LibSQLFactoryStorage({ id: 'github-subscriptions-test', url: ':memory:' });
    const integrations = backend.registerDomain(new IntegrationStorage());
    await backend.init();
    storage = integrations.forIntegration('github');
    baseInput = {
      orgId: 'org-a',
      installationExternalId: '17',
      projectRepositoryId: 'project-a',
      repositoryExternalId: '99',
      repositorySlug: 'octo/hello',
      changeRequestId: '42',
      sessionId: 'session-a',
      ownerId: 'user-a',
      resourceId: 'resource-a',
      threadId: 'thread-a',
      source: 'explicit-tool',
      subscribedByUserId: 'user-a',
    };
  });

  afterEach(async () => {
    await backend.close();
  });

  it('creates a subscription with repository metadata', async () => {
    const { listPullRequestSubscriptionsForThread, subscribeToPullRequest } = await import('./subscriptions.js');
    const created = await subscribeToPullRequest(baseInput, storage);

    expect(created.data).toMatchObject({
      projectRepositoryId: 'project-a',
      repositorySlug: 'octo/hello',
      changeRequestId: '42',
    });
    expect(await listPullRequestSubscriptionsForThread(baseInput, storage)).toHaveLength(1);
  });

  it('finds a thread\'s subscriptions by its session, not by the resource sessions share', async () => {
    const { listPullRequestSubscriptionsForThread, subscribeToPullRequest } = await import('./subscriptions.js');
    await subscribeToPullRequest(
      { ...baseInput, resourceId: 'factory-project', sessionId: 'run-a', threadId: 'run-a' },
      storage,
    );
    await subscribeToPullRequest(
      { ...baseInput, changeRequestId: '43', resourceId: 'factory-project', sessionId: 'run-b', threadId: 'run-b' },
      storage,
    );
    const rows = await listPullRequestSubscriptionsForThread(
      { orgId: 'org-a', sessionId: 'run-a', threadId: 'run-a' },
      storage,
    );
    expect(rows.map(row => row.data.changeRequestId)).toEqual(['42']);
    expect(
      await listPullRequestSubscriptionsForThread({ orgId: 'org-b', sessionId: 'run-a', threadId: 'run-a' }, storage),
    ).toEqual([]);
  });

  it('answers a user session that addresses itself by its own id', async () => {
    const { listPullRequestSubscriptionsForThread, subscribeToPullRequest } = await import('./subscriptions.js');
    // User sessions record the Factory project as resourceId, but the chat
    // surface addresses them as (sessionId, sessionId).
    await subscribeToPullRequest(
      { ...baseInput, resourceId: 'factory-project', sessionId: 'session-u', threadId: 'session-u' },
      storage,
    );
    const rows = await listPullRequestSubscriptionsForThread(
      { orgId: 'org-a', resourceId: 'session-u', threadId: 'session-u' },
      storage,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'session-u', resourceId: 'factory-project' });
    // A different org or thread never reaches the fallback.
    expect(
      await listPullRequestSubscriptionsForThread(
        { orgId: 'org-b', resourceId: 'session-u', threadId: 'session-u' },
        storage,
      ),
    ).toEqual([]);
    expect(
      await listPullRequestSubscriptionsForThread(
        { orgId: 'org-a', resourceId: 'session-u', threadId: 'other' },
        storage,
      ),
    ).toEqual([]);
  });

  it('returns the existing row for duplicate subscriptions', async () => {
    const { listPullRequestSubscriptionsForThread, subscribeToPullRequest } = await import('./subscriptions.js');
    const first = await subscribeToPullRequest(baseInput, storage);
    const second = await subscribeToPullRequest(baseInput, storage);

    expect(second.id).toBe(first.id);
    expect(await listPullRequestSubscriptionsForThread(baseInput, storage)).toHaveLength(1);
  });

  it('reactivates a retained terminal subscription when subscribing again', async () => {
    const { retirePullRequestSubscription, subscribeToPullRequest } = await import('./subscriptions.js');
    const first = await subscribeToPullRequest(baseInput, storage);
    await retirePullRequestSubscription(first.id, 'closed', storage);

    const reactivated = await subscribeToPullRequest(baseInput, storage);

    expect(reactivated.id).toBe(first.id);
    expect(reactivated.status).toBe('open');
  });

  it('unsubscribes idempotently', async () => {
    const { listPullRequestSubscriptionsForThread, subscribeToPullRequest, unsubscribeFromPullRequest } =
      await import('./subscriptions.js');
    await subscribeToPullRequest(baseInput, storage);
    await unsubscribeFromPullRequest(baseInput, storage);
    await unsubscribeFromPullRequest(baseInput, storage);

    expect(await listPullRequestSubscriptionsForThread(baseInput, storage)).toEqual([]);
  });

  it('supports reverse lookup by change request and by thread', async () => {
    const { listPullRequestSubscriptions, listPullRequestSubscriptionsForThread, subscribeToPullRequest } =
      await import('./subscriptions.js');
    await subscribeToPullRequest(baseInput, storage);
    await subscribeToPullRequest(
      { ...baseInput, sessionId: 'session-b', threadId: 'thread-b' },
      storage,
    );

    const forChangeRequest = await listPullRequestSubscriptions(baseInput, storage);
    const forThread = await listPullRequestSubscriptionsForThread(baseInput, storage);

    expect(forChangeRequest).toHaveLength(2);
    expect(forThread).toHaveLength(1);
    expect(forThread[0]?.sessionId).toBe('session-a');
  });

  it('supports webhook lookup and per-target retirement', async () => {
    const { listPullRequestSubscriptionsForWebhook, retirePullRequestSubscription, subscribeToPullRequest } =
      await import('./subscriptions.js');
    const first = await subscribeToPullRequest(baseInput, storage);
    const second = await subscribeToPullRequest(
      { ...baseInput, sessionId: 'session-c', threadId: 'thread-c' },
      storage,
    );

    expect((await listPullRequestSubscriptionsForWebhook(baseInput, {}, storage)).map(row => row.id)).toEqual([
      first.id,
      second.id,
    ]);

    await retirePullRequestSubscription(first.id, 'merged', storage);
    expect((await listPullRequestSubscriptionsForWebhook(baseInput, {}, storage)).map(row => row.id)).toEqual([
      second.id,
    ]);
    expect(await listPullRequestSubscriptionsForWebhook(baseInput, { includeTerminal: true }, storage)).toHaveLength(2);
  });

  it('retires all subscriptions for one change request', async () => {
    const { listPullRequestSubscriptions, retirePullRequestSubscriptions, subscribeToPullRequest } =
      await import('./subscriptions.js');
    await subscribeToPullRequest(baseInput, storage);
    await subscribeToPullRequest({ ...baseInput, changeRequestId: '43' }, storage);

    await retirePullRequestSubscriptions(baseInput, storage);

    expect(await listPullRequestSubscriptions(baseInput, storage)).toEqual([]);
    expect(await listPullRequestSubscriptions({ ...baseInput, changeRequestId: '43' }, storage)).toHaveLength(1);
  });

  it('isolates reverse lookups by organization', async () => {
    const { listPullRequestSubscriptions, subscribeToPullRequest } = await import('./subscriptions.js');
    await subscribeToPullRequest(baseInput, storage);

    expect(await listPullRequestSubscriptions({ ...baseInput, orgId: 'org-b' }, storage)).toEqual([]);
  });
});

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('GitHub pull request subscribe on %s', backend => {
  /**
   * A GitHub subscription handle on real storage, closed when the test ends. On Postgres each call
   * gets its own schema, dropped when the test ends, so parallel test files never race to create
   * the same table on a fresh database.
   */
  async function openStorage(): Promise<GithubSubscriptionStorage> {
    const factoryStorage =
      backend === 'postgres'
        ? await createIsolatedFactoryPostgresForTests(postgresUrl!)
        : new LibSQLFactoryStorage({ id: 'github-subscriptions-test', url: ':memory:' });
    const integrations = factoryStorage.registerDomain(new IntegrationStorage());
    await factoryStorage.init();
    onTestFinished(() => factoryStorage.close());
    return integrations.forIntegration('github');
  }

  /** A subscribe input for a pull request and session no other test uses. */
  function freshInput(): SubscribeToPullRequestInput {
    const sessionId = `session-${randomUUID()}`;
    return {
      orgId: `org-${randomUUID()}`,
      installationExternalId: '17',
      projectRepositoryId: 'project-a',
      repositoryExternalId: randomUUID(),
      repositorySlug: 'octo/hello',
      changeRequestId: '42',
      sessionId,
      ownerId: 'user-a',
      resourceId: 'resource-a',
      threadId: sessionId,
      source: 'auto-gh-pr-create',
    };
  }

  it('keeps one row when the same session subscribes twice at once', async () => {
    const storage = await openStorage();
    const input = freshInput();

    const [first, second] = await Promise.all([
      subscribeToPullRequest(input, storage),
      subscribeToPullRequest(input, storage),
    ]);

    expect(second.id).toBe(first.id);
    expect(await storage.subscriptions.listByTarget(changeRequestTargetKey(input))).toHaveLength(1);
  });

  it("reopens and unsubscribes the session's row recorded under another resource, out of another organization's reach", async () => {
    const storage = await openStorage();
    const input = freshInput();
    const moved = { ...input, resourceId: 'resource-b' };
    const otherOrg = { ...input, orgId: `org-${randomUUID()}` };
    const first = await subscribeToPullRequest(input, storage);
    await retirePullRequestSubscription(first.id, 'closed', storage);

    const again = await subscribeToPullRequest(moved, storage);
    await expect(subscribeToPullRequest(otherOrg, storage)).rejects.toBeInstanceOf(UniqueViolationError);
    await unsubscribeFromPullRequest(otherOrg, storage);

    expect([again.id, again.status]).toEqual([first.id, 'open']);
    const rows = await storage.subscriptions.listByTarget(changeRequestTargetKey(input));
    expect(rows.map(row => [row.id, row.orgId, row.resourceId, row.status])).toEqual([
      [first.id, input.orgId, input.resourceId, 'open'],
    ]);

    await unsubscribeFromPullRequest(moved, storage);
    expect(await storage.subscriptions.listByTarget(changeRequestTargetKey(input))).toEqual([]);
  });
});
