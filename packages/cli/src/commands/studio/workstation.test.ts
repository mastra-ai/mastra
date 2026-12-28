import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MastraPlatform } from '@mastra/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The terminal UI is the edge: capture what the launcher hands it instead of drawing a screen.
const launched = vi.hoisted(() => ({
  options: undefined as
    | undefined
    | {
        platform: MastraPlatform;
        mastraCode?: {
          launch?: { command: string; args?: string[] };
        };
        editor?: {
          sshDir?: string;
          nvimConfig?: string;
          sandboxStore?: {
            load(projectId: string): Promise<string | undefined>;
            save(projectId: string, sandboxId: string): Promise<void>;
          };
        };
        onOrganizationChange?: (organizationId: string) => void | Promise<void>;
        auth?: {
          signIn(signal: AbortSignal): Promise<{
            url: string;
            paste(address: string): boolean;
            done: Promise<{ id: string; name?: string; organizationId?: string }>;
          }>;
        };
      },
  /** What a run as the Workstation's Mastra Code was handed instead. */
  mastraCode: undefined as
    | undefined
    | { platform: MastraPlatform; launch: { projectId: string; resourceId?: string; organizationId?: string } },
}));
// Opening a real browser is the other edge: record the address the launcher opened instead.
const opened = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', async importOriginal => {
  const { EventEmitter } = await import('node:events');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: (_command: string, args: string[]) => {
      opened.push(args.at(-1)!);
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    },
  };
});
// Mastra Code's own terminal UI is an edge too; reading the launch from the environment is the real code.
vi.mock('@mastra/workstation', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/workstation')>()),
  launchWorkstation: async (options: { platform: MastraPlatform }) => {
    launched.options = options;
  },
  runMastraCode: async (options: NonNullable<(typeof launched)['mastraCode']>) => {
    launched.mastraCode = options;
  },
}));

const env = [
  'HOME',
  'MASTRA_PLATFORM_ACCESS_TOKEN',
  'MASTRA_API_TOKEN',
  'MASTRA_ORG_ID',
  'MASTRA_RESOURCE_ID',
  'MASTRA_PLATFORM_API_URL',
  'MASTRA_WORKSTATION_MASTRA_CODE',
  'MASTRA_WORKSTATION_PROJECT_ID',
  'MASTRA_WORKSTATION_RESOURCE_ID',
  'MASTRA_WORKSTATION_ORGANIZATION_ID',
  'MASTRA_WORKSTATION_NVIM_CONFIG',
  'XDG_CONFIG_HOME',
];
const saved = Object.fromEntries(env.map(name => [name, process.env[name]]));
const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

let home: string;
let server: ReturnType<typeof createServer>;
let apiUrl: string;
const orgHeaders: (string | undefined)[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'workstation-cli-'));
  await mkdir(join(home, '.mastra'));
  // A saved login for a different organization than the environment token's.
  await writeFile(
    join(home, '.mastra', 'credentials.json'),
    JSON.stringify({
      token: 'saved-token',
      user: { id: 'user_saved', email: 'saved@example.test', firstName: null, lastName: null },
      organizationId: 'org_saved',
      currentOrgId: 'org_saved',
    }),
  );
  for (const name of env) delete process.env[name];
  process.env.HOME = home;
  process.env.MASTRA_API_TOKEN = 'env-token';
  process.env.MASTRA_RESOURCE_ID = 'user_env';
  Object.assign(process.stdin, { isTTY: true });
  Object.assign(process.stdout, { isTTY: true });
  orgHeaders.length = 0;
  server = createServer((req, res) => {
    orgHeaders.push(req.headers['x-organization-id'] as string | undefined);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ projects: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  launched.options = undefined;
  launched.mastraCode = undefined;
  vi.resetModules();
});

afterEach(async () => {
  for (const name of env) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  Object.assign(process.stdin, { isTTY: tty.stdin });
  Object.assign(process.stdout, { isTTY: tty.stdout });
  await new Promise(resolve => server.close(resolve));
  await rm(home, { recursive: true, force: true });
});

