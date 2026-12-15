import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, KnowledgeImporter, KnowledgeOwnerTransport, knowledgeOwnerEndpoint } from '../index';
import type { KnowledgeOwnerTicket } from '../index';

async function setup() {
  const scope = 'org:acme';
  const transport = new KnowledgeOwnerTransport();
  const local = vi.fn(async () => 'local'),
    remote = vi.fn(async () => 'remote');
  function source(execute: typeof local) {
    class Source extends KnowledgeImporter({ id: 'mail', label: 'Mail' }) {
      readonly actions = {
        reply: {
          description: 'Reply',
          revision: 'v1',
          inputSchema: z.object({}),
          outputSchema: z.string(),
          timeoutMs: 5000,
          execute,
        },
      };
      async import() {}
    }
    return new Source({ id: 'mail-local', target: `${scope}#thread` });
  }
  const storage = new InMemoryStore();
  const config = {
    storage,
    scopes: { 'org:$orgId': { access: [{ principal: 'self', role: 'owner' as const }] } },
    tools: true,
    importers: [source(local)],
  };
  const kb = new Knowledge({ ...config, ownerTransport: transport });
  const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
  const spec = { instanceId: 'mail-local', definition: 'mail/reply', revision: 'v1', pageId: page.id };
  const updated = await kb.bindAction({ ...spec, owner: 'desk', minimumRole: 'viewer', expectedVersion: page.version });
  const cap = { ...spec, id: updated.actionBindings![0]!.id };
  const call = (service = kb) =>
    service.createTools({ principals: [scope] }).knowledge_call!.execute!(
      { ref: page.id, args: {}, reason: 'Preview' },
      {},
    );
  function connect(change: (ticket: KnowledgeOwnerTicket) => KnowledgeOwnerTicket = t => t) {
    const link = transport.connect('desk', async ticket => endpoint(change(ticket)));
    const endpoint = knowledgeOwnerEndpoint('desk', link.generation, [cap], [source(remote)], link.redeem);
    return link;
  }
  return { call, local, remote, connect, plain: new Knowledge(config), transport };
}

it('requires the designated channel even with the same implementation available locally', async () => {
  const { call, local, remote, connect, plain } = await setup();
  expect(await call(plain)).toMatchObject({ code: 'unavailable' });
  const link = connect();
  expect(await call()).toMatchObject({ status: 'success', result: 'remote' });
  link.disconnect();
  expect(await call()).toMatchObject({ code: 'unavailable' });
  expect(remote).toHaveBeenCalledTimes(1);
  expect(local).not.toHaveBeenCalled();
});
it.each(['generation', 'binding', 'revision', 'deadline', 'owner'])(
  'rejects wrong %s before execution',
  async field => {
    const { call, local, remote, connect } = await setup();
    connect(t => {
      if (field === 'deadline') t.deadline = 0;
      else if (field === 'binding') t.capability.id = 'other';
      else if (field === 'revision') t.capability.revision = 'v2';
      else if (field === 'generation') t.generation = 'stale';
      else t.owner = 'other';
      return t;
    });
    expect(await call()).toMatchObject({ code: 'unavailable' });
    expect(remote).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  },
);
it('rejects replay and fences a replaced channel even if it claims success', async () => {
  const { call, local, transport } = await setup();
  let issued = false;
  const link = transport.connect('desk', async t => {
    await link.redeem(t);
    issued = true;
    await expect(link.redeem(t)).rejects.toThrow();
    transport.connect('desk', async () => 'other');
    return 'stale';
  });
  expect(await call()).toMatchObject({ code: 'unavailable' });
  expect(issued).toBe(true);
  expect(local).not.toHaveBeenCalled();
});
