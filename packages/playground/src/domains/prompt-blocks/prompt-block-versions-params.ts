import type { ListPromptBlockVersionsParams } from '@mastra/client-js';

/** Newest first: the version menu and the latest version read the same list, fetched once. */
export const PROMPT_BLOCK_VERSIONS_PARAMS: ListPromptBlockVersionsParams = { orderBy: { direction: 'DESC' } };
