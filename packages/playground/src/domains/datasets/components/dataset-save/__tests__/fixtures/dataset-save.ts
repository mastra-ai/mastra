import type { DatasetItem, DatasetRecord, ListMemoryThreadMessagesResponse, MastraClient } from '@mastra/client-js';

type ListDatasetsResponse = Awaited<ReturnType<MastraClient['listDatasets']>>;

export const THREAD_ID = 'thread-1';
export const AGENT_ID = 'agent-1';

const now = '2026-01-01T00:00:00.000Z';

const goldenAnswers: DatasetRecord = {
  id: 'dataset-golden',
  name: 'Golden answers',
  version: 1,
  createdAt: now,
  updatedAt: now,
};

const regressions: DatasetRecord = { ...goldenAnswers, id: 'dataset-regressions', name: 'Regressions' };

export const twoDatasets: ListDatasetsResponse = {
  datasets: [goldenAnswers, regressions],
  pagination: { page: 0, perPage: 100, total: 2, hasMore: false },
};

export const noDatasets: ListDatasetsResponse = {
  datasets: [],
  pagination: { page: 0, perPage: 100, total: 0, hasMore: false },
};

export const savedItem: DatasetItem = {
  id: 'item-1',
  datasetId: regressions.id,
  datasetVersion: 2,
  input: 'What is the capital of France?',
  createdAt: now,
  updatedAt: now,
};

const question = {
  id: 'msg-1',
  role: 'user',
  createdAt: new Date('2026-01-01T10:00:00.000Z'),
  threadId: THREAD_ID,
  resourceId: AGENT_ID,
  content: { format: 2, parts: [{ type: 'text', text: 'What is the capital of France?' }] },
} satisfies ListMemoryThreadMessagesResponse['messages'][number];

const answer = {
  ...question,
  id: 'msg-2',
  role: 'assistant',
  createdAt: new Date('2026-01-01T10:00:05.000Z'),
  content: { format: 2, parts: [{ type: 'text', text: 'Paris.' }] },
} satisfies ListMemoryThreadMessagesResponse['messages'][number];

/** A question and the agent's reply, as the server stores them. */
export const answeredConversation: ListMemoryThreadMessagesResponse = { messages: [question, answer] };
