import type { ScoreRowData } from '../../../evals/types';
import type { Mastra } from '../../../mastra';
import type { ObservabilityStorage } from '../../../storage/domains/observability/base';
import type { ScoreRecord } from '../../../storage/domains/observability/scores';

const OBSERVABILITY_PAGE_SIZE = 100;

/**
 * Every score of an experiment, as score rows whose `entityId` is the dataset item id.
 *
 * Reads the scores store, and also the observability store, where scorers and
 * `submitExperimentResult` emit their scores. That way an app whose scores only reach the
 * observability store (for example an exporter-only setup, or another instance sharing it)
 * still sees them. For each scorer and item, scores-store rows win, since both stores usually
 * hold the same scores.
 */
export async function listExperimentScores(mastra: Mastra, experimentId: string): Promise<ScoreRowData[]> {
  const storage = mastra.getStorage();
  if (!storage) return [];

  const [scoresStore, observabilityStore] = await Promise.all([
    storage.getStore('scores'),
    storage.getStore('observability'),
  ]);

  const local = scoresStore
    ? (await scoresStore.listScoresByRunId({ runId: experimentId, pagination: { page: 0, perPage: false } })).scores
    : [];
  if (!observabilityStore) return local;

  let observed: ScoreRecord[];
  try {
    observed = await listObservedScores(observabilityStore, experimentId);
  } catch (error) {
    // Stores that can't list or filter scores by experiment keep the scores-store view.
    mastra.getLogger()?.debug?.(`Could not read experiment scores from observability: ${String(error)}`);
    return local;
  }
  if (observed.length === 0) return local;

  const itemIdsByTraceId = observed.some(score => typeof score.metadata?.experimentItemId !== 'string')
    ? await resultItemIdsByTraceId(mastra, experimentId)
    : new Map<string, string>();

  const localKeys = new Set(local.map(score => key(score.scorerId, score.entityId)));
  const fromObservability: ScoreRowData[] = [];
  for (const score of observed) {
    const itemId =
      typeof score.metadata?.experimentItemId === 'string'
        ? score.metadata.experimentItemId
        : score.traceId
          ? itemIdsByTraceId.get(score.traceId)
          : undefined;
    if (!itemId || localKeys.has(key(score.scorerId, itemId))) continue;
    fromObservability.push(toScoreRow(score, experimentId, itemId));
  }
  return [...local, ...fromObservability];
}

async function listObservedScores(observability: ObservabilityStorage, experimentId: string): Promise<ScoreRecord[]> {
  const scores: ScoreRecord[] = [];
  for (let page = 0; ; page++) {
    const response = await observability.listScores({
      filters: { experimentId, scoreSource: 'experiment' },
      pagination: { page, perPage: OBSERVABILITY_PAGE_SIZE },
    });
    scores.push(...response.scores);
    if (!response.pagination?.hasMore || response.scores.length === 0) return scores;
  }
}

async function resultItemIdsByTraceId(mastra: Mastra, experimentId: string): Promise<Map<string, string>> {
  const experimentsStore = await mastra.getStorage()?.getStore('experiments');
  const itemIds = new Map<string, string>();
  if (!experimentsStore) return itemIds;
  const { results } = await experimentsStore.listExperimentResults({
    experimentId,
    pagination: { page: 0, perPage: false },
  });
  for (const result of results) {
    if (result.traceId) itemIds.set(result.traceId, result.itemId);
  }
  return itemIds;
}

function key(scorerId: string, itemId: string): string {
  return JSON.stringify([scorerId, itemId]);
}

function toScoreRow(score: ScoreRecord, experimentId: string, itemId: string): ScoreRowData {
  return {
    id: score.scoreId ?? `${experimentId}:${itemId}:${score.scorerId}:${score.timestamp.toISOString()}`,
    scorerId: score.scorerId,
    entityId: itemId,
    runId: experimentId,
    output: null,
    score: score.score,
    ...(score.reason ? { reason: score.reason } : {}),
    scorer: { id: score.scorerId, name: score.scorerName ?? score.scorerId },
    entity: { id: itemId },
    source: 'TEST',
    ...(score.traceId ? { traceId: score.traceId } : {}),
    ...(score.spanId ? { spanId: score.spanId } : {}),
    ...(score.metadata ? { metadata: score.metadata } : {}),
    createdAt: score.timestamp,
    updatedAt: score.timestamp,
  };
}
