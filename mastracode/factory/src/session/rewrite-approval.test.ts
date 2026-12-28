import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { SourceControlStorageInMemory } from '../storage/domains/source-control/inmemory.js';
import { rewriteApprovalContext } from './rewrite-approval.js';

const post = (proposalId?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    toolCallId: 'call',
    resumeData: { action: 'approved', proposalId },
    decision: 'approve',
    proposalId,
  }),
});

describe('rewrite approval middleware', () => {
  it.each(['/api/agent-controller/code/sessions/%FF/tool-suspension', '/web/user-sessions/%FF/parked-approval'])(
    'refuses an invalid encoded session before a controller can claim it at %s',
    async path => {
      const app = new Hono();
      app.use('*', rewriteApprovalContext(undefined, new SourceControlStorageInMemory('gitlab')));
      app.post('*', c => c.text('claimed'));
      expect((await app.request(path, post())).status).toBe(400);
    },
  );

  it('lets an ordinary parked gate reach the route without depending on rewrite storage', async () => {
    const gitlab = new SourceControlStorageInMemory('gitlab');
    gitlab.sessionRepositories.listBySession = async () => {
      throw new Error('GitLab storage unavailable');
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'owner', organizationId: 'org' } as never);
      await next();
    });
    app.use('*', rewriteApprovalContext({} as never, gitlab));
    app.post('*', async c => c.json(await c.req.json()));
    const body = { decision: 'approve', toolCallId: 'gate' };
    const response = await app.request('/web/user-sessions/session/parked-approval', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  });

  it.each([undefined, 'fdbec383-e81b-4a23-8640-262b559b9cb0'])(
    'an unrelated tool can resume while GitLab storage is unavailable (proposalId %s)',
    async proposalId => {
      const gitlab = new SourceControlStorageInMemory('gitlab');
      gitlab.sessionRepositories.listBySession = async () => {
        throw new Error('GitLab storage unavailable');
      };
      const app = new Hono();
      app.use(
        '*',
        rewriteApprovalContext(undefined, gitlab, () => 'approve_invoice'),
      );
      app.post('*', async c => c.json((await c.req.json()).resumeData));
      const response = await app.request('/api/agent-controller/code/sessions/local/tool-suspension', post(proposalId));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ action: 'approved', proposalId });
    },
  );
});
