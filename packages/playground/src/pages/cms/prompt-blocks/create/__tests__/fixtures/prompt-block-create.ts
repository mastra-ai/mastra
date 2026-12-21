import type { StoredPromptBlockResponse } from '@mastra/client-js';

/** The block the server makes from the create form. */
export const createdBlock: StoredPromptBlockResponse = {
  id: 'greeting',
  status: 'draft',
  createdAt: '2026-06-18T00:00:00.000Z',
  updatedAt: '2026-06-18T00:00:00.000Z',
  name: 'Greeting',
  content: 'Say hello.',
};
