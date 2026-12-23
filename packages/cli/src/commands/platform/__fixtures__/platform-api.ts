import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { shellQuote } from '../shared.js';

export const TOKEN = 'user-session';
export const ORG_ID = 'org_1';

type Row = { id: string; projectId: string; type: string; status: string; error: null; [field: string]: unknown };
type Sandbox = {
  id: string;
  projectId: string;
  environmentId: string;
  status: 'ready' | 'destroyed';
  provider: 'e2b';
  request?: Record<string, unknown>;
};

/**
 * A stand-in for Mastra Platform: the control-plane API and the workspace proxy. Like the real
 * services it acts for the signed-in user (the control plane also wants the organization in
 * `x-organization-id`), answers provisioning with a `provisioning` row that turns `ready` when read,
 * refuses an agent run that names no end user, and runs sandboxes only on E2B.
 */
export async function startPlatformApi() {
  const projects = new Map<string, { id: string; name: string; slug: string; organizationId: string }>();
  const environments: { id: string; projectId: string; name: string; slug: string; type: string }[] = [];
  const resources = new Map<string, Row>();
  const agents = new Map<
    string,
    { id: string; projectId: string; name: string; instructions: string; [field: string]: unknown }
  >();
  const setups = new Map<string, 'none' | 'provisioning' | 'ready'>();
  const sandboxes = new Map<string, Sandbox>();
  const threads = new Map<
    string,
    {
      id: string;
      projectId: string;
      resource: string;
      agentId: string;
      messages: string[];
      replies: string[];
      updatedAt: string;
    }
  >();
  // Thread IDs are only unique within a project.
  const threadKey = (projectId: string, threadId: string) => `${projectId}/${threadId}`;
  const commands: { sandboxId: string; command: string; cwd?: string }[] = [];
  const browsers = new Map<
    string,
    Record<string, unknown> & { id: string; platformProjectId: string; status: string }
  >();
  type Row = Record<string, unknown> & { id: string };
  const datasets = new Map<string, Row & { projectId: string }>();
  const datasetItems = new Map<string, (Row & { deleted?: boolean })[]>();
  /** Experiments and their results, seeded by tests: the CLI only reads them. */
  const experiments = new Map<string, Row & { projectId: string; datasetId: string }>();
  const experimentResults = new Map<string, (Row & { status: string | null })[]>();
  const gatewayKeys = new Map<string, Record<string, unknown> & { keyId: string; projectId: string }>();
  /** Gateway calls made with the project's keys, which usage reports on. */
  const gatewayCalls: { projectId: string; keyId: string; model: string; at: string; tokens: number }[] = [];
  /** Agent teams: relationship notes by `projectId/from#to`, guidance by project, and projects without Knowledge. */
  const relationshipNotes = new Map<string, string>();
  const guidance = new Map<string, string>();
  const withoutKnowledge = new Set<string>();
  /** Page details of notes written through the API; notes seeded into `relationshipNotes` read back as legacy notes without them. */
  const relationshipNoteDetails = new Map<string, { version: number; updatedAt: string; author: string }>();
  /** Projects whose Knowledge reads fail with a 503. */
  const knowledgeReadFailures = new Set<string>();
  let nextId = 1;
  let url = '';

  const ready = (row: Row) => {
    row.status = 'ready';
    const { projectId: _p, type: _t, ...wire } = row;
    return wire;
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? 'GET';
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, data === undefined ? {} : { 'content-type': 'application/json' });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'Unauthorized' });
    let m: RegExpMatchArray | null;

    // —— Workspace proxy: the user's token reaches any project in their organization ——
    if ((m = path.match(/^\/v1\/e2b\/projects\/([^/]+)\/sandbox(?:\/([^/]+))?(\/exec)?$/))) {
      const [, projectId, sandboxId, exec] = m;
      if (!projects.has(projectId!)) return send(404, { error: { type: 'not_found', message: 'Project not found' } });
      if (!sandboxId && method === 'POST') {
        if (!environments.some(e => e.id === body.environmentId && e.projectId === projectId)) {
          return send(400, { error: { type: 'invalid_request', message: 'Unknown environment' } });
        }
        const sandbox: Sandbox = {
          id: `sbx_${nextId++}`,
          projectId: projectId!,
          environmentId: body.environmentId,
          status: 'ready',
          provider: 'e2b',
          request: body,
        };
        sandboxes.set(sandbox.id, sandbox);
        return send(201, { id: sandbox.id, createdAt: new Date().toISOString() });
      }
      const sandbox = sandboxId ? sandboxes.get(sandboxId) : undefined;
      if (!sandbox || sandbox.projectId !== projectId || sandbox.status === 'destroyed') {
        return send(404, { error: { type: 'not_found', message: 'Sandbox not found' } });
      }
      if (exec && method === 'POST') {
        // A `--cwd` arrives as a `cd` preamble on its own line ahead of the command, as the SDK sends it.
        const lines = String(body.command).split('\n');
        const command = lines.at(-1)!;
        const cwd = lines.length > 1 ? lines[0]!.match(/cd -- '?([^' ]+)'? \|\|/)?.[1] : undefined;
        commands.push({ sandboxId: sandbox.id, command, ...(cwd ? { cwd } : {}) });
        const [program, ...args] = command.split(' ');
        const result = { exitCode: 0 as number | null, stdout: '', stderr: '', truncated: false, timedOut: false };
        if (program === 'echo') result.stdout = `${args.join(' ')}\n`;
        else if (program === 'pwd') result.stdout = `${cwd ?? '/home/user'}\n`;
        else if (program === 'printenv') result.stdout = `${body.env?.[args[0]!] ?? ''}\n`;
        // Endless output: the Platform keeps the start and reports the rest was cut, with the command's own exit code.
        else if (program === 'yes') Object.assign(result, { exitCode: 3, stdout: 'y\n'.repeat(4), truncated: true });
        else if (program === 'sleep') {
          // Never finishes on its own, so it needs the timeout the CLI must pass.
          if (!body.timeoutSec) return send(400, { error: 'sleep needs timeoutSec in this stand-in' });
          await new Promise(resolve => setTimeout(resolve, body.timeoutSec * 1000));
          Object.assign(result, { exitCode: null, timedOut: true });
        } else Object.assign(result, { exitCode: 127, stderr: `${program}: command not found\n` });
        return send(200, result);
      }
      if (method === 'GET') return send(200, { id: sandbox.id, createdAt: new Date().toISOString() });
      if (method === 'DELETE') {
        sandbox.status = 'destroyed';
        return send(204);
      }
    }
    // —— Hosted browser sessions (workspace proxy, project-scoped) ——
    if ((m = path.match(/^\/v1\/projects\/([^/]+)\/browsers(?:\/([^/]+))?(\/[a-z-]+)?$/))) {
      const [, browserProjectId, sessionId, action] = m;
      if (!projects.has(browserProjectId!)) return send(404, { error: 'Project not found' });
      if (body !== undefined && req.headers['content-type'] !== 'application/json')
        return send(415, { error: 'JSON only' });
      const inProject = (environmentId: unknown) =>
        environments.some(e => e.id === environmentId && e.projectId === browserProjectId);
      if (sessionId === 'capabilities') {
        return send(200, {
          region: 'us',
          stealth: true,
          liveView: { readOnly: false },
          recording: { formats: ['mp4'] },
          activityLog: true,
          maxIdleTimeoutSeconds: 3600,
          maxDurationSeconds: 21600,
        });
      }
      if (sessionId === 'usage') {
        const list = [...browsers.values()].filter(
          b => b.platformProjectId === browserProjectId && b.environmentId === searchParams.get('environmentId'),
        );
        return send(200, {
          since: `days=${searchParams.get('days') ?? '30'}`,
          until: '2026-11-30T00:00:00.000Z',
          sessions: list.length,
          failed: 0,
          live: list.filter(b => b.status === 'running').length,
          browserSeconds: 60 * list.length,
        });
      }
      if (!sessionId && method === 'POST') {
        if (!inProject(body.environmentId)) return send(400, { error: 'Unknown environment' });
        const session = {
          id: `brs_${nextId++}`,
          platformProjectId: browserProjectId,
          provider: 'browserbase',
          region: 'us',
          status: 'running',
          endReason: null,
          error: null,
          idleTimeoutSeconds: 300,
          maxDurationSeconds: null,
          viewport: null,
          stealth: false,
          recording: false,
          startedAt: '2026-11-30T00:00:00.000Z',
          endedAt: null,
          createdAt: '2026-11-30T00:00:00.000Z',
          updatedAt: '2026-11-30T00:00:00.000Z',
          ...body,
        };
        browsers.set(session.id, session);
        return send(201, session);
      }
      if (!sessionId && method === 'GET') {
        const list = [...browsers.values()].filter(
          b => b.platformProjectId === browserProjectId && b.environmentId === searchParams.get('environmentId'),
        );
        return send(200, { browserSessions: list, hasMore: false });
      }
      const session = sessionId ? browsers.get(sessionId) : undefined;
      if (!session || session.platformProjectId !== browserProjectId)
        return send(404, { error: 'Browser session not found' });
      if (!action && method === 'GET') return send(200, session);
      if (!action && method === 'DELETE') {
        Object.assign(session, { status: 'ended', endReason: 'user', endedAt: '2026-11-30T00:05:00.000Z' });
        return send(200, session);
      }
      if (session.status !== 'running' && (action === '/cdp-url' || action === '/live-view')) {
        return send(409, { error: 'Browser session has ended' });
      }
      if (action === '/cdp-url') {
        if (method !== 'POST') return send(405, { error: 'Method not allowed' });
        return send(200, { url: `wss://cdp.example/${sessionId}?ttl=${body?.ttlSeconds ?? 300}`, expiresAt: null });
      }
      if (action === '/live-view') {
        const readOnly = body?.readOnly ?? true;
        // Like Browserbase: capabilities report no read-only live view, so asking for one is refused.
        if (readOnly) {
          return send(400, {
            error: { type: 'capability_unsupported', message: 'Browser provider does not support read-only live view' },
          });
        }
        return send(200, { url: `https://live.example/${sessionId}?readOnly=${readOnly}`, expiresAt: null });
      }
      if (action === '/activity') {
        const entries = Array.from({ length: 3 }, (_, i) => ({
          at: `2026-11-30T00:00:0${i}.000Z`,
          kind: 'navigation',
          level: 'info',
          message: `Visited page ${i}`,
          url: `https://example.com/${i}`,
          details: null,
        }));
        const start = Number(searchParams.get('cursor') ?? 0);
        const limit = Number(searchParams.get('limit') ?? 100);
        const next = start + limit < entries.length ? String(start + limit) : null;
        return send(200, { entries: entries.slice(start, start + limit), nextCursor: next });
      }
      if (action === '/recordings') {
        return send(200, {
          recordings: session.recording
            ? [{ recordingId: `rec_${sessionId}`, format: 'mp4', status: 'ready', startedAt: null, endedAt: null }]
            : [],
        });
      }
      return send(404, { error: 'Not found' });
    }
    // Railway sandboxes are gone: nothing answers there.
    if (path.startsWith('/v1/railway/')) return send(404, { error: { type: 'not_found', message: 'Not found' } });

    // —— Control plane ——
    if (req.headers['x-organization-id'] !== ORG_ID) return send(403, { error: 'Organization access required' });

    // —— Gateway: a project's keys, the models, and usage filtered to one project ——
    if ((m = path.match(/^\/v1\/gateway\/projects\/([^/]+)\/v2\/keys(?:\/([^/]+))?(\/budget)?$/))) {
      const [, projectId, keyId, budget] = m;
      if (!projects.has(projectId!)) return send(404, { error: 'Project not found' });
      if (!keyId && method === 'GET') {
        return send(200, {
          keys: [...gatewayKeys.values()].filter(k => k.projectId === projectId).map(({ projectId: _, ...k }) => k),
        });
      }
      if (!keyId && method === 'POST') {
        if (body.region && !['us', 'eu'].includes(body.region)) return send(400, { error: 'Invalid region' });
        const key = {
          keyId: `gwk_${nextId++}`,
          projectId: projectId!,
          keyPrefix: 'mgk_live_',
          region: 'us',
          revoked: false,
          policyRevision: 'rev_1',
          allowedModels: null,
          zeroDataRetention: false,
          ...body,
          ...(body.spendLimit ? { spendLimit: { ...body.spendLimit, startedAt: '2026-11-30T00:00:00.000Z' } } : {}),
        };
        gatewayKeys.set(key.keyId, key);
        return send(201, { keyId: key.keyId, apiKey: `mgk_live_secret_${key.keyId}` });
      }
      const key = keyId ? gatewayKeys.get(keyId) : undefined;
      if (!key || key.projectId !== projectId) return send(404, { error: 'Key not found' });
      if (budget) {
        const limit = key.spendLimit as { limitUsd: string } | undefined;
        if (!limit) return send(200, { budget: null });
        return send(200, {
          budget: {
            policy: limit,
            window: { startsAt: '2026-11-30T00:00:00.000Z', endsAt: null },
            spentUsd: '1.25',
            heldUsd: '0',
            remainingUsd: (Number(limit.limitUsd) - 1.25).toFixed(2),
          },
        });
      }
      if (method === 'PATCH') {
        if (body.expectedRevision !== key.policyRevision) return send(409, { error: 'Key changed since it was read' });
        const { expectedRevision: _, spendLimit, ...changes } = body;
        Object.assign(key, changes, { policyRevision: `rev_${nextId++}` });
        if (spendLimit === null) delete key.spendLimit;
        else if (spendLimit) key.spendLimit = { ...spendLimit, startedAt: '2026-11-30T00:00:00.000Z' };
        const { projectId: _p, ...wire } = key;
        return send(200, { key: wire });
      }
      if (method === 'DELETE') {
        key.revoked = true;
        return send(200, { ok: true });
      }
    }
    if (path === '/v1/gateway/organization/v2/models') {
      const models = [
        { id: 'openai/gpt-5-mini', regions: ['us', 'eu'] },
        { id: 'anthropic/claude-sonnet-4-5', regions: ['us'] },
      ];
      const region = searchParams.get('region');
      return send(200, { models: region ? models.filter(model => model.regions.includes(region)) : models });
    }
    if (path === '/v1/gateway/organization/v2/usage') {
      const [from, to] = [searchParams.get('from')!, searchParams.get('to')!];
      const calls = gatewayCalls.filter(
        call =>
          call.projectId === searchParams.get('projectId') &&
          call.at >= from &&
          call.at <= to &&
          (!searchParams.has('apiKeyId') || call.keyId === searchParams.get('apiKeyId')) &&
          (!searchParams.has('model') || call.model === searchParams.get('model')),
      );
      const groupBy = searchParams.get('groupBy') ?? 'total';
      const groups = new Map<string | null, typeof calls>();
      for (const call of calls) {
        const dimension = groupBy === 'model' ? call.model : groupBy === 'api_key' ? call.keyId : null;
        groups.set(dimension, [...(groups.get(dimension) ?? []), call]);
      }
      const rows = [...groups].map(([dimension, group]) =>
        searchParams.get('view') === 'attempts'
          ? {
              dimension,
              attempts: group.length,
              servedAttempts: group.length,
              inputTokens: { sum: group.reduce((n, c) => n + c.tokens, 0), reportedAttempts: group.length },
              outputTokens: { sum: 0, reportedAttempts: group.length },
              totalTokens: { sum: group.reduce((n, c) => n + c.tokens, 0), reportedAttempts: group.length },
            }
          : { dimension, requests: group.length, errors: 0, delivered: group.length, averageLatencyMs: 100 },
      );
      return send(200, { rows });
    }

    if (path === '/v1/project-setups' && method === 'POST') {
      if (req.headers['x-organization-id'] !== ORG_ID) return send(403, {});
      if (body.config?.project?.name !== 'Research Bot' || body.config.version !== 1) {
        // The platform explains each problem with its path in the config.
        return send(400, {
          detail: 'The project config is invalid (2 problems)',
          errors: [
            { field: 'version', message: 'Found 2. Allowed values: 1.' },
            { field: 'project', message: 'Missing required field "project" (object).' },
          ],
        });
      }
      return body.validateOnly
        ? send(200, { valid: true })
        : send(201, { setupId: '45080475-af66-4db4-a95f-e844cfde6509' });
    }

    if (path === '/v1/server/projects') {
      if (method === 'GET') return send(200, { projects: [...projects.values()] });
      const id = `proj_${nextId++}`;
      const slug = String(body.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
      projects.set(id, { id, name: body.name, slug, organizationId: ORG_ID });
      environments.push({
        id: `env_${nextId++}`,
        projectId: id,
        name: 'Production',
        slug: 'production',
        type: 'production',
      });
      setups.set(id, 'none');
      return send(200, { project: projects.get(id) });
    }

    m = path.match(/^\/v1\/(?:server\/)?projects\/([^/]+)(\/.*)?$/);
    const projectId = m?.[1];
    if (!m || !projectId || !projects.has(projectId)) return send(404, { error: 'Server project not found' });
    const rest = m[2] ?? '';

    if (rest === '' && method === 'DELETE') {
      projects.delete(projectId);
      return send(200, { ok: true });
    }
    // —— Datasets and experiments, through the project's Mastra server routes ——
    if (rest.startsWith('/datasets') || rest.startsWith('/experiments')) {
      const page = Number(searchParams.get('page') ?? 0);
      const perPage = Number(searchParams.get('perPage') ?? 20);
      const paged = <T>(key: string, rows: T[]) =>
        send(200, {
          [key]: rows.slice(page * perPage, (page + 1) * perPage),
          pagination: { total: rows.length, page, perPage, hasMore: (page + 1) * perPage < rows.length },
        });
      const parts = rest.split('/').slice(1).map(decodeURIComponent);
      if (parts[0] === 'experiments') {
        const experiment = experiments.get(parts[1]!);
        if (!experiment || experiment.projectId !== projectId) return send(404, { error: 'Experiment not found' });
        if (method === 'DELETE') {
          experiments.delete(experiment.id);
          return send(200, { success: true });
        }
        return send(200, experiment);
      }
      const [, datasetId, sub, subId, subSub] = parts;
      if (!datasetId && method === 'GET') {
        return paged(
          'datasets',
          [...datasets.values()].filter(d => d.projectId === projectId),
        );
      }
      if (!datasetId && method === 'POST') {
        const now = new Date().toISOString();
        const dataset = { id: `ds_${nextId++}`, projectId, version: 0, createdAt: now, updatedAt: now, ...body };
        datasets.set(dataset.id, dataset);
        datasetItems.set(dataset.id, []);
        return send(200, dataset);
      }
      const dataset = datasetId ? datasets.get(datasetId) : undefined;
      if (!dataset || dataset.projectId !== projectId) return send(404, { error: 'Dataset not found' });
      const items = datasetItems.get(dataset.id)!;
      if (!sub) {
        if (method === 'GET') return send(200, dataset);
        if (method === 'PATCH') return send(200, Object.assign(dataset, body));
        if (method === 'DELETE') {
          datasets.delete(dataset.id);
          return send(200, { success: true });
        }
      }
      const addItem = (payload: Record<string, unknown>) => {
        dataset.version = Number(dataset.version) + 1;
        const now = new Date().toISOString();
        const item = {
          id: `item_${nextId++}`,
          datasetId: dataset.id,
          datasetVersion: dataset.version,
          createdAt: now,
          updatedAt: now,
          ...payload,
        };
        items.push(item);
        return item;
      };
      if (sub === 'items' && !subId && method === 'GET') {
        const search = searchParams.get('search');
        const at = searchParams.has('version') ? Number(searchParams.get('version')) : undefined;
        const present = (i: Record<string, unknown>) =>
          at === undefined
            ? !i.deleted
            : Number(i.datasetVersion) <= at && (!i.deleted || Number(i.deletedAtVersion) > at);
        const live = items.filter(i => present(i) && (!search || JSON.stringify(i.input).includes(search)));
        return paged('items', live);
      }
      if (sub === 'items' && !subId && method === 'POST') return send(200, addItem(body));
      if (sub === 'items' && subId === 'batch' && method === 'POST') {
        return send(200, { items: (body.items as Record<string, unknown>[]).map(addItem) });
      }
      if (sub === 'items' && subId && method === 'DELETE') {
        const item = items.find(i => i.id === subId && !i.deleted);
        if (!item) return send(404, { error: 'Item not found' });
        item.deleted = true;
        dataset.version = Number(dataset.version) + 1;
        item.deletedAtVersion = dataset.version;
        return send(200, { success: true });
      }
      if (sub === 'experiments' && !subId) {
        return paged(
          'experiments',
          [...experiments.values()].filter(e => e.datasetId === dataset.id && e.projectId === projectId),
        );
      }
      if (sub === 'experiments' && subId && subSub === 'results') {
        const experiment = experiments.get(subId);
        if (!experiment || experiment.datasetId !== dataset.id) return send(404, { error: 'Experiment not found' });
        const status = searchParams.get('status');
        return paged(
          'results',
          (experimentResults.get(subId) ?? []).filter(r => !status || r.status === status),
        );
      }
      if (sub === 'compare' && method === 'POST') {
        const ids = body.experimentIds as string[];
        if (ids.some(id => experiments.get(id)?.projectId !== projectId)) {
          return send(404, { error: 'Experiment not found' });
        }
        return send(200, { baselineId: body.baselineId, items: [] });
      }
      return send(404, { error: 'Not found' });
    }

    if (rest === '/environments')
      return send(200, { environments: environments.filter(e => e.projectId === projectId) });

    if (rest === '/agents/setup') {
      if (method === 'POST') {
        setups.set(projectId, setups.get(projectId) === 'ready' ? 'ready' : 'provisioning');
        return send(202, { ready: false });
      }
      if (setups.get(projectId) === 'provisioning') setups.set(projectId, 'ready');
      return send(200, { status: setups.get(projectId) });
    }
    if (rest.startsWith('/agents') && setups.get(projectId) !== 'ready') {
      return send(409, { error: 'Managed agents are not set up for this project' });
    }
    // —— Agent team: the Platform lists each group of agents linked by `connectionAllowlist` (unset: any agent) as a `teams` entry ——
    if (rest === '/agents/teams' && method === 'GET') {
      const own = [...agents.values()].filter(a => a.projectId === projectId);
      const allowlist = (a: (typeof own)[number]) => (a.connectionAllowlist as string[] | undefined) ?? null;
      // Nodes are the managed agents plus every `deploy:<environment>:<key>` address an allowlist names.
      const deployed = own.flatMap(a => allowlist(a) ?? []).filter(id => id.startsWith('deploy:'));
      const nodes = [...new Set([...own.map(a => a.id), ...deployed])];
      const team = new Map(nodes.map(id => [id, id]));
      const root = (id: string): string => (team.get(id) === id ? id : root(team.get(id)!));
      // An agent without an allowlist can message every agent, so it joins them all into one group.
      for (const a of own)
        for (const peer of allowlist(a) ?? nodes)
          if (team.has(peer) && root(peer) !== root(a.id)) team.set(root(peer), root(a.id));
      const groups = new Map<string, string[]>();
      for (const id of nodes) groups.set(root(id), [...(groups.get(root(id)) ?? []), id]);
      const member = (id: string) =>
        id.startsWith('deploy:')
          ? { id, kind: 'deployed', name: id.split(':').slice(2).join(':') }
          : { id, kind: 'managed', name: agents.get(id)!.name };
      const teams = [...groups.values()]
        .sort((a, b) => b.length - a.length)
        .map(members => ({ members: members.map(member) }));
      const knowledge = !withoutKnowledge.has(projectId);
      const written = guidance.has(projectId) || [...relationshipNotes.keys()].some(k => k.startsWith(`${projectId}/`));
      return send(200, {
        teams,
        settings: Object.fromEntries(
          own.map(a => [a.id, { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 }]),
        ),
        connections: Object.fromEntries(own.map(a => [a.id, allowlist(a)])),
        knowledge,
        projectScopeId: knowledge && written ? `scope_${projectId}` : null,
        guidance: guidance.get(projectId) ?? '',
      });
    }
    if (
      method === 'GET' &&
      (m =
        rest.match(/^\/agents\/relationships\/([^/]+)\/([^/]+)$/) ?? rest.match(/^\/agents\/([^/]+)\/relationships$/))
    ) {
      const one = m.length === 3;
      const ids = m.slice(1).map(id => decodeURIComponent(id!));
      if (one && ids[0] === ids[1]) return send(400, { error: 'An agent keeps no note about itself' });
      const managed = (id: string) => agents.get(id)?.projectId === projectId;
      if (ids.some(id => !managed(id) && !id.startsWith('deploy:'))) return send(404, { error: 'Agent not found' });
      if (withoutKnowledge.has(projectId)) return send(409, { error: 'Set up Knowledge for this project first' });
      if (knowledgeReadFailures.has(projectId)) return send(503, { error: 'Reading Knowledge failed. Please retry.' });
      const view = (from: string, to: string) => {
        const key = `${projectId}/${from}#${to}`;
        const note = managed(from) ? relationshipNotes.get(key) : undefined;
        return note === undefined ? { from, to, note: null } : { from, to, note, ...relationshipNoteDetails.get(key) };
      };
      if (one) return send(200, view(ids[0]!, ids[1]!));
      const id = ids[0]!;
      const pairs = [...relationshipNotes.keys()]
        .filter(key => key.startsWith(`${projectId}/`))
        .map(key => key.slice(projectId.length + 1).split('#') as [string, string]);
      return send(200, {
        agentId: id,
        own: pairs
          .filter(([from]) => from === id)
          .map(([from, to]) => view(from, to))
          .filter(v => v.note !== null),
        about: pairs
          .filter(([, to]) => to === id)
          .map(([from, to]) => view(from, to))
          .filter(v => v.note !== null),
      });
    }
    if ((m = rest.match(/^\/agents\/relationships\/([^/]+)\/([^/]+)$/)) && method === 'PUT') {
      const [from, to] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
      const note = body?.note as string | null | undefined;
      if (
        Object.keys(body ?? {}).join() !== 'note' ||
        (note !== null && typeof note !== 'string') ||
        (note?.length ?? 0) > 2000
      ) {
        return send(400, { error: 'Invalid request body' });
      }
      if (from === to) return send(400, { error: 'An agent keeps no note about itself' });
      const exists = (id: string) => agents.get(id)?.projectId === projectId;
      if (!exists(from) || (note !== null && !exists(to))) return send(404, { error: 'Agent not found' });
      if (withoutKnowledge.has(projectId)) return send(409, { error: 'Set up Knowledge for this project first' });
      const key = `${projectId}/${from}#${to}`;
      const version = (relationshipNoteDetails.get(key)?.version ?? 0) + 1;
      relationshipNoteDetails.set(key, { version, updatedAt: '2026-12-20T10:00:00.000Z', author: 'user:user_1' });
      if (note === null) relationshipNotes.delete(key);
      else relationshipNotes.set(key, note);
      return send(204);
    }
    if (rest === '/agents/guidance' && method === 'PUT') {
      if (Object.keys(body ?? {}).join() !== 'body' || typeof body.body !== 'string' || body.body.length > 16_000) {
        return send(400, { error: 'Invalid request body' });
      }
      if (withoutKnowledge.has(projectId)) return send(409, { error: 'Set up Knowledge for this project first' });
      if (body.body) guidance.set(projectId, body.body);
      else guidance.delete(projectId);
      return send(204);
    }
    if (rest === '/agents') {
      const own = [...agents.values()].filter(a => a.projectId === projectId);
      if (method === 'GET') return send(200, Object.fromEntries(own.map(a => [a.id, { name: a.name }])));
      const agent = { ...body, id: `agent_${nextId++}`, projectId, name: body.name, instructions: body.instructions };
      agents.set(agent.id, agent);
      return send(201, agent);
    }
    if ((m = rest.match(/^\/agents\/([^/]+)$/))) {
      const agent = agents.get(m[1]!);
      if (agent?.projectId !== projectId) return send(404, { error: 'Agent not found' });
      if (method === 'GET') {
        return send(200, {
          name: agent.name,
          description: agent.description,
          instructions: agent.instructions,
          provider: 'mastra',
          modelId: (agent.model as { name?: string } | undefined)?.name ?? 'openai/gpt-5-mini',
          tools: { list_agents: { id: 'list_agents', description: 'List agents' } },
        });
      }
      if (method === 'PATCH') {
        Object.assign(agent, body);
        return send(200, { id: agent.id, name: agent.name, description: agent.description });
      }
      if (method === 'DELETE') {
        agents.delete(m[1]!);
        return send(204);
      }
    }
    if ((m = rest.match(/^\/agents\/([^/]+)\/stream$/))) {
      const agent = agents.get(m[1]!);
      if (!agent || agent.projectId !== projectId) return send(404, { error: 'Agent not found' });
      if (typeof body?.resourceId !== 'string') return send(400, { error: 'resourceId is required' });
      // Memory: a thread belongs to one end user and remembers what they said in it.
      const thread = body.memory?.thread as string | undefined;
      const history = thread
        ? (threads.get(threadKey(projectId, thread)) ?? {
            id: thread,
            projectId,
            resource: body.resourceId as string,
            agentId: agent.id,
            messages: [] as string[],
            replies: [] as string[],
            updatedAt: '',
          })
        : undefined;
      if (history && history.resource !== body.resourceId)
        return send(403, { error: 'Thread belongs to another user' });
      const earlier = history?.messages.at(-1);
      if (thread && history) {
        history.messages.push(String(body.messages));
        history.updatedAt = new Date(Date.now() + threads.size).toISOString();
        threads.set(threadKey(projectId, thread), history);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // The model provider fails partway through the reply.
      if (String(body.messages).includes('overload')) {
        const partial = { type: 'text-delta', runId: 'run_1', from: 'AGENT', payload: { id: 't', text: 'Let me ' } };
        const error = { type: 'error', runId: 'run_1', from: 'AGENT', payload: { error: 'Model provider overloaded' } };
        res.write(`data: ${JSON.stringify(partial)}\n\n`);
        res.write(`data: ${JSON.stringify(error)}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      const reply = [`${agent.name} here. `, `You asked: ${body.messages}`];
      if (earlier) reply.push(` (earlier you said: ${earlier})`);
      // Stored at its turn's index, so a failed turn leaves a gap instead of shifting later replies.
      if (history) history.replies[history.messages.length - 1] = reply.join('');
      for (const text of reply) {
        const chunk = { type: 'text-delta', runId: 'run_1', from: 'AGENT', payload: { id: 't', text } };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return;
    }

    // Memory: an end user reads only their own threads with an agent.
    if (rest === '/memory/threads') {
      const list = [...threads.values()]
        .filter(
          t =>
            t.projectId === projectId &&
            t.resource === searchParams.get('resourceId') &&
            t.agentId === searchParams.get('agentId'),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(({ id, ...t }) => ({ id, resourceId: t.resource, title: `Thread ${id}`, updatedAt: t.updatedAt }));
      return send(200, { threads: list, total: list.length, page: 0, perPage: 100, hasMore: false });
    }
    if ((m = rest.match(/^\/memory\/threads\/([^/]+)\/messages$/))) {
      const thread = threads.get(threadKey(projectId, decodeURIComponent(m[1]!)));
      if (!thread || thread.resource !== searchParams.get('resourceId'))
        return send(404, { type: 'not_found', title: 'Not Found', status: 404, detail: 'Thread not found' });
      const text = (role: string, value: string, i: number) => ({
        id: `msg_${role}_${i}`,
        role,
        threadId: m![1],
        resourceId: thread.resource,
        createdAt: new Date(i * 1000).toISOString(),
        content: { format: 2, parts: [{ type: 'text', text: value }] },
      });
      // Like the Platform, the thread also stores the session's access as a `signal` message.
      const messages = thread.messages.flatMap((message, i) => [
        text('user', message, 2 * i),
        ...(i === 0 ? [text('signal', '\n  Your session has access to:\n  - thread (owner)\n', 2 * i)] : []),
        ...(thread.replies[i] === undefined ? [] : [text('assistant', thread.replies[i]!, 2 * i + 1)]),
      ]);
      return send(200, { messages, total: messages.length, page: 0, perPage: 100, hasMore: false });
    }

    if ((m = rest.match(/^\/environments\/([^/]+)\/sandboxes$/))) {
      const list = [...sandboxes.values()].filter(s => s.environmentId === m![1] && s.projectId === projectId);
      return send(200, { sandboxes: list, hasMore: false, total: list.length, pageSize: 20 });
    }
    if ((m = rest.match(/^\/sandboxes\/([^/]+)$/))) {
      const sandbox = sandboxes.get(m[1]!);
      return sandbox?.projectId === projectId ? send(200, sandbox) : send(404, { error: 'Sandbox not found' });
    }

    for (const [segment, type, key] of [
      ['memory', 'memory', 'instance'],
      ['knowledge', 'knowledge', 'instance'],
    ] as const) {
      if (rest === `/${segment}`) {
        if (method === 'GET') {
          const rows = [...resources.values()].filter(r => r.projectId === projectId && r.type === type);
          return send(200, { instances: rows.map(ready) });
        }
        const row: Row = { id: `${type}_${nextId++}`, projectId, type, status: 'provisioning', error: null, ...body };
        resources.set(row.id, row);
        const { projectId: _p, type: _t, ...wire } = row;
        return send(202, { [key]: wire });
      }
      if ((m = rest.match(new RegExp(`^/${segment}/([^/]+)$`)))) {
        const row = resources.get(m[1]!);
        if (!row || row.projectId !== projectId || row.type !== type) return send(404, { error: 'Not found' });
        if (method === 'DELETE') {
          resources.delete(row.id);
          return send(200, { ok: true });
        }
        return send(200, { [key]: ready(row) });
      }
    }

    if ((m = rest.match(/^\/environments\/([^/]+)\/buckets$/))) {
      if (!environments.some(e => e.id === m![1] && e.projectId === projectId)) {
        return send(404, { error: 'Environment not found' });
      }
      if (method === 'GET') {
        return send(
          200,
          [...resources.values()].filter(r => r.type === 'bucket' && r.environmentId === m![1]).map(ready),
        );
      }
      const row: Row = {
        id: `fs_${nextId++}`,
        projectId,
        type: 'bucket',
        status: 'provisioning',
        error: null,
        environmentId: m[1],
        name: body.name,
      };
      resources.set(row.id, row);
      return send(202, { ...row });
    }
    if ((m = rest.match(/^\/environments\/([^/]+)\/buckets\/([^/]+)$/)) && method === 'DELETE') {
      const row = resources.get(m[2]!);
      if (row?.projectId !== projectId || row.type !== 'bucket' || row.environmentId !== m[1]) {
        return send(404, { error: 'Bucket not found' });
      }
      resources.delete(row.id);
      return send(204);
    }
    if ((m = rest.match(/^\/buckets\/([^/]+)$/))) {
      const row = resources.get(m[1]!);
      return row?.projectId === projectId && row.type === 'bucket'
        ? send(200, ready(row))
        : send(404, { error: 'Bucket not found' });
    }

    return send(404, { error: `No route for ${method} ${path}${searchParams.size ? `?${searchParams}` : ''}` });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(err => res.writeHead(500).end(String(err)));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    projects,
    environments,
    resources,
    agents,
    relationshipNotes,
    relationshipNoteDetails,
    guidance,
    withoutKnowledge,
    knowledgeReadFailures,
    sandboxes,
    commands,
    threads,
    gatewayKeys,
    gatewayCalls,
    browsers,
    datasets,
    datasetItems,
    experiments,
    experimentResults,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const ENTRY = fileURLToPath(new URL('../../../index.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../node_modules/.bin/tsx', import.meta.url));

/** Runs the real `mastra` entry point the way a user's shell would, signed in to the stand-in Platform. */
export async function mastraCli(platformUrl: string) {
  const home = await mkdtemp(join(tmpdir(), 'mastra-cli-home-'));
  const cwd = await mkdtemp(join(tmpdir(), 'mastra-cli-cwd-')).catch(async error => {
    await rm(home, { recursive: true, force: true });
    throw error;
  });
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '',
    CI: '1',
    MASTRA_TELEMETRY_DISABLED: '1',
    MASTRA_API_TOKEN: TOKEN,
    MASTRA_ORG_ID: ORG_ID,
    MASTRA_PLATFORM_API_URL: platformUrl,
    MASTRA_WORKSPACE_PROXY_URL: platformUrl,
  };

  function run(args: string[], extraEnv: Record<string, string> = {}, input?: string) {
    return execa(TSX, [ENTRY, ...args], {
      cwd,
      ...(input === undefined ? {} : { input }),
      env: { ...env, ...extraEnv },
      extendEnv: false,
      reject: false,
      timeout: 60_000,
    });
  }

  /** Runs a command line the CLI printed (starting with `mastra`) through `sh`, as a user pasting it would. */
  function shell(commandLine: string, input?: string) {
    if (!commandLine.startsWith('mastra ')) throw new Error(`Not a mastra command: ${commandLine}`);
    const line = `${shellQuote(TSX)} ${shellQuote(ENTRY)} ${commandLine.slice('mastra '.length)}`;
    return execa('sh', ['-c', line], {
      cwd,
      ...(input === undefined ? {} : { input }),
      env,
      extendEnv: false,
      reject: false,
      timeout: 60_000,
    });
  }

  /**
   * Runs with stdin on a pseudo-terminal and stdout redirected to a file, like `mastra … > out.txt`
   * typed at a terminal. `CI` is unset so the CLI could prompt. Returns what landed in the file.
   */
  async function runAtTerminalWithRedirectedStdout(args: string[], input: string) {
    const out = join(cwd, 'redirected-stdout.txt');
    const line = `${[TSX, ENTRY, ...args].map(shellQuote).join(' ')} > ${shellQuote(out)}`;
    // Python's pty.spawn copies piped input into a pseudo-terminal on both macOS and Linux.
    const result = await execa('python3', ['-c', 'import pty, sys; pty.spawn(["sh", "-c", sys.argv[1]])', line], {
      cwd,
      input,
      env: { ...env, CI: '' },
      extendEnv: false,
      reject: false,
      timeout: 60_000,
    });
    return { exitCode: result.exitCode, stdout: await readFile(out, 'utf8').catch(() => '') };
  }

  return {
    env,
    /** The CLI's working directory, for files it reads. */
    cwd,
    run,
    shell,
    runAtTerminalWithRedirectedStdout,
    /** Removes the CLI's home and working directories. */
    async cleanup() {
      await Promise.all([home, cwd].map(dir => rm(dir, { recursive: true, force: true })));
    },
    /** Runs with `--json`, expects success, and parses the output. */
    async json<T>(args: string[], extraEnv?: Record<string, string>): Promise<T> {
      const result = await run([...args, '--json'], extraEnv);
      if (result.exitCode !== 0) throw new Error(`mastra ${args.join(' ')} failed: ${result.stderr}`);
      return JSON.parse(result.stdout) as T;
    },
  };
}
