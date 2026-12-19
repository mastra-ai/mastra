import { describe, expect, it } from 'vitest';
import { knowledgeRoleOn } from '../access';
import {
  bindKnowledgePattern,
  compileKnowledgeScopes,
  KnowledgeDeclarationError,
  knowledgeMemoryScopes,
  knowledgePatternPrefix,
  knowledgeRunScopes,
  knowledgeScopeAddress,
} from '../declarations';
import { decodeKnowledgeScopeId, encodeKnowledgeScopeId } from '../index';

const scopes = {
  ...knowledgeMemoryScopes(),
  'team:$orgId:$teamId': {
    description: 'A team',
    access: [
      { principal: 'self', role: 'editor' as const },
      { principal: 'org:$orgId', role: 'viewer' as const },
    ],
    belongsTo: 'org:$orgId',
  },
  'role:$orgId:admin': { description: 'Org administrators' },
  'policy:$orgId': {
    access: [
      { principal: 'org:$orgId', role: 'viewer' as const },
      { principal: 'role:$orgId:admin', role: 'owner' as const },
    ],
  },
  'account:$orgId:$accountId': {
    access: [{ principal: 'self', role: 'editor' as const }],
    children: [{ name: 'internal', access: [{ principal: 'role:$orgId:admin', role: 'editor' as const }] }],
  },
  'feature:$orgId:$featureId': {},
  'feature:acme:a': { access: [{ principal: 'team:acme:eng', role: 'editor' as const }] },
};

describe('compileKnowledgeScopes: matching', () => {
  const compiled = compileKnowledgeScopes(scopes);

  it('binds params, each one exactly one segment', () => {
    expect(compiled.match('team:acme:support')).toMatchObject({
      declaration: 'team:$orgId:$teamId',
      params: { orgId: 'acme', teamId: 'support' },
    });
    expect(compiled.match('resource:user%3A123')).toMatchObject({
      declaration: 'resource:$resourceId',
      params: { resourceId: 'user:123' },
    });
  });

  it('never lets a param value contain a raw colon, so org:x:viewer is not an org: scope', () => {
    expect(compiled.match('resource:user:123')).toBeNull();
    expect(compiled.match('team:acme:support:emea')).toBeNull();
    expect(compiled.match('org:acme:viewer')).toBeNull();
    expect(() => knowledgeRunScopes(compiled, ['org:acme:viewer'])).toThrow(KnowledgeDeclarationError);
  });

  it('lets org:$orgId and org:$orgId:viewer be declared side by side as distinct patterns', () => {
    const both = compileKnowledgeScopes({
      'org:$orgId': {
        access: [
          { principal: 'self', role: 'editor' as const },
          { principal: 'org:$orgId:viewer', role: 'viewer' as const },
        ],
      },
      'org:$orgId:viewer': { access: [] },
    });
    expect(both.match('org:acme')?.declaration).toBe('org:$orgId');
    expect(both.match('org:acme:viewer')?.declaration).toBe('org:$orgId:viewer');
    expect(knowledgeRoleOn(both, ['org:acme:viewer'], { address: 'org:acme' })).toBe('viewer');
    expect(knowledgeRoleOn(both, ['org:acme:viewer'], { address: 'org:acme:viewer' })).toBeNull();
    expect(knowledgeRoleOn(both, ['org:globex:viewer'], { address: 'org:acme' })).toBeNull();
  });

  it('matches literal segments exactly', () => {
    expect(compiled.match('role:acme:admin')?.params).toEqual({ orgId: 'acme' });
    expect(compiled.match('role:acme:member')).toBeNull();
    expect(compiled.match('role:acme:admin:x')).toBeNull();
  });

  it('loads disjoint patterns of the same type and resolves their unique declaration', () => {
    const roles = ['admin', 'support', 'sales', 'member'];
    const multi = compileKnowledgeScopes(Object.fromEntries(roles.map(role => [`role:$orgId:${role}`, {}])));
    for (const role of roles) {
      expect(multi.match(`role:acme:${role}`)).toMatchObject({
        declaration: `role:$orgId:${role}`,
        params: { orgId: 'acme' },
      });
    }
    expect(multi.match('role:acme:admin:x')).toBeNull();
    expect(multi.match('role:acme:unknown')).toBeNull();
  });

  it('matches template children by their parent and name', () => {
    expect(compiled.match('account:acme:1/internal')).toMatchObject({
      declaration: 'account:$orgId:$accountId/internal',
      params: { orgId: 'acme', accountId: '1' },
    });
  });

  it('keeps the pattern as the declaration of a concrete address and adds its rules', () => {
    expect(compiled.match('feature:acme:a')).toMatchObject({ declaration: 'feature:$orgId:$featureId' });
  });

  it('returns null for undeclared types and empty values', () => {
    expect(compiled.match('project:x')).toBeNull();
    expect(compiled.match('team:acme:')).toBeNull();
    expect(compiled.match('team')).toBeNull();
  });
});

