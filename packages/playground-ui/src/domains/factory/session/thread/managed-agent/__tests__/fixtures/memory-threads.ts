import type { ListMemoryThreadsResponse, SerializedRouteResponse } from '@mastra/client-js';

export const noMemoryThreads: ListMemoryThreadsResponse = {
  threads: [],
  total: 0,
  page: 0,
  perPage: 100,
  hasMore: false,
};

export function notesThread(id: string, resourceId: string): SerializedRouteResponse<'GET /memory/threads/:threadId'> {
  return {
    id,
    title: 'Notes',
    resourceId,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
  };
}
