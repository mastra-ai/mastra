import { randomUUID } from 'node:crypto';

import { UniqueViolationError } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { IntegrationStorage } from '../../storage/domains/integrations/base.js';
import { createIsolatedFactoryPostgresForTests } from '../../storage/test-utils.js';
import {
  listMergeRequestSubscriptions,
  listMergeRequestSubscriptionsForThread,
  listMergeRequestSubscriptionsForWebhook,
  mergeRequestTargetKey,
  mergeRequestUrl,
  retireMergeRequestSubscription,
  retireMergeRequestSubscriptions,
  subscribeToMergeRequest,
  unsubscribeFromMergeRequest,
} from './subscriptions.js';
import type { GitLabSubscriptionStorage, SubscribeToMergeRequestInput } from './subscriptions.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

describe('GitLab merge-request subscription store', () => {
  let backend: LibSQLFactoryStorage;
  let storage: GitLabSubscriptionStorage;
  let baseInput: SubscribeToMergeRequestInput;

  beforeEach(async () => {
    backend = new LibSQLFactoryStorage({ id: 'gitlab-subscriptions-test', url: ':memory:' });
    const integrations = backend.registerDomain(new IntegrationStorage());
    await backend.init();
    storage = integrations.forIntegration('gitlab');
    baseInput = {
      orgId: 'org-a',
      host: 'GitLab.Example.com.',
      projectId: '101',
      projectPath: 'acme/app',
      projectRepositoryId: 'project-a',
      installationExternalId: 'direct',
      changeRequestId: '17',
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

  it('keys the target by normalized host, project id and IID and builds the browser URL', () => {
    expect(mergeRequestTargetKey(baseInput)).toBe('change-request:gitlab:gitlab.example.com:101:17');
    expect(mergeRequestUrl(baseInput.host, '/acme/app/', 17)).toBe(
      'https://gitlab.example.com/acme/app/-/merge_requests/17',
    );
  });

  it('creates a subscription with project metadata and a normalized host', async () => {
    const created = await subscribeToMergeRequest(baseInput, storage);

    expect(created.status).toBe('open');
    expect(created.data).toMatchObject({
      host: 'gitlab.example.com',
      projectId: '101',
      projectPath: 'acme/app',
      projectRepositoryId: 'project-a',
      installationExternalId: 'direct',
      changeRequestId: '17',
      source: 'explicit-tool',
      subscribedByUserId: 'user-a',
    });
    expect(await listMergeRequestSubscriptionsForThread(baseInput, storage)).toHaveLength(1);
  });

  it('finds a thread\'s subscriptions by its session, not by the resource sessions share', async () => {
    await subscribeToMergeRequest(
      { ...baseInput, resourceId: 'factory-project', sessionId: 'run-a', threadId: 'run-a' },
      storage,
    );
    await subscribeToMergeRequest(
      { ...baseInput, changeRequestId: '43', resourceId: 'factory-project', sessionId: 'run-b', threadId: 'run-b' },
      storage,
    );
    const rows = await listMergeRequestSubscriptionsForThread(
      { orgId: 'org-a', sessionId: 'run-a', threadId: 'run-a' },
      storage,
    );
    expect(rows.map(row => row.data.changeRequestId)).toEqual(['17']);
    expect(
      await listMergeRequestSubscriptionsForThread({ orgId: 'org-b', sessionId: 'run-a', threadId: 'run-a' }, storage),
    ).toEqual([]);
  });

  it('answers a user session that addresses itself by its own id', async () => {
    await subscribeToMergeRequest(
      {
        ...baseInput,
        resourceId: 'factory-project',
        sessionId: 'session-u',
        threadId: 'session-u',
      },
      storage,
    );
    const rows = await listMergeRequestSubscriptionsForThread(
      { orgId: 'org-a', resourceId: 'session-u', threadId: 'session-u' },
      storage,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'session-u', resourceId: 'factory-project' });
    expect(
      await listMergeRequestSubscriptionsForThread(
        { orgId: 'org-b', resourceId: 'session-u', threadId: 'session-u' },
        storage,
      ),
    ).toEqual([]);
  });

  it('returns the existing row for duplicate subscriptions and reactivates a retired one', async () => {
    const first = await subscribeToMergeRequest(baseInput, storage);
    const second = await subscribeToMergeRequest(baseInput, storage);
    expect(second.id).toBe(first.id);

    await retireMergeRequestSubscription(first.id, 'merged', storage);
    expect(await listMergeRequestSubscriptions(baseInput, storage)).toHaveLength(0);
    const third = await subscribeToMergeRequest(baseInput, storage);
    expect(third.id).toBe(first.id);
    expect(third.status).toBe('open');
    expect(await listMergeRequestSubscriptions(baseInput, storage)).toHaveLength(1);
  });

  it('separates sessions by session id and only removes the matching one', async () => {
    await subscribeToMergeRequest(baseInput, storage);
    await subscribeToMergeRequest({ ...baseInput, sessionId: 'session-b', threadId: 'thread-b' }, storage);
    expect(await listMergeRequestSubscriptions(baseInput, storage)).toHaveLength(2);

    await unsubscribeFromMergeRequest(baseInput, storage);
    const remaining = await listMergeRequestSubscriptions(baseInput, storage);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.sessionId).toBe('session-b');
    expect(await listMergeRequestSubscriptionsForThread(baseInput, storage)).toHaveLength(0);
  });

  it('lists only open rows for webhook fan-out unless terminal rows are requested', async () => {
    const open = await subscribeToMergeRequest(baseInput, storage);
    const closed = await subscribeToMergeRequest({ ...baseInput, sessionId: 'session-b', threadId: 'thread-b' }, storage);
    await retireMergeRequestSubscription(closed.id, 'closed', storage);

    const target = { host: 'gitlab.example.com', projectId: '101', changeRequestId: '17' };
    expect((await listMergeRequestSubscriptionsForWebhook(target, undefined, storage)).map(row => row.id)).toEqual([
      open.id,
    ]);
    expect(await listMergeRequestSubscriptionsForWebhook(target, { includeTerminal: true }, storage)).toHaveLength(2);
  });

  it('retires every open subscription for a merge request the sweep found merged', async () => {
    await subscribeToMergeRequest(baseInput, storage);
    await subscribeToMergeRequest({ ...baseInput, sessionId: 'session-b', threadId: 'thread-b' }, storage);
    await subscribeToMergeRequest({ ...baseInput, changeRequestId: '18' }, storage);

    await retireMergeRequestSubscriptions(
      { host: 'gitlab.example.com', projectId: '101', changeRequestId: '17', merged: true },
      storage,
    );

    const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(baseInput));
    expect(rows.map(row => row.status)).toEqual(['merged', 'merged']);
    expect(await listMergeRequestSubscriptions({ ...baseInput, changeRequestId: '18' }, storage)).toHaveLength(1);
  });
});

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('GitLab merge request subscribe on %s', backend => {
  /**
   * A GitLab subscription handle on real storage, closed when the test ends. On Postgres each call
   * gets its own schema, dropped when the test ends, so parallel test files never race to create
   * the same table on a fresh database.
   */
  async function openStorage(): Promise<GitLabSubscriptionStorage> {
    const factoryStorage =
      backend === 'postgres'
        ? await createIsolatedFactoryPostgresForTests(postgresUrl!)
        : new LibSQLFactoryStorage({ id: 'gitlab-subscriptions-test', url: ':memory:' });
    const integrations = factoryStorage.registerDomain(new IntegrationStorage());
    await factoryStorage.init();
    onTestFinished(() => factoryStorage.close());
    return integrations.forIntegration('gitlab');
  }

  /** A subscribe input for a merge request and session no other test uses. */
  function freshInput(): SubscribeToMergeRequestInput {
    const sessionId = `session-${randomUUID()}`;
    return {
      orgId: `org-${randomUUID()}`,
      host: 'gitlab.example.com',
      projectId: randomUUID(),
      projectPath: 'acme/app',
      projectRepositoryId: 'project-a',
      installationExternalId: 'direct',
      changeRequestId: '17',
      sessionId,
      ownerId: 'user-a',
      resourceId: 'resource-a',
      threadId: sessionId,
      source: 'auto-create-change-request',
    };
  }

  it('keeps one row when the same session subscribes twice at once', async () => {
    const storage = await openStorage();
    const input = freshInput();

    const [first, second] = await Promise.all([
      subscribeToMergeRequest(input, storage),
      subscribeToMergeRequest(input, storage),
    ]);

    expect(second.id).toBe(first.id);
    expect(await storage.subscriptions.listByTarget(mergeRequestTargetKey(input))).toHaveLength(1);
  });

  it("reopens and unsubscribes the session's row recorded under another resource, out of another organization's reach", async () => {
    const storage = await openStorage();
    const input = freshInput();
    const moved = { ...input, resourceId: 'resource-b' };
    const otherOrg = { ...input, orgId: `org-${randomUUID()}` };
    const first = await subscribeToMergeRequest(input, storage);
    await retireMergeRequestSubscription(first.id, 'merged', storage);

    const again = await subscribeToMergeRequest(moved, storage);
    await expect(subscribeToMergeRequest(otherOrg, storage)).rejects.toBeInstanceOf(UniqueViolationError);
    await unsubscribeFromMergeRequest(otherOrg, storage);

    expect([again.id, again.status]).toEqual([first.id, 'open']);
    const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(input));
    expect(rows.map(row => [row.id, row.orgId, row.resourceId, row.status])).toEqual([
      [first.id, input.orgId, input.resourceId, 'open'],
    ]);

    await unsubscribeFromMergeRequest(moved, storage);
    expect(await storage.subscriptions.listByTarget(mergeRequestTargetKey(input))).toEqual([]);
  });
});
