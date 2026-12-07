import type { KnowledgePageResponse, KnowledgeSequenceResponse } from '@mastra/client-js';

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
  version: 1,
  writtenBy: 'importer:slack',
  stampScopeIds: null,
  ...extra,
});

export const timelineInfo: NonNullable<KnowledgePageResponse['sequence']> = {
  orderBy: 'timeline',
  itemSchema: null,
};

export const sequenceResponse = (items: Item[], nextCursor: string | null): KnowledgeSequenceResponse => ({
  items,
  nextCursor,
});

export const sequencePage = (ids: string[], nextCursor: string | null): KnowledgeSequenceResponse =>
  sequenceResponse(
    ids.map(id => sequenceItem(id)),
    nextCursor,
  );
