/**
 * Caller-driven experiment scores (`submitExperimentResult({ scores })`) reach exporters like runner
 * scores do, through a real Mastra, real storage and a real Observability instance.
 */
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { Observability } from './default';
import { TestExporter } from './exporters';

async function setup(withObservability: boolean) {
  const exporter = new TestExporter();
  const mastra = new Mastra({
    logger: false,
    storage: new InMemoryStore(),
    ...(withObservability
      ? {
          observability: new Observability({
            configs: { test: { serviceName: 'caller-driven-scores', exporters: [exporter] } },
          }),
        }
      : {}),
  });
  const dataset = await mastra.datasets.create({ name: 'caller-driven' });
  await dataset.addItems({ items: [{ input: 'What is 2 + 2?', groundTruth: '4' }] });
  const { version } = await dataset.getDetails();
  const [item] = (await dataset.listItems({ version })) as { id: string }[];
  const { experimentId } = await dataset.createExperiment({ name: 'baseline', version });
  const submit = (attempt?: number) =>
    dataset.submitExperimentResult({
      experimentId,
      itemId: item!.id,
      ...(attempt !== undefined ? { attempt } : {}),
      output: '4',
      scores: [
        { scorerId: 'accuracy', scorerName: 'Accuracy', score: 1, reason: 'exact', metadata: { judge: 'none' } },
        { scorerId: 'tone', score: 0.5 },
      ],
    });
  return { mastra, exporter, experimentId, itemId: item!.id, submit };
}

describe('submitExperimentResult scores in observability', () => {
  it('emits each score with a deterministic id and experiment correlation', async () => {
    const { mastra, exporter, experimentId, itemId, submit } = await setup(true);

    const result = await submit();
    expect(result.scoreFailures).toEqual([]);
    await mastra.observability.getDefaultInstance()?.flush();

    const scores = exporter.getAllScores();
    expect(scores).toHaveLength(2);
    expect(scores.find(s => s.scorerId === 'accuracy')).toMatchObject({
      scoreId: `expscore:${experimentId}:${itemId}:0:accuracy`,
      scorerName: 'Accuracy',
      scoreSource: 'experiment',
      score: 1,
      reason: 'exact',
      correlationContext: { experimentId },
      metadata: { judge: 'none', experimentItemId: itemId, attempt: 0 },
    });
    expect(scores.find(s => s.scorerId === 'tone')).toMatchObject({
      scoreId: `expscore:${experimentId}:${itemId}:0:tone`,
      scorerName: 'tone',
      score: 0.5,
    });

    // The local scores store still has them, as before.
    const local = (await mastra.getStorage()!.getStore('scores'))!;
    const { scores: saved } = await local.listScoresByRunId({
      runId: experimentId,
      pagination: { page: 0, perPage: 10 },
    });
    expect(saved.map(s => s.scorerId).sort()).toEqual(['accuracy', 'tone']);
  });

  it('sends the same ids when a submission is retried, and new ids for a new attempt', async () => {
    const { mastra, exporter, submit } = await setup(true);

    await submit();
    await submit();
    await submit(1);
    await mastra.observability.getDefaultInstance()?.flush();

    const ids = exporter.getAllScores().map(s => s.scoreId);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(4);
  });

  it('still saves scores locally without observability configured', async () => {
    const { mastra, experimentId, submit } = await setup(false);

    const result = await submit();
    expect(result.scoreFailures).toEqual([]);
    const local = (await mastra.getStorage()!.getStore('scores'))!;
    const { scores } = await local.listScoresByRunId({ runId: experimentId, pagination: { page: 0, perPage: 10 } });
    expect(scores).toHaveLength(2);
  });
});
