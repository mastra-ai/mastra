import { generateKeyPairSync, sign } from 'node:crypto';

/**
 * In-memory stand-in for the WorkOS HTTP API used by agent identity: agent
 * blueprints, token minting and the JWKS. Tokens are real RS256 JWTs, so the real
 * WorkOS SDK verifies them exactly as it would in production.
 */
export const CLIENT_ID = 'client_test';
export const API = 'https://api.workos.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
export function signJwt(claims: Record<string, unknown>, key = privateKey) {
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}
export function agentClaims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: API,
    aud: CLIENT_ID,
    sub: 'agent_reg_1',
    jti: 'jti_1',
    org_id: 'org_1',
    iat: now,
    exp: now + 900,
    sid: 'agent_instance_session_1',
    sub_profile: 'ai_agent',
    agent_blueprint_id: 'agent_blueprint_1',
    permissions: ['tickets:read', 'tickets:write'],
    ...overrides,
  };
}

interface Blueprint {
  id: string;
  name: string;
}

interface Session {
  id: string;
  agentBlueprintId: string;
  status: 'active' | 'revoked';
}

export function fakeWorkOSApi() {
  const blueprints: Blueprint[] = [];
  const sessions: Session[] = [];
  const calls: { seq: number; method: string; path: string; body?: any }[] = [];
  const hooks: {
    beforeCreateBlueprint?: () => Promise<void>;
    beforeMint?: () => Promise<void>;
    beforeListSessions?: () => Promise<void>;
    beforeRevokeSession?: () => Promise<void>;
    /** Next blueprint create returns 409 after inserting the blueprint, so a retry can find it. */
    conflictNextCreate?: boolean;
  } = {};
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const serializeBlueprint = (b: Blueprint) => ({
    object: 'agent_blueprint',
    id: b.id,
    name: b.name,
    description: null,
    permissions: ['tickets:read'],
    invocable_by: { role_slugs: [], organization_ids: [] },
    session_settings: { max_age_seconds: 86400, access_token_ttl_seconds: 900, refresh_token_ttl_seconds: 86400 },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const serializeSession = (session: Session) => ({
    object: 'agent_instance_session',
    id: session.id,
    agent_instance_id: 'agent_instance_1',
    status: session.status,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    revoked_at: session.status === 'revoked' ? new Date().toISOString() : null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<globalThis.Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ seq: calls.length + 1, method, path: url.pathname, body });

    if (url.pathname === `/sso/jwks/${CLIENT_ID}`) return json({ keys: [jwk] });
    if (url.pathname === '/agents/blueprints' && method === 'GET') {
      return json({ object: 'list', data: blueprints.map(serializeBlueprint), list_metadata: {} });
    }
    if (url.pathname === '/agents/blueprints' && method === 'POST') {
      if (hooks.beforeCreateBlueprint) await hooks.beforeCreateBlueprint();
      const created = { id: `agent_blueprint_${blueprints.length + 1}`, name: body.name };
      blueprints.push(created);
      if (hooks.conflictNextCreate) {
        hooks.conflictNextCreate = false;
        return json({ message: 'conflict' }, 409);
      }
      return json(serializeBlueprint(created), 201);
    }
    const bp = url.pathname.match(/^\/agents\/blueprints\/([^/]+)$/);
    if (bp && method === 'GET') {
      const found = blueprints.find(b => b.id === bp[1]);
      return found ? json(serializeBlueprint(found)) : json({ message: 'not found' }, 404);
    }
    if (/^\/agents\/blueprints\/[^/]+\/tokens$/.test(url.pathname)) {
      if (hooks.beforeMint) await hooks.beforeMint();
      const blueprintId = url.pathname.split('/')[3]!;
      const session = {
        id: `agent_instance_session_${sessions.length + 1}`,
        agentBlueprintId: blueprintId,
        status: 'active' as const,
      };
      sessions.push(session);
      return json({
        access_token: signJwt(agentClaims({ agent_blueprint_id: blueprintId, sid: session.id })),
        token_type: 'Bearer',
        expires_in: 900,
        refresh_token: 'rt_1',
        agent_instance_id: 'agent_instance_1',
        new_instance: true,
        agent_instance_session_id: session.id,
        permissions: ['tickets:read'],
      });
    }
    if (url.pathname === '/agents/sessions' && method === 'GET') {
      if (hooks.beforeListSessions) await hooks.beforeListSessions();
      const blueprintId = url.searchParams.get('agent_blueprint_id');
      const data = sessions
        .filter(session => !blueprintId || session.agentBlueprintId === blueprintId)
        .map(serializeSession);
      return json({ object: 'list', data, list_metadata: {} });
    }
    const revoke = url.pathname.match(/^\/agents\/sessions\/([^/]+)\/revoke$/);
    if (revoke && method === 'POST') {
      if (hooks.beforeRevokeSession) await hooks.beforeRevokeSession();
      const session = sessions.find(item => item.id === decodeURIComponent(revoke[1]!));
      if (!session) return json({ message: 'not found' }, 404);
      session.status = 'revoked';
      return json(serializeSession(session));
    }
    return json({ message: `unhandled ${method} ${url.pathname}` }, 500);
  };

  return { blueprints, sessions, calls, hooks, fetchImpl };
}
