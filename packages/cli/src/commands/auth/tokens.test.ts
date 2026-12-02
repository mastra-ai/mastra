import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A real HTTP server stands in for the Platform token endpoint, so the request
// the CLI sends and the response it reads are the actual wire format.
let server: Server;
let lastBody: Record<string, unknown> | undefined;
let respond: (body: Record<string, unknown>) => Record<string, unknown>;
let revoked: string[];
let revokeStatus: number;
let createStatus: number;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function runCreate(args: string[]) {
  const { configureTokenCreateCommand, createTokenAction } = await import('./tokens.js');
  const command = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  configureTokenCreateCommand(command.command('create <name>')).action(createTokenAction);
  return command.parseAsync(['create', 'ci', ...args], { from: 'user' });
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      if (req.method === 'DELETE') {
        revoked.push(decodeURIComponent(req.url!.split('/').pop()!));
        res.writeHead(revokeStatus).end();
        return;
      }
      lastBody = raw ? JSON.parse(raw) : undefined;
      res.writeHead(createStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(respond(lastBody ?? {})));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.MASTRA_PLATFORM_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.MASTRA_PLATFORM_API_URL;
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  lastBody = undefined;
  revoked = [];
  revokeStatus = 204;
  createStatus = 201;
  vi.stubEnv('MASTRA_API_TOKEN', 'tok');
  vi.stubEnv('MASTRA_ORG_ID', 'org_1');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  // Current Platform: echoes the permissions it minted the key with.
  respond = body => ({
    token: { id: 'api_key_1', name: body.name, permissions: body.permissions ?? [] },
    secret: 'sk_test_secret',
  });
});

describe('createToken', () => {
  it('mints a CI key that can manage databases', async () => {
    const { createToken } = await import('./tokens.js');

    const result = await createToken('tok', 'org_1', 'ci', ['databases:write']);

    expect(lastBody).toEqual({ name: 'ci', permissions: ['databases:write'] });
    expect(result).toEqual({ id: 'api_key_1', secret: 'sk_test_secret', permissions: ['databases:write'] });
  });

  it.each([{ permissions: undefined }, { permissions: [] }, { permissions: [''] }, { permissions: [' ', ','] }])(
    'rejects missing or empty permissions ($permissions) without minting a key',
    async ({ permissions }) => {
      const { createToken } = await import('./tokens.js');

      await expect(createToken('tok', 'org_1', 'ci', permissions)).rejects.toThrow(/--permissions/);
      expect(lastBody).toBeUndefined();
    },
  );

  // An older Platform drops unknown fields, so it would mint a plain key and
  // report success; the CI job would then fail later with a 403.
  it('revokes the plain key and fails when Platform drops the permission', async () => {
    respond = body => ({ token: { id: 'api_key_1', name: body.name }, secret: 'sk_test_secret' });
    const { createToken } = await import('./tokens.js');

    await expect(createToken('tok', 'org_1', 'ci', ['databases:write'])).rejects.toThrow(
      /without databases:write.*revoked/s,
    );
    expect(revoked).toEqual(['api_key_1']);
  });

  it('prints the revoke command when revoking the plain key also fails', async () => {
    respond = body => ({ token: { id: 'api_key_1', name: body.name }, secret: 'sk_test_secret' });
    revokeStatus = 503;
    const { createToken } = await import('./tokens.js');

    await expect(createToken('tok', 'org_1', 'ci', ['databases:write'])).rejects.toThrow(
      /Revoking it also failed \(.+\).*mastra auth tokens revoke api_key_1/s,
    );
  });

  it('sends each permission once when the same one is passed twice', async () => {
    const { createToken } = await import('./tokens.js');

    await createToken('tok', 'org_1', 'ci', ['databases:write', 'databases:write']);

    expect(lastBody).toEqual({ name: 'ci', permissions: ['databases:write'] });
  });
});

describe('auth tokens create command', () => {
  it('requires --permissions before sending a mint request', async () => {
    await expect(runCreate([])).rejects.toThrow(/--permissions/);
    expect(lastBody).toBeUndefined();
  });

  it.each(['', ' ', ','])('rejects empty --permissions %j', async value => {
    await expect(runCreate(['--permissions', value])).rejects.toThrow(/--permissions/);
    expect(lastBody).toBeUndefined();
  });

  it('preserves scripts using repeated --permission flags', async () => {
    await runCreate(['--permission', 'databases:write', '--permission', 'agents:read']);
    expect(lastBody).toEqual({ name: 'ci', permissions: ['databases:write', 'agents:read'] });
  });

  it.each(['', ' ', ','])('rejects empty legacy --permission %j without minting', async value => {
    await expect(runCreate(['--permission', value])).rejects.toThrow(/Explicit permissions are required/);
    expect(lastBody).toBeUndefined();
  });

  it('combines both permission spellings without dropping or duplicating grants', async () => {
    await runCreate(['--permission', 'agents:read', '--permissions', 'agents:read,memory:write']);
    expect(lastBody).toEqual({ name: 'ci', permissions: ['agents:read', 'memory:write'] });
  });

  it('sends explicit permissions and an optional project allowlist', async () => {
    await runCreate(['--permissions', 'memory:write,agents:read', '--projects', 'project_1,project_2']);
    expect(lastBody).toEqual({
      name: 'ci',
      permissions: ['memory:write', 'agents:read'],
      projects: ['project_1', 'project_2'],
    });
  });

  it('collects repeated permission and project options', async () => {
    await runCreate([
      '--permissions',
      ' agents:read ',
      '--permissions',
      'agents:read,memory:write',
      '--projects',
      'project_1',
      '--projects',
      'project_2',
    ]);
    expect(lastBody).toEqual({
      name: 'ci',
      permissions: ['agents:read', 'memory:write'],
      projects: ['project_1', 'project_2'],
    });
  });

  it('omits projects when none are provided', async () => {
    await runCreate(['--permissions', 'agents:read']);
    expect(lastBody).toEqual({ name: 'ci', permissions: ['agents:read'] });
  });

  it('preserves actionable server errors', async () => {
    createStatus = 400;
    respond = () => ({ detail: 'Explicit permissions are required. Upgrade mastra to the latest version.' });
    await expect(runCreate(['--permissions', 'agents:read'])).rejects.toThrow(/Upgrade mastra/);
  });
});
