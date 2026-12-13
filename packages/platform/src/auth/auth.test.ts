import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MastraPlatform } from '../mastra-platform';
import {
  clearCredentials,
  listOrganizations,
  loadCredentials,
  LoginCancelledError,
  LoginTimedOutError,
  PlatformAuthError,
  refreshCredentials,
  refreshingFetch,
  saveCredentials,
  setCurrentOrgId,
  startBrowserLogin,
  verifyToken,
} from './index';
import type { BrowserLogin, Credentials } from './index';

const user = { id: 'u1', email: 'ada@example.com', firstName: 'Ada', lastName: null };

/** Stands in for the Platform's auth endpoints. */
let platform: Server;
let apiUrl: string;
const refreshed: string[] = [];

beforeAll(async () => {
  platform = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization;
    if (req.url === '/v1/auth/verify') return json(auth === 'Bearer good' ? 200 : 401, {});
    if (req.url === '/v1/auth/orgs') {
      if (auth !== 'Bearer good') return json(401, { detail: 'Unauthorized' });
      return json(200, { organizations: [{ id: 'org-1', name: 'Acme', role: 'admin', isCurrent: true }] });
    }
    if (req.url === '/v1/auth/refresh-token' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        const { refreshToken } = JSON.parse(body) as { refreshToken: string };
        refreshed.push(refreshToken);
        if (refreshToken !== 'r1') return json(401, {});
        json(200, { accessToken: 'good', refreshToken: 'r2' });
      });
      return;
    }
    if (req.url === '/v1/server/projects' || req.url === '/v1/projects') {
      if (auth !== 'Bearer good') return json(401, { detail: 'Invalid token' });
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        if (req.method === 'GET') return json(200, { projects: [] });
        const { name } = JSON.parse(body) as { name: string };
        const project = { id: 'p1', name, slug: 'p1', organizationId: 'org-1' };
        json(200, req.url === '/v1/projects' ? project : { project });
      });
      return;
    }
    json(404, {});
  });
  await new Promise<void>(resolve => platform.listen(0, '127.0.0.1', resolve));
  const addr = platform.address();
  apiUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => new Promise<void>(resolve => platform.close(() => resolve())));

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'mastra-auth-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const credsFile = () => join(home, '.mastra', 'credentials.json');

function callbackFor(login: BrowserLogin, params: Record<string, string>) {
  const loginUrl = new URL(login.url);
  const url = new URL(`http://127.0.0.1:${loginUrl.searchParams.get('cli_port')}/callback`);
  url.search = new URLSearchParams({ state: loginUrl.searchParams.get('state')!, ...params }).toString();
  return url.toString();
}

const signedIn = { token: 'tok', refresh_token: 'ref', user: JSON.stringify(user), org: 'org-1' };

