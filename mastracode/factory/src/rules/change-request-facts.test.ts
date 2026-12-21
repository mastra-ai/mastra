import { describe, expect, it } from 'vitest';

import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { changeRequestFacts, changeRequestFactsText, resolveSessionUiOrigin } from './change-request-facts.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const SESSION = { factoryProjectId: PROJECT_ID, sessionId: 'resource-1', threadId: 'thread-1' };

async function card(
  storage: WorkItemsStorage,
  options: {
    author?: string;
    integrationId?: string;
    type?: string;
    externalId?: string;
    url?: string;
    metadata?: Record<string, unknown>;
  } = {},
) {
  await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        externalSource: {
          integrationId: options.integrationId ?? 'github',
          type: options.type ?? 'pull-request',
          externalId: options.externalId ?? 'github-pr:42',
          ...(options.url ? { url: options.url } : {}),
        },
        title: 'Review card',
        stages: ['review'],
        sessions: {},
        metadata: {
          authorTrusted: true,
          ...(options.author ? { author: options.author } : {}),
          ...(options.metadata ?? {}),
        },
      },
    },
    role: 'review',
    session: { sessionId: 'resource-1', branch: 'factory/review', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-review',
    kickoffMessage: null,
  });
  const [item] = await storage.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID });
  return item!.id;
}

async function factsOf(storage: WorkItemsStorage, id: string, uiOrigin: string | null = 'https://factory.example.com') {
  const item = await storage.get({ orgId: 'org-1', id });
  return changeRequestFacts(item!, { ...SESSION, uiOrigin });
}

describe('change request facts', () => {
  it('names the session link, the pull request author, its target and the bound repository', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await card(storage, {
      author: 'octocat',
      url: 'https://github.com/acme/app/pull/42',
      metadata: { githubRepositoryId: 12345 },
    });
    expect(await factsOf(storage, id)).toEqual({
      sessionUrl: `https://factory.example.com/factories/${PROJECT_ID}/workspaces/resource-1/threads/thread-1`,
      triggeredBy: 'octocat',
      reviewTarget: {
        integrationId: 'github',
        type: 'pull-request',
        externalId: 'github-pr:42',
        url: 'https://github.com/acme/app/pull/42',
      },
      boundRepository: { provider: 'github', repositoryId: 12345 },
    });
  });

  it('gives a target recorded without a url as null, and a GitLab project as host and id', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await card(storage, {
      integrationId: 'gitlab',
      externalId: 'gitlab-pr:aGVsbG8=',
      metadata: { gitlabHost: 'gitlab.example.com', gitlabProjectId: 101 },
    });
    const facts = await factsOf(storage, id);
    expect(facts?.reviewTarget).toEqual({
      integrationId: 'gitlab',
      type: 'pull-request',
      externalId: 'gitlab-pr:aGVsbG8=',
      url: null,
    });
    expect(facts?.boundRepository).toEqual({ provider: 'gitlab', host: 'gitlab.example.com', projectId: 101 });
    expect(changeRequestFactsText(facts!, value => value)).toContain(
      'Change request: gitlab pull-request gitlab-pr:aGVsbG8=, no URL recorded\n',
    );
    expect(changeRequestFactsText(facts!, value => value)).toContain(
      'Change request repository: GitLab project id 101 on gitlab.example.com',
    );
  });

  it('records no author when the card carries none', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const facts = await factsOf(storage, await card(storage));
    expect(facts?.triggeredBy).toBeNull();
    expect(changeRequestFactsText(facts!, value => value)).toContain('Change request author: not recorded');
  });

  it("never names the issue's author as the author of a pull request attached to its card", async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await card(storage, { type: 'issue', externalId: 'github-issue:12', author: 'reporter' });
    expect(await factsOf(storage, id)).toBeUndefined();
    await storage.attachSource({
      orgId: 'org-1',
      id,
      source: { integrationId: 'github', type: 'pull-request', externalId: 'github-pr:34' },
      metadata: { state: 'open', number: 34 },
    });
    const facts = await factsOf(storage, id);
    expect(facts?.reviewTarget).toMatchObject({ type: 'pull-request', externalId: 'github-pr:34' });
    expect(facts?.triggeredBy).toBeNull();
  });

  it('leaves the session link out without a browser-facing origin, and normalizes a configured one', async () => {
    expect(resolveSessionUiOrigin(undefined)).toBeNull();
    expect(resolveSessionUiOrigin('   ')).toBeNull();
    expect(resolveSessionUiOrigin('  https://factory.example.com//  ')).toBe('https://factory.example.com');
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await card(storage);
    const unlinked = await factsOf(storage, id, null);
    expect(unlinked?.sessionUrl).toBeNull();
    expect(changeRequestFactsText(unlinked!, value => value)).not.toContain('Factory session link');
    expect((await factsOf(storage, id, 'https://factory.example.com/'))?.sessionUrl).toBe(
      `https://factory.example.com/factories/${PROJECT_ID}/workspaces/resource-1/threads/thread-1`,
    );
  });
});
