import type { KnowledgeTreeResponse, KnowledgePageResponse, KnowledgeSequenceResponse } from '@mastra/client-js';
type Page = KnowledgeTreeResponse['pages'][number];
type Item = KnowledgeSequenceResponse['items'][number];
type Info = NonNullable<KnowledgePageResponse['sequence']>;
export function page(id: string, parentId: string | null, extra: Partial<Page> = {}): Page {
  return {
    id,
    scopeId: parentId === null ? id : 'org',
    parentId,
    isScope: parentId === null,
    position: 'a0',
    name: id,
    version: 1,
    createdBy: { author: 'host' },
    updatedBy: { author: 'host' },
    createdAt: '2026-10-28T00:00:00.000Z',
    updatedAt: '2026-10-28T00:00:00.000Z',
    ...extra,
  };
}

export function item(id: string, occurredAt: string, body: string, extra: Partial<Item> = {}): Item {
  return {
    id,
    sequenceId: 'general',
    externalId: id,
    occurredAt,
    writtenAt: occurredAt,
    editedAt: null,
    deletedAt: null,
    position: null,
    type: null,
    title: null,
    body,
    links: [],
    properties: { author: 'Ada' },
    pageId: null,
    version: 1,
    placementIdentity: null,
    writtenBy: 'importer:slack',
    stampScopeIds: null,
    ...extra,
  };
}

export const org = page('org', null, { name: 'Acme', address: 'org:acme' });
export const general = page('general', 'org', { name: '#general', key: 'general' });
export const plain = page('plain', 'org', { name: 'Plain', key: 'plain', body: 'Just a page' });
export const runbook = page('runbook', 'org', { name: 'Runbook', key: 'runbook' });

export const root = item('e1', '2026-11-01T09:00:00.000Z', 'Deploy is starting');
export const reply = item('e2', '2026-11-01T09:05:00.000Z', 'Deploy finished', {
  type: 'thread-reply',
  properties: { author: 'Grace' },
  editedAt: '2026-11-01T09:06:00.000Z',
});
export const removed = item('e3', '2026-11-01T10:00:00.000Z', '', {
  body: null,
  deletedAt: '2026-11-01T10:01:00.000Z',
});
export const older = item('e0', '2026-10-31T08:00:00.000Z', 'Yesterday standup');

export const timeline: Info = { orderBy: 'timeline', itemSchema: null };

export const deploy = item('d1', '2026-11-02T12:00:00.000Z', '', {
  body: null,
  type: 'deploy',
  title: 'Deploy 1.84',
  links: [{ url: 'https://ci.example.com/run/7', title: 'CI run 7' }, { url: 'https://example.com/raw' }],
  properties: { notes: 'smooth', env: 'prod', durationMs: 4200 },
});
export const incident = item('i1', '2026-11-02T13:00:00.000Z', 'Pager went off', {
  type: 'incident',
  properties: { severity: 2 },
});
export const typedInfo: Info = {
  orderBy: 'timeline',
  itemSchema: {
    name: 'ops-events',
    schemaMissing: false,
    resolved: {
      description: 'Deploys and incidents from the ops channel',
      types: {
        deploy: {
          label: 'Deploy',
          propertiesSchema: {
            type: 'object',
            properties: { env: { type: 'string' }, durationMs: { type: 'number' } },
          },
        },
      },
    },
  },
};

export const stepOne = item('s1', '', '', { occurredAt: null, position: 'a', title: 'Check the order', body: null });
export const stepPage = item('page:approve', '', '', {
  occurredAt: null,
  position: 'b',
  title: 'Approve the refund',
  body: null,
  pageId: 'approve',
});
export const steps: Info = { orderBy: 'position', itemSchema: null };
