import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MastraProject } from './mastra-platform';
import { MastraPlatformError } from './provisioning/index';

const TOKEN = 'org-key';
const READ_ONLY_TOKEN = 'viewer-key';
const THROTTLED_TOKEN = 'busy-key';
const PROJECT_ID = 'proj/1';
const NOTE_MAX = 2000;
const GUIDANCE_MAX = 16_000;
const BODY_LIMIT = 64 * 1024;

/**
 * A stand-in for the Platform's agent teams routes (`/v1/server/projects/:projectId/agents/...`).
 * Like the real API, writes need `agents:write`, notes and guidance live in Knowledge (409 without
 * it), a note is written only by an existing managed agent about an existing agent, but clearing a
 * note about a missing agent succeeds. Bodies are strict and length-limited.
 */
function teamsApi() {
  const agents = new Map([
    ['support', { name: 'Support', kind: 'managed' as const, connections: ['billing'] as string[] | null }],
    ['billing', { name: 'Billing', kind: 'managed' as const, connections: null }],
    ['deploy:web/triage', { name: 'Triage', kind: 'deployed' as const, connections: null }],
  ]);
  const state = { knowledge: true, guidance: '', notes: new Map<string, string>() };
  const requests: { method: string; path: string; body: unknown }[] = [];

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, data === undefined ? {} : { 'content-type': 'application/json' });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    if (raw.length > BODY_LIMIT) return send(413, { error: 'Payload Too Large' });
    const body = raw ? JSON.parse(raw) : undefined;
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    requests.push({ method, path, body });

    if (req.headers.authorization === `Bearer ${THROTTLED_TOKEN}`) return send(429, { error: 'Too many requests' });
    const writer = req.headers.authorization === `Bearer ${TOKEN}`;
    if (!writer && req.headers.authorization !== `Bearer ${READ_ONLY_TOKEN}`) {
      return send(401, { error: 'Unauthorized' });
    }
    const m = path.match(/^\/v1\/server\/projects\/([^/]+)\/agents(\/.*)$/);
    if (!m || decodeURIComponent(m[1]!) !== PROJECT_ID) return send(404, { error: 'Project not found' });
    const rest = m[2]!;
    const keys = (value: unknown) => (value && typeof value === 'object' ? Object.keys(value) : []);

    if (rest === '/teams' && method === 'GET') {
      const managed = [...agents].filter(([, a]) => a.kind === 'managed');
      return send(200, {
        teams: [
          { members: ['support', 'billing'].map(id => ({ id, kind: 'managed', name: agents.get(id)!.name })) },
          { members: [{ id: 'deploy:web/triage', kind: 'deployed', name: 'Triage' }] },
        ],
        settings: Object.fromEntries(
          managed.map(([id]) => [id, { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 }]),
        ),
        connections: Object.fromEntries(managed.map(([id, a]) => [id, a.connections])),
        knowledge: state.knowledge,
        projectScopeId: state.knowledge && (state.guidance || state.notes.size) ? 'page_project' : null,
        guidance: state.guidance,
      });
    }
    if (method !== 'PUT') return send(404, { error: 'Not found' });
    if (!writer) return send(403, { error: 'Missing permission agents:write' });

    const rel = rest.match(/^\/relationships\/([^/]+)\/([^/]+)$/);
    if (rel) {
      const [from, to] = [decodeURIComponent(rel[1]!), decodeURIComponent(rel[2]!)];
      const note = body?.note;
      if (keys(body).join() !== 'note' || (note !== null && typeof note !== 'string') || note?.length > NOTE_MAX) {
        return send(400, { error: 'Invalid request body' });
      }
      if (from === to) return send(400, { error: 'An agent keeps no note about itself' });
      if (!agents.has(from)) return send(404, { error: 'Agent not found' });
      if (agents.get(from)!.kind === 'deployed') return send(400, { error: 'Deployed agents keep no notes' });
      if (note !== null && !agents.has(to)) return send(404, { error: 'Agent not found' });
      if (!state.knowledge) return send(409, { error: 'Set up Knowledge for this project first' });
      if (note === null) state.notes.delete(`${from}#${to}`);
      else state.notes.set(`${from}#${to}`, note);
      return send(204);
    }
    if (rest === '/guidance') {
      if (keys(body).join() !== 'body' || typeof body.body !== 'string' || body.body.length > GUIDANCE_MAX) {
        return send(400, { error: 'Invalid request body' });
      }
      if (!state.knowledge) return send(409, { error: 'Set up Knowledge for this project first' });
      state.guidance = body.body;
      return send(204);
    }
    return send(404, { error: 'Not found' });
  });

  return {
    server,
    state,
    requests,
    get apiUrl() {
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
  };
}

