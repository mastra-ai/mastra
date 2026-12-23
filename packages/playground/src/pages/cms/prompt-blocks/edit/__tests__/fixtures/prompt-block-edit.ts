import type {
  ActivatePromptBlockVersionResponse,
  DeleteStoredPromptBlockResponse,
  GetSystemPackagesResponse,
  ListPromptBlockVersionsResponse,
  ListStoredAgentsResponse,
  PromptBlockVersionResponse,
  StoredAgentResponse,
  StoredPromptBlockResponse,
} from '@mastra/client-js';

export const cmsPackages: GetSystemPackagesResponse = {
  packages: [],
  isDev: false,
  cmsEnabled: true,
  liveKitConnectionRouteEnabled: false,
  observabilityEnabled: false,
};

/** The "Tone" block: published at v1, with a newer v2 that is not published yet. */
export const toneBlock: StoredPromptBlockResponse = {
  id: 'tone',
  status: 'published',
  activeVersionId: 'tone-v1',
  hasDraft: true,
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-17T00:00:00.000Z',
  name: 'Tone',
  description: 'How we sound',
  content: 'Be warm and brief.',
};

/** The same block once v2 is published: v1 is then an older version to roll back to. */
export const tonePublishedAtV2: StoredPromptBlockResponse = {
  ...toneBlock,
  activeVersionId: 'tone-v2',
  hasDraft: false,
};

export const toneV1: PromptBlockVersionResponse = {
  id: 'tone-v1',
  blockId: 'tone',
  versionNumber: 1,
  name: 'Tone',
  description: 'How we used to sound',
  content: 'Be formal.',
  createdAt: '2026-06-16T00:00:00.000Z',
};

export const toneV2: PromptBlockVersionResponse = {
  ...toneV1,
  id: 'tone-v2',
  versionNumber: 2,
  description: 'How we sound',
  content: 'Be warm and brief.',
  createdAt: '2026-06-17T00:00:00.000Z',
};

/** The v3 the server makes when the edits are saved. */
export const toneV3: PromptBlockVersionResponse = {
  ...toneV1,
  id: 'tone-v3',
  versionNumber: 3,
  content: 'Be warm, brief and kind.',
  createdAt: '2026-06-18T00:00:00.000Z',
};

/** Newest first, as the page asks for them. */
export const toneVersions: ListPromptBlockVersionsResponse = {
  versions: [toneV2, toneV1],
  total: 2,
  page: 0,
  perPage: 20,
  hasMore: false,
};

export const toneVersionsAfterSave: ListPromptBlockVersionsResponse = {
  ...toneVersions,
  versions: [toneV3],
  total: 3,
  perPage: 1,
  hasMore: true,
};

export const activated = (versionId: string): ActivatePromptBlockVersionResponse => ({
  success: true,
  message: 'Version activated',
  activeVersionId: versionId,
});

export const deleted: DeleteStoredPromptBlockResponse = {
  success: true,
  message: 'Prompt block deleted',
};

const storedAgent = (agent: Pick<StoredAgentResponse, 'id' | 'name' | 'instructions'>): StoredAgentResponse => ({
  status: 'published',
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-16T00:00:00.000Z',
  model: { provider: 'openai', name: 'gpt-4o-mini' },
  ...agent,
});

/** Triage uses the Tone block; Billing doesn't. */
export const storedAgents: ListStoredAgentsResponse = {
  agents: [
    storedAgent({
      id: 'triage',
      name: 'Triage bot',
      instructions: [{ type: 'prompt_block_ref', id: 'tone' }],
    }),
    storedAgent({ id: 'billing', name: 'Billing bot', instructions: 'Answer billing questions.' }),
  ],
  total: 2,
  page: 0,
  perPage: 100,
  hasMore: false,
};
