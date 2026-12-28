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
 * A stand-in for the Platform's agent team routes (`/v1/server/projects/:projectId/agents/...`).
 * Like the real API, `GET /teams` lists each connected group as a `teams` entry, note reads need only read access, writes need `agents:write`, notes and guidance live in Knowledge (409 without
 * it), a note is written only by an existing managed agent about an existing agent, but clearing a
 * note about a missing agent succeeds. Bodies are strict and length-limited.
 */
function teamApi() {
  const agents = new Map([
    ['support', { name: 'Support', kind: 'managed' as const, connections: ['billing'] as string[] | null }],
    ['billing', { name: 'Billing', kind: 'managed' as const, connections: ['support'] as string[] | null }],
    ['intake', { name: 'Intake', kind: 'managed' as const, connections: ['deploy:env_web:triage'] as string[] | null }],
    ['deploy:env_web:triage', { name: 'triage', kind: 'deployed' as const, connections: null }],
  ]);
  // `legacy` holds notes kept in agent metadata, which the Platform reads back without page details.
  const state = {
    knowledge: true,
    knowledgeReadFails: false,
    guidance: '',
    notes: new Map<string, string>(),
    legacy: new Set<string>(),
  };
  const noteView = (from: string, to: string) => {
    const note = agents.get(from)?.kind === 'deployed' ? undefined : state.notes.get(`${from}#${to}`);
    if (note === undefined) return { from, to, note: null };
    if (state.legacy.has(`${from}#${to}`)) return { from, to, note };
    return { from, to, note, version: 2, updatedAt: '2026-12-20T10:00:00.000Z', author: 'user:u1' };
  };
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
          {
            members: [
              { id: 'intake', kind: 'managed', name: 'Intake' },
              { id: 'deploy:env_web:triage', kind: 'deployed', name: 'triage' },
            ],
          },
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
    if (method === 'GET') {
      const one = rest.match(/^\/relationships\/([^/]+)\/([^/]+)$/);
      const all = rest.match(/^\/([^/]+)\/relationships$/);
      if (!one && !all) return send(404, { error: 'Not found' });
      const ids = (one ? [one[1]!, one[2]!] : [all![1]!]).map(decodeURIComponent);
      if (one && ids[0] === ids[1]) return send(400, { error: 'An agent keeps no note about itself' });
      if (ids.some(id => !agents.has(id))) return send(404, { error: 'Agent not found' });
      if (!state.knowledge) return send(409, { error: 'Set up Knowledge for this project first' });
      if (state.knowledgeReadFails) return send(503, { error: 'Reading Knowledge failed. Please retry.' });
      if (one) return send(200, noteView(ids[0]!, ids[1]!));
      const id = ids[0]!;
      const others = [...agents.keys()].filter(other => other !== id);
      return send(200, {
        agentId: id,
        own: others.map(to => noteView(id, to)).filter(v => v.note !== null),
        about: others.map(from => noteView(from, id)).filter(v => v.note !== null),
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

const api = teamApi();
beforeAll(() => new Promise<void>(resolve => api.server.listen(0, '127.0.0.1', resolve)));
afterAll(() => new Promise(resolve => api.server.close(resolve)));
beforeEach(() => {
  api.state.knowledge = true;
  api.state.knowledgeReadFails = false;
  api.state.guidance = '';
  api.state.notes.clear();
  api.state.legacy.clear();
  api.requests.length = 0;
});

const team = (accessToken = TOKEN) =>
  new MastraProject({ accessToken, projectId: PROJECT_ID, apiUrl: api.apiUrl }).agentTeam;

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MastraPlatformError);
  return error as MastraPlatformError;
}

describe('MastraProject.agentTeam', () => {
  it('reads the one project team: guidance, agents with connections and settings, and groups', async () => {
    await team().setGuidance('Be brief.');
    api.requests.length = 0;
    const defaults = { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 };
    expect(await team().get()).toEqual({
      guidance: 'Be brief.',
      knowledge: true,
      agents: [
        { id: 'support', kind: 'managed', name: 'Support', connections: ['billing'], settings: defaults },
        { id: 'billing', kind: 'managed', name: 'Billing', connections: ['support'], settings: defaults },
        { id: 'intake', kind: 'managed', name: 'Intake', connections: ['deploy:env_web:triage'], settings: defaults },
        { id: 'deploy:env_web:triage', kind: 'deployed', name: 'triage' },
      ],
      components: [
        ['support', 'billing'],
        ['intake', 'deploy:env_web:triage'],
      ],
    });
    expect(api.requests).toEqual([
      { method: 'GET', path: '/v1/server/projects/proj%2F1/agents/teams', body: undefined },
    ]);
  });

  it('sets and clears a relationship note, escaping agent IDs in the path', async () => {
    await team().setRelationshipNote('support', 'deploy:env_web:triage', 'Escalate **outages** here.');
    expect(api.state.notes.get('support#deploy:env_web:triage')).toBe('Escalate **outages** here.');
    expect(api.requests.at(-1)).toEqual({
      method: 'PUT',
      path: '/v1/server/projects/proj%2F1/agents/relationships/support/deploy%3Aenv_web%3Atriage',
      body: { note: 'Escalate **outages** here.' },
    });

    await team().clearRelationshipNote('support', 'deploy:env_web:triage');
    expect(api.state.notes.size).toBe(0);
    expect(api.requests.at(-1)?.body).toEqual({ note: null });

    // Clearing a note about an agent that is gone still succeeds.
    await team().clearRelationshipNote('support', 'agent_deleted');
  });

  it('reads one relationship note with its page details, or null when there is none', async () => {
    await team().setRelationshipNote('support', 'deploy:env_web:triage', 'Escalate outages here.');
    api.requests.length = 0;
    expect(await team().getRelationshipNote('support', 'deploy:env_web:triage')).toEqual({
      from: 'support',
      to: 'deploy:env_web:triage',
      note: 'Escalate outages here.',
      version: 2,
      updatedAt: '2026-12-20T10:00:00.000Z',
      author: 'user:u1',
    });
    expect(api.requests).toEqual([
      {
        method: 'GET',
        path: '/v1/server/projects/proj%2F1/agents/relationships/support/deploy%3Aenv_web%3Atriage',
        body: undefined,
      },
    ]);
    expect(await team().getRelationshipNote('billing', 'support')).toEqual({
      from: 'billing',
      to: 'support',
      note: null,
    });

    // Older notes kept in agent metadata come back without page details.
    api.state.notes.set('billing#support', 'Sends refunds back.');
    api.state.legacy.add('billing#support');
    expect(await team().getRelationshipNote('billing', 'support')).toEqual({
      from: 'billing',
      to: 'support',
      note: 'Sends refunds back.',
    });
  });

  it('lists the notes an agent keeps and the notes others keep about it', async () => {
    await team().setRelationshipNote('support', 'billing', 'Owns refunds.');
    await team().setRelationshipNote('billing', 'support', 'Owns outages.');
    await team().setRelationshipNote('intake', 'support', 'Send tickets here.');
    api.requests.length = 0;
    const view = await team(READ_ONLY_TOKEN).listRelationshipNotes('support');
    expect(view.agentId).toBe('support');
    expect(view.own.map(n => [n.to, n.note])).toEqual([['billing', 'Owns refunds.']]);
    expect(view.about.map(n => [n.from, n.note])).toEqual([
      ['billing', 'Owns outages.'],
      ['intake', 'Send tickets here.'],
    ]);
    expect(api.requests[0]?.path).toBe('/v1/server/projects/proj%2F1/agents/support/relationships');

    expect(await team().listRelationshipNotes('deploy:env_web:triage')).toEqual({
      agentId: 'deploy:env_web:triage',
      own: [],
      about: [],
    });
  });

  it('refuses note reads without Knowledge, on a failed Knowledge read, for unknown agents and self-notes', async () => {
    expect((await failure(team().getRelationshipNote('support', 'support'))).status).toBe(400);
    expect((await failure(team().listRelationshipNotes('agent_missing'))).status).toBe(404);

    api.state.knowledgeReadFails = true;
    const unavailable = await failure(team().listRelationshipNotes('support'));
    expect(unavailable.status).toBe(503);
    expect(unavailable.message).toContain('Please retry');

    api.state.knowledge = false;
    const noKnowledge = await failure(team().getRelationshipNote('support', 'billing'));
    expect(noKnowledge.status).toBe(409);
  });

  it('replaces and clears the project guidance', async () => {
    await team().setGuidance('# House rules\n\nBe brief.');
    expect((await team().get()).guidance).toBe('# House rules\n\nBe brief.');
    expect(api.requests[0]).toEqual({
      method: 'PUT',
      path: '/v1/server/projects/proj%2F1/agents/guidance',
      body: { body: '# House rules\n\nBe brief.' },
    });

    await team().setGuidance('');
    expect((await team().get()).guidance).toBe('');
  });

  it('throws MastraPlatformError with the status and reason of a refused request', async () => {
    const notFound = await failure(team().setRelationshipNote('agent_missing', 'support', 'Hi'));
    expect(notFound.status).toBe(404);
    expect(notFound.message).toContain('Agent not found');
    expect(notFound.body).toEqual({ error: 'Agent not found' });

    expect((await failure(team('bad-key').get())).status).toBe(401);
    expect((await failure(team(READ_ONLY_TOKEN).setGuidance('Be brief.'))).status).toBe(403);
    expect((await failure(team(THROTTLED_TOKEN).get())).status).toBe(429);
    expect((await failure(team().setGuidance('x'.repeat(BODY_LIMIT + 1)))).status).toBe(413);

    const tooLong = await failure(team().setRelationshipNote('support', 'billing', 'x'.repeat(NOTE_MAX + 1)));
    expect(tooLong.status).toBe(400);
    expect(api.state.notes.size).toBe(0);

    api.state.knowledge = false;
    const noKnowledge = await failure(team().setGuidance('Be brief.'));
    expect(noKnowledge.status).toBe(409);
    expect(noKnowledge.message).toContain('Set up Knowledge');
  });
});
