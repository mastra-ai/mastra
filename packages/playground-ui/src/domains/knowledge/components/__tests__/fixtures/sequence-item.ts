import type { KnowledgeSequenceResponse } from '@mastra/client-js';

export function sequenceItem(body: string, title: string | null = null): KnowledgeSequenceResponse['items'][number] {
  return {
    id: 'item-1',
    sequenceId: 'timeline',
    externalId: 'item-1',
    occurredAt: '2026-11-01T09:00:00.000Z',
    writtenAt: '2026-11-01T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    position: null,
    type: null,
    title,
    body,
    links: [],
    properties: null,
    pageId: null,
    version: 1,
    placementIdentity: null,
    writtenBy: 'importer:slack',
  };
}
