import { describe, expect, it, vi } from 'vitest';

import { ExperimentsPG } from '.';

const resultRow = {
  id: 'result-1',
  experimentId: 'experiment-1',
  itemId: 'item-1',
  itemDatasetVersion: 1,
  organizationId: null,
  projectId: null,
  input: null,
  output: null,
  groundTruth: null,
  metadata: null,
  error: null,
  startedAt: new Date('2026-09-07T00:00:00.000Z'),
  completedAt: new Date('2026-09-07T00:00:01.000Z'),
  retryCount: 0,
  attempt: 0,
  traceId: null,
  status: 'reviewed',
  tags: null,
  toolMockReport: null,
  comment: null,
  createdAt: new Date('2026-09-07T00:00:00.000Z'),
};

function createExperiments(ownerExperimentId: string) {
  const oneOrNone = vi
    .fn()
    .mockResolvedValueOnce({ experimentId: ownerExperimentId, itemId: 'item-1', datasetId: 'dataset-1' })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(resultRow);
  const tx = { oneOrNone };
  const client = {
    tx: vi.fn(async callback => callback(tx)),
  };

  return {
    experiments: new ExperimentsPG({ client: client as never }),
    oneOrNone,
  };
}

describe('ExperimentsPG update result bindings', () => {
  it('does not scope the owner lookup when the update is not scoped to an experiment', async () => {
    const { experiments, oneOrNone } = createExperiments('experiment-1');

    await experiments.updateExperimentResult({ id: 'result-1', status: 'reviewed' });

    expect(oneOrNone.mock.calls[0]?.[0]).not.toContain('"experimentId" = $2');
    expect(oneOrNone.mock.calls[0]?.[1]).toEqual(['result-1']);
    expect(oneOrNone.mock.calls[2]?.[0]).toContain('"experimentId" = $8');
    expect(oneOrNone.mock.calls[2]?.[1]).toHaveLength(10);
    expect(oneOrNone.mock.calls[2]?.[1][7]).toBe('experiment-1');
  });

  it('scopes the owner lookup when the update is scoped to an experiment', async () => {
    const { experiments, oneOrNone } = createExperiments('experiment-1');

    await experiments.updateExperimentResult({
      id: 'result-1',
      experimentId: 'experiment-1',
      status: 'reviewed',
    });

    expect(oneOrNone.mock.calls[0]?.[0]).toContain('"experimentId" = $2');
    expect(oneOrNone.mock.calls[0]?.[1]).toEqual(['result-1', 'experiment-1']);
    expect(oneOrNone.mock.calls[2]?.[1][7]).toBe('experiment-1');
  });

  it('preserves an explicitly empty experiment ID as an update scope', async () => {
    const { experiments, oneOrNone } = createExperiments('');

    await experiments.updateExperimentResult({ id: 'result-1', experimentId: '', status: 'reviewed' });

    expect(oneOrNone.mock.calls[0]?.[0]).toContain('"experimentId" = $2');
    expect(oneOrNone.mock.calls[0]?.[1]).toEqual(['result-1', '']);
    expect(oneOrNone.mock.calls[2]?.[1][7]).toBe('');
  });
});
