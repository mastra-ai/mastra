import { describe, expect, it } from 'vitest';
import { compileKnowledgeScopes } from '../declarations';
import { knowledgeHiddenItemTypes } from '../item-types';

describe('knowledgeHiddenItemTypes', () => {
  it('looks up each belongsTo parent once across types and concrete addresses', async () => {
    const compiled = compileKnowledgeScopes({
      'admin:$orgId': {},
      'org:$orgId': {},
      'resource:$resourceId': {
        access: [{ principal: 'admin:$orgId', role: 'owner' }],
        belongsTo: 'org:$orgId',
        itemTypeAccess: { refund: { access: [] }, payout: { access: [] } },
      },
      'resource:alice': { itemTypeAccess: { secret: { access: [] } } },
      'resource:bob': { itemTypeAccess: { secret: { access: [] } } },
    });
    const looked: string[][] = [];
    const hidden = await knowledgeHiddenItemTypes(compiled, ['admin:acme'], [], async addresses => {
      looked.push(addresses);
      return addresses.map(address => ({ id: `id-${address}`, address }));
    });

    expect(looked).toEqual([['org:acme']]);
    for (const entry of hidden) {
      expect(entry.except?.parentIds).toEqual(['id-org:acme']);
    }
    expect(hidden.filter(entry => entry.only).map(entry => entry.only)).toEqual([['resource:alice'], ['resource:bob']]);
  });
});
