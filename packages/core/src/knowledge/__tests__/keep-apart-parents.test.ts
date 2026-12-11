import { describe, expect, it, vi } from 'vitest';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeAccessDenials, knowledgeScopeDenials } from '../access';
import { compileKnowledgeScopes, KnowledgeDeclarationError } from '../declarations';
import { readKnowledgeScopeDenials } from '../explorer-pages';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const declarations = {
  'audience:$orgId:public': {},
  'team:$orgId:$teamId': {},
  'project:$projectId': {
    belongsTo: 'team:$orgId:$teamId',
    access: [
      { principal: 'team:$orgId:$teamId', role: 'owner' as const },
      { principal: 'audience:$orgId:public', role: 'none' as const },
    ],
  },
  'ticket:$ticketId': {
    belongsTo: 'project:$projectId',
    access: [{ principal: 'project:$projectId', role: 'owner' as const }],
  },
};

describe('parent-aware scope placement', () => {
  it('places a scope without its denied optional parent', async () => {
    const storage = (await new InMemoryStore().getStore('knowledge'))!;
    await storage.init();
    const warn = vi.fn();
    const runtime = new KnowledgeScopeRuntime(
      {
        'org:$orgId': {},
        'audience:$orgId:public': {},
        'team:$teamId': {
          belongsTo: 'org:$orgId',
          access: [{ principal: 'audience:$orgId:public', role: 'none' }],
        },
        'project:$projectId': { belongsTo: 'team:$teamId' },
      },
      async () => storage,
      warn,
    );
    const project = await runtime.materializeScope('project:p1', ['org:o1', 'team:t1', 'audience:o1:public'], {
      author: 'test',
    });
    expect(project.parentId).toBeNull();
    expect(await storage.getScopesByAddress(['team:t1'])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['project:p1', 'project:p1/internal'])(
    'uses the owner placement for inherited template-child denials when requesting %s',
    async target => {
      const storage = (await new InMemoryStore().getStore('knowledge'))!;
      await storage.init();
      const runtime = new KnowledgeScopeRuntime(
        {
          ...declarations,
          'project:$projectId': {
            ...declarations['project:$projectId'],
            children: [{ name: 'internal' }],
          },
        },
        async () => storage,
        () => {},
      );
      const principals = ['team:o2:t1', 'audience:o1:public'];
      await runtime.materializeScope(target, principals, { author: 'test' });
      const children = await storage.getScopesByAddress(['project:p1/internal']);
      expect(children).toHaveLength(1);
      const explanation = await runtime.explainAccess(principals, { scope: 'project:p1/internal' });
      expect(explanation.denials).toEqual([]);
      expect(explanation.role).toBeNull();
      const compiled = compileKnowledgeScopes({
        ...declarations,
        'project:$projectId': {
          ...declarations['project:$projectId'],
          children: [{ name: 'internal' }],
        },
      });
      for (const parentAddress of ['team:o1:t1', 'invalid:parent', undefined]) {
        expect(
          knowledgeAccessDenials(compiled, principals, { address: 'project:p1/internal', parentAddress }),
        ).toHaveLength(1);
      }
      const pages = await storage.getScopesByAddress(['team:o2:t1', 'project:p1', 'project:p1/internal']);
      const graph = await readKnowledgeScopeDenials(storage, {
        pages,
        read: 'all',
        denialsFor: scope => knowledgeScopeDenials(compiled, scope),
      });
      expect(graph.find(edge => edge.target === children[0]!.id)?.principal).toBe('audience:o2:public');
    },
  );
  it.each([false, true])('requires adapter support only for guarded placement: %s', async guarded => {
    const storage = (await new InMemoryStore().getStore('knowledge'))!;
    await storage.init();
    const capabilities = storage.getCapabilities();
    vi.spyOn(storage, 'getCapabilities').mockReturnValue({ ...capabilities, supportsExpectedParent: false });
    const materialize = vi.spyOn(storage, 'materializeScope');
    const runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => storage,
      () => {},
    );
    const principals = guarded ? ['team:o2:t1', 'audience:o1:public'] : ['team:o2:t1'];
    const placement = runtime.materializeScope('project:p1', principals, { author: 'test' });
    if (guarded) {
      await expect(placement).rejects.toThrow(KnowledgeUnsupportedCapabilityError);
      expect(materialize).not.toHaveBeenCalled();
      expect(await storage.getScopesByAddress(['project:p1', 'team:o2:t1'])).toEqual([]);
    } else {
      expect((await placement).address).toBe('project:p1');
    }
  });
  it('does not report a parent denial or grant for a known-unlinked scope', async () => {
    const storage = (await new InMemoryStore().getStore('knowledge'))!;
    await storage.init();
    await storage.materializeScope({
      address: 'project:p1',
      declaration: 'project:$projectId',
      name: 'Project',
      provenance: { author: 'test' },
    });
    const runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => storage,
      () => {},
    );
    const explanation = await runtime.explainAccess(['team:o1:t1', 'audience:o1:public'], { scope: 'project:p1' });
    expect(explanation.denials).toEqual([]);
    expect(explanation.reasons).toEqual([]);
    expect(explanation.role).toBeNull();
  });

  it('refuses self grants that cannot bind a parent denial', () => {
    expect(() =>
      compileKnowledgeScopes({
        ...declarations,
        'project:$projectId': {
          ...declarations['project:$projectId'],
          access: [
            { principal: 'self', role: 'owner' },
            { principal: 'audience:$orgId:public', role: 'none' },
          ],
        },
      }),
    ).toThrow(KnowledgeDeclarationError);
  });

  it.each(['other', 'matching', 'unlinked', 'stale'] as const)(
    'filters placement candidates against their %s parent',
    async kind => {
      const storage = (await new InMemoryStore().getStore('knowledge'))!;
      await storage.init();
      const parent =
        kind === 'unlinked'
          ? null
          : (
              await storage.materializeScope({
                address: kind === 'other' ? 'team:o2:t1' : 'team:o1:t1',
                declaration: kind === 'stale' ? 'team:$oldOrgId:$teamId' : 'team:$orgId:$teamId',
                name: 'Team',
                provenance: { author: 'test' },
              })
            ).scope;
      const project = (
        await storage.materializeScope({
          address: 'project:p1',
          declaration: 'project:$projectId',
          name: 'Project',
          parentId: parent?.id,
          provenance: { author: 'test' },
        })
      ).scope;
      const runtime = new KnowledgeScopeRuntime(
        declarations,
        async () => storage,
        () => {},
      );
      if (kind === 'stale') {
        await expect(
          runtime.materializeScope('ticket:t1', ['project:p1', 'audience:o1:public'], { author: 'test' }),
        ).rejects.toThrow(KnowledgeDeclarationError);
        return;
      }
      const ticket = await runtime.materializeScope('ticket:t1', ['project:p1', 'audience:o1:public'], {
        author: 'test',
      });
      expect(ticket.parentId).toBe(kind === 'other' || kind === 'unlinked' ? project.id : null);
    },
  );

  it.each([false, true])('requests an atomic parent check only when a held principal matches: %s', async matches => {
    const storage = (await new InMemoryStore().getStore('knowledge'))!;
    await storage.init();
    const runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => storage,
      () => {},
    );
    const materialize = vi.spyOn(storage, 'materializeScope');
    const principals = matches ? ['team:o2:t1', 'audience:o1:public'] : ['team:o2:t1'];
    const project = await runtime.materializeScope('project:p1', principals, { author: 'test' });
    const input = materialize.mock.calls.find(([input]) => input.address === 'project:p1')?.[0];
    if (matches) expect(input).toHaveProperty('expectedParentId', project.parentId);
    else expect(input).not.toHaveProperty('expectedParentId');
    expect(materialize.mock.calls.find(([input]) => input.address === 'team:o2:t1')?.[0]).not.toHaveProperty(
      'expectedParentId',
    );
  });
});