async function launch(options: { nvimConfig?: string | boolean } = {}) {
  // Imported after HOME is set: the credentials module reads its location when it loads.
  const { workstationAction } = await import('./workstation.js');
  await workstationAction({ apiUrl, ...options });
  await launched.options!.platform.projects.list();
}

// The first import loads the platform SDK from source, which can take several seconds.
describe('mastra workstation', { timeout: 30_000 }, () => {
  it("doesn't pair an environment token with the saved login's organization", async () => {
    await launch();
    expect(orgHeaders).toEqual([undefined]);
  });

  it('uses MASTRA_ORG_ID for an environment token', async () => {
    process.env.MASTRA_ORG_ID = 'org_env';
    await launch();
    expect(orgHeaders).toEqual(['org_env']);
  });

  it('keeps each project’s sandbox beside the saved login, so a later launch reconnects to it', async () => {
    await launch();
    const store = launched.options!.editor!.sandboxStore!;
    expect(await store.load('proj-a')).toBeUndefined();
    await store.save('proj-a', 'sbx-a');
    await store.save('proj-b', 'sbx-b');
    await store.save('proj-a', 'sbx-a2');
    expect(await store.load('proj-a')).toBe('sbx-a2');
    expect(await store.load('proj-b')).toBe('sbx-b');
    expect(JSON.parse(await readFile(join(home, '.mastra', 'workstation-coding-sandboxes.json'), 'utf-8'))).toEqual({
      'proj-a': 'sbx-a2',
      'proj-b': 'sbx-b',
    });
  });

  it('keeps the editor’s SSH key and known hosts under ~/.mastra, so they outlive the session', async () => {
    await launch();
    expect(launched.options!.editor!.sshDir).toBe(join(home, '.mastra', 'workstation-ssh'));
  });

  it('runs your own Neovim config in sandbox editors only when asked, from the usual place or one you name', async () => {
    await launch();
    expect(launched.options!.editor!.nvimConfig).toBeUndefined();

    const usual = join(home, '.config', 'nvim');
    await mkdir(usual, { recursive: true });
    await launch({ nvimConfig: true });
    expect(launched.options!.editor!.nvimConfig).toBe(usual);

    const dotfiles = join(home, 'dotfiles', 'nvim');
    await mkdir(dotfiles, { recursive: true });
    await launch({ nvimConfig: '~/dotfiles/nvim' });
    expect(launched.options!.editor!.nvimConfig).toBe(dotfiles);

    process.env.MASTRA_WORKSTATION_NVIM_CONFIG = dotfiles;
    await launch();
    expect(launched.options!.editor!.nvimConfig).toBe(dotfiles);

    await expect(launch({ nvimConfig: '~/missing' })).rejects.toThrow(
      `No Neovim config at ${join(home, 'missing')}. Pass --nvim-config with the directory holding your init.lua.`,
    );
  });

  it('persists an in-app organization switch to the saved login', async () => {
    delete process.env.MASTRA_API_TOKEN;
    // The saved token is verified against the auth API; the fixture answers for it.
    process.env.MASTRA_PLATFORM_API_URL = apiUrl;
    await launch();
    // First the token verify (no org header), then the project list under the saved organization.
    expect(orgHeaders).toEqual([undefined, 'org_saved']);
    await launched.options!.onOrganizationChange!('org_next');
    const credentials = JSON.parse(await readFile(join(home, '.mastra', 'credentials.json'), 'utf-8'));
    expect(credentials.currentOrgId).toBe('org_next');
    // The token itself is untouched: only the chosen organization moves.
    expect(credentials.token).toBe('saved-token');
  });

  it('starts Mastra Code by running the same command again', async () => {
    await launch();
    expect(launched.options!.mastraCode!.launch).toEqual({
      command: process.execPath,
      args: [...process.execArgv, ...process.argv.slice(1)],
    });
  });

  it('runs Mastra Code instead of the Workstation when the Workstation started it, in the organization it had open', async () => {
    delete process.env.MASTRA_API_TOKEN;
    process.env.MASTRA_PLATFORM_API_URL = apiUrl;
    Object.assign(process.env, {
      MASTRA_WORKSTATION_MASTRA_CODE: '1',
      MASTRA_WORKSTATION_PROJECT_ID: 'proj-a',
      MASTRA_WORKSTATION_RESOURCE_ID: 'user_saved',
      MASTRA_WORKSTATION_ORGANIZATION_ID: 'org_open',
    });
    const { workstationAction } = await import('./workstation.js');
    await workstationAction({ apiUrl });
    expect(launched.options).toBeUndefined();
    expect(launched.mastraCode!.launch).toEqual({
      projectId: 'proj-a',
      resourceId: 'user_saved',
      organizationId: 'org_open',
    });
    await launched.mastraCode!.platform.projects.list();
    // The saved login's own organization is org_saved; Mastra Code works where the Workstation was.
    expect(orgHeaders).toEqual([undefined, 'org_open']);
    // Mastra Code's commands don't see where it was started.
    expect(process.env.MASTRA_WORKSTATION_PROJECT_ID).toBeUndefined();
  });

  it('keeps an environment-token organization switch for the session only', async () => {
    await launch();
    // An environment token is not tied to the saved login, so there is nothing durable to update.
    expect(launched.options!.onOrganizationChange).toBeUndefined();
  });
});

