import { describe, expect, it } from 'vitest';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { compileKnowledgeScopes, KnowledgeDeclarationError, knowledgeMemoryScopes } from '../declarations';

const base: KnowledgeScopeDeclarations = {
  ...knowledgeMemoryScopes(),
  'audience:$orgId:public': {},
  'agent:$agentId': {},
  'agent:$agentId:user:$resourceId': {},
  'role:$orgId:hr': {},
};

const compile = (extra: KnowledgeScopeDeclarations) => () => compileKnowledgeScopes({ ...base, ...extra });

describe('keep-apart startup checks: none rules', () => {
  it('accepts none rules that remove whole grants', () => {
    const compiled = compileKnowledgeScopes({
      ...base,
      'team:$orgId:$teamId': {
        access: [
          { principal: 'self', role: 'editor' },
          { principal: 'org:$orgId', role: 'viewer' },
          { principal: 'audience:$orgId:public', role: 'none' },
        ],
      },
      'hr:$orgId:cases': {
        access: [
          { principal: 'role:$orgId:hr', role: 'editor' },
          { principal: 'agent:$agentId', role: 'none' },
          { principal: 'agent:$agentId:user:$resourceId', role: 'none' },
        ],
      },
    });
    const hr = compiled.declarations.get('hr:$orgId:cases')!;
    expect(hr.rules).toHaveLength(1);
    expect(hr.denials.map(denial => [denial.principal.key, denial.bound])).toEqual([
      ['agent:$agentId', []],
      ['agent:$agentId:user:$resourceId', []],
    ]);
  });

  it('refuses a none rule on self', () => {
    expect(compile({ 'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'none' }] } })).toThrow(
      /would hide the scope from itself/,
    );
  });

  it('refuses a none rule that would hide only part of a grant', () => {
    expect(
      compile({
        'team:$orgId:$teamId': {
          access: [
            { principal: 'org:$orgId', role: 'viewer' },
            { principal: 'team:$orgId:$teamId', role: 'none' },
          ],
        },
      }),
    ).toThrow(
      'Knowledge rule { principal: "team:$orgId:$teamId", role: "none" } on "team:$orgId:$teamId" would hide only part of what { principal: "org:$orgId", role: "viewer" } grants.',
    );
  });

  it('refuses a none rule bound through belongsTo when a grant reaches by address', () => {
    expect(
      compile({
        'team:$orgId:$teamId': {},
        'project:$projectId': {
          belongsTo: 'team:$orgId:$teamId',
          access: [
            { principal: 'self', role: 'editor' },
            { principal: 'audience:$orgId:public', role: 'none' },
          ],
        },
      }),
    ).toThrow(KnowledgeDeclarationError);
  });

  it('refuses a concrete grant that cannot bind an inherited parent denial', () => {
    expect(
      compile({
        'project:$projectId': {
          belongsTo: 'org:$orgId',
          access: [{ principal: 'audience:$orgId:public', role: 'none' }],
        },
        'project:p1': { access: [{ principal: 'self', role: 'owner' }] },
      }),
    ).toThrow(/would hide only part/);
  });

  it('refuses a grant and a none rule for the same principal', () => {
    expect(
      compile({
        'team:$orgId:$teamId': {
          access: [
            { principal: 'org:$orgId', role: 'viewer' },
            { principal: 'org:$orgId', role: 'none' },
          ],
        },
      }),
    ).toThrow(/can never apply: a "none" rule for the same principal on "team:\$orgId:\$teamId" denies it/);
  });

  it('refuses a child grant that an inherited parent none rule denies', () => {
    expect(
      compile({
        'team:$orgId:$teamId': {
          access: [
            { principal: 'self', role: 'editor' },
            { principal: 'audience:$orgId:public', role: 'none' },
          ],
          children: [{ name: 'faq', access: [{ principal: 'audience:$orgId:public', role: 'viewer' }] }],
        },
      }),
    ).toThrow(
      'Knowledge rule { principal: "audience:$orgId:public", role: "viewer" } on "team:$orgId:$teamId/faq" can never apply',
    );
  });

  it('gives a child its parent none rules', () => {
    const compiled = compileKnowledgeScopes({
      ...base,
      'team:$orgId:$teamId': {
        access: [{ principal: 'audience:$orgId:public', role: 'none' }],
        children: [{ name: 'faq', access: [{ principal: 'self', role: 'editor' }] }],
      },
    });
    expect(compiled.declarations.get('team:$orgId:$teamId/faq')!.denials).toEqual([
      expect.objectContaining({ declaredOn: 'team:$orgId:$teamId', bound: ['orgId'] }),
    ]);
  });

  it('refuses a concrete-entry grant denied on that address', () => {
    expect(
      compile({
        'team:$orgId:$teamId': { access: [{ principal: 'audience:$orgId:public', role: 'none' }] },
        'team:acme:eng': {
          access: [
            { principal: 'audience:acme:public', role: 'none' },
            { principal: 'org:acme', role: 'viewer' },
            { principal: 'audience:acme:public', role: 'viewer' },
          ],
        },
      }),
    ).toThrow(/on "team:acme:eng" can never apply/);
  });

  it('allows a concrete none only when every grant reaching the address reaches it exactly', () => {
    expect(
      compile({
        'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'editor' }] },
        'team:acme:eng': { access: [{ principal: 'audience:acme:public', role: 'none' }] },
      }),
    ).not.toThrow();
    expect(
      compile({
        'team:$orgId:$teamId': { access: [{ principal: 'org:$orgId', role: 'viewer' }] },
        'team:acme:eng': { access: [{ principal: 'audience:acme:public', role: 'none' }] },
      }),
    ).toThrow(/on "team:acme:eng" would hide only part of what \{ principal: "org:\$orgId", role: "viewer" \} grants/);
  });

  it('still refuses unbound params in a grant', () => {
    expect(compile({ 'hr:$orgId:cases': { access: [{ principal: 'agent:$agentId', role: 'viewer' }] } })).toThrow(
      /uses \$agentId, which "hr:\$orgId:cases" can't bind/,
    );
  });
});

describe('keep-apart startup checks: exclusive', () => {
  it('compiles true, single and multiple groups; children copy the parent groups', () => {
    const compiled = compileKnowledgeScopes({
      ...base,
      'client:$orgId:$clientId': {
        exclusive: true,
        access: [{ principal: 'self', role: 'editor' }],
        children: [{ name: 'details' }],
      },
      'seat:$agentId:$resourceId': { exclusive: [{ by: '$agentId' }, { by: ['$resourceId'] }] },
    });
    expect(compiled.declarations.get('client:$orgId:$clientId')!.exclusive).toEqual([
      { id: 'client:$orgId:$clientId', params: ['orgId', 'clientId'], label: 'client:$orgId:$clientId' },
    ]);
    expect(compiled.declarations.get('client:$orgId:$clientId/details')!.exclusive).toBe(
      compiled.declarations.get('client:$orgId:$clientId')!.exclusive,
    );
    expect(compiled.declarations.get('seat:$agentId:$resourceId')!.exclusive.map(group => group.id)).toEqual([
      '$agentId',
      '$resourceId',
    ]);
  });

  it.each([[[]], [{ by: [] }], [{ by: '' }], [{ by: 'clientId' }], [{ by: ['$clientId', '$clientId'] }]])(
    'refuses the invalid group %j',
    exclusive => {
      expect(compile({ 'client:$orgId:$clientId': { exclusive: exclusive as never } })).toThrow(
        'Knowledge scope "client:$orgId:$clientId" has an empty or invalid exclusive group',
      );
    },
  );

  it('refuses a group param the pattern does not have', () => {
    expect(compile({ 'client:$orgId:$clientId': { exclusive: { by: '$agentId' } } })).toThrow(
      'Knowledge scope "client:$orgId:$clientId" declares exclusive by "$agentId", which "client:$orgId:$clientId" does not have.',
    );
  });

  it('refuses exclusive on a concrete address', () => {
    expect(compile({ 'client:$orgId:$clientId': {}, 'client:acme:a': { exclusive: true } })).toThrow(
      'Knowledge scope "client:acme:a" is a concrete address; set exclusive on its declaration "client:$orgId:$clientId" instead.',
    );
  });

  it('refuses a grant that would reach several keys at once', () => {
    expect(
      compile({
        'client:$orgId:$clientId': {
          exclusive: true,
          access: [{ principal: 'org:$orgId', role: 'viewer' }],
        },
      }),
    ).toThrow(
      'Knowledge rule { principal: "org:$orgId", role: "viewer" } on exclusive scope "client:$orgId:$clientId" would reach every "$clientId" at once.',
    );
  });

  it('allows none rules and fully bound grants on exclusive declarations', () => {
    expect(
      compile({
        'client:$orgId:$clientId': {
          exclusive: { by: '$clientId' },
          access: [
            { principal: 'self', role: 'editor' },
            { principal: 'audience:$orgId:public', role: 'none' },
          ],
        },
      }),
    ).not.toThrow();
  });
});
