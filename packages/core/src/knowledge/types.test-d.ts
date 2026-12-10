import { describe, expectTypeOf, it } from 'vitest';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage';
import type { KnowledgeAccessRule, KnowledgeItemTypeAccess, KnowledgeRole } from './declarations';
import { Knowledge } from './index';

describe('Knowledge public types', () => {
  it('allows denial rules only on scopes, not item types', () => {
    expectTypeOf<KnowledgeItemTypeAccess['access'][number]['role']>().toEqualTypeOf<KnowledgeRole>();
    expectTypeOf<KnowledgeAccessRule['role']>().toEqualTypeOf<KnowledgeRole | 'none'>();

    const grants: KnowledgeItemTypeAccess = {
      access: [
        { principal: 'self', role: 'viewer' },
        { principal: 'self', role: 'contributor' },
        { principal: 'self', role: 'editor' },
        { principal: 'self', role: 'owner' },
      ],
    };
    expectTypeOf(grants).toEqualTypeOf<KnowledgeItemTypeAccess>();

    const denied: KnowledgeItemTypeAccess = {
      access: [
        // @ts-expect-error Item rules grant roles; denial belongs on scope access rules.
        { principal: 'team:$orgId:finance', role: 'none' },
      ],
    };
    expectTypeOf(denied).toEqualTypeOf<KnowledgeItemTypeAccess>();
  });

  it('preserves keyed instance types through Mastra accessors', () => {
    const primary = new Knowledge({ id: 'primary', storage: new InMemoryStore(), scopes: {} });
    const analytics = new Knowledge({ id: 'analytics', storage: new InMemoryStore(), scopes: {} });
    const mastra = new Mastra({ knowledge: { default: primary, analytics } });

    expectTypeOf(mastra.getKnowledge('default')).toEqualTypeOf<Knowledge>();
    expectTypeOf(mastra.getKnowledge('analytics')).toEqualTypeOf<Knowledge>();
    expectTypeOf(mastra.listKnowledge()).toEqualTypeOf<{
      default: Knowledge;
      analytics: Knowledge;
    }>();
  });
});