describe('binding params into patterns', () => {
  const compiled = compileKnowledgeScopes(scopes);
  const team = compiled.declarations.get('team:$orgId:$teamId')!.pattern;
  const account = compiled.declarations.get('account:$orgId:$accountId')!.pattern;

  it('encodes middle-segment colons without reaching another tenant', () => {
    expect(compiled.match('org:a%3Ab')!.params).toEqual({ orgId: 'a:b' });
    expect(compiled.match('org:a:b')).toBeNull();
    expect(knowledgePatternPrefix(team, { orgId: 'a:b' })).toBe('team:a%3Ab:');
    expect(bindKnowledgePattern(team, { orgId: 'a:b', teamId: 'support' })).toBe('team:a%3Ab:support');
    expect(knowledgePatternPrefix(team, { orgId: 'a' })).toBe('team:a:');
  });

  it('encodes colons in every param, final ones included', () => {
    expect(encodeKnowledgeScopeId('slack:U1/x#y%')).toBe('slack%3AU1%2Fx%23y%25');
    expect(decodeKnowledgeScopeId('slack%3AU1%2Fx%23y%25')).toBe('slack:U1/x#y%');
    expect(decodeKnowledgeScopeId('slack:U1')).toBeNull();
    expect(compiled.match(`org:${encodeKnowledgeScopeId('auth0|a:b')}`)?.params).toEqual({ orgId: 'auth0|a:b' });
    expect(bindKnowledgePattern(team, { orgId: 'a', teamId: 'b:c' })).toBe('team:a:b%3Ac');
    expect(knowledgeScopeAddress('resource:$resourceId', { resourceId: 'slack:U123' })).toBe('resource:slack%3AU123');
    expect(compiled.match('team:a:b%3Ac')?.params).toEqual({ orgId: 'a', teamId: 'b:c' });
    expect(bindKnowledgePattern(team, { orgId: 'a', teamId: 'b/c' })).toBe('team:a:b%2Fc');
    expect(knowledgePatternPrefix(account, { orgId: 'a/b' })).toBe('account:a%2Fb:');
  });

  it("doesn't match an undeclared child as a param value", () => {
    expect(compiled.match('account:acme:1/internal')!.declaration).toBe('account:$orgId:$accountId/internal');
    expect(compiled.match('account:acme:1/foo')).toBeNull();
  });

  it('takes run scopes as canonical addresses, so each scope has one spelling', () => {
    const encoded = `resource:${encodeKnowledgeScopeId('a/b:c')}`;
    expect(encoded).toBe('resource:a%2Fb%3Ac');
    expect(knowledgeRunScopes(compiled, [encoded, encoded])).toEqual([encoded]);
    for (const nonCanonical of ['resource:a/b', 'resource:a%2fb', 'resource:a%41', 'resource:a%'])
      expect(() => knowledgeRunScopes(compiled, [nonCanonical])).toThrow(KnowledgeDeclarationError);
    expect(compiled.match('resource:https%3A%2F%2Fx%2Fy%23z')?.params).toEqual({ resourceId: 'https://x/y#z' });
    expect(knowledgeScopeAddress('resource:$resourceId', { resourceId: 'https://x/y#z' })).toBe(
      'resource:https%3A%2F%2Fx%2Fy%23z',
    );
    expect(() => knowledgeRunScopes(compiled, ['resource:https://x/y#z'])).toThrow(KnowledgeDeclarationError);
  });

  it('keeps raw slash and hash out of canonical addresses, including types without children', () => {
    expect(compiled.match('team:a/b:eng')).toBeNull();
    expect(compiled.match('resource:a/b')).toBeNull();
    expect(compiled.match('resource:a#b')).toBeNull();
    expect(knowledgePatternPrefix(team, { orgId: 'a/b' })).toBe('team:a%2Fb:');
    expect(bindKnowledgePattern(account, { orgId: 'acme', accountId: 'x/internal' })).toBe('account:acme:x%2Finternal');
    expect(compiled.match('account:acme:x%2Finternal')?.compiled.child).toBeUndefined();
    expect(compiled.match('account:acme:x/y')).toBeNull();
  });

  it('provides an explicit canonical helper, never interpreting percent as an ingress escape', () => {
    expect(knowledgeScopeAddress('team:$orgId:$teamId', { orgId: 'a:b', teamId: 'c/d#e%2F' })).toBe(
      'team:a%3Ab:c%2Fd%23e%252F',
    );
    expect(() => knowledgeRunScopes(compiled, ['team:a:b:c'])).toThrow(KnowledgeDeclarationError);
    expect(() => knowledgeScopeAddress('team:$orgId:$teamId', { orgId: 'a', teamId: '' })).toThrow(
      KnowledgeDeclarationError,
    );
    expect(() => compileKnowledgeScopes({ 'org:$orgId': {}, 'org:a#b': {} })).toThrow(KnowledgeDeclarationError);
  });
});

