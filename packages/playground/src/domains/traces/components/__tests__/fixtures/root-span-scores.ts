import type { ClientScoreRowData, ListScoresResponse } from '@mastra/client-js';

/** One scoring of the trace's root span, as `listScoresBySpan` returns it. */
export function buildScore(overrides: Partial<ClientScoreRowData>): ClientScoreRowData {
  return {
    id: 'score-1',
    scorerId: 'answer-relevancy',
    entityId: 'agent-1',
    runId: 'run-1',
    score: 0.5,
    scorer: { name: 'Answer relevancy' },
    source: 'LIVE',
    entity: {},
    traceId: 'trace-1',
    spanId: 'root',
    createdAt: '2026-10-21T12:00:00.000Z',
    updatedAt: null,
    ...overrides,
  };
}

export function scoresResponse(scores: ClientScoreRowData[], hasMore = false, page = 0): ListScoresResponse {
  // A later page holds at least one more score, so the total spans it.
  const total = hasMore ? (page + 1) * 10 + 1 : page * 10 + scores.length;
  return { scores, pagination: { total, page, perPage: 10, hasMore } };
}

/** A root span nobody scored yet. */
export const emptyRootSpanScores: ListScoresResponse = scoresResponse([]);
