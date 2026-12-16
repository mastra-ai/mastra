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
        userName?: string;
        assistant?: {
          keyStore?: {
            load(projectId: string): Promise<string | undefined>;
            save(projectId: string, key: { keyId: string; apiKey: string }): Promise<void>;
          };
          coding?: {
            sandboxStore?: {
              load(projectId: string): Promise<string | undefined>;
              save(projectId: string, sandboxId: string): Promise<void>;
            };
            editor?: { sshDir?: string };
          };
        };
        onOrganizationChange?: (organizationId: string) => void | Promise<void>;
      },
}));
vi.mock('@mastra/workstation', () => ({
  launchWorkstation: async (options: { platform: MastraPlatform }) => {
    launched.options = options;
  },
}));

const env = [
  'HOME',
  'MASTRA_PLATFORM_ACCESS_TOKEN',
  'MASTRA_API_TOKEN',
  'MASTRA_ORG_ID',
  'MASTRA_RESOURCE_ID',
  'MASTRA_PLATFORM_API_URL',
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

async function launch() {
  // Imported after HOME is set: the credentials module reads its location when it loads.
  const { workstationAction } = await import('./workstation.js');
  await workstationAction({ apiUrl });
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

  it('keeps the Gateway keys the Workstation creates beside the saved login, one per project', async () => {
    await launch();
    const store = launched.options!.assistant!.keyStore!;
    expect(await store.load('proj-a')).toBeUndefined();
    await store.save('proj-a', { keyId: 'wk-a', apiKey: 'key-a' });
    await store.save('proj-b', { keyId: 'wk-b', apiKey: 'key-b' });
    expect(await store.load('proj-a')).toBe('key-a');
    expect(await store.load('proj-b')).toBe('key-b');
    // The file holds keys, so only the user can read it.
    const file = await stat(join(home, '.mastra', 'workstation-gateway-keys.json'));
    expect(file.mode & 0o777).toBe(0o600);
  });

  it('keeps each project’s coding sandbox beside the saved login, so a later launch reconnects to it', async () => {
    await launch();
    const store = launched.options!.assistant!.coding!.sandboxStore!;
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
    expect(launched.options!.assistant!.coding!.editor!.sshDir).toBe(join(home, '.mastra', 'workstation-ssh'));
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

  it('names no one for the welcome under an environment token', async () => {
    await launch();
    expect(launched.options!.userName).toBeUndefined();
  });

  it.each([
    { firstName: null, userName: 'saved@example.test' },
    { firstName: 'Ada', userName: 'Ada' },
  ])('names the saved login for the welcome by first name, else email ($userName)', async ({ firstName, userName }) => {
    const path = join(home, '.mastra', 'credentials.json');
    const saved = JSON.parse(await readFile(path, 'utf-8'));
    await writeFile(path, JSON.stringify({ ...saved, user: { ...saved.user, firstName } }));
    delete process.env.MASTRA_API_TOKEN;
    process.env.MASTRA_PLATFORM_API_URL = apiUrl;
    await launch();
    expect(launched.options!.userName).toBe(userName);
  });

  it('keeps an environment-token organization switch for the session only', async () => {
    await launch();
    // An environment token is not tied to the saved login, so there is nothing durable to update.
    expect(launched.options!.onOrganizationChange).toBeUndefined();
  });
});
