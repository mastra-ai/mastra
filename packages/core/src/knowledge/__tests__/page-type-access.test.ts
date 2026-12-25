import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { compileKnowledgeScopes, knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

const scope = 'org:west';
const scopes = {
  ...knowledgeMemoryScopes(),
  'admin:$orgId': {},
  'blocked:$orgId': {},
  'guest:$orgId': {},
  'org:$orgId': {
    exclusive: true,
    access: [
      { principal: 'self', role: 'editor' as const },
      { principal: 'admin:$orgId', role: 'owner' as const },
      { principal: 'guest:$orgId', role: 'viewer' as const },
      { principal: 'blocked:$orgId', role: 'none' as const },
    ],
    pageTypeAccess: {
      'records:ticket': {
        access: [
          { principal: 'self', role: 'viewer' as const },
          { principal: 'guest:$orgId', role: 'owner' as const },
        ],
      },
      'records:sealed': { inheritAccess: false, access: [] },
    },
  },
};
async function fixture(type = 'ticket') {
  const storage = new InMemoryStore();
  const kb = new Knowledge({
    storage,
    scopes,
    tools: true,
    propertySchemas: {
      records: {
        types: {
          ticket: { label: 'Ticket' },
          sealed: { label: 'Sealed' },
          secret: { sensitive: true, label: 'Secret' },
        },
      },
    },
  });
  const { page } = await kb.upsertPage({
    scope,
    name: 'Report',
    path: 'report',
    schema: 'records',
    type,
    body: 'original',
  });
  const tools = kb.createTools();
  const read = (held: string[], ref = page.id) =>
    tools.knowledge_read!.execute!({ page: ref } as never, agentRunContext('sam', held) as never);
  const edit = (held: string[]) =>
    tools.knowledge_page!.execute!(
      { op: 'write', page: page.id, body: 'changed' } as never,
      agentRunContext('sam', held) as never,
    );
  const current = async () => (await kb.getStorage()).getPage({ id: page.id, read: 'all' });
  return { read, edit, current, page, tools, storage };
}

describe('qualified page access', () => {
  it('replaces matching grants without promoting a viewer and inherits the admin grant', async () => {
    const { read, edit, current, page, tools } = await fixture();
    for (const held of [[scope], ['guest:west']]) {
      await expect(read(held)).resolves.toMatchObject({ page: { body: 'original' } });
      await expect(edit(held)).rejects.toThrow(/access|editor/);
    }
    await expect(
      tools.knowledge_page!.execute!(
        { op: 'write', scope, name: 'Folder/Leaf', schema: 'records', type: 'ticket' } as never,
        agentRunContext('sam', [scope]) as never,
      ),
    ).rejects.toThrow(/access/);
    await expect(read([scope], scope + '#Folder')).rejects.toThrow();
    expect(await current()).toEqual(page);
    await edit(['admin:west']);
    expect((await current())?.body).toBe('changed');
  });
  it('keeps unlisted sensitive types owner-only and closes when the schema disappears', async () => {
    const { read, storage, page } = await fixture('secret');
    for (const ref of [page.id, 'Report', scope + '#report'])
      await expect(read([scope], ref)).rejects.toThrow(/not found|No Knowledge page/i);
    await expect(read(['admin:west'])).resolves.toMatchObject({ page: { body: 'original' } });
    const other = new Knowledge({ storage, scopes, tools: true });
    await expect(
      other.createTools().knowledge_read!.execute!(
        { page: page.id } as never,
        agentRunContext('sam', ['admin:west']) as never,
      ),
    ).rejects.toThrow(/not found|No Knowledge page/i);
  });
  it('seals even against scope owners without affecting trusted reads', async () => {
    const { read, current } = await fixture('sealed');
    await expect(read(['admin:west'])).rejects.toThrow(/not found|No Knowledge page/i);
    expect((await current())?.body).toBe('original');
  });
  it('honors none and refuses exclusive conflicts before applying type rules', async () => {
    const { read } = await fixture();
    await expect(read(['blocked:west', 'admin:west'])).rejects.toThrow(/not found|No Knowledge page/i);
    await expect(read([scope, 'org:east'])).rejects.toThrow(/exclusive/i);
  });
  it.each(['ticket', '*:ticket', 'records:*', 'records:ticket:other', 'a/b/c:t'])('rejects %s', key => {
    expect(() => compileKnowledgeScopes({ 'org:$orgId': { pageTypeAccess: { [key]: { access: [] } } } })).toThrow(
      /pageTypeAccess/,
    );
  });
  it('rejects unknown principals', () => {
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {
          pageTypeAccess: { 'records:ticket': { access: [{ principal: 'missing:$orgId', role: 'viewer' }] } },
        },
      }),
    ).toThrow(/missing/);
  });
});
