import type { KnowledgeGraphResponse, KnowledgePageResponse, KnowledgeSearchResponse } from '@mastra/client-js';
import { org, general, plain, runbook, timeline, steps } from './sequence-explorer';

export const explorerGraph: KnowledgeGraphResponse = {
  pages: [org, general, plain, runbook],
  edges: [],
  outsideIds: [],
  pinnedIds: [],
  truncated: false,
};
export const emptySearch: KnowledgeSearchResponse = { results: [] };
export function pageResponse(id: string, info: KnowledgePageResponse['sequence'] = timeline): KnowledgePageResponse {
  const page = id === 'general' ? general : id === 'runbook' ? runbook : plain;
  return {
    page,
    notes: [],
    ancestors: [org],
    related: [],
    pin: null,
    mentionedBy: [],
    ...(id === 'plain' ? {} : { sequence: id === 'runbook' ? steps : info }),
  };
}