const api = teamsApi();
beforeAll(() => new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', resolve)));
afterAll(() => new Promise(resolve => api.server.close(resolve)));
beforeEach(() => {
  api.state.knowledge = true;
  api.state.guidance = '';
  api.state.notes.clear();
  api.requests.length = 0;
});

const teams = (accessToken = TOKEN) =>
  new MastraProject({ accessToken, projectId: PROJECT_ID, apiUrl: api.apiUrl }).agentTeams;

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MastraPlatformError);
  return error as MastraPlatformError;
}

describe('MastraProject.agentTeams', () => {
  it('lists teams, each managed agent’s settings and connections, and the guidance', async () => {
    expect(await teams().get()).toEqual({
      teams: [
        {
          members: [
            { id: 'support', kind: 'managed', name: 'Support' },
            { id: 'billing', kind: 'managed', name: 'Billing' },
          ],
        },
        { members: [{ id: 'deploy:web/triage', kind: 'deployed', name: 'Triage' }] },
      ],
      settings: {
        support: { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 },
        billing: { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 },
      },
      connections: { support: ['billing'], billing: null },
      knowledge: true,
      projectScopeId: null,
      guidance: '',
    });
    expect(api.requests).toEqual([
      { method: 'GET', path: '/v1/server/projects/proj%2F1/agents/teams', body: undefined },
    ]);
  });

  it('sets and clears a relationship note, escaping agent IDs in the path', async () => {
    await teams().setRelationshipNote('support', 'deploy:web/triage', 'Escalate **outages** here.');
    expect(api.state.notes.get('support#deploy:web/triage')).toBe('Escalate **outages** here.');
    expect(api.requests.at(-1)).toEqual({
      method: 'PUT',
      path: '/v1/server/projects/proj%2F1/agents/relationships/support/deploy%3Aweb%2Ftriage',
      body: { note: 'Escalate **outages** here.' },
    });

    await teams().clearRelationshipNote('support', 'deploy:web/triage');
    expect(api.state.notes.size).toBe(0);
    expect(api.requests.at(-1)?.body).toEqual({ note: null });

    // Clearing a note about an agent that is gone still succeeds.
    await teams().clearRelationshipNote('support', 'agent_deleted');
  });

  it('replaces and clears the project guidance', async () => {
    await teams().setGuidance('# House rules\n\nBe brief.');
    expect((await teams().get()).guidance).toBe('# House rules\n\nBe brief.');
    expect(api.requests[0]).toEqual({
      method: 'PUT',
      path: '/v1/server/projects/proj%2F1/agents/guidance',
      body: { body: '# House rules\n\nBe brief.' },
    });

    await teams().setGuidance('');
    expect((await teams().get()).guidance).toBe('');
  });

  it('throws MastraPlatformError with the status and reason of a refused request', async () => {
    const notFound = await failure(teams().setRelationshipNote('agent_missing', 'support', 'Hi'));
    expect(notFound.status).toBe(404);
    expect(notFound.message).toContain('Agent not found');
    expect(notFound.body).toEqual({ error: 'Agent not found' });

    expect((await failure(teams('bad-key').get())).status).toBe(401);
    expect((await failure(teams(READ_ONLY_TOKEN).setGuidance('Be brief.'))).status).toBe(403);
    expect((await failure(teams(THROTTLED_TOKEN).get())).status).toBe(429);
    expect((await failure(teams().setGuidance('x'.repeat(BODY_LIMIT + 1)))).status).toBe(413);

    const tooLong = await failure(teams().setRelationshipNote('support', 'billing', 'x'.repeat(NOTE_MAX + 1)));
    expect(tooLong.status).toBe(400);
    expect(api.state.notes.size).toBe(0);

    api.state.knowledge = false;
    const noKnowledge = await failure(teams().setGuidance('Be brief.'));
    expect(noKnowledge.status).toBe(409);
    expect(noKnowledge.message).toContain('Set up Knowledge');
  });
});
