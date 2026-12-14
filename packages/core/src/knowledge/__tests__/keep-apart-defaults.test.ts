import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { KnowledgeExclusiveScopeError, assertKnowledgeExclusive } from '../access';
import { knowledgePersonaScopes } from '../agent-scopes';
import { compileKnowledgeScopes, knowledgeMemoryScopes } from '../declarations';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const declarations = { ...knowledgeMemoryScopes(), ...knowledgePersonaScopes() };
const compiled = compileKnowledgeScopes(declarations);
const check = (principals: string[]) => () => assertKnowledgeExclusive(compiled, principals);

describe('keep-apart: built-in exclusive defaults', () => {
  it.each([
    [['resource:u1', 'thread:t1', 'thread:t2']],
    [['agent:a', 'agent:a:user:u1', 'agent:a:org:acme']],
    [['resource:u1', 'agent:a:user:u1', 'agent:a']],
    [['agent:persona:role:support', 'agent:persona:team:eu']],
    [['agent:persona:role:support', 'agent:persona:role:billing']],
    [['agent:persona:role:support:user:u1', 'agent:persona:team:eu', 'resource:u1']],
  ])('allows %j', principals => {
    expect(check(principals)).not.toThrow();
  });

  it.each([
    [['resource:u1', 'resource:u2']],
    [['agent:a', 'agent:b:user:u1']],
    [['agent:a:org:acme', 'agent:b']],
    [['agent:a:user:u1', 'agent:a:user:u2']],
    [['resource:u1', 'agent:a:user:u2']],
    [['agent:persona:role:support:user:u1', 'agent:persona:role:support:user:u2']],
  ])('refuses %j', principals => {
    expect(check(principals)).toThrow(KnowledgeExclusiveScopeError);
  });

  it('opts out by overriding one declaration', () => {
    const memory = knowledgeMemoryScopes();
    const open = compileKnowledgeScopes({
      ...memory,
      'resource:$resourceId': { ...memory['resource:$resourceId'], exclusive: undefined },
    });
    expect(() => assertKnowledgeExclusive(open, ['resource:u1', 'resource:u2'])).not.toThrow();
  });

  it('still defers resource scopes, so a write run that writes nothing creates no scope rows', async () => {
    const store = (await new InMemoryStore().getStore('knowledge'))!;
    await store.init();
    const runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => store,
      () => {},
    );
    expect(runtime.defersOnWrite('resource:u1')).toBe(true);
    expect(runtime.defersOnWrite('thread:t1')).toBe(true);

    await runtime.materializeScopes(
      ['resource:u1', 'thread:t1'],
      ['resource:u1', 'thread:t1'],
      {
        author: 'agent:a',
      },
      { deferOnWrite: true },
    );

    expect(await store.getScopesByAddress(['resource:u1', 'thread:t1'])).toEqual([]);
  });
});
