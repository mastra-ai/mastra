import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { MastraServer } from '@mastra/hono';
import { Memory } from '@mastra/memory';
import { MastraPlatform } from '@mastra/platform';
import { Hono } from 'hono';
import { mountAgentConfig } from './test-agent-config.js';
import type { StoredAgent } from './test-agent-config.js';
import { mountConnections } from './test-connections.js';
import type { ConnectionRow } from './test-connections.js';
import { infrastructureRows, mountInfrastructure } from './test-infrastructure.js';
import { mountKnowledge } from './test-knowledge.js';
import { chatMemory, mountMemoryExplorer } from './test-memory.js';
import { observabilityRows } from './test-observability.js';
import type { ObservabilityRow } from './test-observability.js';
import { mountSandboxes } from './test-sandboxes.js';

export const reply = 'The managed agent is connected.';
/** The file Support's workspace starts with: an add that subtracts. */
export const addSource = [
  'export function add(a: number, b: number) {',
  '  return a - b;',
  '}',
  '',
  'export const answer = add(40, 2);',
  '',
].join('\n');

/** Support replies in markdown after a lookup, so the transcript shows rendered emphasis and code. */
export const lookupReply = 'Refunds take **five days**. See `refund-policy`.';
export const resourceId = 'local-user';
const DAY_MS = 86_400_000;
/** How long the Platform keeps a repeating schedule unless asked otherwise, and the most it allows. */
const SCHEDULE_DEFAULT_DAYS = 30;
const SCHEDULE_MAX_DAYS = 90;
export const projectId = 'local-project';
export const secondProjectId = 'second-project';

const environment = (id: string, project: string, name: string, type: string, region: string, createdAt: string) => ({
  id,
  projectId: project,
  name,
  slug: name,
  type,
  branch: null,
  region,
  instanceUrl: null,
  customServerUrl: null,
  envVars: null,
  createdAt,
});

export const environmentsByProject: Record<string, ReturnType<typeof environment>[]> = {
  [projectId]: [
    // Production sets the project's observability region (us), although staging is older and in the EU.
    environment('env-production', projectId, 'production', 'production', 'iad', '2026-01-02T00:00:00Z'),
    environment('env-staging', projectId, 'staging', 'preview', 'ams', '2026-01-01T00:00:00Z'),
  ],
  [secondProjectId]: [
    environment('env-preview', secondProjectId, 'preview-two', 'preview', 'ams', '2026-02-01T00:00:00Z'),
  ],
};

function statusOf(row: ObservabilityRow) {
  return row.error != null ? 'error' : row.endedAt === null ? 'running' : 'success';
}

const regions = [
  { code: 'iad', name: 'US East', observabilityRegion: 'us' },
  { code: 'ams', name: 'Europe West', observabilityRegion: 'eu' },
];

/**
 * The first project's connections: project-wide ones (one needing reauthorization, one still only
 * in the organization), the signed-in user's own, each agent's own, and another user's that the
 * workspace must never show.
 */
const connectionRows: ConnectionRow[] = [
  { id: 'conn-linear', integrationId: 'linear', status: 'active', accountLabel: 'Acme Linear', resourceId: null },
  { id: 'conn-slack', integrationId: 'slack', status: 'needs_reauth', accountLabel: 'Acme Slack', resourceId: null },
  {
    id: 'conn-github-org',
    integrationId: 'github',
    status: 'active',
    accountLabel: 'acme-org',
    resourceId: null,
    unlinked: true,
  },
  {
    id: 'conn-me-gmail',
    integrationId: 'gmail',
    status: 'active',
    accountLabel: 'me@acme.test',
    resourceId: 'user_local',
  },
  {
    id: 'conn-support-github',
    integrationId: 'github',
    status: 'active',
    accountLabel: 'support-bot',
    resourceId: 'agent:support',
  },
  {
    id: 'conn-publisher-slack',
    integrationId: 'slack',
    status: 'active',
    accountLabel: 'publisher-bot',
    resourceId: 'agent:publisher',
  },
  {
    id: 'conn-other-user',
    integrationId: 'linear',
    status: 'active',
    accountLabel: 'other@acme.test',
    resourceId: 'user_other',
  },
];

/**
 * How managed agents store the two agents. Support's instructions are ordered blocks: text, a
 * shared prompt block with rules, and a block kind the workspace does not know. It keeps a
 * connection and a skill that no longer exist, and the Platform's default built-in tools.
 */
const storedAgents: Record<string, StoredAgent> = {
  support: {
    name: 'Support',
    description: 'Answers customer questions',
    instructions: [
      { type: 'text', content: 'Help the user.' },
      {
        type: 'prompt_block_ref',
        id: 'pb_tone',
        rules: { operator: 'AND', conditions: [{ field: 'channel', operator: 'equals', value: 'chat' }] },
      },
      { type: 'snippet', snippetId: 'sn_signoff' },
    ],
    model: { provider: 'mastra', name: 'openai/gpt-5-mini' },
    skillIds: ['sk_triage', 'sk_gone', 'release-notes'],
    metadata: { connectConnectionIds: ['conn-linear', 'conn-retired'], codeMode: true },
  },
  publisher: {
    name: 'Publisher',
    instructions: 'Publish only with approval.',
    model: { provider: 'mastra', name: 'anthropic/claude-sonnet-4-5' },
    skillIds: [],
    metadata: { builtinTools: ['web_search'], codeMode: false },
  },
};

