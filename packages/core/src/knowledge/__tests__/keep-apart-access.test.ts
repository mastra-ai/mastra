import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { KnowledgeExclusiveScopeError, knowledgeRoleOn, knowledgeScopeDenials } from '../access';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { compileKnowledgeScopes, knowledgeMemoryScopes } from '../declarations';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const provenance = { author: 'agent:alex', sourceThreadId: 't1' };

const declarations: KnowledgeScopeDeclarations = {
  ...knowledgeMemoryScopes(),
  'audience:$orgId:public': {},
  'agent:$agentId': {},
  'agent:$agentId:user:$resourceId': {},
  'role:$orgId:hr': {},
  'team:$orgId:$teamId': {
    access: [
      { principal: 'self', role: 'owner' },
      { principal: 'org:$orgId', role: 'editor' },
      { principal: 'audience:$orgId:public', role: 'none' },
    ],
  },
  'hr:$orgId:cases': {
    access: [
      { principal: 'role:$orgId:hr', role: 'editor' },
      { principal: 'agent:$agentId', role: 'none' },
    ],
    children: [{ name: 'notes', access: [{ principal: 'role:$orgId:hr', role: 'viewer' }] }],
  },
  'client:$orgId:$clientId': {
    access: [{ principal: 'self', role: 'editor' }],
    exclusive: true,
    children: [{ name: 'details', access: [{ principal: 'self', role: 'editor' }] }],
  },
  'faq:$orgId': {
    access: [
      { principal: 'audience:$orgId:public', role: 'viewer' },
      { principal: 'org:$orgId', role: 'editor' },
    ],
  },
};

const compiled = compileKnowledgeScopes(declarations);

describe('keep-apart: none rules at access time', () => {
  it('none beats self owner and an explicit editor grant', () => {
    expect(knowledgeRoleOn(compiled, ['team:acme:eng'], { address: 'team:acme:eng' })).toBe('owner');
    expect(knowledgeRoleOn(compiled, ['org:acme'], { address: 'team:acme:eng' })).toBe('editor');
    expect(
      knowledgeRoleOn(compiled, ['team:acme:eng', 'org:acme', 'audience:acme:public'], { address: 'team:acme:eng' }),
    ).toBeNull();
    // A denial binds the scope's own params: another org's public audience changes nothing.
    expect(knowledgeRoleOn(compiled, ['org:acme', 'audience:globex:public'], { address: 'team:acme:eng' })).toBe(
      'editor',
    );
  });

  it('wildcard params deny every value of one identity form, and only that form', () => {
    for (const agent of ['agent:a', 'agent:b']) {
      expect(knowledgeRoleOn(compiled, ['role:acme:hr', agent], { address: 'hr:acme:cases' })).toBeNull();
    }
    expect(knowledgeRoleOn(compiled, ['role:acme:hr', 'agent:a:user:u1'], { address: 'hr:acme:cases' })).toBe('editor');
  });

  it('child scopes inherit the parent none rule', () => {
    expect(knowledgeRoleOn(compiled, ['role:acme:hr'], { address: 'hr:acme:cases/notes' })).toBe('viewer');
    expect(knowledgeRoleOn(compiled, ['role:acme:hr', 'agent:a'], { address: 'hr:acme:cases/notes' })).toBeNull();
  });

  it('scopeDenials lists bound principals, wildcards left as $name, with where they are declared', () => {
    expect(knowledgeScopeDenials(compiled, { address: 'team:acme:eng' })).toEqual([
      { principal: 'audience:acme:public', declaredOn: 'team:$orgId:$teamId' },
    ]);
    expect(knowledgeScopeDenials(compiled, { address: 'hr:acme:cases/notes' })).toEqual([
      { principal: 'agent:$agentId', declaredOn: 'hr:$orgId:cases' },
    ]);
    expect(knowledgeScopeDenials(compiled, { address: 'faq:acme' })).toEqual([]);
  });
});