describe('compileKnowledgeScopes: validation', () => {
  it('refuses reserved characters in literal segments, so a raw run scope cannot spell an encoded value', () => {
    for (const key of ['lit:a%2Fb:$p', 'lit:a/b:$p', 'lit:a#b:$p']) {
      expect(() => compileKnowledgeScopes({ [key]: {} }), key).toThrow(KnowledgeDeclarationError);
    }
    expect(() => compileKnowledgeScopes({ 'lit:ab:$p': {} })).not.toThrow();
  });

  it('accepts canonical escapes in concrete addresses, principals and run scopes', () => {
    const compiled = compileKnowledgeScopes({
      ...knowledgeMemoryScopes(),
      'resource:user%2F1': { access: [{ principal: 'org:a%2Fb', role: 'viewer' }] },
      'project:$projectId': {},
      'project:p1': { access: [{ principal: 'resource:user%2F1', role: 'editor' }] },
    });
    const held = knowledgeRunScopes(compiled, ['resource:user%2F1']);
    expect(held).toEqual(['resource:user%2F1']);
    expect(knowledgeRoleOn(compiled, held, { address: 'project:p1' })).toBe('editor');
    expect(
      knowledgeRoleOn(compiled, knowledgeRunScopes(compiled, ['org:a%2Fb']), { address: 'resource:user%2F1' }),
    ).toBe('viewer');
    expect(knowledgeRoleOn(compiled, ['resource:user%2F2'], { address: 'project:p1' })).toBeNull();
  });

  it('refuses overlapping patterns for one type', () => {
    expect(() => compileKnowledgeScopes({ 'team:$orgId:$teamId': {}, 'team:$a:$b': {} })).toThrow(
      KnowledgeDeclarationError,
    );
  });

  it('allows patterns of one type with different segment counts, since no value spans a colon', () => {
    expect(() => compileKnowledgeScopes({ 'role:$orgId': {}, 'role:$orgId:admin': {} })).not.toThrow();
    expect(() => compileKnowledgeScopes({ 'team:$teamId': {}, 'team:$orgId:$teamId': {} })).not.toThrow();
  });

  it('names both overlapping patterns', () => {
    for (const [left, right] of [
      ['role:$orgId:$role', 'role:$orgId:admin'],
      ['kb:$orgId:$name', 'kb:$orgId:public'],
    ]) {
      let error: unknown;
      try {
        compileKnowledgeScopes({ [left!]: {}, [right!]: {} });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(KnowledgeDeclarationError);
      expect((error as Error).message).toContain(left);
      expect((error as Error).message).toContain(right);
    }
  });

  it('refuses concrete addresses without a matching declared pattern', () => {
    expect(() => compileKnowledgeScopes({ 'role:acme:admin': {} })).toThrow(/role:acme:admin.*pattern/);
    expect(() => compileKnowledgeScopes({ 'role:$orgId:support': {}, 'role:acme:admin': {} })).toThrow(
      /role:acme:admin.*pattern/,
    );
  });

  it('refuses a rule principal of an undeclared type', () => {
    expect(() =>
      compileKnowledgeScopes({ 'team:$teamId': { access: [{ principal: 'orgg:$teamId', role: 'viewer' }] } }),
    ).toThrow(/orgg:\$teamId.*not a declared scope type/);
  });

  it('refuses a principal param the target address cannot bind', () => {
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {},
        'team:$teamId': { access: [{ principal: 'org:$orgId', role: 'viewer' }] },
      }),
    ).toThrow(/\$orgId/);
  });

  it('refuses a rule whose reach is not a prefix and suggests a fix', () => {
    expect(() =>
      compileKnowledgeScopes({
        'y:$b': {},
        'x:$a:$b': { access: [{ principal: 'y:$b', role: 'viewer' }] },
      }),
    ).toThrow(/reorder.*belongsTo/);
  });

  it('accepts a param bound through belongsTo', () => {
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {},
        'role:$orgId:admin': {},
        'resource:$resourceId': {
          belongsTo: 'org:$orgId',
          access: [{ principal: 'role:$orgId:admin', role: 'viewer' }],
        },
      }),
    ).not.toThrow();
  });

  it('refuses a belongsTo of an undeclared type', () => {
    expect(() => compileKnowledgeScopes({ 'team:$teamId': { belongsTo: 'org:$orgId' } })).toThrow(/belongsTo/);
  });

  it('refuses duplicate child names', () => {
    expect(() =>
      compileKnowledgeScopes({ 'account:$id': { children: [{ name: 'internal' }, { name: 'internal' }] } }),
    ).toThrow(/declared twice/);
  });

  it('refuses belongsTo or pages on a concrete address of a typed scope', () => {
    for (const extra of [{ belongsTo: 'org:$orgId' }, { pages: [{ key: 'k', name: 'K' }] }]) {
      expect(() => compileKnowledgeScopes({ ...knowledgeMemoryScopes(), 'org:acme': extra })).toThrow(
        /can only add displayLabel, description, access, itemTypeAccess, pinnedContext, pinnedContextPriority/,
      );
    }
    expect(() =>
      compileKnowledgeScopes({
        ...knowledgeMemoryScopes(),
        'org:acme': { description: 'Acme', pinnedContext: ['org:acme#p'] },
      }),
    ).not.toThrow();
  });

  it.each(['pages', 'children', 'unknown'])('rejects %s on a concrete child', field => {
    const child = { name: 'releases', [field]: [] };
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': { children: [{ name: 'releases' }] },
        'org:acme': { children: [child] },
      }),
    ).toThrow(`Knowledge child scope "org:acme/releases" cannot override ${field}`);
  });

  it('rejects a concrete child exclusion that would split a shared pattern grant', () => {
    expect(() =>
      compileKnowledgeScopes({
        'agent:$id': {},
        'org:$orgId': { children: [{ name: 'releases', access: [{ principal: 'agent:publisher', role: 'viewer' }] }] },
        'org:acme': { children: [{ name: 'releases', access: [{ principal: 'agent:blocked', role: 'none' }] }] },
      }),
    ).toThrow(/org:acme\/releases.*would hide only part/);
  });

  it('only overlays existing children once and preserves parent exclusions', () => {
    const pattern = { 'agent:$id': {}, 'org:$orgId': { children: [{ name: 'releases' }] } };
    const child = { name: 'releases' };
    expect(() => compileKnowledgeScopes({ ...pattern, 'org:acme': { children: [{ name: 'other' }] } })).toThrow(
      /must be declared on/,
    );
    expect(() => compileKnowledgeScopes({ ...pattern, 'org:acme': { children: [child, child] } })).toThrow(
      /declared twice/,
    );
    const compiled = compileKnowledgeScopes({
      ...pattern,
      'org:acme': {
        access: [{ principal: 'agent:blocked', role: 'none' }],
        children: [{ ...child, access: [{ principal: 'agent:publisher', role: 'editor' }] }],
      },
    });
    expect(
      knowledgeRoleOn(compiled, ['agent:publisher', 'agent:blocked'], { address: 'org:acme/releases' }),
    ).toBeNull();
  });

  it('refuses an invalid key', () => {
    expect(() => compileKnowledgeScopes({ 'Team:$x': {} })).toThrow(KnowledgeDeclarationError);
    expect(() => compileKnowledgeScopes({ 'team:': {} })).toThrow(KnowledgeDeclarationError);
  });
});

