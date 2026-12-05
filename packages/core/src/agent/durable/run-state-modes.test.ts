import { describe, expect, it } from 'vitest';
import { RUN_STATE_MODES } from './run-state-modes';
import type { RunStateFieldMode } from './run-state-modes';

const rows = Object.entries(RUN_STATE_MODES) as [string, RunStateFieldMode][];

describe('durable run-state modes', () => {
  it('gives every field a known mode', () => {
    const invalid = rows.filter(([, row]) => !['S', 'R', 'L', 'P', 'X'].includes(row.mode)).map(([field]) => field);
    expect(invalid).toEqual([]);
  });

  it('names the source of every rebuilt field', () => {
    const missing = rows.filter(([, row]) => row.mode === 'R' && !row.source).map(([field]) => field);
    expect(missing).toEqual([]);
  });

  it('links every lost or suspected field to a ticket', () => {
    const missing = rows.filter(([, row]) => row.status && !/^COR-\d+$/.test(row.ticket ?? '')).map(([field]) => field);
    expect(missing).toEqual([]);
  });

  it('only sets a ticket on lost or suspected fields', () => {
    const stray = rows.filter(([, row]) => row.ticket && !row.status).map(([field]) => field);
    expect(stray).toEqual([]);
  });
});