/**
 * The Platform's auth API and a session-checked route, as the saved login's session meets them: a
 * token is accepted while it's in `valid`, and the refresh route trades the live refresh token once.
 */
function platformAuth() {
  const auth = {
    valid: new Set(['saved-token']),
    refreshToken: 'refresh-1',
    refreshes: 0,
    refreshStarts: 0,
    /** While set, project requests wait on it before they are answered. */
    hold: undefined as Promise<void> | undefined,
    /** While set, refresh requests wait on it before they are answered. */
    refreshHold: undefined as Promise<void> | undefined,
    /** The authorization each project request carried, in order. */
    sent: [] as { method: string; authorization?: string; body: string }[],
  };
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', async () => {
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (req.url === '/v1/auth/verify') return reply(auth.valid.has(token) ? 200 : 401, {});
      if (req.url === '/v1/auth/refresh-token') {
        auth.refreshStarts++;
        await auth.refreshHold;
        if (JSON.parse(body).refreshToken !== auth.refreshToken) return reply(401, { error: 'Invalid refresh token' });
        auth.refreshes++;
        const accessToken = `refreshed-${auth.refreshes}`;
        auth.valid.add(accessToken);
        auth.refreshToken = `refresh-${auth.refreshes + 1}`;
        return reply(200, { accessToken, refreshToken: auth.refreshToken });
      }
      auth.sent.push({ method: req.method!, authorization: req.headers.authorization, body });
      await auth.hold;
      if (!auth.valid.has(token)) return reply(401, { error: 'Missing or invalid credentials' });
      if (req.method === 'POST') return reply(201, { project: { id: 'proj-new', ...JSON.parse(body) } });
      return reply(200, { projects: [] });
    });
  });
  return auth;
}

async function savedLogin(extra: Record<string, unknown> = {}) {
  const path = join(home, '.mastra', 'credentials.json');
  const credentials = { ...JSON.parse(await readFile(path, 'utf-8')), refreshToken: 'refresh-1', ...extra };
  await writeFile(path, JSON.stringify(credentials));
  delete process.env.MASTRA_API_TOKEN;
  process.env.MASTRA_PLATFORM_API_URL = apiUrl;
}

const readLogin = async () => JSON.parse(await readFile(join(home, '.mastra', 'credentials.json'), 'utf-8'));