describe('knowledgeMemoryScopes', () => {
  it('declares thread, resource and org with the default roles, placement and pin priority', () => {
    const declared = knowledgeMemoryScopes();
    expect(declared['thread:$threadId']).toMatchObject({
      access: [{ principal: 'self', role: 'owner' }],
      belongsTo: 'resource:$resourceId',
    });
    expect(declared['resource:$resourceId']).toMatchObject({
      access: [{ principal: 'self', role: 'owner' }],
      belongsTo: 'org:$orgId',
    });
    expect(declared['org:$orgId']).toMatchObject({ access: [{ principal: 'self', role: 'editor' }] });
    expect(declared['thread:$threadId']!.pinnedContextPriority!).toBeGreaterThan(
      declared['resource:$resourceId']!.pinnedContextPriority!,
    );
    expect(declared['resource:$resourceId']!.pinnedContextPriority!).toBeGreaterThan(
      declared['org:$orgId']!.pinnedContextPriority!,
    );
  });

  it('renames the tenant scope, makes it append-only, or leaves it out', () => {
    expect(knowledgeMemoryScopes({ org: 'workspace:$workspaceId' })['resource:$resourceId']!.belongsTo).toBe(
      'workspace:$workspaceId',
    );
    expect(knowledgeMemoryScopes({ orgRole: 'contributor' })['org:$orgId']!.access).toEqual([
      { principal: 'self', role: 'contributor' },
    ]);
    const noOrg = knowledgeMemoryScopes({ org: false });
    expect(Object.keys(noOrg).sort()).toEqual(['resource:$resourceId', 'thread:$threadId']);
    expect(noOrg['resource:$resourceId']!.belongsTo).toBeUndefined();
  });
});

