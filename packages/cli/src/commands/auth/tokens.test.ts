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
let stallRevoke: 'headers' | 'body' | undefined;
let createStatus: number;
let verifyStatus: number;
let verifyBody: unknown;
let verifyRaw: string | undefined;
let disconnectVerify: boolean;
let verifyHeaders: IncomingMessage['headers'][];
let revokeAuthorization: string | undefined;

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
      if (req.method === 'GET' && req.url === '/v1/auth/verify') {
        verifyHeaders.push(req.headers);
        if (req.headers['x-mastra-auth-capabilities'] !== 'scoped-api-keys-v1') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Scoped API key capability required' }));
          return;
        }
        if (disconnectVerify) {
          req.socket.destroy();
          return;
        }
        res.writeHead(verifyStatus, { 'Content-Type': 'application/json' });
        res.end(verifyRaw ?? JSON.stringify(verifyBody));
        return;
      }
      if (req.method === 'DELETE') {
        revokeAuthorization = req.headers.authorization;
        revoked.push(decodeURIComponent(req.url!.split('/').pop()!));
        if (stallRevoke === 'headers') return;
        res.writeHead(revokeStatus, { 'Content-Type': 'application/json' });
        if (stallRevoke === 'body') {
          res.flushHeaders();
          res.write('{"error":"sk_test_secret');
          return;
        }
        res.end(revokeStatus >= 400 ? JSON.stringify({ error: 'Cleanup failed for sk_test_secret' }) : undefined);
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
  stallRevoke = undefined;
  createStatus = 201;
  verifyStatus = 200;
  verifyBody = {
    authType: 'api-key',
    organizationId: 'org_1',
    apiKey: { id: 'api_key_1', scope: { projects: ['project_2', 'project_1'], permissions: ['agents:read'] } },
  };
  verifyRaw = undefined;
  disconnectVerify = false;
  verifyHeaders = [];
  revokeAuthorization = undefined;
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

    const error = await createToken('tok', 'org_1', 'ci', ['databases:write']).catch(err => err);
    expect(error.message).toMatch(/Revoking it also failed \(.+\).*mastra auth tokens revoke api_key_1/s);
    expect(error.message).not.toContain('sk_test_secret');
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
  it('returns a secret only after the issued key proves the exact requested project set', async () => {
    await runCreate(['--permissions', 'agents:read', '--projects', 'project_1,project_2,project_1']);
    expect(verifyHeaders).toHaveLength(1);
    expect(verifyHeaders[0]).toMatchObject({ authorization: 'Bearer sk_test_secret', 'x-organization-id': 'org_1' });
    expect(console.info).toHaveBeenCalledWith('  Secret:  sk_test_secret');
    expect(revoked).toEqual([]);
  });

  it.each([
    { label: 'older verifier', body: { authType: 'api-key', organizationId: 'org_1' } },
    { label: 'null response', body: null },
    { label: 'null scope', body: { apiKey: { id: 'api_key_1', scope: null } } },
    ...['*', ['project_1', 'project_2', 'extra'], ['project_1'], [], [1, 2]].map(projects => ({
      label: `unproven projects ${JSON.stringify(projects)}`,
      body: { authType: 'api-key', organizationId: 'org_1', apiKey: { id: 'api_key_1', scope: { projects } } },
    })),
    ...[
      { authType: 'user' },
      { organizationId: 'other_org' },
      { apiKey: { id: 'other_key', scope: { projects: ['project_1', 'project_2'] } } },
    ].map(override => ({
      label: `wrong identity ${JSON.stringify(override)}`,
      body: {
        authType: 'api-key',
        organizationId: 'org_1',
        apiKey: { id: 'api_key_1', scope: { projects: ['project_1', 'project_2'] } },
        ...override,
      },
    })),
  ])('revokes without displaying the secret for $label', async ({ body }) => {
    verifyBody = body;
    await expect(runCreate(['--permissions', 'agents:read', '--projects', 'project_1,project_2'])).rejects.toThrow(
      /project scope.*revoked/s,
    );
    expect(revoked).toEqual(['api_key_1']);
    expect(revokeAuthorization).toBe('Bearer tok');
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('sk_test_secret');
  });

  it.each(['unauthorized', 'unavailable', 'malformed', 'disconnected'])(
    'revokes when verification is %s',
    async failure => {
      if (failure === 'unauthorized') verifyStatus = 401;
      if (failure === 'unavailable') verifyStatus = 503;
      if (failure === 'malformed') verifyRaw = 'not json sk_test_secret';
      if (failure === 'disconnected') disconnectVerify = true;
      await expect(runCreate(['--permissions', 'agents:read', '--projects', 'project_1,project_2'])).rejects.toThrow(
        /project scope.*revoked/s,
      );
      expect(verifyHeaders).toHaveLength(1);
      expect(revoked).toEqual(['api_key_1']);
      expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('sk_test_secret');
    },
  );

  it('gives a safe manual revoke command when cleanup also fails', async () => {
    verifyRaw = 'sk_test_secret';
    revokeStatus = 503;
    const error = await runCreate(['--permissions', 'agents:read', '--projects', 'project_1,project_2']).catch(
      err => err,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/project scope.*mastra auth tokens revoke api_key_1/s);
    expect(error.message).not.toContain('sk_test_secret');
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('sk_test_secret');
  });

  it.each(['headers', 'body'] as const)(
    'gives safe manual revoke instructions when cleanup stalls at %s',
    async stall => {
      stallRevoke = stall;
      revokeStatus = 503;
      verifyRaw = 'sk_test_secret';
      if (stall === 'body') {
        respond = body => ({ token: { id: 'api_key_1', name: body.name }, secret: 'sk_test_secret' });
      }
      const pending = runCreate([
        '--permissions',
        'agents:read',
        ...(stall === 'headers' ? ['--projects', 'project_1,project_2'] : []),
      ]).catch(err => err);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let error: unknown;
      try {
        error = await Promise.race([
          pending,
          new Promise(resolve => {
            timer = setTimeout(() => resolve(new Error('Cleanup did not finish before the deadline')), 11_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        server.closeAllConnections();
        await pending;
      }
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('Expected token creation to fail');
      expect(error.message).toMatch(/mastra auth tokens revoke api_key_1/);
      expect(error.message).not.toContain('sk_test_secret');
      expect(revoked).toEqual(['api_key_1']);
      expect(revokeAuthorization).toBe('Bearer tok');
      expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('sk_test_secret');
    },
    15_000,
  );

  it('does not require scope verification when no projects were requested', async () => {
    verifyStatus = 503;
    await runCreate(['--permission', 'agents:read']);
    expect(verifyHeaders).toEqual([]);
    expect(console.info).toHaveBeenCalledWith('  Secret:  sk_test_secret');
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
