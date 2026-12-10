import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MastraAuthStudio } from './index';

const TOKEN = 'sk_org_key';
const DAY_MS = 24 * 60 * 60 * 1000;

interface Member {
  userId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profilePictureUrl: string | null;
  role: string | null;
}

function member(userId: string, firstName: string, lastName: string | null = null): Member {
  return {
    userId,
    email: `${firstName.toLowerCase()}@example.com`,
    firstName,
    lastName,
    profilePictureUrl: `https://img.example.com/${userId}.png`,
    role: 'member',
  };
}

/** The org's members as the shared API currently reports them, in two pages. */
let members: Member[];
let memberListRequests: Array<{ authorization?: string; organization?: string; after: string | null }>;
let failMemberList: boolean;
let endlessCursor: boolean;

let originalCwd: string;
let cwdWithoutProjectConfig: string;
let server: Server;
let sharedApiUrl: string;

beforeAll(async () => {
  originalCwd = process.cwd();
  cwdWithoutProjectConfig = mkdtempSync(join(tmpdir(), 'mastra-auth-studio-members-'));
  process.chdir(cwdWithoutProjectConfig);

  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/v1/org/members') {
      res.writeHead(404).end();
      return;
    }
    const after = url.searchParams.get('after');
    memberListRequests.push({
      authorization: req.headers.authorization,
      organization: req.headers['x-organization-id'] as string | undefined,
      after,
    });
    if (failMemberList || req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ title: 'Unauthorized' }));
      return;
    }
    const pageSize = Math.ceil(members.length / 2);
    const start = after ? Number(after) : 0;
    const end = start + pageSize;
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        members: members.slice(start, end),
        nextCursor: endlessCursor || end < members.length ? String(end) : null,
        canLeaveOrganization: true,
      }),
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  sharedApiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  process.chdir(originalCwd);
  rmSync(cwdWithoutProjectConfig, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', '');
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', '');
  members = [member('user_alice', 'Alice', 'Smith'), member('user_bob', 'Bob'), member('user_carol', 'Carol')];
  memberListRequests = [];
  failMemberList = false;
  endlessCursor = false;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** `orgKey` is set as `MASTRA_PLATFORM_SECRET_KEY`; pass `null` when the test stubs the env itself. */
function createAuth(orgKey: string | null = TOKEN) {
  if (orgKey) vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', orgKey);
  return new MastraAuthStudio({ sharedApiUrl, organizationId: 'org_1' });
}

/** Advance only `Date`, so the real HTTP round trips still run. */
function advanceClock(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

/**
 * Wait for the background refresh the previous lookup started: a lookup of an
 * ID the list doesn't know joins the running fetch (and can't start its own
 * within a minute of it).
 */
async function settleRefresh(auth: MastraAuthStudio) {
  await auth.getUser('user_not_a_member');
}

describe('MastraAuthStudio member lookup', () => {
  it('shows the names and avatars of org members across every page of the member list', async () => {
    const auth = createAuth();

    const users = await auth.getUsers(['user_alice', 'user_carol', 'user_unknown']);

    expect(users).toEqual([
      expect.objectContaining({
        id: 'user_alice',
        name: 'Alice Smith',
        email: 'alice@example.com',
        avatarUrl: 'https://img.example.com/user_alice.png',
      }),
      expect.objectContaining({ id: 'user_carol', name: 'Carol' }),
      null,
    ]);
    expect(await auth.getUser('user_bob')).toEqual(expect.objectContaining({ name: 'Bob' }));
    expect(memberListRequests).toEqual([
      { authorization: `Bearer ${TOKEN}`, organization: 'org_1', after: null },
      { authorization: `Bearer ${TOKEN}`, organization: 'org_1', after: '2' },
    ]);
  });

  it('serves known members from the cached list without asking the shared API again', async () => {
    const auth = createAuth();
    await auth.getUsers(['user_alice']);
    const requestsAfterFirstLookup = memberListRequests.length;

    await Promise.all([auth.getUser('user_bob'), auth.getUsers(['user_alice', 'user_carol'])]);

    expect(memberListRequests).toHaveLength(requestsAfterFirstLookup);
  });

  it('shows a newly joined member by refreshing the list when their ID is unknown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    expect(await auth.getUser('user_dave')).toBeNull();

    members.push(member('user_dave', 'Dave'));
    advanceClock(60_000);

    expect(await auth.getUser('user_dave')).toEqual(expect.objectContaining({ name: 'Dave' }));
  });

  it('does not refetch the list on every lookup of an ID that is not a member', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    await auth.getUser('user_former');
    const requestsAfterFirstMiss = memberListRequests.length;

    for (let i = 0; i < 5; i++) {
      expect(await auth.getUser('user_former')).toBeNull();
      advanceClock(1_000);
    }

    expect(memberListRequests).toHaveLength(requestsAfterFirstMiss);
  });

  it('checks for renamed members once a day without making lookups wait for it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    await auth.getUser('user_alice');
    const requestsAfterFirstLookup = memberListRequests.length;

    members[0] = member('user_alice', 'Alicia', 'Smith');
    advanceClock(DAY_MS - 1_000);
    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
    expect(memberListRequests).toHaveLength(requestsAfterFirstLookup);

    advanceClock(1_000);
    // Answered from the cached list while the daily check runs in the background.
    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
    await vi.waitFor(async () =>
      expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alicia Smith' })),
    );
  });

  it('keeps showing the last known names while the shared API is failing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    await auth.getUser('user_alice');

    failMemberList = true;
    advanceClock(DAY_MS);
    await auth.getUser('user_alice');
    await settleRefresh(auth);

    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
    expect(await auth.getUser('user_new')).toBeNull();
  });

  it('answers access lookups from a member list at most a minute old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    expect(await auth.getCurrentMember('user_alice')).toEqual(expect.objectContaining({ role: 'member' }));
    const requestsAfterFirstLookup = memberListRequests.length;

    members[0] = { ...members[0]!, role: 'viewer' };
    members.splice(1, 1);
    advanceClock(59_000);
    // Within the minute, the cached list answers.
    expect(await auth.getCurrentMember('user_alice')).toEqual(expect.objectContaining({ role: 'member' }));
    expect(memberListRequests).toHaveLength(requestsAfterFirstLookup);

    advanceClock(1_000);
    expect(await auth.getCurrentMember('user_alice')).toEqual(expect.objectContaining({ role: 'viewer' }));
    expect(await auth.getCurrentMember('user_bob')).toBeNull();
  });

  it('fails an access lookup when the member list cannot be refreshed, rather than using a stale one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    await auth.getCurrentMember('user_alice');

    failMemberList = true;
    advanceClock(60_000);

    await expect(auth.getCurrentMember('user_alice')).rejects.toThrow('Could not fetch the organization member list');
    await expect(createAuth().getCurrentMember('user_alice')).rejects.toThrow();
  });

  it('waits ten seconds after a failed fetch before asking the shared API again for an access lookup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    failMemberList = true;
    await expect(auth.getCurrentMember('user_alice')).rejects.toThrow();
    const requestsAfterFailure = memberListRequests.length;

    failMemberList = false;
    advanceClock(9_000);
    await expect(auth.getCurrentMember('user_alice')).rejects.toThrow();
    expect(memberListRequests).toHaveLength(requestsAfterFailure);

    advanceClock(1_000);
    expect(await auth.getCurrentMember('user_alice')).toEqual(expect.objectContaining({ id: 'user_alice' }));
  });

  it('says whether it has a credential to list members with', () => {
    expect(createAuth(null).canListMembers).toBe(false);
    expect(createAuth().canListMembers).toBe(true);
  });

  it('uses the deployment platform token from the environment', async () => {
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', TOKEN);
    const auth = createAuth(null);

    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
  });

  it('falls back to the org secret key when the shared API refuses the deployment token', async () => {
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', 'project_jwt');
    vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', TOKEN);
    const auth = createAuth(null);
    const warn = vi.spyOn(auth.logger, 'warn');

    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
    expect(warn).not.toHaveBeenCalled();
    expect(memberListRequests.map(request => request.authorization)).toEqual([
      'Bearer project_jwt',
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`,
    ]);
  });

  it('keeps the last full list when a refresh hits the page cap before the list ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auth = createAuth();
    await auth.getUser('user_alice');

    members[0] = member('user_alice', 'Alicia', 'Smith');
    endlessCursor = true;
    advanceClock(DAY_MS);
    await auth.getUser('user_alice');
    await settleRefresh(auth);

    expect(await auth.getUser('user_alice')).toEqual(expect.objectContaining({ name: 'Alice Smith' }));
  });

  it('warns once when every credential is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    failMemberList = true;
    const auth = createAuth();
    const warn = vi.spyOn(auth.logger, 'warn');

    expect(await auth.getUser('user_alice')).toBeNull();
    advanceClock(60_000);
    expect(await auth.getUser('user_alice')).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('resolves nothing and never calls the shared API without a platform credential', async () => {
    const auth = createAuth(null);

    expect(await auth.getUsers(['user_alice'])).toEqual([null]);
    expect(memberListRequests).toEqual([]);
  });
});
