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
let requests: string[];
let createStatus: number;
let revokeStatus: number;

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
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'DELETE') {
        res.writeHead(revokeStatus);
        res.end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/auth/tokens') {
        res.writeHead(404);
        res.end();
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
  requests = [];
  createStatus = 201;
  revokeStatus = 204;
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

  it.each([{ permissions: undefined }, { permissions: [] }])(
    'preserves name-only creation with no requested permissions ($permissions)',
    async ({ permissions }) => {
      const { createToken } = await import('./tokens.js');
      respond = body => ({ token: { id: 'api_key_1', name: body.name }, secret: 'sk_test_secret' });
      const result = await createToken('tok', 'org_1', 'ci', permissions);
      expect(lastBody).toEqual({ name: 'ci' });
      expect(result).toEqual({ id: 'api_key_1', secret: 'sk_test_secret', permissions: [] });
      expect(requests).toEqual(['POST /v1/auth/tokens']);
    },
  );

  it.each([{ permissions: undefined }, { permissions: [] }, { permissions: ['agents:read'] }])(
    'revokes and withholds the secret when explicit grants are missing ($permissions)',
    async ({ permissions }) => {
      respond = body => ({ token: { id: 'api_key_1', name: body.name, permissions }, secret: 'sk_test_secret' });
      await expect(runCreate(['--permissions', 'agents:read,memory:write'])).rejects.toThrow(
        /created without .*It has been revoked/,
      );
      expect(console.info).not.toHaveBeenCalled();
      expect(requests).toEqual(['POST /v1/auth/tokens', 'DELETE /v1/auth/tokens/api_key_1']);
    },
  );

  it('reports a manual revoke command if cleanup of a key missing requested grants fails', async () => {
    revokeStatus = 500;
    respond = body => ({ token: { id: 'api_key_1', name: body.name }, secret: 'sk_test_secret' });
    await expect(runCreate(['--permission', 'agents:read'])).rejects.toThrow(
      /Revoking it also failed .*mastra auth tokens revoke api_key_1/,
    );
    expect(console.info).not.toHaveBeenCalled();
    expect(requests).toEqual(['POST /v1/auth/tokens', 'DELETE /v1/auth/tokens/api_key_1']);
  });

  it('sends each permission once when the same one is passed twice', async () => {
    const { createToken } = await import('./tokens.js');

    await createToken('tok', 'org_1', 'ci', ['databases:write', 'databases:write']);

    expect(lastBody).toEqual({ name: 'ci', permissions: ['databases:write'] });
  });
});

describe('issued project scope', () => {
  it.each(['', ' ', ','])('rejects an empty --projects %j before minting', async projects => {
    await expect(runCreate(['--permissions', 'agents:read', '--projects', projects])).rejects.toThrow(/project IDs/);
    expect(lastBody).toBeUndefined();
  });
  it('displays the server-issued secret for project-scoped creation without verification or cleanup', async () => {
    await runCreate(['--permissions', 'agents:read', '--projects', 'project_1,project_2']);
    expect(lastBody).toEqual({
      name: 'ci',
      permissions: ['agents:read'],
      projects: ['project_1', 'project_2'],
    });
    expect(console.info).toHaveBeenCalledWith('  Secret:  sk_test_secret');
    expect(requests).toEqual(['POST /v1/auth/tokens']);
  });
});

it('still revokes a token when explicitly requested', async () => {
  const { revokeTokenAction } = await import('./tokens.js');
  await revokeTokenAction('api_key_1');
  expect(requests).toEqual(['DELETE /v1/auth/tokens/api_key_1']);
  expect(console.info).toHaveBeenCalledWith('\nToken api_key_1 revoked.\n');
});

describe('auth tokens create command', () => {
  it('creates a token by name without adding permission defaults', async () => {
    await runCreate([]);
    expect(lastBody).toEqual({ name: 'ci' });
    expect(console.info).toHaveBeenCalledWith('  Secret:  sk_test_secret');
    expect(requests).toEqual(['POST /v1/auth/tokens']);
  });

  it('surfaces server validation for a project allowlist without inventing permissions', async () => {
    createStatus = 400;
    respond = () => ({ detail: 'Restricted projects require explicit permissions.' });
    await expect(runCreate(['--projects', 'project_1'])).rejects.toThrow(
      /Restricted projects require explicit permissions/,
    );
    expect(lastBody).toEqual({ name: 'ci', projects: ['project_1'] });
    expect(console.info).not.toHaveBeenCalled();
    expect(requests).toEqual(['POST /v1/auth/tokens']);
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
