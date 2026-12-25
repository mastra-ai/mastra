import type {
  ActivatePromptBlockVersionResponse,
  ListPromptBlockVersionsResponse,
  ListStoredAgentsResponse,
  ListStoredPromptBlocksResponse,
  StoredAgentResponse,
  StoredPromptBlockResponse,
} from '@mastra/client-js';

/**
 * A prompt block record as returned by `GET /stored/prompt-blocks[/:id]`.
 * A block is "published" when it has an `activeVersionId`; without one it is a
 * draft that runtime instruction resolution skips. `hasDraft` marks a published
 * block that has newer, still-unpublished edits.
 */
export const promptBlock = (overrides: Partial<StoredPromptBlockResponse>): StoredPromptBlockResponse => ({
  id: 'block',
  status: 'draft',
  name: 'Block',
  content: 'Block content.',
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-16T00:00:00.000Z',
  ...overrides,
});

/** A single-page `GET /stored/prompt-blocks` list response wrapping the given blocks. */
export const storedPromptBlockList = (blocks: StoredPromptBlockResponse[]): ListStoredPromptBlocksResponse => ({
  promptBlocks: blocks,
  total: blocks.length,
  page: 0,
  perPage: 100,
  hasMore: false,
});

/** An empty `GET /stored/agents` list ? the ref block's "Used by" lookup needs a response. */
export const emptyStoredAgents: ListStoredAgentsResponse = {
  agents: [],
  total: 0,
  page: 0,
  perPage: 100,
  hasMore: false,
};

const storedAgent = (agent: Pick<StoredAgentResponse, 'id' | 'name' | 'instructions'>): StoredAgentResponse => ({
  status: 'published',
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-16T00:00:00.000Z',
  model: { provider: 'openai', name: 'gpt-4o-mini' },
  ...agent,
});

/** Triage bot's instructions reference the "tone" prompt block. */
export const agentsUsingTone: ListStoredAgentsResponse = {
  ...emptyStoredAgents,
  agents: [storedAgent({ id: 'triage', name: 'Triage bot', instructions: [{ type: 'prompt_block_ref', id: 'tone' }] })],
  total: 1,
};

/** A first page of agents that don't use the Tone prompt, with more to come: `agentsUsingTone` as page 1 follows it. */
export const agentsBeforeTone: ListStoredAgentsResponse = {
  ...emptyStoredAgents,
  agents: [storedAgent({ id: 'billing', name: 'Billing bot', instructions: 'Answer billing questions.' })],
  total: 2,
  hasMore: true,
};

/** The prompt block the server makes from the "Answer questions about orders." text block. */
export const ordersPromptBlock: StoredPromptBlockResponse = promptBlock({
  id: 'orders',
  name: 'Orders',
  content: 'Answer questions about orders.',
});

/** The first version the server makes with a new block, as `GET /stored/prompt-blocks/:id/versions` lists it. */
export const firstVersionOf = (block: StoredPromptBlockResponse): ListPromptBlockVersionsResponse => ({
  versions: [
    {
      id: `${block.id}-v1`,
      blockId: block.id,
      versionNumber: 1,
      name: block.name,
      content: block.content,
      createdAt: block.createdAt,
    },
  ],
  total: 1,
  page: 0,
  perPage: 1,
  hasMore: true,
});

/** `POST /stored/prompt-blocks/:id/versions/:versionId/activate` once it published the version. */
export const activatedVersion = (versionId: string): ActivatePromptBlockVersionResponse => ({
  success: true,
  message: 'Version activated',
  activeVersionId: versionId,
});

/** The block the server makes from the picker's New shared block form. */
export const greetingPromptBlock: StoredPromptBlockResponse = promptBlock({
  id: 'greeting',
  name: 'Greeting',
  content: 'Greet {{customer}} by name.',
});
