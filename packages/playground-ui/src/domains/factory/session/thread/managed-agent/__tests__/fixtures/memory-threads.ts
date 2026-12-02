import type { SerializedRouteResponse, UpdateMemoryThreadParams } from '@mastra/client-js';

/** A memory thread as the server returns it. */
export type StoredThread = SerializedRouteResponse<'GET /memory/threads/:threadId'>;

/** The body of a thread update; the agent and request context travel in the query string. */
export type ThreadPatch = Omit<UpdateMemoryThreadParams, 'agentId' | 'requestContext'>;

const createdAt = '2026-01-01T00:00:00.000Z';

/** The thread a session is routed to. */
export const notesThread: StoredThread = {
  id: 'thread-1',
  title: 'Notes',
  resourceId: 'user-1',
  createdAt,
  updatedAt: createdAt,
};

/** The thread a draft creates through the client, before anything is stored on it. */
export const newThread: StoredThread = {
  id: 'thread-new',
  resourceId: 'user-1',
  createdAt,
  updatedAt: createdAt,
};

/** The thread a host creates for a draft, on a resource it picks and with metadata of its own. */
export const hostThread: StoredThread = {
  id: 'factory-thread',
  resourceId: 'factory:project-1',
  createdAt,
  updatedAt: createdAt,
  metadata: { owner: 'user-1' },
};
