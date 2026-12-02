import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

function setup() {
  const knowledge = new Knowledge({ storage: new InMemoryStore(), scopes: knowledgeMemoryScopes(), tools: true });
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (tool: string, input: Record<string, unknown>) =>
    tools[tool]!.execute!(input as never, context as never) as Promise<any>;
  const page = (input: Record<string, unknown>) => call('knowledge_page', { op: 'write', scope: 'org:acme', ...input });
  return { call, page };
}

describe('knowledge_page feedback on a path given as a root page name', () => {
  it('names the existing section to move a root page with a path name into', async () => {
    const { page } = setup();
    const platform = await page({ name: 'Platform', key: 'platform' });
    await page({ name: 'Areas', key: 'areas', parent: platform.page.id });

    const created = await page({ name: 'platform/areas/x' });

    expect(created.page.name).toBe('platform/areas/x');
    expect(created.warning).toContain('Section "org:acme#platform/areas" exists');
    expect(created.warning).toContain('key "x"');
  });

  it('warns on a key-shaped path name at the root even when no section matches', async () => {
    const { page } = setup();
    const created = await page({ name: 'runbooks/deploy' });
    expect(created.warning).toContain('name is only a title, not a path');
  });

  it('does not warn when the page is nested with parent and key, or for a title like "CI/CD"', async () => {
    const { page } = setup();
    const platform = await page({ name: 'Platform', key: 'platform' });
    expect(platform.warning).toBeUndefined();
    expect((await page({ name: 'Areas', key: 'areas', parent: platform.page.id })).warning).toBeUndefined();
    expect((await page({ name: 'CI/CD' })).warning).toBeUndefined();
  });
});

describe('Knowledge write feedback on unresolved links', () => {
  it('reports body links that match no page and leaves out the ones that resolve', async () => {
    const { page } = setup();
    const target = await page({ name: 'Refund policy', key: 'refund' });

    const created = await page({ name: 'Billing', body: 'See [[org:acme#refund]] and [[platform/runbooks/foo]].' });

    expect(target.unresolvedLinks).toBeUndefined();
    expect(created.unresolvedLinks).toEqual(['platform/runbooks/foo']);
    expect(created.hint).toContain('the ref a Knowledge result or pinned page shows');

    const edited = await page({ scope: undefined, page: created.page.id, body: 'See [[org:acme#refund]].' });
    expect(edited.unresolvedLinks).toBeUndefined();
  });

  it('reports note mentions that match no page', async () => {
    const { page, call } = setup();
    const billing = await page({ name: 'Billing', key: 'billing' });

    const note = await call('knowledge_note', {
      op: 'add',
      page: billing.page.id,
      text: 'Refunds follow [[org:acme#billing]], not [[policies/refund]].',
    });

    expect(note.unresolvedLinks).toEqual(['policies/refund']);
    expect(Object.values(note.note.mentions ?? {})).toHaveLength(1);
  });
});
