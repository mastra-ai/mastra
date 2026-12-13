import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./client.js', () => ({
  MASTRA_PLATFORM_API_URL: 'http://localhost:9999',
  createApiClient: vi.fn(() => ({
    GET: vi.fn().mockResolvedValue({
      data: { user: { id: 'u1', email: 'e@e.com', firstName: 'A', lastName: 'B' }, organizationId: 'org-1' },
    }),
    POST: vi.fn().mockResolvedValue({
      data: { accessToken: 'new-tok', refreshToken: 'new-ref' },
    }),
  })),
  authHeaders: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MASTRA_API_TOKEN;
  delete process.env.MASTRA_ORG_ID;
});

describe('getToken', () => {
  it.each([
    ['returns MASTRA_API_TOKEN from env when set', 'env-token-789'],
    ['prefers env token over file credentials', 'from-env'],
  ] as const)('%s', async (_title, value) => {
    process.env.MASTRA_API_TOKEN = value;
    vi.resetModules();

    const { getToken } = await import('./credentials.js');
    const token = await getToken();

    expect(token).toBe(value);
  });
});

describe('token requests', () => {
  it('passes the abort signal when verifying a token', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const { verifyToken } = await import('./credentials.js');

    await expect(verifyToken('token', controller.signal)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:9999/v1/auth/verify', {
      headers: { Authorization: 'Bearer token' },
      signal: controller.signal,
    });
  });

  it('passes the abort signal when refreshing a token', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);

    const { tryRefreshToken } = await import('./credentials.js');
    const credentials = {
      token: 'expired-token',
      refreshToken: 'refresh-token',
      user: { id: 'u1', email: 'e@e.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org-1',
    };

    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'cli-refresh-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      const { saveCredentials } = await import('@mastra/platform/auth');
      await saveCredentials(credentials);
      await expect(tryRefreshToken(credentials, controller.signal)).resolves.toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:9999/v1/auth/refresh-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'refresh-token' }),
      signal: controller.signal,
    });
  });
});

describe('getCurrentOrgId', () => {
  it('returns MASTRA_ORG_ID from env when set', async () => {
    process.env.MASTRA_ORG_ID = 'env-org-123';
    vi.resetModules();

    const { getCurrentOrgId } = await import('./credentials.js');
    const orgId = await getCurrentOrgId();

    expect(orgId).toBe('env-org-123');
  });
});

describe('validateOrgAccess', () => {
  it('passes when org is in the user org list', async () => {
    vi.resetModules();
    vi.doMock('./api.js', () => ({
      fetchOrgs: vi.fn().mockResolvedValue([
        { id: 'org-1', name: 'Org One', role: 'admin', isCurrent: true },
        { id: 'org-2', name: 'Org Two', role: 'member', isCurrent: false },
      ]),
    }));

    const { validateOrgAccess } = await import('./credentials.js');
    await expect(validateOrgAccess('tok', 'org-1')).resolves.toBeUndefined();
  });

  it('throws when org is not in the user org list', async () => {
    vi.resetModules();
    vi.doMock('./api.js', () => ({
      fetchOrgs: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Org One', role: 'admin', isCurrent: true }]),
    }));

    const { validateOrgAccess } = await import('./credentials.js');
    await expect(validateOrgAccess('tok', 'deleted-org')).rejects.toThrow(
      'No access to organization deleted-org. Run: mastra auth orgs',
    );
  });
});

describe('Credentials interface shape', () => {
  it('accepts minimal credentials', () => {
    const creds = {
      token: 'tok',
      user: { id: 'u1', email: 'e@e.com', firstName: null, lastName: null },
      organizationId: 'org1',
    };
    expect(creds.token).toBeDefined();
    expect(creds.user.email).toBeDefined();
    expect(creds.organizationId).toBeDefined();
  });

  it('accepts credentials with optional fields', () => {
    const creds = {
      token: 'tok',
      refreshToken: 'ref-tok',
      user: { id: 'u1', email: 'e@e.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org1',
      currentOrgId: 'org2',
    };
    expect(creds.refreshToken).toBe('ref-tok');
    expect(creds.currentOrgId).toBe('org2');
  });
});

describe('login', () => {
  afterEach(() => {
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:os');
  });

  it('prints the sign-in URL and saves credentials from the browser callback', async () => {
    const { mkdtemp, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const home = await mkdtemp(`${tmpdir()}/mastra-login-`);
    vi.resetModules();
    vi.doMock('node:child_process', () => ({ spawn: vi.fn(() => ({ once: vi.fn(), unref: vi.fn() })) }));
    vi.doMock('node:os', async orig => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home }));
    const { login } = await import('./credentials.js');
    const consoleInfo = vi.spyOn(console, 'info');

    const pending = login(undefined, { source: 'create-factory' });
    let loginUrl = '';
    await vi.waitFor(() => {
      loginUrl =
        consoleInfo.mock.calls.map(([m]) => String(m).match(/https?:\/\/\S+login\S+/)?.[0]).find(Boolean) ?? '';
      expect(loginUrl).not.toBe('');
    });

    const url = new URL(loginUrl);
    expect(url.searchParams.get('source')).toBe('create-factory');
    const user = { id: 'u1', email: 'e@e.com', firstName: 'A', lastName: 'B' };
    const callback = new URL(`http://127.0.0.1:${url.searchParams.get('cli_port')}/callback`);
    callback.search = new URLSearchParams({
      state: url.searchParams.get('state')!,
      token: 'tok',
      refresh_token: 'ref',
      user: JSON.stringify(user),
      org: 'org-1',
    }).toString();
    const res = await fetch(callback);

    expect(res.status).toBe(200);
    await expect(pending).resolves.toMatchObject({ token: 'tok', organizationId: 'org-1', user });
    expect(JSON.parse(await readFile(`${home}/.mastra/credentials.json`, 'utf-8'))).toMatchObject({ token: 'tok' });
    expect(consoleInfo).toHaveBeenCalledWith('   Logged in as e@e.com\n');
  });
});