describe('credentials file', () => {
  const creds = { token: 'old', refreshToken: 'r1', user, organizationId: 'org-1' };

  async function simulateLock(pid: number) {
    const lock = `${credsFile()}.lock`;
    await mkdir(lock);
    await writeFile(`${lock}/${pid}-fixture`, '');
  }

  it('does not exchange cached credentials after logout', async () => {
    await saveCredentials(creds);
    await clearCredentials();
    expect(await refreshCredentials({ ...creds }, { apiUrl })).toBeNull();
    expect(await loadCredentials()).toBeNull();
  });

  it.each(['recover', 'logout', 'replace'])('retries persistence without another exchange: %s', async action => {
    await saveCredentials(creds);
    const cached = { ...creds };
    refreshed.length = 0;
    await writeFile(`${credsFile()}.lock`, 'invalid');
    await expect(refreshCredentials(cached, { apiUrl })).rejects.toThrow();
    expect(cached).toMatchObject({ token: 'good', refreshToken: 'r2' });
    expect(await loadCredentials()).toEqual(creds);
    await rm(`${credsFile()}.lock`);
    if (action === 'logout') await clearCredentials();
    if (action === 'replace') await saveCredentials({ ...creds, token: 'other' });
    const before = await loadCredentials();
    expect(await refreshCredentials(cached, { apiUrl })).toBe(action === 'recover' ? 'good' : null);
    expect(await loadCredentials()).toEqual(action === 'recover' ? cached : before);
    expect(refreshed).toEqual(['r1']);
  });

  it('serializes competing recoveries of an abandoned lock', async () => {
    await saveCredentials(creds);
    await simulateLock(2147483647);
    await Promise.all(Array.from({ length: 6 }, () => saveCredentials(creds)));
    expect(await loadCredentials()).toEqual(creds);
  });

  it('recovers a dead process lock for save and logout', async () => {
    await saveCredentials(creds);
    await simulateLock(2147483647);
    await saveCredentials(creds);
    await simulateLock(2147483647);
    await clearCredentials();
    expect(await loadCredentials()).toBeNull();
  });

  it('does not restore a session cleared during refresh', async () => {
    await saveCredentials(creds);
    const original = globalThis.fetch;
    const exchange = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (input, init) => {
      await clearCredentials();
      return original(input, init);
    });
    try {
      expect(await refreshCredentials({ ...creds }, { apiUrl })).toBeNull();
      expect(await loadCredentials()).toBeNull();
    } finally {
      exchange.mockRestore();
    }
  });

  it('does not commit a timed-out login after the lock is released', async () => {
    await saveCredentials(creds);
    await simulateLock(process.pid);
    const login = await startBrowserLogin({ openBrowser: false, timeoutMs: 100 });
    expect(login.complete(callbackFor(login, signedIn))).toBe(true);
    await expect(login.credentials).rejects.toBeInstanceOf(LoginTimedOutError);
    await rm(`${credsFile()}.lock`, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await loadCredentials()).toEqual(creds);
  });

  it('round-trips credentials with owner-only permissions', async () => {
    const creds: Credentials = { token: 't', user, organizationId: 'org-1' };
    await saveCredentials(creds);
    expect(await loadCredentials()).toEqual(creds);
    if (process.platform !== 'win32') expect((await stat(credsFile())).mode & 0o777).toBe(0o600);

    await setCurrentOrgId('org-2');
    expect(await loadCredentials()).toMatchObject({ currentOrgId: 'org-2' });
  });

  it('reports no credentials before anyone signs in', async () => {
    expect(await loadCredentials()).toBeNull();
    await expect(setCurrentOrgId('org-2')).rejects.toThrow('Not logged in');
  });
});

describe('tokens', () => {
  it('verifies tokens against the Platform', async () => {
    expect(await verifyToken('good', { apiUrl })).toBe(true);
    expect(await verifyToken('bad', { apiUrl })).toBe(false);
    expect(await verifyToken('good', { apiUrl: 'http://127.0.0.1:1' })).toBe(false);
  });

  it('refreshes an expired session and saves the new tokens', async () => {
    const creds: Credentials = { token: 'old', refreshToken: 'r1', user, organizationId: 'org-1' };
    await saveCredentials(creds);
    expect(await refreshCredentials(creds, { apiUrl })).toBe('good');
    expect(await loadCredentials()).toMatchObject({ token: 'good', refreshToken: 'r2' });
    expect(await refreshCredentials({ ...creds, refreshToken: 'revoked' }, { apiUrl })).toBeNull();
    expect(await refreshCredentials({ token: 'x', user, organizationId: 'o' }, { apiUrl })).toBeNull();
  });

  it('lists organizations and surfaces the HTTP status on failure', async () => {
    expect(await listOrganizations('good', { apiUrl })).toEqual([
      { id: 'org-1', name: 'Acme', role: 'admin', isCurrent: true },
    ]);
    const error = await listOrganizations('bad', { apiUrl }).catch(e => e);
    expect(error).toBeInstanceOf(PlatformAuthError);
    expect(error).toMatchObject({ status: 401, message: 'Unauthorized' });
  });
});

