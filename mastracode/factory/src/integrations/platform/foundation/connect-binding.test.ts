import { MastraConnectError } from '@mastra/connect';
import { describe, expect, it, vi } from 'vitest';

import { createFactoryStorageForTests } from '../../../storage/test-utils.js';
import { PlatformConnectBinding, PlatformConnectionNotConnectedError } from './connect-binding.js';
import { problem, startFakePlatform } from './test-utils.js';
import type { FakePlatform } from './test-utils.js';

const LISTING = '/v2/projects/proj_factory/connections';

async function jiraPlatform(): Promise<FakePlatform> {
  const platform = await startFakePlatform();
  platform.orgConnections = [
    { id: 'conn-jira', integrationId: 'jira', status: 'active', accountLabel: 'acme' },
    { id: 'conn-jira-reauth', integrationId: 'jira', status: 'needs_reauth' },
    { id: 'conn-jira-pending', integrationId: 'jira', status: 'pending' },
    { id: 'conn-linear', integrationId: 'linear', status: 'active' },
  ];
  for (const connection of platform.orgConnections) platform.linked.add(connection.id);
  return platform;
}

function binding(
  platform: FakePlatform,
  options: Partial<ConstructorParameters<typeof PlatformConnectBinding>[0]> = {},
) {
  return new PlatformConnectBinding({
    integrationId: 'jira',
    providerKeys: ['jira'],
    connect: platform.connect(),
    ...options,
  });
}

describe('PlatformConnectBinding connection listing', () => {
  it("lists the project's usable connections for its providers, not other providers' or unusable ones", async () => {
    const platform = await jiraPlatform();

    await expect(binding(platform).listConnections()).resolves.toEqual([
      {
        id: 'conn-jira',
        integrationId: 'jira',
        status: 'active',
        accountLabel: 'acme',
        resourceId: null,
        connectedAt: null,
      },
      {
        id: 'conn-jira-reauth',
        integrationId: 'jira',
        status: 'needs_reauth',
        accountLabel: null,
        resourceId: null,
        connectedAt: null,
      },
    ]);
    expect(platform.count('GET', '/v2/connections')).toBe(0);
  });

  it('applies the integration filter on top of the provider keys', async () => {
    const platform = await jiraPlatform();
    const filtered = binding(platform, { filter: connection => connection.status === 'active' });

    await expect(filtered.listConnections()).resolves.toMatchObject([{ id: 'conn-jira' }]);
    await expect(filtered.activeConnections()).resolves.toMatchObject([{ id: 'conn-jira' }]);
  });

  it('reuses one listing until it expires, is invalidated, or a fresh read is asked for', async () => {
    const platform = await jiraPlatform();
    let now = 1_000;
    const cached = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await cached.listConnections();
    await cached.listConnections();
    expect(platform.count('GET', LISTING)).toBe(1);

    await cached.listConnections({ fresh: true });
    expect(platform.count('GET', LISTING)).toBe(2);

    cached.invalidateConnections();
    await cached.listConnections();
    expect(platform.count('GET', LISTING)).toBe(3);

    now += 30_000;
    await cached.listConnections();
    expect(platform.count('GET', LISTING)).toBe(4);
  });

  it('does not keep serving a listing that failed', async () => {
    const platform = await jiraPlatform();
    platform.nextListingReplies.push(problem(503, 'unavailable'));
    const jira = binding(platform);

    await expect(jira.listConnections()).rejects.toMatchObject({ status: 503 });
    await expect(jira.listConnections()).resolves.toMatchObject([{ id: 'conn-jira' }, { id: 'conn-jira-reauth' }]);
  });

  it('finds the first active connection for a provider key, never one that needs reauthentication', async () => {
    const platform = await jiraPlatform();
    const jira = binding(platform);

    await expect(jira.connectionFor('jira')).resolves.toMatchObject({ id: 'conn-jira' });
    await expect(jira.connectionFor('jira', c => c.accountLabel === 'acme')).resolves.toMatchObject({
      id: 'conn-jira',
    });
    await expect(jira.connectionFor('jira', c => c.id === 'conn-jira-reauth')).resolves.toBeNull();
    await expect(jira.connectionFor('linear')).resolves.toBeNull();
  });
});