// Only the paid model and Platform provisioning API are stand-ins. Conversations use
// the real Mastra server, agent, storage, background execution and SSE subscriptions.
export async function startTestPlatform({
  observabilityRegions = ['us', 'eu'],
}: { observabilityRegions?: ('us' | 'eu')[] } = {}) {
  const storage = new InMemoryStore();
  let release = () => {};
  let approved = 0;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  // Support works in a real workspace, so its file tools answer exactly as they do on Platform.
  const workspaceDir = await mkdtemp(join(tmpdir(), 'workstation-support-'));
  await writeFile(join(workspaceDir, 'add.ts'), addSource);
  const model = (needsApproval: boolean) =>
    new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        if (JSON.stringify(prompt).includes('wait-for-release')) await waiting;
        const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
        const last = prompt.at(-1);
        const asked = last?.role === 'user' ? JSON.stringify(last.content) : '';
        // "fix the add bug" reads add.ts, then edits it, then replies.
        const fixing = [...prompt].reverse().find(message => message.role === 'user');
        if (!needsApproval && JSON.stringify(fixing?.content ?? '').includes('fix the add bug')) {
          const done = JSON.stringify(prompt);
          const step = done.includes('fix-edit') ? undefined : done.includes('fix-read') ? 'edit' : 'read';
          if (step)
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                step === 'read'
                  ? {
                      type: 'tool-call',
                      toolCallId: 'fix-read',
                      toolName: 'mastra_workspace_read_file',
                      input: JSON.stringify({ path: 'add.ts' }),
                    }
                  : {
                      type: 'tool-call',
                      toolCallId: 'fix-edit',
                      toolName: 'mastra_workspace_edit_file',
                      input: JSON.stringify({
                        path: 'add.ts',
                        old_string: '  return a - b;',
                        new_string: '  // Adds, as the name says.\n  return a + b;',
                      }),
                    },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]),
            };
        }
        // "look up" makes Support call its lookup tool; "broken" makes that tool fail.
        if (!needsApproval && asked.includes('look up'))
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: asked.includes('broken') ? 'lookup-broken' : 'lookup-refunds',
                toolName: 'lookup',
                input: JSON.stringify({ topic: asked.includes('broken') ? 'broken' : 'refunds' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]),
          };
        if (needsApproval && prompt.at(-1)?.role !== 'tool')
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'approve-publish', toolName: 'publish', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]),
          };
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'reply' },
            {
              type: 'text-delta',
              id: 'reply',
              delta: last?.role === 'tool' && !needsApproval ? lookupReply : reply,
            },
            { type: 'text-end', id: 'reply' },
            { type: 'finish', finishReason: 'stop', usage },
          ]),
        };
      },
    });
  const agents = {
    support: new Agent({
      id: 'support',
      name: 'Support',
      instructions: 'Help the user.',
      model: model(false),
      // Support observes its conversations, so the workspace can read its observational memory.
      memory: new Memory({ storage, options: { observationalMemory: { model: model(false) as never } } }),
      workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: workspaceDir }) }),
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look up a support article',
          execute: async input => {
            const { topic } = input as { topic?: string };
            if (topic === 'broken') throw new Error('TypeError: article index is unavailable');
            return `Article: ${topic}\n${Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n')}`;
          },
        }),
      },
    }),
    publisher: new Agent({
      id: 'publisher',
      name: 'Publisher',
      instructions: 'Publish only with approval.',
      model: model(true),
      memory: new Memory({ storage }),
      tools: {
        publish: createTool({
          id: 'publish',
          description: 'Publish a document',
          requireApproval: true,
          execute: async () => {
            approved++;
            return { published: true };
          },
        }),
      },
    }),
  };
  const mastra = new Mastra({ agents, storage, logger: false });
  const threadStore = (await storage.getStore('memory'))!;
  const bindThread = async (threadId: string, resourceId: string, agentId: string) => {
    if (await threadStore.getThreadById({ threadId })) return;
    const now = new Date();
    await threadStore.saveThread({
      thread: { id: threadId, resourceId, title: '', metadata: { agentId }, createdAt: now, updatedAt: now },
    });
  };
  // As a deployment does, so schedules created here get the scheduler and the worker that runs fires.
  await mastra.startWorkers();
  await seedTeamThread(storage);
  const app = new Hono();
  // An expired session: every request carrying the session's token is refused the way the Platform
  // refuses one. The Gateway has keys of its own and is unaffected.
  let sessionExpired = false;
  app.use('*', async (c, next) => {
    if (sessionExpired && c.req.header('authorization') === 'Bearer local-demo')
      return c.json({ error: 'Missing or invalid credentials' }, 401);
    return next();
  });
  const holds = new Map<string, { promise: Promise<void>; resume: () => void }>();
  let projectsFailure: number | undefined;
  // Two organizations: switching in the rail lands on the second one's own projects.
  const projectsByOrg: Record<string, { id: string; name: string }[]> = {
    'local-org': [
      { id: projectId, name: 'Local project' },
      { id: secondProjectId, name: 'Second project' },
    ],
    'second-org': [{ id: 'eu-project', name: 'EU rollout' }],
  };
  const projectCreates: { organizationId: string | undefined; body: { name: string; region?: string } }[] = [];
  let projectCreateFailure: number | undefined;
  let projectCreateHold: Promise<void> | undefined;
  app.get('/v1/auth/orgs', c => {
    if (!c.req.header('authorization')?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401);
    const current = c.req.header('x-organization-id') ?? 'local-org';
    return c.json({
      organizations: [
        { id: 'local-org', name: 'Local org', role: 'admin', isCurrent: current === 'local-org' },
        { id: 'second-org', name: 'Acme EU', role: 'member', isCurrent: current === 'second-org' },
      ],
    });
  });
  app.post('/v1/server/projects', async c => {
    await projectCreateHold;
    if (projectCreateFailure) {
      const status = projectCreateFailure;
      projectCreateFailure = undefined;
      return c.json({ error: 'Project limit reached' }, status as 403);
    }
    const organizationId = c.req.header('x-organization-id');
    const body = (await c.req.json()) as { name: string; region?: string };
    projectCreates.push({ organizationId, body });
    const project = { id: `created-${projectCreates.length}`, name: body.name };
    (projectsByOrg[organizationId ?? 'local-org'] ??= []).push(project);
    return c.json({ project }, 201);
  });
  app.get('/v1/server/projects', c =>
    projectsFailure
      ? c.json({ error: 'Projects unavailable' }, projectsFailure as 403)
      : c.json({ projects: projectsByOrg[c.req.header('x-organization-id') ?? 'local-org'] ?? [] }),
  );
  const environmentReads: Record<string, number> = {};
  const resourceRows = infrastructureRows(projectId, secondProjectId);
  app.get('/v1/projects/:projectId/environments', async c => {
    const id = c.req.param('projectId');
    environmentReads[id] = (environmentReads[id] ?? 0) + 1;
    await holds.get(id)?.promise;
    // Like the Platform, the list carries variable values; the workspace must only ever show names.
    const environments = environmentsByProject[id]?.map(row => ({
      ...row,
      envVars: resourceRows[id]?.envVars[row.id] ?? null,
    }));
    // Projects of the second org, and projects created during the session, have none yet.
    if (!environments && (id === 'eu-project' || id.startsWith('created-'))) return c.json({ environments: [] });
    return environments ? c.json({ environments }) : c.json({ error: 'Project not found' }, 404);
  });
  app.get('/v1/regions', c => c.json({ regions }));
  // Regional observability query services, shaped like the Platform's: /api/observability on each
  // region's host, bearer auth, and project and organization headers on every read. Each project's
  // rows exist only in the region its production (or oldest) environment reports to.
  const traces = observabilityRows();
  const failures = new Map<string, number>();
  const observabilityRequests: { region: string; path: string; project?: string; query: Record<string, string> }[] = [];
  let traceHold: Promise<void> | undefined;
  let resumeTraces = () => {};
  for (const region of ['us', 'eu'] as const) {
    app.use(`/${region}/api/*`, async (c, next) => {
      observabilityRequests.push({
        region,
        path: c.req.path.slice(region.length + 1),
        project: c.req.header('x-mastra-project-id'),
        query: Object.fromEntries(new URL(c.req.url).searchParams),
      });
      if (c.req.header('authorization') !== 'Bearer local-demo') return c.json({ error: 'Unauthorized' }, 401);
      const project = c.req.header('x-mastra-project-id');
      if (!project) return c.json({ error: 'fixture: project header missing' }, 400);
      if (c.req.header('x-mastra-organization-id') !== 'local-org') return c.json({ error: 'Forbidden' }, 403);
      const failure = failures.get(project);
      if (failure) return c.json({ error: failure === 403 ? 'Project access denied' : 'Query failed' }, failure as 403);
      await traceHold;
      return next();
    });
    const data = (project: string | undefined) =>
      (project ? traces[region][project] : undefined) ?? { spans: [], logs: [], scores: [] };
    const query = (url: string) => {
      const values: Record<string, unknown> = {};
      for (const [key, value] of new URL(url).searchParams) {
        values[key] = value.startsWith('{') || value.startsWith('[') ? JSON.parse(value) : value;
      }
      const { page = '0', perPage = '25', field: _field, direction: _direction, ...filters } = values;
      return { page: Number(page), perPage: Number(perPage), filters };
    };
    const matches = (row: ObservabilityRow, filters: Record<string, unknown>, dateKey: string) =>
      Object.entries(filters).every(([key, value]) => {
        if (key === dateKey && value && typeof value === 'object') {
          const range = value as { start?: string; end?: string };
          const at = Date.parse(String(row[dateKey]));
          return (!range.start || at >= Date.parse(range.start)) && (!range.end || at <= Date.parse(range.end));
        }
        if (key === 'status') return statusOf(row) === value;
        return row[key] === value;
      });
    const paged = <T>(list: T[], page: number, perPage: number) => ({
      pagination: { total: list.length, page, perPage, hasMore: (page + 1) * perPage < list.length },
      rows: list.slice(page * perPage, (page + 1) * perPage),
    });
    app.get(`/${region}/api/observability/traces`, c => {
      const { page, perPage, filters } = query(c.req.url);
      const roots = data(c.req.header('x-mastra-project-id'))
        .spans.filter(span => span.parentSpanId === null && matches(span, filters, 'startedAt'))
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      const { pagination, rows } = paged(roots, page, perPage);
      return c.json({ pagination, spans: rows });
    });
    app.get(`/${region}/api/observability/traces/:traceId/light`, c => {
      const traceId = c.req.param('traceId');
      const spans = data(c.req.header('x-mastra-project-id')).spans.filter(span => span.traceId === traceId);
      if (!spans.length) return c.json({ error: 'Trace not found' }, 404);
      return c.json({
        traceId,
        spans: spans.map(({ input: _i, output: _o, attributes: _a, metadata: _m, ...light }) => light),
      });
    });
    app.get(`/${region}/api/observability/traces/:traceId/spans/:spanId`, c => {
      const span = data(c.req.header('x-mastra-project-id')).spans.find(
        row => row.traceId === c.req.param('traceId') && row.spanId === c.req.param('spanId'),
      );
      return span ? c.json({ span }) : c.json({ error: 'Span not found' }, 404);
    });
    app.get(`/${region}/api/observability/scores`, c => {
      const { page, perPage, filters } = query(c.req.url);
      const scores = (data(c.req.header('x-mastra-project-id')).scores ?? []).filter(score =>
        matches(score, filters, 'timestamp'),
      );
      const { pagination, rows } = paged(scores, page, perPage);
      return c.json({ pagination, scores: rows });
    });
    app.get(`/${region}/api/observability/logs`, c => {
      const { page, perPage, filters } = query(c.req.url);
      const logs = data(c.req.header('x-mastra-project-id')).logs.filter(log => matches(log, filters, 'timestamp'));
      const { pagination, rows } = paged(logs, page, perPage);
      return c.json({ pagination, logs: rows });
    });
  }
  const infrastructure = mountInfrastructure(app, resourceRows, 'local-demo');
  const sandboxes = mountSandboxes(app, 'local-demo');
  app.get(`/v1/server/projects/${secondProjectId}/agents/setup`, c => c.json({ status: 'none' }));
  // The second project has one agent of its own, listed but not served.
  app.get(`/v1/server/projects/${secondProjectId}/agents`, c =>
    c.json({ scout: { id: 'scout', name: 'Scout', description: 'Finds new leads.', tools: {}, agents: {} } }),
  );
  const prefix = `/v1/server/projects/${projectId}`;
  // The project's agents keep their conversations in the `agents` Memory instance.
  app.get(`${prefix}/agents/setup`, c => c.json({ status: 'ready', memoryInstanceId: 'mem-agents' }));
  const chat = await chatMemory();
  const memoryStatus = (id: string) => () =>
    String(resourceRows[projectId]!.memory.find(row => row.id === id)?.status ?? 'missing');
  const memory = mountMemoryExplorer(app, {
    agentsPrefix: prefix,
    instances: {
      'mem-chat': { projectId, status: memoryStatus('mem-chat'), storage: chat.storage },
      'mem-agents': { projectId, status: memoryStatus('mem-agents'), storage },
      'mem-new': { projectId, status: memoryStatus('mem-new'), storage: chat.storage },
    },
  });
  const knowledge = await mountKnowledge(app, '/kn', 'local-demo');
  // `local-demo` is the CLI's signed-in user; `project-token` is a project key with no user.
  const connections = mountConnections(app, {
    projectId,
    tokens: ['local-demo', 'project-token'],
    users: { 'local-demo': 'user_local', 'project-token': null },
    rows: connectionRows,
  });
  const agentConfig = mountAgentConfig(app, {
    prefix,
    agents,
    connections: connections.rows,
    stored: storedAgents,
  });
  // The query service indexes a run under its run ID; remember the run each send started.
  const runsByThread = new Map<string, string>();
  // Creating a managed agent: the Platform stores it and serves it like the code-defined ones.
  const agentCreates: Array<{ name: string; instructions: unknown; model?: string }> = [];
  let agentCreateFailure: number | undefined;
  let agentCreateHold: Promise<void> | undefined;
  let agentReadBackFailure = false;
  app.use(`${prefix}/agents/:agentId`, async (c, next) => {
    if (c.req.method !== 'GET' || !agentReadBackFailure || !c.req.param('agentId').startsWith('agent-')) return next();
    agentReadBackFailure = false;
    return c.json({ error: 'Agent not found' }, 404);
  });
  /** Agent-list reads, a hold they wait on until released, and a failure they answer with. */
  let agentListReads = 0;
  let agentListHold: Promise<void> | undefined;
  let agentListFailure: number | undefined;
  // Agent and schedule lists being answered now; a list whose caller hung up stops counting.
  const listsOpen = { agents: 0, schedules: 0 };
  /** Waits on `hold`, or until the caller hangs up; true when it did. */
  const holdList = async (signal: AbortSignal, kind: keyof typeof listsOpen, hold: Promise<void> | undefined) => {
    listsOpen[kind]++;
    const hungUp = new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    try {
      await Promise.race([hold, hungUp]);
    } finally {
      listsOpen[kind]--;
    }
    return signal.aborted;
  };
  app.use(`${prefix}/agents`, async (c, next) => {
    if (c.req.method !== 'GET' || new URL(c.req.url).pathname !== `${prefix}/agents`) return next();
    agentListReads++;
    if (await holdList(c.req.raw.signal, 'agents', agentListHold)) return c.body(null, 499 as 400);
    if (agentListFailure) return c.json({ error: 'Agents unavailable' }, agentListFailure as 503);
    return next();
  });
  /** Message reads per thread. */
  const messageReads = new Map<string, number>();
  app.use(`${prefix}/memory/threads/:threadId/messages`, async (c, next) => {
    if (c.req.method === 'GET') {
      const threadId = c.req.param('threadId');
      messageReads.set(threadId, (messageReads.get(threadId) ?? 0) + 1);
    }
    return next();
  });
  /** Agents whose thread lists fail, and how. */
  const threadListFailures = new Map<string, number>();
  /** Thread-list reads per agent, and the agents whose reads wait on a release. */
  const threadListReads = new Map<string, number>();
  const threadListHolds = new Map<string, Promise<void>>();
  /** One-shot work run after an agent's next thread list is read, before it's returned. */
  const afterThreadList = new Map<string, () => Promise<unknown>>();
  // Thread lists being answered now, and the most at once; a list whose caller hung up stops counting.
  let threadListsOpen = 0;
  let threadListsPeak = 0;
  app.use(`${prefix}/memory/threads`, async (c, next) => {
    if (c.req.method !== 'GET') return next();
    const agentId = c.req.query('agentId') ?? '';
    threadListReads.set(agentId, (threadListReads.get(agentId) ?? 0) + 1);
    threadListsPeak = Math.max(threadListsPeak, ++threadListsOpen);
    const hungUp = new Promise<void>(resolve => {
      if (c.req.raw.signal.aborted) resolve();
      else c.req.raw.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    try {
      await Promise.race([threadListHolds.get(agentId), hungUp]);
    } finally {
      threadListsOpen--;
    }
    if (c.req.raw.signal.aborted) return c.body(null, 499 as 400);
    const status = threadListFailures.get(agentId);
    if (status) return c.json({ error: 'Memory is unavailable' }, status as 503);
    await next();
    const after = afterThreadList.get(agentId);
    afterThreadList.delete(agentId);
    await after?.();
  });
  // The Platform's rules on a schedule made over the API (`withScheduleLimits`, `createSchedule`):
  // each run starts a new conversation, so no thread or resource; a five-field cron; and a repeating
  // schedule ends within 90 days, 30 unless it asks otherwise.
  let scheduleListFailure = false;
  let scheduleListHold: Promise<void> | undefined;
  app.use(`${prefix}/schedules`, async (c, next) => {
    if (c.req.method === 'GET' && new URL(c.req.url).pathname === `${prefix}/schedules`)
      if (await holdList(c.req.raw.signal, 'schedules', scheduleListHold)) return c.body(null, 499 as 400);
    if (c.req.method === 'GET' && scheduleListFailure) return c.json({ error: 'Schedules are unavailable' }, 503);
    if (c.req.method !== 'POST') return next();
    const body = (await c.req.raw.clone().json()) as {
      threadId?: unknown;
      resourceId?: unknown;
      cron?: string;
      endAt?: number;
    };
    const refuse = (error: string) => c.json({ error }, 400);
    if (body.threadId !== undefined || body.resourceId !== undefined)
      return refuse('Schedules made here start a new conversation; leave out threadId and resourceId');
    if (body.cron !== undefined) {
      if (body.cron.trim().split(/\s+/).length !== 5)
        return refuse('Use a five-field cron: minute hour day month weekday.');
      const now = Date.now();
      body.endAt ??= now + SCHEDULE_DEFAULT_DAYS * DAY_MS;
      if (body.endAt <= now || body.endAt > now + SCHEDULE_MAX_DAYS * DAY_MS)
        return refuse(`A schedule lasts 1 to ${SCHEDULE_MAX_DAYS} days.`);
      c.req.raw = new Request(c.req.raw.url, {
        method: 'POST',
        headers: c.req.raw.headers,
        body: JSON.stringify(body),
      });
    }
    return next();
  });
  app.post(`${prefix}/agents`, async c => {
    await agentCreateHold;
    if (agentCreateFailure) {
      const status = agentCreateFailure;
      agentCreateFailure = undefined;
      return c.json({ error: 'Agent limit reached' }, status as 403);
    }
    const body = (await c.req.json()) as { name: string; instructions: unknown; model?: { name?: string } };
    const created = {
      name: body.name,
      instructions: body.instructions,
      ...(body.model?.name ? { model: body.model.name } : {}),
    };
    agentCreates.push(created);
    const id = `agent-${agentCreates.length}`;
    const agent = new Agent({
      id,
      name: body.name,
      instructions: typeof body.instructions === 'string' ? body.instructions : 'Help the user.',
      model: model(false),
      memory: new Memory({ storage }),
    });
    mastra.addAgent(agent, id);
    (agents as Record<string, Agent>)[id] = agent;
    return c.json({ id, name: body.name }, 201);
  });
  // What a thread's PubSub still holds for a late subscriber, scripted: the next subscription to the
  // thread gets these chunks right after its history, as the Platform replays them.
  const replays = new Map<string, unknown[]>();
  app.use(`${prefix}/agents/:agentId/threads/subscribe`, async (c, next) => {
    const body = (await c.req.raw.clone().json()) as { threadId?: string };
    await next();
    const chunks = body.threadId ? replays.get(body.threadId) : undefined;
    if (!chunks || !c.res.body) return;
    replays.delete(body.threadId!);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let seen = '';
    let sent = false;
    const splice = new TransformStream<Uint8Array, Uint8Array>({
      transform(part, controller) {
        controller.enqueue(part);
        if (sent) return;
        seen += decoder.decode(part, { stream: true });
        const end = seen.indexOf('\n\n', seen.indexOf('"thread-history"'));
        if (seen.includes('"thread-history"') && end >= 0) {
          sent = true;
          for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        }
      },
    });
    c.res = new Response(c.res.body.pipeThrough(splice), c.res);
  });
  app.use(`${prefix}/agents/:agentId/send-message`, async (c, next) => {
    const body = (await c.req.raw.clone().json()) as { threadId?: string; resourceId?: string };
    // The Platform binds a managed agent's new thread to it with `metadata.agentId`.
    if (body.threadId && body.resourceId) await bindThread(body.threadId, body.resourceId, c.req.param('agentId'));
    await next();
    const result = (await c.res.clone().json()) as { runId?: string };
    if (body.threadId && result.runId) runsByThread.set(body.threadId, result.runId);
  });

  // The Mastra Gateway's chat completions, scripted: the user's words choose the tool the "model"
  // calls, and the follow-up turn answers from the tool result. Requests are logged for assertions.
  const gatewayCalls: Array<{ authorization: string | undefined; model: string; wire: string }> = [];
  const gatewayKey = 'gateway-key';
  // Mastra Code reads the Gateway's model catalog before its first turn.
  app.get('/gateway/v1/models', c => {
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (bearer !== gatewayKey) return c.json({ error: { message: 'A Gateway API key is required.' } }, 401);
    return c.json({ data: [{ id: 'openai/gpt-5-mini', endpoints: ['chat'] }] });
  });
  app.post('/gateway/v1/chat/completions', async c => {
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (bearer !== gatewayKey) return c.json({ error: { message: 'A Gateway API key is required.' } }, 401);
    const body = (await c.req.json()) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    const wire = JSON.stringify(body.messages);
    gatewayCalls.push({ authorization: c.req.header('authorization'), model: body.model, wire });
    const lastUserAt = body.messages.map(message => message.role).lastIndexOf('user');
    const lastUser = body.messages[lastUserAt];
    const content = lastUser?.content;
    // Mastra Code sends its prompt as text parts, sometimes after a system reminder; the prompt is the last one.
    const asked =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? String(
              (content as { type?: string; text?: string }[]).filter(part => part.type === 'text').at(-1)?.text ?? '',
            )
          : JSON.stringify(content ?? '');
    // Only tool results after the last user message belong to this turn; earlier ones are history.
    const turnTools = body.messages.slice(lastUserAt + 1).filter(message => message.role === 'tool');
    let turn: { tool: string; args: Record<string, unknown> } | { text: string };
    // Asked to fix `sum`, Mastra Code (it has `string_replace_lsp`) reads, edits and reports.
    if (/\bsum\b/.test(asked) && body.tools?.some(tool => tool.function?.name === 'string_replace_lsp')) {
      const results = JSON.stringify(turnTools);
      turn =
        turnTools.length === 0
          ? { tool: 'view', args: { path: 'src/sum.ts' } }
          : turnTools.length === 1
            ? { tool: 'string_replace_lsp', args: { path: 'src/sum.ts', old_string: 'a - b', new_string: 'a + b' } }
            : /declin|denied|not approved|rejected/i.test(results)
              ? { text: 'Left `src/sum.ts` unchanged.' }
              : { text: 'Fixed `sum` in `src/sum.ts`: it subtracted instead of adding.' };
    } else if (/^diagnose (trace|agent) /i.test(asked) && turnTools.length) {
      // Narrates the evidence the diagnosis tools returned, as a model would: never past it.
      const results = turnTools.map(message => {
        const content = message.content;
        const text = Array.isArray(content)
          ? JSON.stringify((content as { output?: { value?: unknown } }[])[0]?.output?.value ?? content)
          : String(content);
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          return {};
        }
      });
      const last = results.at(-1)!;
      const failed = (last.runs as { rows?: { traceId?: string }[] } | undefined)?.rows;
      turn =
        failed && failed[0]?.traceId
          ? { tool: 'inspect_failure', args: { traceId: failed[0].traceId } }
          : failed
            ? { text: 'No failed runs for that agent in that window.' }
            : typeof last.finding === 'string'
              ? { text: `Diagnosis: ${last.finding}` }
              : { text: `I couldn't read that trace: ${String(last.message ?? 'no evidence came back')}` };
    } else if (turnTools.length) {
      const results = JSON.stringify(turnTools);
      turn = results.includes('declined')
        ? { text: 'Understood — I left it unchanged.' }
        : results.includes('\\"delegated\\":true')
          ? { text: 'Delegated; the agent is working on it.' }
          : results.includes('\\"signalled\\":true')
            ? { text: 'Signal sent.' }
            : results.includes('\\"created\\":true')
              ? { text: 'Created the agent.' }
              : results.includes('saved')
                ? { text: 'Done — I updated the Support agent description.' }
                : { text: 'This project has 2 agents: Support and Publisher.' }; // from list_agents
    } else if (/^diagnose (trace|agent) /i.test(asked)) {
      // `diagnose trace <id>` inspects it; `diagnose agent <id>` lists its failures, then inspects the newest.
      const [, kind, target] = /^diagnose (trace|agent) (\S+?):?(?:\s|$)/i.exec(asked)!;
      turn =
        kind!.toLowerCase() === 'trace'
          ? { tool: 'inspect_failure', args: { traceId: target } }
          : {
              tool: 'list_failing_runs',
              args: { agentId: target, ...(/24 hours/.test(asked) ? { withinHours: 24 } : {}) },
            };
    } else if (/^delegate to (\w+):/i.test(asked)) {
      // `delegate to <agentId>: <task> [in thread <id>]` hands a managed agent a task.
      const [, agentId, rest] = /^delegate to (\w+):\s*(.*)$/is.exec(asked)!;
      const threadId = /\s+in thread (\S+)$/.exec(rest!)?.[1];
      turn = {
        tool: 'delegate_task',
        args: { agentId, task: rest!.replace(/\s+in thread \S+$/, ''), ...(threadId ? { threadId } : {}) },
      };
    } else if (/^signal (\w+) in (\S+):/i.test(asked)) {
      // `signal <agentId> in <threadId>: <text> [and wake it]` sends a note into a thread.
      const [, agentId, threadId, rest] = /^signal (\w+) in (\S+):\s*(.*)$/is.exec(asked)!;
      const ifIdle = /\s+and wake it$/i.test(rest!) ? 'wake' : 'persist';
      turn = { tool: 'signal_agent', args: { agentId, threadId, text: rest!.replace(/\s+and wake it$/i, ''), ifIdle } };
    } else if (/^create agent ([^:]+):/i.test(asked)) {
      // `create agent <name>: <instructions>` creates a managed agent.
      const [, name, instructions] = /^create agent ([^:]+):\s*(.*)$/is.exec(asked)!;
      turn = { tool: 'create_agent', args: { name: name!.trim(), instructions } };
    } else if (/description/i.test(asked)) {
      const description = /[“"]([^”"]+)[”"]/.exec(asked)?.[1] ?? 'Updated by the assistant.';
      turn = { tool: 'update_agent_config', args: { agentId: 'support', changes: { description } } };
    } else if (/agent/i.test(asked)) {
      turn = { tool: 'list_agents', args: {} };
    } else {
      turn = { text: 'Ask about agents, or ask me to change an agent description.' };
    }
    const base = {
      id: `chatcmpl-${gatewayCalls.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
    };
    const chunks =
      'tool' in turn
        ? [
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_${gatewayCalls.length}`,
                        type: 'function',
                        function: { name: turn.tool, arguments: JSON.stringify(turn.args) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]
        : [
            { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: turn.text }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ];
    const payload = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}`).join('\n\n')}\n\ndata: [DONE]\n\n`;
    return c.body(payload, 200, { 'content-type': 'text/event-stream' });
  });
  await new MastraServer({ app, mastra, prefix }).init();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Demo server did not bind a TCP port.');
  const apiUrl = `http://127.0.0.1:${address.port}`;
  // Browser sessions and bucket objects are read through the workspace proxy, which this server also plays.
  // The SDK reads the proxy URL when a project's services are first used, after this is set.
  process.env.MASTRA_WORKSPACE_PROXY_URL = apiUrl;
  // Knowledge is its own service; the SDK reads its URL from the environment the same way.
  process.env.MASTRA_KNOWLEDGE_API_URL = `${apiUrl}/kn`;
  // Project connections are the integrations API's; it lives on this server too.
  process.env.MASTRA_INTEGRATIONS_API_URL = apiUrl;
  const observabilityEndpoints = Object.fromEntries(
    observabilityRegions.map(region => [region, `${apiUrl}/${region}`]),
  );
  const platform = new MastraPlatform({
    accessToken: 'local-demo',
    apiUrl,
    organizationId: 'local-org',
    observabilityEndpoints,
  });
  await seedDatasets(platform);
  infrastructure.clearRequests();
  connections.clearRequests();
  return {
    platform,
    /** Where the fixture serves the Platform and its observability regions, for a client of its own. */
    apiUrl,
    observabilityEndpoints,
    /** How Mastra Code reaches this server's scripted Gateway. */
    gateway: { gatewayUrl: `${apiUrl}/gateway`, gatewayApiKey: gatewayKey },
    /** Every chat-completions request the scripted Gateway received. */
    gatewayCalls,
    /** The resource stand-ins: their request log, failures, holds and rows. */
    infrastructure,
    /** Sandboxes: real directories and `sh`, and SSH leases for the editor. */
    sandboxes,
    /** The directory Support's file tools work in; starts with `add.ts`. */
    workspaceDir,
    /** The Memory explorer and observational-memory reads: their log, failures and holds. */
    memory,
    /** The Knowledge service stand-in: its log, failures and holds. */
    knowledge,
    /** Project, personal and agent-owned connections: their rows, log, consent and holds. */
    connections,
    /** Managed agents' stored configuration: the stored records, PATCH log, failures and holds. */
    agentConfig,
    /** The same Platform, signed in with a project key that has no user. */
    projectTokenPlatform: () =>
      new MastraPlatform({ accessToken: 'project-token', apiUrl, organizationId: 'local-org' }),
    release,
    approved: () => approved,
    /** Refuses the session's token, as after it expired, until called again with false. */
    expireSession: (expired: boolean) => {
      sessionExpired = expired;
    },
    /** Fails the project list with `status` until called again with undefined. */
    failProjects: (status: number | undefined) => {
      projectsFailure = status;
    },
    /** Every project created through the API, with the organization it was created in. */
    projectCreates,
    /** Every managed agent created through the API, in order; the nth is served as `agent-n`. */
    agentCreates,
    /** Fails the next agent creation with `status`. */
    failNextAgentCreate: (status: number) => {
      agentCreateFailure = status;
    },
    /**
     * Writes a thread of `agentId`'s with the signed-in person, bound to the agent as the Platform binds
     * it, holding `messages` as stored (`role: 'signal'` for signals), one second apart from `at`.
     */
    seedThread: async (options: {
      agentId: string;
      threadId: string;
      title?: string;
      /** The schedule whose run started the thread, as the Platform marks those threads. */
      scheduleId?: string;
      at: Date;
      messages: Array<{ role: 'user' | 'assistant' | 'signal'; text?: string; parts?: unknown[]; metadata?: unknown }>;
    }) => {
      const { agentId, threadId, at } = options;
      const last = new Date(at.getTime() + options.messages.length * 1000);
      await threadStore.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: options.title ?? '',
          metadata: { agentId, ...(options.scheduleId ? { scheduleId: options.scheduleId } : {}) },
          createdAt: at,
          updatedAt: last,
        },
      });
      await threadStore.saveMessages({
        messages: options.messages.map((message, index) => ({
          id: `${threadId}-${index + 1}`,
          threadId,
          resourceId,
          role: message.role as 'user',
          createdAt: new Date(at.getTime() + index * 1000),
          content: {
            format: 2 as const,
            parts: (message.parts ?? [{ type: 'text', text: message.text ?? '' }]) as never,
            ...(message.metadata ? { metadata: message.metadata as never } : {}),
          },
        })),
      });
    },
    /** Replays `chunks` after the history of the next subscription to `threadId`, as its PubSub would. */
    replayOnSubscribe: (threadId: string, chunks: unknown[]) => {
      replays.set(threadId, chunks);
    },
    /** Fails every thread list for `agentId` with `status` until called with `undefined`. */
    failThreadLists: (agentId: string, status: number | undefined) => {
      if (status) threadListFailures.set(agentId, status);
      else threadListFailures.delete(agentId);
    },
    /** Runs `work` once, after the agent's next thread list is read and before it's returned: a change between two pages. */
    afterNextThreadList: (agentId: string, work: () => Promise<unknown>) => {
      afterThreadList.set(agentId, work);
    },
    /** How many times an agent's thread list has been read. */
    threadListReads: (agentId: string) => threadListReads.get(agentId) ?? 0,
    /** Thread lists being answered now, and the most answered at once; a list whose caller hung up stops counting. */
    threadListsOpen: () => ({ now: threadListsOpen, peak: threadListsPeak }),
    /** Fails every read of the schedule list until turned off. */
    failScheduleLists: (fail: boolean) => {
      scheduleListFailure = fail;
    },
    /** Delays an agent's thread lists until the returned function is called. */
    holdThreadLists: (agentId: string) => {
      let release = () => {};
      threadListHolds.set(agentId, new Promise<void>(resolve => (release = resolve)));
      return () => {
        threadListHolds.delete(agentId);
        release();
      };
    },
    /**
     * A schedule made outside the Workstation, optionally pinned to a thread, cron or one-off. It
     * skips the Platform's default end, as a core server's schedules (or older Platform ones) do.
     */
    seedAgentSchedule: (
      input: { agentId: string; name: string; prompt: string; threadId?: string; resourceId?: string } & (
        | { cron: string }
        | { runAt: number }
      ),
    ) =>
      // A pinned schedule runs in someone's thread; core takes a resourceId only with one.
      mastra.schedules.create(input.threadId ? { resourceId, ...input } : input),
    /** Fails the next read of a created agent, as when the Platform has stored it but can't serve it yet. */
    failNextAgentReadBack: () => {
      agentReadBackFailure = true;
    },
    /** How many times a thread's messages have been read. */
    messageReads: (threadId: string) => messageReads.get(threadId) ?? 0,
    /** How many times the agent list has been read. */
    agentListReads: () => agentListReads,
    /** Fails every read of the agent list with `status` until called again with undefined. */
    failAgentLists: (status: number | undefined) => {
      agentListFailure = status;
    },
    /** Agent and schedule lists being answered now. */
    listsOpen: () => ({ ...listsOpen }),
    /** Delays schedule-list reads until the returned function is called. */
    holdScheduleLists: () => {
      let release = () => {};
      scheduleListHold = new Promise<void>(resolve => (release = resolve));
      return () => {
        scheduleListHold = undefined;
        release();
      };
    },
    /** Delays agent-list reads until the returned function is called. */
    holdAgentLists: () => {
      let release = () => {};
      agentListHold = new Promise<void>(resolve => (release = resolve));
      return () => {
        agentListHold = undefined;
        release();
      };
    },
    /** Delays agent creations until the returned function is called. */
    holdAgentCreates: () => {
      let resume = () => {};
      agentCreateHold = new Promise<void>(resolve => {
        resume = resolve;
      });
      return () => {
        agentCreateHold = undefined;
        resume();
      };
    },
    /** Fails the next project creation with `status`. */
    failNextProjectCreate: (status: number) => {
      projectCreateFailure = status;
    },
    /** Delays project creations until the returned function is called. */
    holdProjectCreates: () => {
      let resume = () => {};
      projectCreateHold = new Promise<void>(resolve => {
        resume = resolve;
      });
      return () => {
        projectCreateHold = undefined;
        resume();
      };
    },
    /** How many times each project's environment list has been read. */
    environmentReads: (id: string) => environmentReads[id] ?? 0,
    /** Delays a project's environment list until the returned function is called. */
    holdEnvironments: (id: string) => {
      let resume = () => {};
      const promise = new Promise<void>(resolve => {
        resume = resolve;
      });
      holds.set(id, { promise, resume });
      return () => {
        holds.delete(id);
        resume();
      };
    },
    /**
     * Indexes a failed run of `agentId` now: the agent run, its model call, and a tool call that
     * timed out with `error`, plus the error log and a low score a scorer gave the run.
     */
    indexFailure: (options: {
      agentId: string;
      agentName: string;
      traceId: string;
      tool?: string;
      error?: string;
      /** Another kind of run that happens to share the agent's id, such as a workflow. */
      entityType?: string;
    }) => {
      const { agentId, agentName, traceId } = options;
      const tool = options.tool ?? 'lookup-order';
      const error = options.error ?? 'lookup-order timed out after 30s';
      const now = Date.now();
      const at = (ms: number) => new Date(now - 4_000 + ms).toISOString();
      const rows = traces.us[projectId]!;
      const base = {
        traceId,
        isEvent: false,
        entityType: options.entityType ?? 'agent',
        entityId: agentId,
        entityName: agentName,
        environment: null,
        attributes: null,
        metadata: null,
      };
      rows.spans.push(
        {
          ...base,
          spanId: `${traceId}-root`,
          parentSpanId: null,
          name: `agent run: ${agentName}`,
          spanType: 'agent_run',
          startedAt: at(0),
          endedAt: at(3_500),
          error: { message: error, category: 'TOOL' },
          input: { messages: [{ role: 'user', content: 'Where is order A-2002?' }] },
          output: null,
          runId: `${traceId}-run`,
          threadId: null,
          resourceId,
        },
        {
          ...base,
          spanId: `${traceId}-llm`,
          parentSpanId: `${traceId}-root`,
          name: 'llm: gpt-5-mini',
          spanType: 'model_generation',
          startedAt: at(100),
          endedAt: at(600),
          error: null,
          input: null,
          output: null,
          attributes: { model: 'gpt-5-mini', provider: 'openai', usage: { inputTokens: 812, outputTokens: 41 } },
        },
        {
          ...base,
          spanId: `${traceId}-tool`,
          parentSpanId: `${traceId}-root`,
          name: `tool: ${tool}`,
          spanType: 'tool_call',
          startedAt: at(700),
          endedAt: at(3_400),
          error: { message: error, category: 'TOOL' },
          input: { orderId: 'A-2002', apiKey: 'sk-fixture-secret' },
          output: null,
        },
      );
      rows.logs.push({
        logId: `${traceId}-log`,
        timestamp: at(3_400),
        level: 'error',
        message: `${tool} failed: Authorization: Bearer sk-fixture-secret rejected upstream`,
        data: null,
        traceId,
        spanId: `${traceId}-tool`,
        entityName: agentName,
        environment: null,
      });
      (rows.scores ??= []).push({
        scoreId: `${traceId}-score`,
        timestamp: at(3_600),
        traceId,
        spanId: `${traceId}-root`,
        scorerId: 'answer-relevancy',
        scorerName: 'Answer relevancy',
        score: 0.1,
        reason: 'The run ended without answering.',
        entityType: 'agent',
        entityName: agentName,
        environment: null,
      });
    },
    /** The thread IDs that have sent messages, newest last. */
    threads: () => [...runsByThread.keys()],
    /** Indexes a trace for a conversation thread's latest run, as the query service eventually would. */
    indexTrace: (thread: string, traceId = `trace-${thread.slice(0, 8)}`) => {
      const at = new Date().toISOString();
      traces.us[projectId]!.spans.push({
        traceId,
        spanId: `${traceId}-root`,
        parentSpanId: null,
        name: 'agent run: Support',
        spanType: 'agent_run',
        isEvent: false,
        startedAt: at,
        endedAt: at,
        error: null,
        entityType: 'agent',
        entityId: 'support',
        entityName: 'Support',
        threadId: thread,
        resourceId,
        runId: runsByThread.get(thread) ?? null,
        environment: null,
        input: { messages: [{ role: 'user', content: 'Hello from the workspace' }] },
        output: { text: reply },
        attributes: null,
        metadata: null,
      });
      return traceId;
    },
    /** Every request the regional query services received, with its region, path, project and query. */
    observabilityRequests: () => [...observabilityRequests],
    /** Makes every observability read for a project answer with this HTTP status. */
    failObservability: (project: string, status: number | undefined) => {
      if (status) failures.set(project, status);
      else failures.delete(project);
    },
    /** Delays every observability read until the returned function is called. */
    holdObservability: () => {
      let resume = () => {};
      traceHold = new Promise<void>(resolve => {
        resume = resolve;
      });
      resumeTraces = resume;
      return () => {
        traceHold = undefined;
        resume();
      };
    },
    close: async () => {
      release();
      await mastra.stopWorkers();
      infrastructure.close();
      memory.close();
      knowledge.close();
      await rm(workspaceDir, { recursive: true, force: true });
      for (const hold of holds.values()) hold.resume();
      traceHold = undefined;
      resumeTraces();
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/**
 * Another end user's earlier conversation with Support, which Support has already observed. It
 * lives in the agents' Memory instance beside the conversations the tests start, under its own
 * resource, so it never appears in `local-user`'s thread list.
 */
async function seedTeamThread(storage: InMemoryStore) {
  const memory = (await storage.getStore('memory'))!;
  const at = new Date('2026-12-10T09:00:00.000Z');
  await memory.saveThread({
    thread: {
      id: 'thread-team',
      resourceId: 'team-user',
      title: 'Refund for order 1182',
      metadata: {},
      createdAt: at,
      updatedAt: at,
    },
  });
  await memory.saveMessages({
    messages: ['I want a refund for order 1182.', 'Refunds go back to the original card within five days.'].map(
      (text, i) => ({
        id: `team-${i + 1}`,
        threadId: 'thread-team',
        resourceId: 'team-user',
        role: i ? ('assistant' as const) : ('user' as const),
        createdAt: new Date(at.getTime() + i * 1000),
        content: { format: 2 as const, parts: [{ type: 'text' as const, text }] },
      }),
    ),
  });
  const record = await memory.initializeObservationalMemory({
    threadId: 'thread-team',
    resourceId: 'team-user',
    scope: 'thread',
    config: {},
  });
  await memory.updateActiveObservations({
    id: record.id,
    observations:
      '- User asked for a refund for order 1182 (token=sk-live-om-secret).\n- Agent explained refunds take five days.',
    tokenCount: 24,
    lastObservedAt: new Date(at.getTime() + 2000),
  });
}

/** Datasets are written through the SDK, as a project's code would, and stored by the real Mastra server. */
async function seedDatasets(platform: MastraPlatform) {
  const { datasets } = platform.getProject(projectId);
  const dataset = await datasets.create({
    name: 'Refund questions',
    description: 'Questions customers ask about refunds',
  });
  const items = await dataset.addItems({
    items: [
      { input: 'How long do refunds take?', groundTruth: 'Five days.' },
      { input: 'Can I refund to a different card?', groundTruth: 'No, only the original card.' },
      { input: 'Where is my invoice?', groundTruth: 'Billing > Invoices.' },
    ],
  });
  const { experimentId } = await dataset.createExperiment({ name: 'baseline', description: 'Support agent, December' });
  const completedAt = new Date('2026-12-12T10:00:00.000Z');
  await dataset.submitExperimentResult({
    experimentId,
    itemId: items[0]!.id,
    output: 'Refunds take five days.',
    startedAt: new Date('2026-12-12T09:59:58.000Z'),
    completedAt,
  });
  await dataset.submitExperimentResult({
    experimentId,
    itemId: items[1]!.id,
    output: 'Yes, any card works. token=sk-live-should-never-render',
    startedAt: new Date('2026-12-12T09:59:59.000Z'),
    completedAt,
  });
  await dataset.submitExperimentResult({
    experimentId,
    itemId: items[2]!.id,
    error: { message: 'Tool lookup failed: \x1b]0;pwned\x07index unavailable' },
    startedAt: new Date('2026-12-12T09:59:59.500Z'),
    completedAt,
  });
  await dataset.finalizeExperiment({ experimentId });
  await dataset.createExperiment({ name: 'draft prompt' });
  await datasets.create({ name: 'Empty dataset' });
}
