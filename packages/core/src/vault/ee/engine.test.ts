import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { VaultEngine, HmacGrantSigner } from './index';
import type { VaultGrant, VaultAuditRecord } from './index';

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const store = await db.getStore('vault');
  if (!store) throw new Error('missing vault');
  const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
  const grant: VaultGrant & { credential: Extract<VaultGrant['credential'], { type: 'source' }> } = {
    ...scope,
    owner: { kind: 'user', id: 'alice' },
    hosts: ['api.example.com'],
    id: 'grant',
    label: 'test',
    createdAt: new Date(),
    credential: { type: 'source', source: 'github', params: {} },
  };
  let allowed = true;
  let resolved = 0;
  const events: VaultAuditRecord[] = [];
  const engine = new VaultEngine({
    store,
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    authorization: {
      async authorize() {
        return allowed ? { ok: true, grant } : { ok: false, reason: 'disconnected' };
      },
    },
    sources: [
      {
        id: 'github',
        async resolve() {
          return { headers: { authorization: `private-${++resolved}` }, expiresAt: new Date(Date.now() + 300000) };
        },
      },
    ],
    onAudit(event) {
      events.push(event);
      if (event.phase === 'forward') allowed = false;
    },
  });
  const token = await engine.startSession({
    ...scope,
    sessionId: 'test',
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
  });
  const request = { method: 'GET', url: new URL('https://api.example.com/user?code=sensitive') };
  return {
    engine,
    grant,
    token,
    request,
    events,
    deny() {
      allowed = false;
    },
  };
}

it('enforces live policy even on credential cache hits', async () => {
  const { engine, token, request, deny } = await setup();
  for (let i = 0; i < 2; i++)
    expect(await engine.check({ token, request })).toMatchObject({ ok: true, headers: { authorization: 'private-1' } });
  deny();
  expect(await engine.check({ token, request })).toMatchObject({ ok: false, rejection: 'policy_denied' });
  await engine.endSession({ sessionId: 'test', reason: 'closed' });
  expect(await engine.check({ token, request })).toMatchObject({ ok: false, rejection: 'inactive', detail: 'closed' });
});
it('rejects mismatched policy grants and invalid signatures', async () => {
  const { engine, token, request, grant } = await setup();
  expect(await engine.check({ token: token + 'x', request })).toMatchObject({ ok: false, status: 401 });
  for (const change of [
    { orgId: 'other' },
    { environmentId: 'dev' },
    { projectId: 'other' },
    { hosts: ['example.com'] },
    { owner: { kind: 'user', id: 'bob' } },
    { revokedAt: new Date() },
  ]) {
    const original = structuredClone(grant);
    Object.assign(grant, change);
    expect(await engine.check({ token, request })).toMatchObject({ ok: false, status: 403 });
    Object.assign(grant, original);
  }
});
it('stops dispatch when policy changes during audit and omits sensitive data', async () => {
  const { engine, token, request, events } = await setup();
  const response = await engine.fetch({ token, request: new Request(request.url) });
  expect(response.status).toBe(403);
  expect(events.map(e => e.phase)).toEqual(['forward', 'result']);
  expect(JSON.stringify(events)).not.toMatch(/sensitive|private-/);
});