describe('PlatformConnectBinding idle connection listing', () => {
  it('reuses an idle empty listing well past the active TTL', async () => {
    const platform = await startFakePlatform();
    let now = 1_000;
    const jira = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    now += 30_000;
    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    now = 1_000 + 5 * 60_000 - 1;
    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    now = 1_000 + 5 * 60_000;
    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(2);
  });

  it('treats a needs_reauth-only listing as idle without dropping the connection', async () => {
    const platform = await startFakePlatform();
    platform.orgConnections = [{ id: 'conn-jira-reauth', integrationId: 'jira', status: 'needs_reauth' }];
    platform.linked.add('conn-jira-reauth');
    let now = 1_000;
    const jira = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    now += 30_000;
    await expect(jira.listConnections()).resolves.toMatchObject([{ id: 'conn-jira-reauth', status: 'needs_reauth' }]);
    expect(platform.count('GET', LISTING)).toBe(1);

    now = 1_000 + 5 * 60_000;
    await expect(jira.listConnections()).resolves.toMatchObject([{ id: 'conn-jira-reauth' }]);
    expect(platform.count('GET', LISTING)).toBe(2);
  });

  it('rediscovers a connection added without a restart at the idle deadline, then uses the active TTL', async () => {
    const platform = await startFakePlatform();
    let now = 1_000;
    const jira = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    platform.orgConnections = [{ id: 'conn-jira', integrationId: 'jira', status: 'active' }];
    platform.linked.add('conn-jira');

    now = 1_000 + 5 * 60_000 - 1;
    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    const activeAt = 1_000 + 5 * 60_000;
    now = activeAt;
    await expect(jira.activeConnections()).resolves.toMatchObject([{ id: 'conn-jira', status: 'active' }]);
    expect(platform.count('GET', LISTING)).toBe(2);

    now = activeAt + 30_000 - 1;
    await expect(jira.activeConnections()).resolves.toMatchObject([{ id: 'conn-jira' }]);
    expect(platform.count('GET', LISTING)).toBe(2);

    now = activeAt + 30_000;
    await expect(jira.activeConnections()).resolves.toMatchObject([{ id: 'conn-jira' }]);
    expect(platform.count('GET', LISTING)).toBe(3);
  });

  it('returns a newly connected listing immediately on invalidation', async () => {
    const platform = await startFakePlatform();
    let now = 1_000;
    const jira = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await expect(jira.activeConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    platform.orgConnections = [{ id: 'conn-jira', integrationId: 'jira', status: 'active' }];
    platform.linked.add('conn-jira');
    now += 1_000;

    jira.invalidateConnections();
    await expect(jira.activeConnections()).resolves.toMatchObject([{ id: 'conn-jira' }]);
    expect(platform.count('GET', LISTING)).toBe(2);
  });

  it('lets a fresh read bypass an idle entry without invalidating', async () => {
    const platform = await startFakePlatform();
    let now = 1_000;
    const jira = binding(platform, { cacheTtlMs: 30_000, now: () => now });

    await expect(jira.listConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    platform.orgConnections = [{ id: 'conn-jira', integrationId: 'jira', status: 'active' }];
    platform.linked.add('conn-jira');
    now += 1_000;

    await expect(jira.listConnections()).resolves.toEqual([]);
    expect(platform.count('GET', LISTING)).toBe(1);

    await expect(jira.listConnections({ fresh: true })).resolves.toMatchObject([{ id: 'conn-jira' }]);
    expect(platform.count('GET', LISTING)).toBe(2);
  });
});

describe('PlatformConnectBinding proxy', () => {
  it('reports a connection the platform says needs reauthentication as not connected, and re-reads the listing', async () => {
    const platform = await jiraPlatform();
    platform.proxy = () => problem(409, 'connection_needs_reauth');
    const jira = binding(platform);
    await jira.listConnections();

    const error = await jira.proxy('conn-jira', { method: 'GET', path: '/rest/api/3/myself' }).catch(e => e);
    expect(error).toBeInstanceOf(PlatformConnectionNotConnectedError);
    expect(error).toMatchObject({ status: 401, connectionId: 'conn-jira' });

    await jira.listConnections();
    expect(platform.count('GET', LISTING)).toBe(2);
  });

  it("leaves a provider's own 409 as the provider's error and keeps the listing", async () => {
    const platform = await jiraPlatform();
    platform.proxy = () => ({ status: 409, body: { errorMessages: ['Issue is being edited'] } });
    const jira = binding(platform);
    await jira.listConnections();

    const error = await jira.proxy('conn-jira', { method: 'PUT', path: '/rest/api/3/issue/A-1' }).catch(e => e);
    expect(error).toBeInstanceOf(MastraConnectError);
    expect(error).toMatchObject({ status: 409, source: 'provider' });

    await jira.listConnections();
    expect(platform.count('GET', LISTING)).toBe(1);
  });

  it('keeps other platform conflicts as platform errors', async () => {
    const platform = await jiraPlatform();
    platform.proxy = () => problem(409, 'connection_pending');
    const error = await binding(platform)
      .proxy('conn-jira', { method: 'GET', path: '/rest/api/3/myself' })
      .catch(e => e);
    expect(error).toBeInstanceOf(MastraConnectError);
    expect(error).toMatchObject({ status: 409, source: 'platform', problemCode: 'connection_pending' });
  });

  it('maps the same way for provider clients that speak HTTP through proxyFetch', async () => {
    const platform = await jiraPlatform();
    const jira = binding(platform);
    const fetch = jira.proxyFetch();
    const url = `${jira.proxyBaseUrl('conn-jira')}/rest/api/3/myself`;

    platform.proxy = () => ({ status: 200, body: { accountId: 'a-1' } });
    await expect((await fetch(url)).json()).resolves.toEqual({ accountId: 'a-1' });

    platform.proxy = () => ({ status: 409, body: { errorMessages: ['conflict'] } });
    const providerConflict = await fetch(url);
    expect(providerConflict.status).toBe(409);
    await expect(providerConflict.json()).resolves.toEqual({ errorMessages: ['conflict'] });

    await jira.listConnections();
    platform.proxy = () => problem(409, 'connection_needs_reauth');
    await expect(fetch(url)).rejects.toMatchObject({
      name: 'PlatformConnectionNotConnectedError',
      connectionId: 'conn-jira',
    });
    await jira.listConnections();
    expect(platform.count('GET', LISTING)).toBe(2);
  });
});

describe('PlatformConnectBinding.linkOrgConnections', () => {
  async function orgPlatform(): Promise<FakePlatform> {
    const platform = await startFakePlatform();
    platform.orgConnections = [
      { id: 'conn-linked', integrationId: 'jira', status: 'active' },
      { id: 'conn-unlinked', integrationId: 'jira', status: 'active' },
      { id: 'conn-reauth', integrationId: 'jira', status: 'needs_reauth' },
      { id: 'conn-revoked', integrationId: 'jira', status: 'disconnected' },
      { id: 'conn-user', integrationId: 'jira', status: 'active', resourceId: 'user-1' },
      { id: 'conn-other', integrationId: 'linear', status: 'active' },
    ];
    platform.linked.add('conn-linked');
    return platform;
  }

  it('counts a link, and tells listeners, only once the project listing shows it', async () => {
    const platform = await orgPlatform();
    platform.linkReplies.set('conn-unlinked', { status: 204 });
    const jira = binding(platform);
    const listener = vi.fn();
    jira.onConnectionsLinked(listener);

    const result = await jira.linkOrgConnections();

    expect(result.linked).toEqual(['conn-reauth']);
    expect(result.needsLinking).toEqual([
      { connectionId: 'conn-unlinked', reason: expect.stringContaining('not in the Factory project yet') },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);

    platform.linkReplies.set('conn-reauth', { status: 204 });
    platform.linked.delete('conn-reauth');
    listener.mockClear();
    expect((await jira.linkOrgConnections()).linked).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it('links only the connection a pinned deployment accepts', async () => {
    const platform = await orgPlatform();
    const jira = binding(platform, { filter: connection => connection.id === 'conn-unlinked' });

    expect(await jira.linkOrgConnections()).toEqual({
      linked: ['conn-unlinked'],
      needsLinking: [],
      detached: [],
      unresolved: [],
    });
    expect(platform.count('POST', '/v2/projects/proj_factory/connections/conn-reauth')).toBe(0);
    expect(await jira.unlinkedOrgConnections(await jira.listConnections({ fresh: true }))).toEqual([]);
  });

  it("links the org's unlinked global connections for its providers, once", async () => {
    const platform = await orgPlatform();
    const jira = binding(platform);

    await expect(jira.linkOrgConnections()).resolves.toEqual({
      linked: ['conn-unlinked', 'conn-reauth'],
      needsLinking: [],
      detached: [],
      unresolved: [],
    });
    expect([...platform.linked].sort()).toEqual(['conn-linked', 'conn-reauth', 'conn-unlinked']);

    const posts = platform.requests.filter(request => request.method === 'POST').length;
    await expect(jira.linkOrgConnections()).resolves.toEqual({
      linked: [],
      needsLinking: [],
      detached: [],
      unresolved: [],
    });
    expect(platform.requests.filter(request => request.method === 'POST')).toHaveLength(posts);
  });

  it('reports refused links with the remedy instead of dropping the connection', async () => {
    const platform = await orgPlatform();
    platform.linkReplies.set('conn-unlinked', problem(403, 'forbidden', 'Missing integrations:write'));
    const jira = binding(platform);

    const result = await jira.linkOrgConnections();

    expect(result.linked).toEqual(['conn-reauth']);
    expect(result.needsLinking).toEqual([
      { connectionId: 'conn-unlinked', reason: expect.stringContaining('integrations:write') },
    ]);
    expect(jira.needsLinking).toEqual(result.needsLinking);
    expect(result.unresolved).toEqual(['conn-unlinked']);
  });

  it('reports every unlinked connection as unresolved when linking needs a history it lacks', async () => {
    const platform = await orgPlatform();
    const jira = binding(platform);

    const result = await jira.linkOrgConnections({
      requireHistory: true,
      only: new Set(['conn-unlinked', 'conn-linked']),
    });

    expect(result).toMatchObject({ linked: [], unresolved: ['conn-unlinked'] });
    expect(platform.count('POST', '/v2/projects/proj_factory/connections/conn-unlinked')).toBe(0);
  });

  it('links on retry both a connection that failed transiently and one refused before the permission was granted', async () => {
    const platform = await orgPlatform();
    platform.linkReplies.set('conn-unlinked', problem(403, 'forbidden'));
    platform.nextLinkReplies.set('conn-reauth', [problem(503, 'unavailable', 'store unavailable')]);
    const jira = binding(platform);

    const first = await jira.linkOrgConnections();
    expect(first.needsLinking.map(entry => entry.connectionId).sort()).toEqual(['conn-reauth', 'conn-unlinked']);

    // The admin grants integrations:write, then retries.
    platform.linkReplies.delete('conn-unlinked');
    const retry = await jira.linkOrgConnections();
    expect(retry.linked.sort()).toEqual(['conn-reauth', 'conn-unlinked']);
    expect(retry.needsLinking).toEqual([]);
    expect(jira.needsLinking).toEqual([]);
    expect(platform.count('POST', '/v2/projects/proj_factory/connections/conn-unlinked')).toBe(2);
  });

  it('clears an entry once the connection shows up linked', async () => {
    const platform = await orgPlatform();
    platform.linkReplies.set('conn-unlinked', problem(403, 'forbidden'));
    const jira = binding(platform);
    await jira.linkOrgConnections();

    // An admin links it in Mastra Platform.
    platform.linked.add('conn-unlinked');
    await jira.linkOrgConnections();

    expect(jira.needsLinking).toEqual([]);
  });

  it('invalidates the listing and notifies listeners only when it links something', async () => {
    const platform = await orgPlatform();
    const jira = binding(platform);
    const listener = vi.fn();
    jira.onConnectionsLinked(listener);

    await expect(jira.listConnections()).resolves.toMatchObject([{ id: 'conn-linked' }]);
    await jira.linkOrgConnections();
    expect(listener).toHaveBeenCalledTimes(1);
    await expect(jira.listConnections()).resolves.toMatchObject([
      { id: 'conn-linked' },
      { id: 'conn-unlinked' },
      { id: 'conn-reauth' },
    ]);

    await jira.linkOrgConnections();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('makes reads wait for boot linking, so they never see the pre-link listing', async () => {
    const platform = await orgPlatform();
    const jira = binding(platform, { linkOrgConnectionsAtBoot: true });

    void jira.ensureBootLinked();
    const listed = await jira.listConnections();

    expect(listed.map(connection => connection.id)).toEqual(['conn-linked', 'conn-unlinked', 'conn-reauth']);
    // Linking reads the listing before and after; the caller's read comes last.
    expect(platform.count('GET', LISTING)).toBe(3);
  });

  it('settles boot linking when the platform refuses, keeping the refusal in needsLinking', async () => {
    const platform = await orgPlatform();
    platform.linkReplies.set('conn-unlinked', problem(403, 'forbidden'));
    platform.linkReplies.set('conn-reauth', problem(403, 'forbidden'));
    const jira = binding(platform, { linkOrgConnectionsAtBoot: true });

    await jira.ensureBootLinked();

    await expect(jira.listConnections()).resolves.toMatchObject([{ id: 'conn-linked' }]);
    expect(jira.needsLinking.map(entry => entry.connectionId)).toEqual(['conn-unlinked', 'conn-reauth']);
  });

  it('does not link anything at boot unless the integration opted in', async () => {
    const platform = await orgPlatform();
    const jira = binding(platform);

    await jira.ensureBootLinked();

    expect(platform.count('GET', '/v2/connections')).toBe(0);
    expect(platform.linked.size).toBe(1);
  });
});

describe('PlatformConnectBinding boot linking across restarts', () => {
  async function orgPlatform(): Promise<FakePlatform> {
    const platform = await startFakePlatform();
    platform.orgConnections = [
      { id: 'conn-linked', integrationId: 'jira', status: 'active' },
      { id: 'conn-unlinked', integrationId: 'jira', status: 'active' },
    ];
    platform.linked.add('conn-linked');
    return platform;
  }

  async function linkStore() {
    return (await createFactoryStorageForTests()).integrations.forIntegration('jira');
  }

  /** A fresh binding over the same storage, as a restarted deployment gets. */
  async function boot(platform: FakePlatform, store: Awaited<ReturnType<typeof linkStore>>) {
    const jira = binding(platform, { linkOrgConnectionsAtBoot: true });
    await jira.ensureBootLinked(store);
    return jira;
  }

  const linkPosts = (platform: FakePlatform, id: string) =>
    platform.count('POST', `/v2/projects/proj_factory/connections/${id}`);

  it('leaves a connection detached from the project alone on the next boot', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    await boot(platform, store);
    expect([...platform.linked].sort()).toEqual(['conn-linked', 'conn-unlinked']);

    // Someone removes both from the project: one Factory linked, one the project already had.
    platform.linked.delete('conn-unlinked');
    platform.linked.delete('conn-linked');
    const restarted = await boot(platform, store);

    expect(linkPosts(platform, 'conn-unlinked')).toBe(1);
    expect(linkPosts(platform, 'conn-linked')).toBe(0);
    await expect(restarted.listConnections()).resolves.toEqual([]);
    expect(restarted.needsLinking).toEqual([]);
    // Reported apart from needsLinking, so a sync that waits on them can say why.
    expect(restarted.detached).toEqual(['conn-linked', 'conn-unlinked']);
    await expect(store.settings.get('__platform_connect_links__', 'project:proj_factory')).resolves.toEqual({
      version: 1,
      connectionIds: ['conn-linked', 'conn-unlinked'],
    });
  });

  it('still links, once, an org connection made after the last boot', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    await boot(platform, store);

    platform.orgConnections.push({ id: 'conn-new', integrationId: 'jira', status: 'active' });
    await boot(platform, store);
    expect(platform.linked.has('conn-new')).toBe(true);

    platform.linked.delete('conn-new');
    await boot(platform, store);
    expect(linkPosts(platform, 'conn-new')).toBe(1);
  });

  it('keeps trying, on later boots, a link the platform refused', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    platform.linkReplies.set('conn-unlinked', problem(403, 'forbidden'));
    expect((await boot(platform, store)).needsLinking).toMatchObject([{ connectionId: 'conn-unlinked' }]);

    platform.linkReplies.delete('conn-unlinked');
    const restarted = await boot(platform, store);

    expect(platform.linked.has('conn-unlinked')).toBe(true);
    expect(restarted.needsLinking).toEqual([]);
  });

  it('links a detached connection again when an admin asks for it', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    await boot(platform, store);
    platform.linked.delete('conn-unlinked');
    const restarted = await boot(platform, store);
    expect(platform.linked.has('conn-unlinked')).toBe(false);

    await expect(restarted.linkOrgConnections({ relinkDetached: true })).resolves.toEqual({
      linked: ['conn-unlinked'],
      needsLinking: [],
      detached: [],
      unresolved: [],
    });
  });

  it('links nothing, and forgets nothing, when storage cannot say what the project had', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    await boot(platform, store);
    platform.linked.delete('conn-unlinked');
    vi.spyOn(store.settings, 'get').mockRejectedValueOnce(new Error('storage down'));

    const unsure = await boot(platform, store);

    expect(platform.linked.has('conn-unlinked')).toBe(false);
    expect(linkPosts(platform, 'conn-unlinked')).toBe(1);
    await expect(unsure.linkOrgConnections()).resolves.toMatchObject({ linked: [], detached: ['conn-unlinked'] });
    // The next boot, reading fine, still knows the project had it.
    await boot(platform, store);
    expect(platform.linked.has('conn-unlinked')).toBe(false);
  });

  const stored = (store: Awaited<ReturnType<typeof linkStore>>) =>
    store.settings.get('__platform_connect_links__', 'project:proj_factory') as Promise<{
      connectionIds: string[];
    } | null>;

  it('remembers a connection the project lists after boot, so detaching it later sticks', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    const jira = await boot(platform, store);

    // Connected through the Factory's project after boot: linked, but never linked by boot.
    platform.orgConnections.push({ id: 'conn-later', integrationId: 'jira', status: 'active' });
    platform.linked.add('conn-later');
    await jira.listConnections({ fresh: true });
    await vi.waitFor(async () => expect((await stored(store))?.connectionIds).toContain('conn-later'));

    platform.linked.delete('conn-later');
    const restarted = await boot(platform, store);

    expect(linkPosts(platform, 'conn-later')).toBe(0);
    expect(restarted.detached).toEqual(['conn-later']);
  });

  it('keeps ids a history write failed to save, and saves them with the next write', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    vi.spyOn(store.settings, 'save').mockRejectedValueOnce(new Error('storage down'));
    const jira = await boot(platform, store);
    await expect(stored(store)).resolves.toBeNull();

    // Detached before anything saved that boot linked it.
    platform.linked.delete('conn-unlinked');
    await jira.listConnections({ fresh: true });
    await vi.waitFor(async () =>
      expect(await stored(store)).toEqual({ version: 1, connectionIds: ['conn-linked', 'conn-unlinked'] }),
    );

    await boot(platform, store);
    expect(linkPosts(platform, 'conn-unlinked')).toBe(1);
  });

  it('runs concurrent history writes one after another, so none overwrites another', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    const save = store.settings.save.bind(store.settings);
    // The first write waits for a second one to start (or 100 ms), so without ordering it would land last.
    let secondStarted: () => void = () => {};
    const second = new Promise<void>(resolve => (secondStarted = resolve));
    let saves = 0;
    vi.spyOn(store.settings, 'save').mockImplementation(async (...args) => {
      if (++saves === 1) await Promise.race([second, new Promise(resolve => setTimeout(resolve, 100))]);
      else secondStarted();
      return save(...args);
    });
    const jira = binding(platform);
    await jira.ensureBootLinked(store);

    await Promise.all([
      jira.linkOrgConnections({ only: new Set(['conn-linked']) }),
      jira.linkOrgConnections({ only: new Set(['conn-unlinked']) }),
    ]);

    await expect(stored(store)).resolves.toEqual({ version: 1, connectionIds: ['conn-linked', 'conn-unlinked'] });
  });

  it('adds to the history another deployment saved since this one read it, instead of replacing it', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    const jira = binding(platform, { linkOrgConnectionsAtBoot: true });
    const linkConnection = jira.connect.linkConnection.bind(jira.connect);
    vi.spyOn(jira.connect, 'linkConnection').mockImplementationOnce(async id => {
      await store.settings.save('__platform_connect_links__', 'project:proj_factory', {
        version: 1,
        connectionIds: ['conn-elsewhere'],
      });
      return linkConnection(id);
    });

    await jira.ensureBootLinked(store);

    await expect(stored(store)).resolves.toEqual({
      version: 1,
      connectionIds: ['conn-elsewhere', 'conn-linked', 'conn-unlinked'],
    });
  });

  it('clears a detached connection from the report once it is linked again', async () => {
    const platform = await orgPlatform();
    const store = await linkStore();
    await boot(platform, store);
    platform.linked.delete('conn-unlinked');
    const restarted = await boot(platform, store);
    expect(restarted.detached).toEqual(['conn-unlinked']);

    await expect(restarted.linkOrgConnections({ relinkDetached: true })).resolves.toMatchObject({
      linked: ['conn-unlinked'],
      detached: [],
    });
    expect(restarted.detached).toEqual([]);
  });
});
