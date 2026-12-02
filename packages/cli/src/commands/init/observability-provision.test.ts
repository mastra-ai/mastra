import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../auth/credentials.js', () => ({ getToken: vi.fn() }));
vi.mock('../auth/orgs.js', () => ({ resolveCurrentOrg: vi.fn() }));
vi.mock('@clack/prompts', () => ({
  select: vi.fn(),
  text: vi.fn(),
  isCancel: (v: unknown) => typeof v === 'symbol',
}));

const { getToken } = await import('../auth/credentials.js');
const { resolveCurrentOrg } = await import('../auth/orgs.js');
const prompts = await import('@clack/prompts');
type Project = { id: string; slug: string; name: string; organizationId: string };
const alpha: Project = { id: 'project_1', slug: 'alpha', name: 'Alpha', organizationId: 'org_test' };
const beta: Project = { id: 'project_2', slug: 'beta', name: 'Beta', organizationId: 'org_test' };
const created: Project = { id: 'project_created', slug: 'my-app', name: 'my-app', organizationId: 'org_test' };
let server: Server;
let baseUrl: string;
let provision: typeof import('./observability-provision.js').provisionObservabilityProject;
let requests: { method: string; path: string; headers: IncomingHttpHeaders; body: unknown }[];
let projects: Project[];
let chosenProject: Project;
let permissions: string[];
let issuedProjects: string[] | '*';
let listStatus: number;
let mintStatus: number;
let verifyStatus: number;
let revokeStatus: number;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method!, path: req.url!, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/studio/projects') {
      if (req.method === 'POST') {
        chosenProject = { ...created, name: body.name };
        res.end(JSON.stringify({ project: chosenProject }));
      } else {
        res.statusCode = listStatus;
        res.end(JSON.stringify({ projects }));
      }
    } else if (req.url === '/v1/auth/tokens' && req.method === 'POST') {
      res.statusCode = mintStatus;
      res.end(
        JSON.stringify(
          mintStatus === 201
            ? { token: { id: 'key_1', name: body.name, permissions }, secret: 'sk_ingest_secret' }
            : { error: 'Upgrade mastra to create scoped tokens' },
        ),
      );
    } else if (req.url === '/v1/auth/verify') {
      res.statusCode = req.headers['x-mastra-auth-capabilities'] === 'scoped-api-keys-v1' ? verifyStatus : 401;
      res.end(
        JSON.stringify({
          authType: 'api-key',
          organizationId: 'org_test',
          apiKey: { id: 'key_1', scope: { projects: issuedProjects, permissions } },
        }),
      );
    } else if (req.url === '/v1/auth/tokens/key_1' && req.method === 'DELETE') {
      res.statusCode = revokeStatus;
      res.end(revokeStatus === 204 ? undefined : JSON.stringify({ error: 'Cleanup failed for sk_ingest_secret' }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP port');
  baseUrl = `http://127.0.0.1:${address.port}`;
  vi.stubEnv('MASTRA_PLATFORM_API_URL', baseUrl);
  ({ provisionObservabilityProject: provision } = await import('./observability-provision.js'));
});
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.clearAllMocks();
  requests = [];
  projects = [alpha, beta];
  chosenProject = beta;
  permissions = ['observability:write'];
  issuedProjects = ['project_2'];
  listStatus = 200;
  mintStatus = 201;
  verifyStatus = 200;
  revokeStatus = 204;
  vi.mocked(getToken).mockResolvedValue('creator-token');
  vi.mocked(resolveCurrentOrg).mockResolvedValue({ orgId: 'org_test', orgName: 'Test Org' });
  vi.mocked(prompts.select).mockResolvedValue('project_2');
  vi.mocked(prompts.text).mockResolvedValue('my-app');
});
afterEach(() => vi.restoreAllMocks());

function expectBoundedMint(project: Project) {
  expect(requests.find(req => req.path === '/v1/auth/tokens')?.body).toEqual({
    name: `mastra observability – ${project.name}`,
    permissions: ['observability:write'],
    projects: [project.id],
  });
  const verify = requests.find(req => req.path === '/v1/auth/verify');
  expect(verify?.headers.authorization).toBe('Bearer sk_ingest_secret');
  expect(verify?.headers['x-mastra-auth-capabilities']).toBe('scoped-api-keys-v1');
}