describe('startBrowserLogin', () => {
  it('lets a host store credentials without changing the CLI login', async () => {
    await saveCredentials({ token: 'cli', user, organizationId: 'org-cli' });
    const save = vi.fn(async () => {});
    const login = await startBrowserLogin({ apiUrl, openBrowser: false, save });
    expect(login.complete(callbackFor(login, signedIn))).toBe(true);
    expect(save).toHaveBeenCalledWith(await login.credentials);
    expect(await loadCredentials()).toMatchObject({ token: 'cli' });
  });

  it('saves credentials when the Platform redirects back to the callback', async () => {
    const login = await startBrowserLogin({ apiUrl, source: 'mastra-tui', openBrowser: false });
    const url = new URL(login.url);
    expect(url.origin + url.pathname).toBe(`${apiUrl}/v1/auth/login`);
    expect(url.searchParams.get('source')).toBe('mastra-tui');
    expect(await login.browserOpened).toBe(false);

    const res = await fetch(callbackFor(login, signedIn));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Logged in!');

    const expected = { token: 'tok', refreshToken: 'ref', user, organizationId: 'org-1' };
    await expect(login.credentials).resolves.toEqual(expected);
    expect(JSON.parse(await readFile(credsFile(), 'utf-8'))).toEqual(expected);
  });

  it('finishes from a callback URL pasted from another machine, ignoring look-alikes', async () => {
    const login = await startBrowserLogin({ apiUrl, openBrowser: false });
    expect(login.complete('not a url')).toBe(false);
    expect(login.complete(callbackFor(login, { ...signedIn, state: 'forged' }))).toBe(false);
    expect(login.complete(callbackFor(login, signedIn))).toBe(true);
    await expect(login.credentials).resolves.toMatchObject({ token: 'tok' });
  });

  it('rejects with the reason the Platform refused sign-in', async () => {
    const login = await startBrowserLogin({ apiUrl, openBrowser: false });
    const res = await fetch(callbackFor(login, { error: 'sso_required', error_description: 'Use SSO <b>' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Use SSO &#60;b&#62;');
    await expect(login.credentials).rejects.toThrow('Sign-in failed: Use SSO <b>.');
    expect(await loadCredentials()).toBeNull();
  });

  it('cancels, times out, and honours abort signals', async () => {
    const cancelled = await startBrowserLogin({ apiUrl, openBrowser: false });
    cancelled.cancel();
    await expect(cancelled.credentials).rejects.toBeInstanceOf(LoginCancelledError);

    const timed = await startBrowserLogin({ apiUrl, openBrowser: false, timeoutMs: 10 });
    await expect(timed.credentials).rejects.toBeInstanceOf(LoginTimedOutError);

    const controller = new AbortController();
    const aborted = await startBrowserLogin({ apiUrl, openBrowser: false, signal: controller.signal });
    controller.abort(new Error('user quit'));
    await expect(aborted.credentials).rejects.toThrow('user quit');
    // The callback server is closed once the login settles.
    await expect(fetch(callbackFor(aborted, signedIn))).rejects.toThrow();
  });
});

describe('openBrowser', () => {
  const originalPlatform = process.platform;

  async function loadWithMockedExec() {
    vi.resetModules();
    const spawn = vi.fn().mockReturnValue({ once: vi.fn(), unref: vi.fn() });
    vi.doMock('node:child_process', () => ({ spawn }));
    const { openBrowser } = await import('./login');
    return { openBrowser, spawn };
  }

  function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.doUnmock('node:child_process');
  });

  it.each(['file:///etc/passwd', 'javascript:alert(1)', 'calc.exe', '--help', '', 'ftp://example.com/x'])(
    'refuses to open %j and never spawns a process',
    async url => {
      const { openBrowser, spawn } = await loadWithMockedExec();

      expect(() => openBrowser(url)).toThrow(/Refusing to open/);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('passes the URL as a single argument on macOS', async () => {
    setPlatform('darwin');
    const { openBrowser, spawn } = await loadWithMockedExec();

    openBrowser('https://example.com/login?a=1&b=2');

    expect(spawn).toHaveBeenCalledWith(
      'open',
      ['https://example.com/login?a=1&b=2'],
      expect.objectContaining({ stdio: 'ignore' }),
    );
  });

  it('does not route the URL through cmd.exe on Windows', async () => {
    setPlatform('win32');
    const { openBrowser, spawn } = await loadWithMockedExec();

    openBrowser('https://example.com/login?a=1&calc.exe');

    expect(spawn).toHaveBeenCalledWith(
      'rundll32.exe',
      ['url.dll,FileProtocolHandler', 'https://example.com/login?a=1&calc.exe'],
      expect.objectContaining({ stdio: 'ignore' }),
    );
    expect(spawn.mock.calls.some(([cmd]) => /^cmd/i.test(String(cmd)))).toBe(false);
  });

  it('percent-encodes shell metacharacters that are not valid in a URL', async () => {
    setPlatform('darwin');
    const { openBrowser, spawn } = await loadWithMockedExec();

    openBrowser('http://localhost:3000/a b"$(touch x)`id`');

    const [, args] = spawn.mock.calls[0]!;
    expect(args).toEqual(['http://localhost:3000/a%20b%22$(touch%20x)%60id%60']);
  });
});

describe('refreshingFetch', () => {
  const platformFor = (creds: Credentials) =>
    new MastraPlatform({
      apiUrl,
      accessToken: creds.token,
      organizationId: 'org-1',
      fetch: refreshingFetch(creds, { apiUrl }),
    });

  it('refreshes an expired token mid-session and retries the request with its body', async () => {
    refreshed.length = 0;
    const creds: Credentials = { token: 'expired', refreshToken: 'r1', user, organizationId: 'org-1' };

    await saveCredentials(creds);
    const project = await platformFor(creds).projects.create({ name: 'Launch Pad' });

    expect(project.name).toBe('Launch Pad');
    expect(creds.token).toBe('good');
    expect((await loadCredentials())?.token).toBe('good');
    expect(refreshed).toEqual(['r1']);
  });

  it('shares one refresh across concurrent requests', async () => {
    refreshed.length = 0;
    const creds: Credentials = { token: 'expired', refreshToken: 'r1', user, organizationId: 'org-1' };
    await saveCredentials(creds);
    const platform = platformFor(creds);

    await Promise.all([platform.projects.list(), platform.projects.list(), platform.projects.list()]);

    expect(refreshed).toEqual(['r1']);
  });

  it('surfaces the 401 when the refresh token is rejected too', async () => {
    const creds: Credentials = { token: 'expired', refreshToken: 'revoked', user, organizationId: 'org-1' };
    await expect(platformFor(creds).projects.list()).rejects.toThrow(/401/);
  });
});

it('honors an abort during bind', async () => {
  const controller = new AbortController();
  const pending = startBrowserLogin({ signal: controller.signal, openBrowser: false });
  controller.abort(new Error('cancelled during startup'));
  await expect(pending).rejects.toThrow('cancelled during startup');
});
it('rejects duplicate and late callbacks even when persistence hangs', async () => {
  const login = await startBrowserLogin({ openBrowser: false, timeoutMs: 50, save: () => new Promise(() => {}) });
  const callback = callbackFor(login, signedIn);
  expect(login.complete(callback)).toBe(true);
  expect(login.complete(callback)).toBe(false);
  await expect(login.credentials).rejects.toThrow(/timed out/);
  expect(login.complete(callback)).toBe(false);
});
it('reports persistence errors without showing browser success', async () => {
  const save = async () => {
    throw new Error('private storage error');
  };
  const login = await startBrowserLogin({ openBrowser: false, save });
  const response = await fetch(callbackFor(login, signedIn));
  expect(response.ok).toBe(false);
  expect(await response.text()).not.toMatch(/Logged in!|private storage error/);
  await expect(login.credentials).rejects.toThrow('private storage error');
  const creds = { token: 'expired', refreshToken: 'r1', user, organizationId: 'org-1' };
  await expect(refreshCredentials(creds, { apiUrl, save })).rejects.toThrow('private storage error');
});
it('replays a POST Request and preserves concurrent organization changes', async () => {
  const creds = { token: 'expired', refreshToken: 'r1', user, organizationId: 'org-1' };
  await saveCredentials(creds);
  const bodies: string[] = [];
  const send = refreshingFetch(creds, {
    apiUrl,
    fetch: async input => {
      if (!(input instanceof Request)) throw new Error('expected Request');
      bodies.push(await input.text());
      return new Response(null, { status: bodies.length === 1 ? 401 : 200 });
    },
  });
  await Promise.all([send(new Request(apiUrl, { method: 'POST', body: 'content' })), setCurrentOrgId('org-2')]);
  expect(bodies).toEqual(['content', 'content']);
  expect(await loadCredentials()).toMatchObject({ token: 'good', currentOrgId: 'org-2' });
});
