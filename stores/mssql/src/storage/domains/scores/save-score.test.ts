import type { ScoresStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('ScoresMSSQL.saveScore ids', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let scores: ScoresStorage;

  beforeAll(async () => {
    db = await createTestDatabase('save_score');
    const store = db.openStore();
    await store.init();
    scores = (await store.getStore('scores'))!;
  });

  afterAll(async () => {
    await db?.drop();
  });

  const score = (runId: string, value: number) => ({
    scorerId: 'scorer',
    scorer: { id: 'scorer', name: 'Scorer' },
    runId,
    score: value,
    source: 'LIVE' as const,
    entityId: 'agent',
    entityType: 'AGENT' as const,
    entity: { id: 'agent' },
    input: 'in',
    output: 'out',
  });

  it('returns the id the score is stored under', async () => {
    const { score: saved } = await scores.saveScore({ ...score('run-own-id', 0.5), id: 'own-id' });

    expect(saved.id).toBe('own-id');
    expect((await scores.getScoreById({ id: saved.id }))?.score).toBe(0.5);
  });

  it('replaces the stored score when the same id is saved again', async () => {
    await scores.saveScore({ ...score('run-retry', 0.2), id: 'retried' });
    await scores.saveScore({ ...score('run-retry', 0.9), id: 'retried' });

    const { scores: stored } = await scores.listScoresByRunId({
      runId: 'run-retry',
      pagination: { page: 0, perPage: 10 },
    });
    expect(stored.map(s => [s.id, s.score])).toEqual([['retried', 0.9]]);
  });

  it('keeps the stored score when saving it again fails', async () => {
    await scores.saveScore({ ...score('run-failed-retry', 0.3), id: 'kept' });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      scores.saveScore({ ...score('run-failed-retry', 0.8), id: 'kept', metadata: circular }),
    ).rejects.toThrow();

    expect((await scores.getScoreById({ id: 'kept' }))?.score).toBe(0.3);
  });

  it('replaces the stored score when an empty id is saved again', async () => {
    await scores.saveScore({ ...score('run-empty-id', 0.1), id: '' });
    await scores.saveScore({ ...score('run-empty-id', 0.6), id: '' });

    const { scores: stored } = await scores.listScoresByRunId({
      runId: 'run-empty-id',
      pagination: { page: 0, perPage: 10 },
    });
    expect(stored.map(s => [s.id, s.score])).toEqual([['', 0.6]]);
  });

  it('creates an id when the caller sends none', async () => {
    const { score: saved } = await scores.saveScore(score('run-no-id', 0.7));

    expect((await scores.getScoreById({ id: saved.id }))?.score).toBe(0.7);
  });
});