describe('keep-apart: runtime', () => {
  let store: KnowledgeStorage;
  let runtime: KnowledgeScopeRuntime;

  beforeEach(async () => {
    store = (await new InMemoryStore().getStore('knowledge'))!;
    await store.init();
    runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => store,
      () => {},
    );
  });

  it('hides a denied scope from reads, and the same run without the denied principal reads it', async () => {
    const team = await runtime.materializeScope('team:acme:eng', ['team:acme:eng'], provenance);
    const page = await store.createPage({ parentId: team.id, name: 'Runbook', provenance });
    const denied = await runtime.readScopeFor(['org:acme', 'audience:acme:public']);
    expect(await store.getPage({ id: page.id, read: denied })).toBeNull();
    // Principal-omission control: the same caller without the audience principal reads the team.
    const allowed = await runtime.readScopeFor(['org:acme']);
    expect(await store.getPage({ id: page.id, read: allowed })).not.toBeNull();
  });

  it('explainAccess reports denied with the matched principal and rule', async () => {
    await runtime.materializeScope('team:acme:eng', ['team:acme:eng'], provenance);
    const denied = await runtime.explainAccess(['team:acme:eng', 'audience:acme:public'], { scope: 'team:acme:eng' });
    expect(denied.role).toBeNull();
    expect(denied.reason).toBe('denied');
    expect(denied.denials).toEqual([
      { principal: 'audience:acme:public', rule: 'audience:$orgId:public', declaredOn: 'team:$orgId:$teamId' },
    ]);
    expect(denied.reasons.map(reason => reason.principal)).toEqual(['team:acme:eng']);

    const noRule = await runtime.explainAccess(['org:acme'], { scope: 'hr:acme:cases' });
    expect(noRule).toMatchObject({ role: null, reason: 'no-rule', denials: [] });

    const child = await runtime.explainAccess(['role:acme:hr', 'agent:a'], { scope: 'hr:acme:cases/notes' });
    expect(child).toMatchObject({ role: null, reason: 'denied' });
    expect(child.denials).toEqual([{ principal: 'agent:a', rule: 'agent:$agentId', declaredOn: 'hr:$orgId:cases' }]);
  });

  it('allows one client with its children and refuses two clients', async () => {
    await expect(runtime.readScopeFor(['org:acme', 'client:acme:a'])).resolves.toBeDefined();
    await expect(runtime.readScopeFor(['client:acme:a', 'client:acme:a/details'])).resolves.toBeDefined();
    for (const principals of [
      ['client:acme:a', 'client:acme:b'],
      ['client:acme:a/details', 'client:acme:b/details'],
      ['client:acme:a', 'client:acme:b/details'],
    ]) {
      const error = await runtime.readScopeFor(principals).catch(e => e);
      expect(error).toBeInstanceOf(KnowledgeExclusiveScopeError);
      expect(error.name).toBe('KnowledgeExclusiveScopeError');
      expect(error.group).toEqual(['orgId', 'clientId']);
      expect(error.addresses).toEqual(principals);
    }
  });

  it('refuses two exclusive keys before any page or scope read', async () => {
    await runtime.resolve();
    const calls: string[] = [];
    const spied = new Proxy(store, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push(String(key));
          return value.apply(target, args);
        };
      },
    });
    const spiedRuntime = new KnowledgeScopeRuntime(
      declarations,
      async () => spied,
      () => {},
    );
    await spiedRuntime.resolve();
    calls.length = 0;
    const two = ['client:acme:a', 'client:acme:b'];
    await expect(spiedRuntime.readScopeFor(two)).rejects.toBeInstanceOf(KnowledgeExclusiveScopeError);
    await expect(spiedRuntime.explainAccess(two, { scope: 'client:acme:a' })).rejects.toBeInstanceOf(
      KnowledgeExclusiveScopeError,
    );
    await expect(spiedRuntime.materializeScope('client:acme:a', two, provenance)).rejects.toBeInstanceOf(
      KnowledgeExclusiveScopeError,
    );
    expect(calls.filter(call => !/declaration/i.test(call))).toEqual([]);
  });
});
