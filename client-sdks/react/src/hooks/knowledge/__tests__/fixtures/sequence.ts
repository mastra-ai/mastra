import type { KnowledgeItemLinksResponse, KnowledgeSequenceResponse } from '@mastra/client-js';

type Item = KnowledgeSequenceResponse['items'][number];

export const sequenceItem = (id: string, extra: Partial<Item> = {}): Item => ({
  id,
  sequenceId: 'general',
  externalId: id,
  title: null,
  body: id,
  links: [],
  properties: null,
  type: null,
  occurredAt: '2026-11-01T00:00:00.000Z',
  position: null,
  writtenAt: '2026-11-01T00:00:00.000Z',
  editedAt: null,
  deletedAt: null,
  pageId: null,
  placementIdentity: null,
  stampScopeIds: null,
  version: 1,
  writtenBy: 'importer:slack',
  ...extra,
});

export const sequencePage = (ids: string[], nextCursor: string | null): KnowledgeSequenceResponse => ({
  items: ids.map(id => sequenceItem(id)),
  nextCursor,
});

export const itemLinksResponse = (): KnowledgeItemLinksResponse => ({
  items: [
    {
      itemId: 'i1',
      in: { edges: [], more: false },
      out: {
        edges: [{ from: { pageId: 'log', itemId: 'i1' }, to: { pageId: 'runbook', itemId: null }, count: 1 }],
        more: false,
      },
    },
  ],
  pages: [],
  endItems: [],
});
