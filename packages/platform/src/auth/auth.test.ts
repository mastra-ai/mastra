import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  listOrganizations,
  LoginCancelledError,
  LoginTimedOutError,
  PlatformAuthError,
  refreshToken,
  startBrowserLogin,
  verifyToken,
} from './index';
import type { BrowserLogin } from './index';

const user = { id: 'u1', email: 'ada@example.com', firstName: 'Ada', lastName: null };

/** Stands in for the Platform's auth endpoints. */
let platform: Server;
let apiUrl: string;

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

        if (refreshToken !== 'r1') return json(401, {});
        json(200, { accessToken: 'good', refreshToken: 'r2' });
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

function callbackFor(login: BrowserLogin, params: Record<string, string>) {
  const loginUrl = new URL(login.url);
  const url = new URL(`http://127.0.0.1:${loginUrl.searchParams.get('cli_port')}/callback`);
  url.search = new URLSearchParams({ state: loginUrl.searchParams.get('state')!, ...params }).toString();
  return url.toString();
}

const signedIn = { token: 'tok', refresh_token: 'ref', user: JSON.stringify(user), org: 'org-1' };

describe('tokens', () => {
  it('verifies tokens against the Platform', async () => {
    expect(await verifyToken('good', { apiUrl })).toBe(true);
    expect(await verifyToken('bad', { apiUrl })).toBe(false);
    expect(await verifyToken('good', { apiUrl: 'http://127.0.0.1:1' })).toBe(false);
  });

  it('returns a rotated pair only for a valid refresh token', async () => {
    expect(await refreshToken('r1', { apiUrl })).toEqual({ token: 'good', refreshToken: 'r2' });
    expect(await refreshToken('revoked', { apiUrl })).toBeNull();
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
  it('rejects unsafe API URLs before listening', async () => {
    await expect(startBrowserLogin({ apiUrl: 'file:///tmp' })).rejects.toThrow(/Refusing to open/);
  });

  it('returns credentials when the Platform redirects back to the callback', async () => {
    const login = await startBrowserLogin({ apiUrl: ` ${apiUrl}/ `, source: 'mastra-tui', openBrowser: false });
    const url = new URL(login.url);
    expect(url.origin + url.pathname).toBe(`${apiUrl}/v1/auth/login`);
    expect(url.searchParams.get('source')).toBe('mastra-tui');
    expect(await login.browserOpened).toBe(false);

    const res = await fetch(callbackFor(login, signedIn));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Logged in!');

    const expected = { token: 'tok', refreshToken: 'ref', user, organizationId: 'org-1' };
    await expect(login.credentials).resolves.toEqual(expected);
  });

  it('finishes from a callback URL pasted from another machine, ignoring look-alikes', async () => {
    const login = await startBrowserLogin({ apiUrl, openBrowser: false });
    expect(login.complete('not a url')).toBe(false);
    expect(login.complete(callbackFor(login, { ...signedIn, state: 'forged' }))).toBe(false);
    expect(login.complete(callbackFor(login, signedIn))).toBe(true);
    expect(login.complete(callbackFor(login, signedIn))).toBe(false);
    await expect(login.credentials).resolves.toMatchObject({ token: 'tok' });
  });

  it('rejects with the reason the Platform refused sign-in', async () => {
    const login = await startBrowserLogin({ apiUrl, openBrowser: false });
    const res = await fetch(callbackFor(login, { error: 'sso_required', error_description: 'Use SSO <b>' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Use SSO &#60;b&#62;');
    await expect(login.credentials).rejects.toThrow('Sign-in failed: Use SSO <b>.');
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
it('honors an abort during bind', async () => {
  const controller = new AbortController();
  const pending = startBrowserLogin({ signal: controller.signal, openBrowser: false });
  controller.abort(new Error('cancelled during startup'));
  await expect(pending).rejects.toThrow('cancelled during startup');
});

// Temporary: selects this file in CI; reverted in the next commit.