describe('provisionObservabilityProject over HTTP', () => {
  test.each(['picker', 'name', 'slug'])(
    'scopes an existing project selected by %s to its trusted ID',
    async selection => {
      const result = await provision(
        selection === 'picker' ? {} : { observabilityProject: selection === 'name' ? 'Beta' : 'beta' },
      );
      expectBoundedMint(beta);
      expect(result).toEqual({
        token: 'sk_ingest_secret',
        projectId: beta.id,
        projectSlug: beta.slug,
        projectName: beta.name,
        orgName: 'Test Org',
        tracesEndpoint: `${baseUrl}/projects/${beta.id}/ai/spans/publish`,
      });
      expect(requests.filter(req => req.path === '/v1/studio/projects')).toHaveLength(1);
      if (selection !== 'picker') expect(prompts.select).not.toHaveBeenCalled();
    },
  );

  test.each(['empty org', 'new choice', 'unmatched name', 'create mode'])(
    'scopes newly provisioned projects through %s',
    async path => {
      issuedProjects = [created.id];
      if (path === 'empty org') projects = [];
      if (path === 'new choice') vi.mocked(prompts.select).mockResolvedValue('__new__');
      const result = await provision(
        path === 'create mode'
          ? { mode: 'create', defaultProjectName: 'my-app' }
          : path === 'unmatched name'
            ? { observabilityProject: 'my-app' }
            : { defaultProjectName: 'my-app' },
      );
      expectBoundedMint(chosenProject);
      expect(result.projectId).toBe(created.id);
      expect(requests.find(req => req.path === '/v1/studio/projects' && req.method === 'POST')?.body).toEqual({
        name: 'my-app',
        studioEnabled: false,
        serverEnabled: false,
      });
      if (path === 'create mode' || path === 'unmatched name') {
        expect(prompts.select).not.toHaveBeenCalled();
        expect(prompts.text).not.toHaveBeenCalled();
      }
    },
  );

  test('reuses provided auth and organization without prompting', async () => {
    await provision({ token: 'provided-token', org: { orgId: 'org_test', orgName: 'Provided Org' } });
    expect(getToken).not.toHaveBeenCalled();
    expect(resolveCurrentOrg).not.toHaveBeenCalled();
    expect(requests[0]?.headers.authorization).toBe('Bearer provided-token');
  });

  test.each(['missing grant', 'wildcard scope', 'verification rejected', 'cleanup failure'])(
    'does not return an unsafe ingest key on %s',
    async failure => {
      if (failure === 'missing grant') permissions = [];
      else issuedProjects = '*';
      if (failure === 'verification rejected') verifyStatus = 503;
      if (failure === 'cleanup failure') revokeStatus = 500;
      const error = await provision().then(
        () => '',
        err => String(err),
      );
      expect(error).toMatch(
        failure === 'missing grant' ? /without observability:write/ : /project scope could not be verified/,
      );
      expect(error).not.toContain('sk_ingest_secret');
      expect(requests.find(req => req.method === 'DELETE')?.headers.authorization).toBe('Bearer creator-token');
      if (failure === 'cleanup failure') expect(error).toContain('mastra auth tokens revoke key_1');
    },
  );

  test('preserves actionable token mint errors without touching existing keys', async () => {
    mintStatus = 400;
    await expect(provision()).rejects.toThrow('Upgrade mastra');
    expect(requests.some(req => req.method === 'DELETE')).toBe(false);
  });
  test('stops when projects cannot be listed', async () => {
    listStatus = 403;
    await expect(provision()).rejects.toThrow('Failed to list projects (403)');
    expect(requests).toHaveLength(1);
  });
  test('stops when the picker is cancelled', async () => {
    vi.mocked(prompts.select).mockResolvedValue(Symbol('cancel'));
    await expect(provision()).rejects.toThrow('Cancelled');
    expect(requests).toHaveLength(1);
  });
  test('stops when the project name prompt is cancelled', async () => {
    projects = [];
    vi.mocked(prompts.text).mockResolvedValue(Symbol('cancel'));
    await expect(provision()).rejects.toThrow('Cancelled');
    expect(requests).toHaveLength(1);
  });
  test('propagates login errors before HTTP', async () => {
    vi.mocked(getToken).mockRejectedValueOnce(new Error('Not logged in'));
    await expect(provision()).rejects.toThrow('Not logged in');
    expect(requests).toHaveLength(0);
  });
  test('requires a default name in create mode before HTTP', async () => {
    await expect(provision({ mode: 'create' })).rejects.toThrow('defaultProjectName is required');
    expect(requests).toHaveLength(0);
  });
});
