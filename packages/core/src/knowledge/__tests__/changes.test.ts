import { describe, expect, it, vi } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { ConsoleLogger } from '../../logger';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { unwrapKnowledgeStorage } from '../changes';
import type { KnowledgeChangeEvent } from '../changes';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const memory = knowledgeMemoryScopes();

function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    id: 'kb',
    storage,
    tools: true,
    pinnedContext: true,
    scopes: {
      ...memory,
      'org:$orgId': {
        ...memory['org:$orgId'],
        displayLabel: 'Organization',
        access: [{ principal: 'self', role: 'owner' }],
        children: [{ name: 'internal', displayLabel: 'Internal', description: 'Staff only.' }],
      },
    },
  });
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (tool: string, input: Record<string, unknown>) =>
    tools[tool]!.execute!(input as never, context as never) as Promise<any>;
  const events: KnowledgeChangeEvent[] = [];
  const unsubscribe = knowledge.onChange(event => events.push(event));
  const summary = () => events.map(({ kind, op }) => `${kind}:${op}`);
  return { storage, knowledge, call, events, summary, unsubscribe };
}

describe('Knowledge change events', () => {
  it('reports scope retirement only after its transaction commits', async () => {
    const { knowledge, events } = setup();
    const store = await knowledge.getStorage();
    const scope = (
      await store.materializeScope({
        address: 'org:empty',
        declaration: 'org:$orgId',
        name: 'Empty',
        provenance: { author: 'host' },
      })
    ).scope;
    events.length = 0;
    await expect(
      store.transaction(async tx => {
        await tx.retireScope({ id: scope.id, expectedVersion: scope.version, deletedBy: 'host' });
        expect(events).toEqual([]);
        throw new Error('undo retirement');
      }),
    ).rejects.toThrow('undo retirement');
    expect(events).toEqual([]);
    await store.transaction(async tx => {
      await tx.retireScope({ id: scope.id, expectedVersion: scope.version, deletedBy: 'host' });
      expect(events).toEqual([]);
    });
    expect(events).toMatchObject([{ kind: 'page', op: 'delete', pageId: scope.id, scopeId: scope.id }]);
    expect(events).toHaveLength(1);
  });
  it('reports every committed tool write, after it commits, with ids only', async () => {
    const { call, events, summary } = setup();
    const created = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    expect(summary()).toContain('scope:create');
    expect(events.at(-1)).toMatchObject({
      knowledgeId: 'kb',
      kind: 'page',
      op: 'create',
      pageId: created.page.id,
      scopeId: events.find(event => event.kind === 'scope')!.pageId,
    });
    expect(events.at(-1)!.at).toBeInstanceOf(Date);

    events.length = 0;
    await call('knowledge_page', { op: 'write', page: created.page.id, body: 'Invoices go out monthly.' });
    const note = await call('knowledge_note', { op: 'add', page: 'Billing', scope: ['org:acme'], text: 'Net 30.' });
    await call('knowledge_pin', { op: 'pin', page: created.page.id, audience: ['org:acme'] });
    await call('knowledge_pin', { op: 'unpin', page: created.page.id, audience: ['org:acme'] });
    await call('knowledge_note', { op: 'remove', note: note.note.id });
    const target = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Finance', key: 'finance' });
    await call('knowledge_page', { op: 'merge', page: created.page.id, into: target.page.id });
    expect(summary()).toEqual([
      'page:update',
      'note:add',
      'pin:add',
      'pin:remove',
      'note:remove',
      'page:create',
      'page:merge',
    ]);
    expect(events[1]).toMatchObject({ kind: 'note', pageId: created.page.id, noteId: note.note.id });
    expect(events.at(-1)).toMatchObject({ pageId: target.page.id, sourceId: created.page.id });
  });

  it('reports host writes through getStorage(), but not a scope that already existed', async () => {
    const { knowledge, call, summary, events } = setup();
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    events.length = 0;
    await call('knowledge_search', { query: 'billing' });
    expect(events).toEqual([]);
    const store = await knowledge.getStorage();
    const scope = (await store.getScopesByAddress(['org:acme']))[0]!;
    await store.createPage({ scopeId: scope.id, parentId: scope.id, name: 'Host page', createdBy: 'host' } as never);
    expect(summary()).toEqual(['page:create']);
  });

  it('reports writes in a getStorage() transaction once it commits, and none it rolled back', async () => {
    const { knowledge, call, events, summary } = setup();
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    events.length = 0;
    const store = await knowledge.getStorage();
    const scope = (await store.getScopesByAddress(['org:acme']))[0]!;
    const create = (tx: typeof store, name: string) =>
      tx.createPage({ parentId: scope.id, name, provenance: { author: 'host' } });

    let seenInside: string[] = ['not run'];
    const committed = await store.transaction(async tx => {
      const page = await create(tx, 'Committed');
      seenInside = summary();
      return page;
    });
    expect(seenInside).toEqual([]);
    expect(events).toMatchObject([{ kind: 'page', op: 'create', pageId: committed.id, scopeId: scope.id }]);

    events.length = 0;
    await expect(
      store.transaction(async tx => {
        await create(tx, 'Rolled back');
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');
    expect(events).toEqual([]);

    let innerId = '';
    const outer = await store.transaction(async tx => {
      const page = await create(tx, 'Outer');
      await tx
        .transaction(async inner => {
          innerId = (await create(inner, 'Inner')).id;
          throw new Error('undo inner');
        })
        .catch(() => {});
      return page;
    });
    expect(events).toMatchObject([{ kind: 'page', op: 'create', pageId: outer.id }]);
    expect(events).toHaveLength(1);
    expect(innerId).not.toBe('');
    expect(await store.getPage({ id: innerId, read: 'all' })).toBeNull();

    // The importer sink opens savepoints but keeps writing through the outer view.
    events.length = 0;
    let undoneId = '';
    let keptId = '';
    const outerAgain = await store.transaction(async tx => {
      await tx
        .transaction(async () => {
          undoneId = (await create(tx, 'Undone through outer')).id;
          throw new Error('undo savepoint');
        })
        .catch(() => {});
      await tx.transaction(async () => {
        keptId = (await create(tx, 'Kept through outer')).id;
      });
      return create(tx, 'Outer again');
    });
    expect(await store.getPage({ id: undoneId, read: 'all' })).toBeNull();
    expect(events.map(event => event.kind === 'page' && event.pageId)).toEqual([keptId, outerAgain.id]);

    // A write through an outer view belongs to the innermost transaction open anywhere in the chain,
    // including one opened from a nested view.
    events.length = 0;
    let deepUndoneId = '';
    const outerDeep = await store.transaction(async tx => {
      await tx.transaction(async middle => {
        await middle
          .transaction(async () => {
            deepUndoneId = (await create(tx, 'Undone in the innermost')).id;
            throw new Error('undo innermost');
          })
          .catch(() => {});
      });
      return create(tx, 'Outer deep');
    });
    expect(deepUndoneId).not.toBe('');
    expect(await store.getPage({ id: deepUndoneId, read: 'all' })).toBeNull();
    expect(events.map(event => event.kind === 'page' && event.pageId)).toEqual([outerDeep.id]);
  });

  it('reports only the attempt that committed when the store retries a transaction', async () => {
    const { knowledge, call, events } = setup();
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    events.length = 0;
    const store = await knowledge.getStorage();
    const scope = (await store.getScopesByAddress(['org:acme']))[0]!;
    // Like LibSQL on a lock error: run the operation once in a transaction that rolls back, then again.
    const raw = unwrapKnowledgeStorage(store);
    const transaction = raw.transaction.bind(raw);
    vi.spyOn(raw, 'transaction').mockImplementation(async (operation, ...rest) => {
      await transaction(
        async tx => {
          await operation(tx);
          throw new Error('database is locked');
        },
        ...rest,
      ).catch(() => {});
      return transaction(operation, ...rest);
    });

    const ids: string[] = [];
    await store.transaction(async tx => {
      ids.push((await tx.createPage({ parentId: scope.id, name: 'Retried', provenance: { author: 'host' } })).id);
    });

    expect(ids).toHaveLength(2);
    expect(await store.getPage({ id: ids[0]!, read: 'all' })).toBeNull();
    expect(events).toMatchObject([{ kind: 'page', op: 'create', pageId: ids[1] }]);
    expect(events).toHaveLength(1);
  });

  it('says where a moved or merged-away page was before', async () => {
    const { call, events } = setup();
    const billing = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    const finance = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Finance', key: 'finance' });
    const orgScope = events.find(event => event.kind === 'scope')!.pageId;
    events.length = 0;
    await call('knowledge_page', { op: 'move', page: billing.page.id, scope: 'resource:u-1' });
    await call('knowledge_page', { op: 'merge', page: billing.page.id, into: finance.page.id });
    const [move, merge] = events.filter(event => event.kind === 'page');
    expect(move).toMatchObject({ op: 'move', pageId: billing.page.id, fromScopeId: orgScope });
    expect(move).not.toMatchObject({ scopeId: orgScope });
    expect(merge).toMatchObject({
      op: 'merge',
      pageId: finance.page.id,
      sourceId: billing.page.id,
      scopeId: orgScope,
      fromScopeId: (move as { scopeId: string }).scopeId,
    });
  });

  it('never fails a committed write when the event cannot be described', async () => {
    const { knowledge, events } = setup();
    const error = vi.spyOn(ConsoleLogger.prototype, 'error').mockImplementation(() => {});
    const store = await knowledge.getStorage();
    const raw = Object.getPrototypeOf(store) as { updatePage: (...args: unknown[]) => Promise<unknown> };
    const update = vi.spyOn(raw, 'updatePage').mockResolvedValue(undefined);
    await expect(store.updatePage({ id: 'p', expectedVersion: 1, updatedBy: 'host' } as never)).resolves.toBe(
      undefined,
    );
    expect(events).toEqual([]);
    expect(error).toHaveBeenCalledWith('Knowledge change event failed after a committed write', expect.anything());
    update.mockRestore();
    error.mockRestore();
  });

  it('stops after unsubscribe, and a throwing listener neither fails the write nor stops others', async () => {
    const { knowledge, call, events, unsubscribe } = setup();
    const error = vi.spyOn(ConsoleLogger.prototype, 'error').mockImplementation(() => {});
    knowledge.onChange(() => {
      throw new Error('listener broke');
    });
    await expect(
      call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' }),
    ).resolves.toBeTruthy();
    expect(events.length).toBeGreaterThan(0);
    expect(error).toHaveBeenCalled();
    unsubscribe();
    events.length = 0;
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Other', key: 'other' });
    expect(events).toEqual([]);
    error.mockRestore();
  });

  it('does not see writes on a store obtained outside the Knowledge instance', async () => {
    const { storage, call, events } = setup();
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Billing', key: 'billing' });
    events.length = 0;
    const raw = (await storage.getStore('knowledge'))!;
    const scope = (await raw.getScopesByAddress(['org:acme']))[0]!;
    await raw.createPage({ scopeId: scope.id, parentId: scope.id, name: 'Direct', createdBy: 'host' } as never);
    expect(events).toEqual([]);
  });
});

describe('Knowledge scopeDeclaration', () => {
  it('returns display fields for declarations and template children, without access rules', () => {
    const { knowledge } = setup();
    const org = knowledge.scopeDeclaration('org:$orgId');
    expect(org).toMatchObject({
      key: 'org:$orgId',
      displayLabel: 'Organization',
      children: [
        { key: 'org:$orgId/internal', name: 'internal', displayLabel: 'Internal', description: 'Staff only.' },
      ],
    });
    expect(org).not.toHaveProperty('access');
    expect(knowledge.scopeDeclaration('org:$orgId/internal')).toMatchObject({
      key: 'org:$orgId/internal',
      displayLabel: 'Internal',
      children: [],
    });
    expect(knowledge.scopeDeclaration('team:$teamId')).toBeUndefined();
  });
});

describe('Knowledge scopeLabel', () => {
  it("fills a label's params from the address, for patterns, template children and concrete addresses", () => {
    const knowledge = new Knowledge({
      id: 'kb',
      storage: new InMemoryStore(),
      scopes: {
        'policy:$orgId:$teamId': {
          displayLabel: '$teamId policy at $orgId ($unknown $toString)',
          children: [{ name: 'drafts', displayLabel: '$teamId drafts' }, { name: 'archive' }],
        },
        'policy:globex:sales': { displayLabel: 'Globex sales' },
        'user:$userId': {},
      },
    });
    expect(knowledge.scopeLabel('policy:acme:support')).toBe('support policy at acme ($unknown $toString)');
    expect(knowledge.scopeLabel('policy:acme:a%2Fb')).toBe('a/b policy at acme ($unknown $toString)');
    expect(knowledge.scopeLabel('policy:acme:support/drafts')).toBe('support drafts');
    expect(knowledge.scopeLabel('policy:globex:sales')).toBe('Globex sales');
    expect(knowledge.scopeLabel('policy:acme:support/archive')).toBeUndefined();
    expect(knowledge.scopeLabel('user:u-1')).toBeUndefined();
    expect(knowledge.scopeLabel('team:t-1')).toBeUndefined();
  });
});
