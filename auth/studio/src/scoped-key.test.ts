import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraAuthStudio, MastraRBACStudio } from './index';

// The remote verifier is the wire boundary; authentication and RBAC run unchanged.
const identity = {
  user: { id: 'key-1', email: null, firstName: 'Docs', lastName: null },
  organizationId: 'org-1',
  memberOrgIds: ['org-1'],
  role: 'admin',
  authType: 'api-key',
};
let server: Server;
let baseUrl: string;
let body: object;
let status: number;
let calls: Array<{ path: string; capability: string | string[] | undefined; project: string | string[] | undefined }>;
let onRequest: () => void;
let originalCwd: string;
let scratch: string;

beforeAll(async () => {
  originalCwd = process.cwd();
  scratch = mkdtempSync(join(tmpdir(), 'studio-scoped-key-'));
  process.chdir(scratch);
  server = createServer((req, res) => {
    calls.push({
      path: req.url!,
      capability: req.headers['x-mastra-auth-capabilities'],
      project: req.headers['x-project-id'],
    });
    onRequest();
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  process.chdir(originalCwd);
  rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => {
  calls = [];
  onRequest = () => {};
  status = 200;
  body = { ...identity, apiKey: { id: 'key-1', scope: { projects: ['project-x'], permissions: ['agents:execute'] } } };
  vi.stubEnv('MASTRA_PROJECT_ID', '');
  vi.stubEnv('MASTRA_ORGANIZATION_ID', '');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(join(scratch, '.mastra-project.json'), { force: true });
});

function provider(projectId?: string, path = '/v1') {
  return new MastraAuthStudio({ sharedApiUrl: `${baseUrl}${path}`, organizationId: 'org-1', ...{ projectId } });
}
function authenticate(auth: MastraAuthStudio, token = 'sk_test_docs') {
  return auth.authenticateToken(
    token,
    new Request('http://studio/api/agents/docs/generate', {
      headers: {
        authorization: `Bearer ${token}`,
        'x-project-id': 'project-x',
        'x-mastra-auth-capabilities': 'untrusted',
      },
    }),
  );
}
const rbac = new MastraRBACStudio({ roleMapping: { admin: ['*'], member: ['agents:read'] } });

describe.each(['/v1', '/customer-cloud/v1'])('scoped key verifier contract at %s', path => {
  it('lets the docs key execute its own project but not write memory or other resources', async () => {
    const user = await authenticate(provider('project-x', path));
    expect(user).not.toBeNull();
    expect(user).toMatchObject({ apiKey: { scope: { projects: ['project-x'], permissions: ['agents:execute'] } } });
    expect(await rbac.getPermissions(user!)).toEqual(['agents:execute']);
    expect(await rbac.hasPermission(user!, 'agents:execute')).toBe(true);
    for (const permission of ['memory:write', 'workflows:execute', 'agents:write', 'tools:execute']) {
      expect(await rbac.hasPermission(user!, permission)).toBe(false);
    }
    expect(calls).toEqual([{ path: `${path}/auth/verify`, capability: 'scoped-api-keys-v1', project: undefined }]);
  });

  it('rejects a different or unknown deployment project despite a forged project header', async () => {
    expect(await authenticate(provider('project-y', path))).toBeNull();
    expect(await authenticate(provider(undefined, path))).toBeNull();
  });

  it('does not promote empty permissions to the key owner role', async () => {
    body = { ...identity, apiKey: { id: 'key-1', scope: { projects: ['project-x'], permissions: [] } } };
    const user = await authenticate(provider('project-x', path));
    expect(user).not.toBeNull();
    expect(await rbac.getPermissions(user!)).toEqual([]);
    expect(await rbac.hasAnyPermission(user!, ['agents:execute', 'memory:write'])).toBe(false);
  });

  it.each([
    { id: 'key-1' },
    { id: 'key-1', scope: [] },
    { id: 'key-1', scope: { permissions: '*' } },
    { id: 'key-1', scope: { projects: 'project-x', permissions: ['*'] } },
    { id: 'key-1', scope: { projects: ['project-x'], permissions: null } },
  ])('fails closed for malformed new-protocol key metadata: %j', async apiKey => {
    body = { ...identity, apiKey };
    expect(await authenticate(provider('project-x', path))).toBeNull();
  });

  it.each([null, { projects: '*', permissions: ['agents:execute'] }])(
    'preserves explicit unscoped or all-project semantics: %j',
    async scope => {
      body = { ...identity, apiKey: { id: 'key-1', scope } };
      const user = await authenticate(provider('project-x', path));
      expect(user).not.toBeNull();
      expect(await rbac.getPermissions(user!)).toEqual(scope?.permissions ?? ['*']);
    },
  );

  it('rejects a scope-aware response that omits API key metadata', async () => {
    body = { ...identity, permissionsScoped: true };
    expect(await authenticate(provider('project-x', path))).toBeNull();
  });

  it("carries the key owner's role on the key without granting it", async () => {
    const scope = { projects: ['project-x'], permissions: ['agents:execute'] };
    body = { ...identity, role: 'member', apiKey: { id: 'key-1', scope, ownerRole: 'admin' } };
    const user = await authenticate(provider('project-x', path));
    expect(user?.apiKey).toEqual({ id: 'key-1', scope, ownerRole: 'admin' });
    expect(await rbac.getPermissions(user!)).toEqual(['agents:execute']);

    body = { ...identity, apiKey: { id: 'key-1', scope, ownerRole: 7 } };
    expect(await authenticate(provider('project-x', path), 'sk_test_bad_owner')).toBeNull();
  });

  it.each([
    ['a scope without its permission list', { apiKey: { id: 'key-1', scope: { projects: ['project-x'] } } }],
    [
      'a permission-scoped verdict with a null scope',
      { permissionsScoped: true, apiKey: { id: 'key-1', scope: null } },
    ],
  ])('rejects contradictory verifier metadata: %s', async (_name, extra) => {
    body = { ...identity, ...extra };
    expect(await authenticate(provider('project-x', path))).toBeNull();
  });

  it('keeps older verifiers and user bearer sessions compatible', async () => {
    body = identity;
    const user = await authenticate(provider('project-x', path), 'sk_legacy_verify');
    expect(user).not.toBeNull();
    expect(await rbac.getPermissions(user!)).toEqual(['*']);
    body = { ...identity, authType: 'user' };
    expect(await authenticate(provider('project-x', path), 'user-token')).not.toBeNull();
  });
});

it('does not reuse an allowed key on a different deployment project', async () => {
  expect(await authenticate(provider('project-x'))).not.toBeNull();
  expect(await authenticate(provider('project-y'))).toBeNull();
  expect(calls).toHaveLength(2);
});

it('bounds revocation lag to 30 seconds without extending cache hits', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const auth = provider('project-x');
  expect(await authenticate(auth)).not.toBeNull();
  status = 401;
  clock.mockReturnValue(now + 29_999);
  expect(await authenticate(auth)).not.toBeNull();
  expect(calls).toHaveLength(1);
  clock.mockReturnValue(now + 30_000);
  expect(await authenticate(auth)).toBeNull();
  expect(calls).toHaveLength(2);
});

it('retries rejected keys after five seconds, not on every request', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const auth = provider('project-x');
  status = 401;
  expect(await authenticate(auth)).toBeNull();
  status = 200;
  clock.mockReturnValue(now + 4_999);
  expect(await authenticate(auth)).toBeNull();
  expect(calls).toHaveLength(1);
  clock.mockReturnValue(now + 5_000);
  expect(await authenticate(auth)).not.toBeNull();
  expect(calls).toHaveLength(2);
});

it('resolves the deployment project from option, environment, then project config', async () => {
  writeFileSync(join(scratch, '.mastra-project.json'), JSON.stringify({ projectId: 'project-x' }));
  expect(await authenticate(provider())).not.toBeNull();
  vi.stubEnv('MASTRA_PROJECT_ID', 'project-y');
  expect(await authenticate(provider())).toBeNull();
  expect(await authenticate(provider('project-x'))).not.toBeNull();
});

it('starts the five-second retry window when a slow failure returns', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  status = 401;
  const auth = provider('project-x');
  // The verifier answers 6s after the request started.
  onRequest = () => clock.mockReturnValue(now + 6_000);
  expect(await authenticate(auth)).toBeNull();
  onRequest = () => {};
  status = 200;
  clock.mockReturnValue(now + 10_999);
  expect(await authenticate(auth)).toBeNull();
  expect(calls).toHaveLength(1);
  clock.mockReturnValue(now + 11_000);
  expect(await authenticate(auth)).not.toBeNull();
  expect(calls).toHaveLength(2);
});
