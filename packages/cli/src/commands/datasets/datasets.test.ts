import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from '../platform/__fixtures__/platform-api.js';

let platform: Awaited<ReturnType<typeof startPlatformApi>>;
let cli: Awaited<ReturnType<typeof mastraCli>>;
let projectId: string;
const dir = mkdtempSync(join(tmpdir(), 'mastra-datasets-'));

beforeAll(async () => {
  platform = await startPlatformApi();
});
afterAll(() => platform.close());
afterEach(() => cli?.cleanup());

beforeEach(async () => {
  cli = await mastraCli(platform.url);
  projectId = (await cli.json<{ id: string }>(['projects', 'create', 'Research Bot'])).id;
  cli.env.MASTRA_PROJECT_ID = projectId;
}, 60_000);

function seedExperiment(datasetId: string, id: string, results: { status: string | null; output: unknown }[]) {
  const now = new Date().toISOString();
  platform.experiments.set(id, {
    id,
    projectId,
    datasetId,
    name: `run ${id}`,
    datasetVersion: 3,
    targetType: 'agent',
    targetId: 'support',
    status: 'completed',
    totalItems: results.length,
    succeededCount: results.length,
    failedCount: 0,
    skippedCount: 0,
    startedAt: now,
    completedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  platform.experimentResults.set(
    id,
    results.map((r, i) => ({
      id: `${id}_r${i}`,
      experimentId: id,
      itemId: `item_${i}`,
      itemDatasetVersion: 3,
      input: 'q',
      output: r.output,
      groundTruth: null,
      metadata: null,
      error: null,
      status: r.status,
      tags: null,
      traceId: null,
      retryCount: 0,
      attempt: 1,
      startedAt: now,
      completedAt: now,
      createdAt: now,
    })),
  );
}

describe('mastra datasets', () => {
  it('creates a dataset, fills it from a file and from flags, pages and deletes items', async () => {
    const { id } = await cli.json<{ id: string }>(['datasets', 'create', 'Support questions', '--description', 'FAQ']);
    expect(platform.datasets.get(id)).toMatchObject({ projectId, name: 'Support questions', description: 'FAQ' });

    const jsonl = join(dir, 'items.jsonl');
    writeFileSync(
      jsonl,
      [
        JSON.stringify({ input: 'How do I reset my password?', groundTruth: 'Settings > Security' }),
        '',
        JSON.stringify({ input: { question: 'Refunds?' }, groundTruth: 'Within 30 days' }),
      ].join('\n'),
    );
    const added = await cli.json<{ id: string }[]>(['datasets', 'items', 'add', id, '--file', jsonl]);
    expect(added).toHaveLength(2);
    await cli.json([
      'datasets',
      'items',
      'add',
      id,
      '--input',
      'Where is my order?',
      '--ground-truth',
      '{"intent":"track"}',
    ]);
    const stored = platform.datasetItems.get(id)!;
    expect(stored.map(item => [item.input, item.groundTruth])).toEqual([
      ['How do I reset my password?', 'Settings > Security'],
      [{ question: 'Refunds?' }, 'Within 30 days'],
      ['Where is my order?', { intent: 'track' }],
    ]);

    const first = await cli.run(['datasets', 'items', 'list', id, '--limit', '2']);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(stripVTControlCharacters(first.stdout)).toContain('More: --page 2');
    const second = await cli.json<{ items: { input: unknown }[] }>([
      'datasets',
      'items',
      'list',
      id,
      '--limit',
      '2',
      '--page',
      '2',
    ]);
    expect(second.items.map(item => item.input)).toEqual(['Where is my order?']);
    const found = await cli.json<{ items: { id: string }[] }>(['datasets', 'items', 'list', id, '--search', 'Refunds']);
    expect(found.items.map(item => item.id)).toEqual([stored[1]!.id]);

    const before = (await cli.json<{ version: number }>(['datasets', 'show', id])).version;
    await cli.json(['datasets', 'items', 'delete', id, stored[0]!.id, stored[2]!.id]);
    const left = await cli.json<{ items: { id: string }[] }>(['datasets', 'items', 'list', id]);
    expect(left.items.map(item => item.id)).toEqual([stored[1]!.id]);
    // The earlier version still has the deleted items.
    const earlier = await cli.json<{ items: { id: string }[] }>([
      'datasets',
      'items',
      'list',
      id,
      '--dataset-version',
      String(before),
    ]);
    expect(earlier.items.map(item => item.id)).toEqual(stored.map(item => item.id));

    // Deletes already made stay made, so a later failure says which went through.
    const partial = await cli.run(['datasets', 'items', 'delete', id, stored[1]!.id, 'item_nope']);
    expect(partial.exitCode).toBe(1);
    expect(partial.stderr).toContain(`Deleted ${stored[1]!.id} before item_nope failed.`);
    expect((await cli.json<{ items: unknown[] }>(['datasets', 'items', 'list', id])).items).toEqual([]);

    expect(await cli.json(['datasets', 'show', id])).toMatchObject({
      id,
      name: 'Support questions',
      description: 'FAQ',
    });
    expect((await cli.json<{ id: string }[]>(['datasets', 'list'])).map(d => d.id)).toEqual([id]);
    const unconfirmed = await cli.run(['datasets', 'delete', id]);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stderr.trim()).toBe(`Error: Pass --yes to delete dataset ${id} and its items.`);
    expect(platform.datasets.has(id)).toBe(true);

    await cli.json(['datasets', 'delete', id, '--yes']);
    expect(platform.datasets.has(id)).toBe(false);
  }, 180_000);

  it('rejects an items file whose rows have no input, adding nothing', async () => {
    const { id } = await cli.json<{ id: string }>(['datasets', 'create', 'qa']);
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify([{ input: 'ok' }, { question: 'no input' }]));
    const result = await cli.run(['datasets', 'items', 'add', id, '--file', file]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Item 2 in');
    expect(platform.datasetItems.get(id)).toEqual([]);
  }, 60_000);
});

describe('mastra datasets experiments', () => {
  it('lists, shows, reads results of, compares and deletes experiments', async () => {
    const { id } = await cli.json<{ id: string }>(['datasets', 'create', 'qa']);
    seedExperiment(id, 'exp_a', [
      { status: 'needs-review', output: 'maybe' },
      { status: 'reviewed', output: { answer: 'yes' } },
    ]);
    seedExperiment(id, 'exp_b', [{ status: null, output: 'no' }]);

    const listed = await cli.json<{ experiments: { id: string }[] }>(['datasets', 'experiments', 'list', id]);
    expect(listed.experiments.map(e => e.id)).toEqual(['exp_a', 'exp_b']);

    const shown = await cli.run(['datasets', 'experiments', 'show', 'exp_a']);
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(stripVTControlCharacters(shown.stdout)).toContain('2 succeeded, 0 failed, 0 skipped of 2');

    const review = await cli.json<{ results: { id: string }[] }>([
      'datasets',
      'experiments',
      'results',
      'exp_a',
      '--status',
      'needs-review',
    ]);
    expect(review.results.map(r => r.id)).toEqual(['exp_a_r0']);

    const comparison = await cli.run(['datasets', 'experiments', 'compare', 'exp_a', 'exp_b', '--baseline', 'exp_b']);
    expect(comparison.exitCode, comparison.stderr).toBe(0);
    expect(JSON.parse(comparison.stdout)).toEqual({ baselineId: 'exp_b', items: [] });

    const unconfirmed = await cli.run(['datasets', 'experiments', 'delete', 'exp_a']);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stderr.trim()).toBe('Error: Pass --yes to delete experiment exp_a and its results.');
    expect(platform.experiments.has('exp_a')).toBe(true);

    await cli.json(['datasets', 'experiments', 'delete', 'exp_a', '--yes']);
    expect(platform.experiments.has('exp_a')).toBe(false);
    const missing = await cli.run(['datasets', 'experiments', 'show', 'exp_a']);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain('Experiment exp_a not found');
  }, 180_000);
});