describe('mastra workstation, when the saved login expires mid-session', { timeout: 30_000 }, () => {
  beforeEach(() => {
    opened.length = 0;
  });

  it('refreshes once and sends every refused request again, keeping the chosen organization', async () => {
    const auth = platformAuth();
    await savedLogin({ currentOrgId: 'org_chosen' });
    await launch();
    auth.valid.clear();

    const platform = launched.options!.platform;
    const [, created] = await Promise.all([
      platform.projects.list(),
      platform.projects.create({ name: 'after-expiry' }),
    ]);
    // The create's body went again whole with the refreshed token.
    expect(created.name).toBe('after-expiry');
    expect(auth.sent.at(-1)).toMatchObject({ authorization: 'Bearer refreshed-1' });
    expect(auth.sent.filter(request => request.method === 'POST').map(request => request.body)).toEqual([
      '{"name":"after-expiry"}',
      '{"name":"after-expiry"}',
    ]);
    // Two refusals, one refresh: the second request waited on the first's.
    expect(auth.refreshes).toBe(1);
    // Saved for later commands, with the organization chosen in the Workstation kept.
    expect(await readLogin()).toMatchObject({
      token: 'refreshed-1',
      refreshToken: 'refresh-2',
      currentOrgId: 'org_chosen',
    });
    await platform.projects.list();
    expect(auth.refreshes).toBe(1);
  });

  it('takes the token another mastra command saved instead of refreshing', async () => {
    const auth = platformAuth();
    await savedLogin();
    await launch();
    auth.valid.clear();
    // `mastra auth login` in another terminal replaced the session, refresh token included.
    await writeFile(
      join(home, '.mastra', 'credentials.json'),
      JSON.stringify({ ...(await readLogin()), token: 'other-command', refreshToken: 'refresh-other' }),
    );
    auth.valid.add('other-command');
    await launched.options!.platform.projects.list();
    expect(auth.refreshes).toBe(0);
    expect(auth.sent.at(-1)!.authorization).toBe('Bearer other-command');
  });

  it('leaves a refused session alone once the login was signed out', async () => {
    const auth = platformAuth();
    await savedLogin();
    await launch();
    auth.valid.clear();
    await rm(join(home, '.mastra', 'credentials.json'));
    await expect(launched.options!.platform.projects.list()).rejects.toMatchObject({ status: 401 });
    expect(auth.refreshes).toBe(0);
    await expect(stat(join(home, '.mastra', 'credentials.json'))).rejects.toThrow();
  });

  it('signs in again in the browser when the refresh token is refused too', async () => {
    const auth = platformAuth();
    await savedLogin({ currentOrgId: 'org_chosen' });
    await launch();
    auth.valid.clear();
    auth.refreshToken = 'revoked';
    await expect(launched.options!.platform.projects.list()).rejects.toMatchObject({ status: 401 });

    const signIn = await launched.options!.auth!.signIn(new AbortController().signal);
    expect(opened).toEqual([signIn.url]);
    // The browser finishes on the Platform, which redirects it to the callback with the new session.
    const login = new URL(signIn.url);
    const user = { id: 'user_saved', email: 'saved@example.test', firstName: 'Ada', lastName: null };
    const callback = new URL(`http://127.0.0.1:${login.searchParams.get('cli_port')}/callback`);
    for (const [name, value] of Object.entries({
      state: login.searchParams.get('state')!,
      token: 'signed-in',
      refresh_token: 'refresh-signed-in',
      user: JSON.stringify(user),
      org: 'org_saved',
    }))
      callback.searchParams.set(name, value);
    auth.valid.add('signed-in');
    expect((await fetch(callback)).status).toBe(200);

    expect(await signIn.done).toEqual({ id: 'user_saved', name: 'Ada', organizationId: 'org_chosen' });
    expect(await readLogin()).toMatchObject({ token: 'signed-in', currentOrgId: 'org_chosen' });
    // The same client carries the new session from here on.
    await launched.options!.platform.projects.list();
    expect(auth.sent.at(-1)!.authorization).toBe('Bearer signed-in');
  });

  async function finishSignIn(
    auth: ReturnType<typeof platformAuth>,
    user: { id: string; email: string },
    token: string,
  ) {
    const signIn = await launched.options!.auth!.signIn(new AbortController().signal);
    const login = new URL(signIn.url);
    const callback = new URL(`http://127.0.0.1:${login.searchParams.get('cli_port')}/callback`);
    for (const [name, value] of Object.entries({
      state: login.searchParams.get('state')!,
      token,
      refresh_token: `refresh-${token}`,
      user: JSON.stringify({ firstName: null, lastName: null, ...user }),
      org: 'org_other',
    }))
      callback.searchParams.set(name, value);
    auth.valid.add(token);
    expect((await fetch(callback)).status).toBe(200);
    return signIn.done;
  }

  it('sends a request refused after signing in again as the same person with the new session', async () => {
    const auth = platformAuth();
    await savedLogin();
    await launch();
    let release = () => {};
    auth.hold = new Promise<void>(resolve => (release = resolve));
    auth.valid.clear();
    // Requests the launch itself made are left out.
    const before = auth.sent.length;
    const listed = launched.options!.platform.projects.list();
    await vi.waitFor(() => expect(auth.sent).toHaveLength(before + 1));
    await finishSignIn(auth, { id: 'user_saved', email: 'saved@example.test' }, 'same-person');
    auth.hold = undefined;
    release();
    await listed;
    expect(auth.sent.slice(before).map(request => request.authorization)).toEqual([
      'Bearer saved-token',
      'Bearer same-person',
    ]);
  });

  it('never sends a request refused after signing in as someone else with their session', async () => {
    const auth = platformAuth();
    await savedLogin();
    await launch();
    let release = () => {};
    auth.hold = new Promise<void>(resolve => (release = resolve));
    auth.valid.clear();
    // Requests the launch itself made are left out.
    const before = auth.sent.length;
    const listed = launched.options!.platform.projects.list();
    await vi.waitFor(() => expect(auth.sent).toHaveLength(before + 1));
    await finishSignIn(auth, { id: 'user_other', email: 'other@example.test' }, 'other-person');
    auth.hold = undefined;
    release();
    await expect(listed).rejects.toMatchObject({ status: 401 });
    // The refused request belonged to the first account, so it isn't replayed as the second.
    expect(auth.sent.slice(before).map(request => request.authorization)).toEqual(['Bearer saved-token']);
    expect(auth.refreshes).toBe(0);
    // Requests made after the switch carry the new session.
    await launched.options!.platform.projects.list();
    expect(auth.sent.at(-1)!.authorization).toBe('Bearer other-person');
  });

  it('drops a refresh still in flight when someone else signs in, keeping their login and session', async () => {
    const auth = platformAuth();
    await savedLogin();
    await launch();
    let release = () => {};
    auth.refreshHold = new Promise<void>(resolve => (release = resolve));
    auth.valid.clear();
    const before = auth.sent.length;
    // Asserted now: the sign-in below settles it, before the test gets back to it.
    const refused = expect(launched.options!.platform.projects.list()).rejects.toMatchObject({ status: 401 });
    // Refused, and the saved login's refresh is on its way.
    await vi.waitFor(() => expect(auth.refreshStarts).toBe(1));
    await finishSignIn(auth, { id: 'user_other', email: 'other@example.test' }, 'other-person');
    // The Platform answers the old refresh only after the switch.
    auth.refreshHold = undefined;
    release();
    await refused;
    // The first account's request isn't replayed, with its refreshed token or the new session.
    expect(auth.sent.slice(before).map(request => request.authorization)).toEqual(['Bearer saved-token']);
    // The stopped refresh doesn't put the first account's login back over the new one.
    expect(await readLogin()).toMatchObject({ token: 'other-person', user: { id: 'user_other' } });
    await launched.options!.platform.projects.list();
    expect(auth.sent.at(-1)!.authorization).toBe('Bearer other-person');
  });

  it('sends requests that never carried the session as they were', async () => {
    const auth = platformAuth();
    await savedLogin();
    const { workstationSession } = await import('./workstation-session.js');
    const session = workstationSession({ ...(await readLogin()), token: 'saved-token' });
    const response = await session.fetch(`${apiUrl}/gateway`, { headers: { authorization: 'Bearer gateway-key' } });
    // Not the session's token, so it isn't swapped, refreshed or retried.
    expect(response.status).toBe(401);
    expect(auth.sent.map(request => request.authorization)).toEqual(['Bearer gateway-key']);
    expect(auth.refreshes).toBe(0);
  });
});