describe('compileKnowledgeScopes: pinnedContext', () => {
  const policy = {
    'org:$orgId': {},
    'policy:$orgId': { access: [{ principal: 'org:$orgId', role: 'viewer' as const }] },
    'team:$orgId:$teamId': {},
  };

  it('accepts a keyed pin whose params the holding scope binds, on patterns and concrete addresses', () => {
    expect(() =>
      compileKnowledgeScopes({
        ...policy,
        'role:$orgId:$role': { pinnedContext: ['policy:$orgId#refund-policy'] },
        'role:acme:support': { pinnedContext: ['policy:acme#refund-policy', 'policy:$orgId#returns'] },
      }),
    ).not.toThrow();
  });

  it('accepts a nested key path pin', () => {
    expect(() =>
      compileKnowledgeScopes({ ...policy, 'role:$orgId:$role': { pinnedContext: ['policy:$orgId#policies/refund'] } }),
    ).not.toThrow();
  });

  it('refuses a pin with a param the holding scope cannot bind', () => {
    expect(() =>
      compileKnowledgeScopes({ ...policy, 'role:$orgId:$role': { pinnedContext: ['team:$orgId:$teamId#refund'] } }),
    ).toThrow(/uses \$teamId, which "role:\$orgId:\$role" can't bind/);
    expect(() =>
      compileKnowledgeScopes({
        ...policy,
        'role:$orgId:$role': {},
        'role:acme:support': { pinnedContext: ['team:$orgId:$teamId#refund'] },
      }),
    ).toThrow(/uses \$teamId/);
  });

  it('refuses a pin that is a name or has no key, and one on an undeclared type', () => {
    for (const ref of ['Refund Policy', 'policy:$orgId#', '#refund', 'policy:$orgId#a#b', 'policy:$orgId#/']) {
      expect(() => compileKnowledgeScopes({ ...policy, 'role:$orgId:$role': { pinnedContext: [ref] } })).toThrow(
        /must be "<scope>#<key>\[\/<key>…\]"/,
      );
    }
    expect(() =>
      compileKnowledgeScopes({ ...policy, 'role:$orgId:$role': { pinnedContext: ['handbook:$orgId#intro'] } }),
    ).toThrow(/undeclared scope type/);
  });
});

describe('compileKnowledgeScopes: page templates', () => {
  it('accepts nested templates whose keys repeat only under different parents', () => {
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {
          pages: [
            { key: 'policies', name: 'Policies', pages: [{ key: 'refund', name: 'Refund policy' }] },
            { key: 'handbook', name: 'Handbook', pages: [{ key: 'refund', name: 'Refund section' }] },
          ],
        },
      }),
    ).not.toThrow();
  });

  it('refuses a template key containing "/", "#" or "%", at any depth', () => {
    for (const key of ['policies/refund', 'a#b', '50%', '']) {
      expect(() => compileKnowledgeScopes({ 'org:$orgId': { pages: [{ key, name: 'Bad' }] } })).toThrow(
        KnowledgeDeclarationError,
      );
      expect(() =>
        compileKnowledgeScopes({
          'org:$orgId': { pages: [{ key: 'policies', name: 'Policies', pages: [{ key, name: 'Bad' }] }] },
        }),
      ).toThrow(/Knowledge page key/);
    }
  });

  it('refuses the same template key twice under one parent', () => {
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {
          pages: [
            { key: 'refund', name: 'A' },
            { key: 'refund', name: 'B' },
          ],
        },
      }),
    ).toThrow(/"refund" on "org:\$orgId" is declared twice under the scope/);
    expect(() =>
      compileKnowledgeScopes({
        'org:$orgId': {
          pages: [
            {
              key: 'policies',
              name: 'P',
              pages: [
                { key: 'refund', name: 'A' },
                { key: 'refund', name: 'B' },
              ],
            },
          ],
        },
      }),
    ).toThrow(/declared twice under "policies"/);
  });
});
