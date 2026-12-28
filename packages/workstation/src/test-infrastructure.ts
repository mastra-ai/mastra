import type { Hono } from 'hono';

/**
 * Stand-ins for the Platform's resource records, shaped like its routes: control-plane records under
 * `/v1/server/projects/:projectId` and `/v1/projects/:projectId`, and browser sessions and bucket
 * objects on the workspace proxy. Rows carry secrets and terminal escapes where real ones can, so
 * tests can prove the workspace never shows them.
 */

export type InfrastructureCategory =
  | 'deploys'
  | 'databases'
  | 'filesystems'
  | 'sandboxes'
  | 'browsers'
  | 'memory'
  | 'knowledge'
  | 'files'
  /** Reads of the real datasets server, which can be failed or held like the stand-ins. */
  | 'datasets';

const at = (day: number, hour = 9) =>
  `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;

const deploy = (id: string, environmentId: string, status: string, day: number, error: string | null = null) => ({
  id,
  environmentId,
  status,
  instanceUrl: status === 'running' ? 'https://local-project.mastra.cloud' : null,
  mastraVersion: '1.2.0',
  error,
  createdAt: at(day),
  githubBranch: 'main',
  githubCommitSha: `${id.replace(/\D/g, '')}abc1234def`,
});

/** One project's resources. Environment-scoped rows are keyed by environment ID. */
export interface ProjectResources {
  envVars: Record<string, Record<string, string>>;
  deploys: Record<string, ReturnType<typeof deploy>[]>;
  deployLogs: Record<string, string>;
  databases: Record<string, unknown>[];
  filesystems: Record<string, Record<string, unknown>[]>;
  sandboxes: Record<string, Record<string, unknown>[]>;
  browsers: Record<string, Record<string, unknown>[]>;
  recordings: Record<string, Record<string, unknown>[]>;
  memory: Record<string, unknown>[];
  knowledge: Record<string, unknown>[];
  /** Bucket name → object key → contents. */
  buckets: Record<string, Map<string, Buffer>>;
}

export const bigLogBytes = 300 * 1024;

function bucketObjects(): Map<string, Buffer> {
  const objects = new Map<string, Buffer>([
    ['README.md', Buffer.from('# Assets\n\nImages and guides served by the support agent.\n')],
    ['docs/guide.md', Buffer.from('# Guide\n\nRefunds take five days.\n')],
    ['docs/naïve 文.md', Buffer.from('Unicode names work.\n')],
    ['logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])],
    [
      'notes/evil.txt',
      Buffer.from('before\x1b]0;pwned\x07\x1b[2J after\nDATABASE_URL=postgres://admin:hunter2@db.internal/prod\n'),
    ],
    [
      'big.log',
      Buffer.from(Array.from({ length: bigLogBytes / 32 }, (_, i) => `line ${String(i).padStart(25, '0')}\n`).join('')),
    ],
    ['empty.txt', Buffer.alloc(0)],
  ]);
  for (let i = 0; i < 60; i++) objects.set(`many/file-${String(i).padStart(2, '0')}.txt`, Buffer.from(`file ${i}\n`));
  return objects;
}

export function infrastructureRows(projectId: string, secondProjectId: string): Record<string, ProjectResources> {
  return {
    [projectId]: {
      envVars: {
        'env-production': { OPENAI_API_KEY: 'sk-live-should-never-render', LOG_LEVEL: 'debug' },
        'env-staging': {},
      },
      deploys: {
        'env-production': [
          deploy('dep-3', 'env-production', 'running', 12),
          deploy('dep-2', 'env-production', 'failed', 11, 'Build failed: missing OPENAI_API_KEY'),
          deploy('dep-1', 'env-production', 'stopped', 10),
        ],
        'env-staging': [],
      },
      deployLogs: {
        'dep-3': 'Installing dependencies\nBuilding Mastra server\nListening on :4111\n',
        'dep-2':
          'Installing dependencies\n\x1b]0;pwned\x07Connecting to postgres://deployer:s3cret@db.internal:5432/app?sslmode=require&token=abc123\nError: missing OPENAI_API_KEY\n',
        'dep-1': 'Listening on :4111\nStopped by a newer deploy\n',
      },
      databases: [
        {
          id: 'db-main',
          platformProjectId: projectId,
          environmentId: null,
          kind: 'turso',
          name: 'main',
          status: 'ready',
          region: 'iad',
          error: null,
          createdAt: at(1),
          updatedAt: at(2),
        },
        {
          id: 'db-cache',
          platformProjectId: projectId,
          environmentId: 'env-production',
          kind: 'redis',
          name: 'cache',
          status: 'failed',
          region: 'iad',
          error: 'connect failed: redis://default:s3cret@cache.internal:6379?token=abc123',
          createdAt: at(3),
          updatedAt: at(4),
        },
        {
          id: 'db-preview',
          platformProjectId: projectId,
          environmentId: 'env-staging',
          kind: 'neon',
          name: 'preview',
          status: 'provisioning',
          region: 'ams',
          error: null,
          createdAt: at(5),
          updatedAt: at(5),
        },
      ],
      filesystems: {
        'env-production': [
          {
            id: 'fs-assets',
            environmentId: 'env-production',
            platformProjectId: projectId,
            provider: 'railway',
            name: 'assets',
            bucketName: 'assets-bucket',
            endpoint: 'https://user:key@storage.example/assets-bucket',
            status: 'ready',
            error: null,
            createdAt: at(2),
            updatedAt: at(2),
          },
          {
            id: 'fs-broken',
            environmentId: 'env-production',
            platformProjectId: projectId,
            provider: 'railway',
            name: 'uploads',
            bucketName: null,
            endpoint: null,
            status: 'failed',
            error: 'Bucket quota exceeded',
            createdAt: at(3),
            updatedAt: at(3),
          },
        ],
        'env-staging': [],
      },
      sandboxes: {
        'env-production': Array.from({ length: 7 }, (_, i) => ({
          id: `sbx-${i + 1}`,
          environmentId: 'env-production',
          platformProjectId: projectId,
          provider: 'e2b',
          status: i === 0 ? 'failed' : i === 1 ? 'provisioning' : 'ready',
          error: i === 0 ? 'Template build failed: exit code 1' : null,
          publicPorts: i === 2 ? [3000] : [],
          readyAt: i > 1 ? at(6 + i) : null,
          destroyedAt: null,
          createdAt: at(6 + i),
          updatedAt: at(6 + i),
        })).reverse(),
        'env-staging': [],
      },
      browsers: {
        'env-production': [
          {
            id: 'brs-2',
            environmentId: 'env-production',
            platformProjectId: projectId,
            provider: 'browserbase',
            region: 'us',
            status: 'running',
            endReason: null,
            error: null,
            idleTimeoutSeconds: 300,
            maxDurationSeconds: 3600,
            viewport: { width: 1280, height: 720 },
            stealth: false,
            recording: true,
            startedAt: at(13, 8),
            endedAt: null,
            createdAt: at(13, 8),
            updatedAt: at(13, 8),
          },
          {
            id: 'brs-1',
            environmentId: 'env-production',
            platformProjectId: projectId,
            provider: 'browserbase',
            region: 'us',
            status: 'failed',
            endReason: 'provider',
            error: 'Provider session crashed',
            idleTimeoutSeconds: 300,
            maxDurationSeconds: null,
            viewport: null,
            stealth: true,
            recording: true,
            startedAt: at(12, 8),
            endedAt: at(12, 9),
            createdAt: at(12, 8),
            updatedAt: at(12, 9),
          },
        ],
        'env-staging': [],
      },
      recordings: {
        'brs-2': [
          { recordingId: 'rec-live', format: 'rrweb', status: 'recording', startedAt: at(13, 8), endedAt: null },
        ],
        'brs-1': [{ recordingId: 'rec-1', format: 'mp4', status: 'ready', startedAt: at(12, 8), endedAt: at(12, 9) }],
      },
      memory: [
        {
          id: 'mem-chat',
          projectId,
          environmentId: null,
          name: 'chat',
          status: 'ready',
          error: null,
          region: 'us',
          createdAt: at(1),
          updatedAt: at(1),
        },
        {
          id: 'mem-new',
          projectId,
          environmentId: 'env-staging',
          name: 'staging-chat',
          status: 'provisioning',
          error: null,
          region: 'eu',
          createdAt: at(9),
          updatedAt: at(9),
        },
        {
          id: 'mem-agents',
          projectId,
          environmentId: null,
          name: 'agents',
          status: 'ready',
          error: null,
          region: 'us',
          createdAt: at(0),
          updatedAt: at(0),
        },
      ],
      knowledge: [
        {
          id: 'kn-docs',
          projectId,
          projectDatabaseId: 'db-main',
          status: 'ready',
          error: null,
          region: 'us',
          createdAt: at(2),
          updatedAt: at(2),
        },
        {
          id: 'kn-failed',
          projectId,
          projectDatabaseId: null,
          status: 'failed',
          error: 'Index creation failed',
          region: 'us',
          createdAt: at(4),
          updatedAt: at(4),
        },
      ],
      buckets: { 'assets-bucket': bucketObjects() },
    },
    [secondProjectId]: {
      envVars: { 'env-preview': {} },
      deploys: { 'env-preview': [] },
      deployLogs: {},
      databases: [],
      filesystems: { 'env-preview': [] },
      sandboxes: { 'env-preview': [] },
      browsers: { 'env-preview': [] },
      recordings: {},
      memory: [],
      knowledge: [],
      buckets: {},
    },
  };
}

export interface InfrastructureControls {
  /** Every request the resource stand-ins received since setup, as `METHOD path`. */
  requests: () => string[];
  /** Empties the request log, so it starts after the fixture's own seeding. */
  clearRequests: () => void;
  /** Makes one category's reads for a project answer with this HTTP status; `undefined` clears it. */
  fail: (project: string, category: InfrastructureCategory, status: number | undefined) => void;
  /**
   * Delays one category's reads that arrive from now on until the returned function is called.
   * A later hold takes over new reads, so two reads can be released in either order.
   */
  hold: (category: InfrastructureCategory) => () => void;
  /** Bytes the bucket stand-in wrote for each object read, so tests can prove previews stop early. */
  bytesSent: () => Map<string, number>;
  /**
   * Makes the workspace proxy's routes (bucket objects, browser sessions) take only this API key and
   * refuse the sign-in, as the real proxy refuses a person's token; `undefined` lets the sign-in back.
   */
  requireApiKey: (apiKey: string | undefined) => void;
  /** The bearer credential on every workspace proxy request. */
  proxyCredentials: () => string[];
  resources: Record<string, ProjectResources>;
  close: () => void;
}

export function mountInfrastructure(
  app: Hono,
  resources: Record<string, ProjectResources>,
  token: string,
): InfrastructureControls {
  const requests: string[] = [];
  const failures = new Map<string, number>();
  const holds = new Map<InfrastructureCategory, { promise: Promise<void>; resume: () => void }>();
  // Every unreleased hold, including ones a later hold on the same category replaced.
  const pending = new Set<() => void>();
  const bytesSent = new Map<string, number>();
  let apiKey: string | undefined;
  const proxyCredentials: string[] = [];
  const proxied = /^\/v1\/(e2b\/projects\/[^/]+\/fs|projects\/[^/]+\/browsers)(\/|$)/;

  const gate = async (project: string, category: InfrastructureCategory): Promise<Response | undefined> => {
    await holds.get(category)?.promise;
    const status = failures.get(`${project}:${category}`);
    if (!status) return undefined;
    const message = status === 403 ? 'You do not have access to this resource' : 'Resource service unavailable';
    return Response.json({ error: message }, { status });
  };
  const owned = (project: string) => resources[project];

  const resourcePath =
    /^\/v1\/(server\/|e2b\/)?projects\/[^/]+\/(.*\/)?((databases|buckets|sandboxes|deploys|browsers|fs)(\/|$)|(memory|knowledge)$)/;
  // Datasets are served by the real Mastra server; this only records, fails or holds their reads.
  app.use('/v1/server/projects/:projectId/datasets/*', async (c, next) => {
    requests.push(`${c.req.method} ${c.req.path}`);
    if (c.req.method !== 'GET') return next();
    const failed = await gate(c.req.param('projectId'), 'datasets');
    return failed ?? next();
  });
  for (const path of ['/v1/server/projects/*', '/v1/projects/*', '/v1/e2b/projects/*']) {
    app.use(path, async (c, next) => {
      if (!resourcePath.test(c.req.path)) return next();
      requests.push(`${c.req.method} ${c.req.path}`);
      const authorization = c.req.header('authorization');
      if (proxied.test(c.req.path)) {
        proxyCredentials.push(authorization?.replace(/^Bearer /, '') ?? '');
        if (authorization !== `Bearer ${apiKey ?? token}`)
          return c.json({ error: { message: 'Missing or invalid credentials', type: 'authentication_error' } }, 401);
        // The Platform API takes an organization key as well as the sign-in.
      } else if (authorization !== `Bearer ${token}` && !(apiKey && authorization === `Bearer ${apiKey}`))
        return c.json({ error: 'Unauthorized' }, 401);
      if (c.req.method !== 'GET') return c.json({ error: 'fixture: resource stand-ins are read-only' }, 405);
      return next();
    });
  }

  app.get('/v1/projects/:projectId/environments/:environmentId/deploys', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'deploys');
    if (failed) return failed;
    const deploys = project?.deploys[c.req.param('environmentId')];
    return deploys ? c.json({ deploys }) : c.json({ error: 'Environment not found' }, 404);
  });
  app.get('/v1/projects/:projectId/environments/:environmentId/deploys/:deployId/logs', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'deploys');
    if (failed) return failed;
    const own = project?.deploys[c.req.param('environmentId')]?.some(d => d.id === c.req.param('deployId'));
    const logs = own ? project?.deployLogs[c.req.param('deployId')] : undefined;
    return logs === undefined ? c.json({ error: 'Deploy not found' }, 404) : c.json({ logs });
  });

  const projectList = (
    route: string,
    category: InfrastructureCategory,
    key: string,
    rows: (project: ProjectResources) => unknown[],
  ) =>
    app.get(route, async c => {
      const id = c.req.param('projectId') ?? '';
      const project = owned(id);
      if (!project) return c.json({ error: 'Project not found' }, 404);
      const failed = await gate(id, category);
      return failed ?? c.json({ [key]: rows(project) });
    });
  projectList('/v1/server/projects/:projectId/databases', 'databases', 'databases', p => p.databases);
  projectList('/v1/server/projects/:projectId/memory', 'memory', 'instances', p => p.memory);
  projectList('/v1/server/projects/:projectId/knowledge', 'knowledge', 'instances', p => p.knowledge);
  // Credentials: the workspace must never ask for these to draw a screen.
  app.get('/v1/server/projects/:projectId/databases/:databaseId/connection', c =>
    c.json({ envVars: [{ name: 'DATABASE_URL', value: 'libsql://secret' }], snippets: [], docsUrl: '' }),
  );

  app.get('/v1/server/projects/:projectId/environments/:environmentId/buckets', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'filesystems');
    if (failed) return failed;
    const rows = project?.filesystems[c.req.param('environmentId')];
    return rows ? c.json(rows) : c.json({ error: 'Environment not found' }, 404);
  });
  app.get('/v1/server/projects/:projectId/buckets/:filesystemId', c => {
    const project = owned(c.req.param('projectId'));
    const row = Object.values(project?.filesystems ?? {})
      .flat()
      .find(fs => fs.id === c.req.param('filesystemId'));
    return row ? c.json(row) : c.json({ detail: 'File system not found' }, 404);
  });
  app.get('/v1/server/projects/:projectId/environments/:environmentId/sandboxes', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'sandboxes');
    if (failed) return failed;
    const rows = project?.sandboxes[c.req.param('environmentId')];
    if (!rows) return c.json({ error: 'Environment not found' }, 404);
    const page = Number(c.req.query('page') ?? '1');
    return c.json({
      sandboxes: rows.slice((page - 1) * 5, page * 5),
      hasMore: rows.length > page * 5,
      total: rows.length,
    });
  });

  app.get('/v1/projects/:projectId/browsers', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'browsers');
    if (failed) return failed;
    const rows = project?.browsers[c.req.query('environmentId') ?? ''];
    if (!rows) return c.json({ error: 'Environment not found' }, 404);
    const page = Number(c.req.query('page') ?? '1');
    return c.json({
      browserSessions: rows.slice((page - 1) * 50, page * 50),
      hasMore: rows.length > page * 50,
      pageSize: 50,
    });
  });
  app.get('/v1/projects/:projectId/browsers/:sessionId/recordings', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'browsers');
    if (failed) return failed;
    const recordings = project?.recordings[c.req.param('sessionId')];
    return recordings ? c.json({ recordings }) : c.json({ error: 'Browser session not found' }, 404);
  });

  // The workspace proxy's bucket routes: a list when the key is empty, otherwise the object, honoring Range.
  app.get('/v1/e2b/projects/:projectId/fs/:bucket/*', async c => {
    const project = owned(c.req.param('projectId'));
    const failed = await gate(c.req.param('projectId'), 'files');
    if (failed) return failed;
    const objects = project?.buckets[c.req.param('bucket')];
    if (!objects) return c.json({ error: 'Bucket not found' }, 404);
    const prefixPath = `/v1/e2b/projects/${c.req.param('projectId')}/fs/${c.req.param('bucket')}/`;
    const key = new URL(c.req.url).pathname
      .slice(encodeURI(prefixPath).length)
      .split('/')
      .map(decodeURIComponent)
      .join('/');
    if (key === '') {
      const prefix = c.req.query('prefix') ?? '';
      const delimiter = c.req.query('delimiter');
      const maxKeys = Number(c.req.query('max-keys') ?? '1000');
      const after = c.req.query('continuation-token');
      const entries: { key: string; prefix: boolean }[] = [];
      for (const name of [...objects.keys()].sort()) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const cut = delimiter ? rest.indexOf(delimiter) : -1;
        const entry = cut >= 0 ? `${prefix}${rest.slice(0, cut + 1)}` : name;
        if (!entries.some(e => e.key === entry)) entries.push({ key: entry, prefix: cut >= 0 });
      }
      const start = after ? entries.findIndex(e => e.key === after) + 1 : 0;
      const page = entries.slice(start, start + maxKeys);
      const more = start + maxKeys < entries.length;
      return c.json({
        bucket: c.req.param('bucket'),
        contents: page
          .filter(e => !e.prefix)
          .map(e => ({ key: e.key, size: objects.get(e.key)!.length, lastModified: at(12) })),
        commonPrefixes: page.filter(e => e.prefix).map(e => e.key),
        isTruncated: more,
        nextContinuationToken: more ? page.at(-1)!.key : undefined,
      });
    }
    const body = objects.get(key);
    if (!body) return c.json({ error: 'Not found' }, 404);
    const range = /^bytes=(\d+)-(\d+)$/.exec(c.req.header('range') ?? '');
    if (range && body.length === 0)
      return new Response(null, { status: 416, headers: { 'content-range': 'bytes */0' } });
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
    const slice = body.subarray(start, end + 1);
    bytesSent.set(key, slice.length);
    return new Response(new Uint8Array(slice), {
      status: range ? 206 : 200,
      headers: {
        'content-type': key.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8',
        'content-length': String(slice.length),
        ...(range ? { 'content-range': `bytes ${start}-${end}/${body.length}` } : {}),
      },
    });
  });

  return {
    requests: () => [...requests],
    clearRequests: () => {
      requests.length = 0;
    },
    fail: (project, category, status) => {
      if (status) failures.set(`${project}:${category}`, status);
      else failures.delete(`${project}:${category}`);
    },
    hold: category => {
      let resume = () => {};
      const promise = new Promise<void>(resolve => {
        resume = resolve;
      });
      const held = { promise, resume };
      holds.set(category, held);
      pending.add(resume);
      return () => {
        if (holds.get(category) === held) holds.delete(category);
        pending.delete(resume);
        resume();
      };
    },
    bytesSent: () => new Map(bytesSent),
    requireApiKey: key => {
      apiKey = key;
    },
    proxyCredentials: () => [...proxyCredentials],
    resources,
    close: () => {
      for (const resume of pending) resume();
      pending.clear();
      holds.clear();
    },
  };
}
