/**
 * Experiment scores are read from the scores store and the observability store, so scores that only
 * reached observability (exporter-only setups, another instance) still show in compare and Studio.
 */
import { describe, expect, it } from 'vitest';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage/mock';
import { compareExperiments } from '../experiment/analytics/compare';
import { listExperimentScores } from '../experiment/analytics/scores';

async function setup() {
  const mastra = new Mastra({ logger: false, storage: new InMemoryStore() });
  const dataset = await mastra.datasets.create({ name: 'scores-from-observability' });
  await dataset.addItems({ items: [{ input: 'a' }, { input: 'b' }] });
  const { version } = await dataset.getDetails();
  const items = (await dataset.listItems({ version })) as { id: string }[];
  const storage = mastra.getStorage()!;
  const observability = (await storage.getStore('observability'))!;

  async function experiment(name: string) {
    const { experimentId } = await dataset.createExperiment({ name, version });
    return experimentId;
  }

  /** Records a score the way an exporter writes it into the observability store. */
  async function observe(args: {
    experimentId: string;
    scorerId: string;
    score: number;
    itemId?: string;
    traceId?: string;
    scoreId?: string;
  }) {
    await observability.createScore({
      score: {
        scoreId: args.scoreId ?? `obs:${args.experimentId}:${args.itemId ?? args.traceId}:${args.scorerId}`,
        timestamp: new Date(),
        traceId: args.traceId ?? null,
        scorerId: args.scorerId,
        scoreSource: 'experiment',
        score: args.score,
        experimentId: args.experimentId,
        metadata: args.itemId ? { experimentItemId: args.itemId, attempt: 0 } : null,
      },
    });
  }

  return { mastra, dataset, items, experiment, observe };
}

describe('listExperimentScores', () => {
  it('returns scores-store scores as before', async () => {
    const { mastra, dataset, items, experiment } = await setup();
    const experimentId = await experiment('local');
    await dataset.submitExperimentResult({
      experimentId,
      itemId: items[0]!.id,
      output: 'x',
      scores: [{ scorerId: 'accuracy', score: 1 }],
    });

    const scores = await listExperimentScores(mastra, experimentId);
    expect(scores.map(s => [s.scorerId, s.entityId, s.score])).toEqual([['accuracy', items[0]!.id, 1]]);
  });

  it('adds observability-only scores, mapped by experimentItemId or by the result traceId', async () => {
    const { mastra, dataset, items, experiment, observe } = await setup();
    const experimentId = await experiment('observed');
    await dataset.submitExperimentResult({ experimentId, itemId: items[0]!.id, output: 'x' });
    await dataset.submitExperimentResult({ experimentId, itemId: items[1]!.id, output: 'y', traceId: 'trace-b' });
    await observe({ experimentId, scorerId: 'accuracy', score: 1, itemId: items[0]!.id });
    await observe({ experimentId, scorerId: 'accuracy', score: 0, traceId: 'trace-b' });
    await observe({ experimentId: 'another-experiment', scorerId: 'accuracy', score: 1, itemId: items[0]!.id });

    const scores = await listExperimentScores(mastra, experimentId);
    expect(scores.map(s => [s.scorerId, s.entityId, s.score, s.runId]).sort()).toEqual(
      [
        ['accuracy', items[0]!.id, 1, experimentId],
        ['accuracy', items[1]!.id, 0, experimentId],
      ].sort(),
    );
  });

  it('keeps one copy when both stores have the score, preferring the scores store', async () => {
    const { mastra, dataset, items, experiment, observe } = await setup();
    const experimentId = await experiment('both');
    await dataset.submitExperimentResult({
      experimentId,
      itemId: items[0]!.id,
      output: 'x',
      scores: [{ scorerId: 'accuracy', score: 0.9 }],
    });
    await observe({ experimentId, scorerId: 'accuracy', score: 0.9, itemId: items[0]!.id });
    await observe({ experimentId, scorerId: 'tone', score: 0.4, itemId: items[0]!.id });

    const scores = await listExperimentScores(mastra, experimentId);
    expect(scores.map(s => [s.scorerId, s.score]).sort()).toEqual([
      ['accuracy', 0.9],
      ['tone', 0.4],
    ]);
  });
});

describe('compareExperiments with observability-only scores', () => {
  it('computes per-scorer stats and deltas from them', async () => {
    const { mastra, dataset, items, experiment, observe } = await setup();
    const baseline = await experiment('baseline');
    const candidate = await experiment('candidate');
    for (const [experimentId, scores] of [
      [baseline, [1, 1]],
      [candidate, [1, 0]],
    ] as const) {
      for (const [i, item] of items.entries()) {
        await dataset.submitExperimentResult({ experimentId, itemId: item.id, output: 'x' });
        await observe({ experimentId, scorerId: 'accuracy', score: scores[i]!, itemId: item.id });
      }
    }

    const comparison = await compareExperiments(mastra, { experimentIdA: baseline, experimentIdB: candidate });
    expect(comparison.scorers.accuracy).toMatchObject({
      statsA: { avgScore: 1 },
      statsB: { avgScore: 0.5 },
      delta: -0.5,
    });
    expect(comparison.items.find(i => i.itemId === items[1]!.id)).toMatchObject({
      scoresA: { accuracy: 1 },
      scoresB: { accuracy: 0 },
    });
  });
});
