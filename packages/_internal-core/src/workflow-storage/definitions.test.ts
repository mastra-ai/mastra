import { describe, expect, it } from 'vitest';
import { parseWorkflowDefinition } from './index';

const row = {
  id: 'daily-report',
  inputSchema: '{"type":"object"}',
  outputSchema: 'false',
  graph: '[]',
  schedule: '{"cron":"0 9 * * *"}',
  status: 'active',
  source: 'storage',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// The storages can't write broken JSON, so their shared tests can't cover it.
describe('a stored workflow with broken JSON', () => {
  it('still loads when only the schedule is broken', () => {
    expect(parseWorkflowDefinition({ ...row, schedule: '{"cron":' })).toMatchObject({
      inputSchema: { type: 'object' },
      outputSchema: false,
      graph: [],
      schedule: '{"cron":',
    });
  });

  it('names the row and the column of a broken graph or schema', () => {
    for (const column of ['graph', 'inputSchema', 'stateSchema']) {
      expect(() => parseWorkflowDefinition({ ...row, [column]: '{"type":' })).toThrow(
        `Workflow definition row "daily-report" has malformed JSON in column "${column}".`,
      );
    }
  });

  it('refuses a row without a graph', () => {
    expect(() => parseWorkflowDefinition({ ...row, graph: 'null' })).toThrow(
      'Workflow definition row "daily-report" is missing required JSON columns.',
    );
  });
});
