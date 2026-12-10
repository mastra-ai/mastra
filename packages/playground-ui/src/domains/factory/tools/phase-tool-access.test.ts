import { describe, expect, it } from 'vitest';

import { accessSummary, soleTools, usableTools, withToolAccess } from './phase-tool-access';

const CREATE = 'source_control_create_change_request';
const REVIEW = 'source_control_review_change_request';
const MERGE = 'source_control_merge_change_request';
const CATALOG = [CREATE, REVIEW, MERGE];

/** Work's shape: a resting intake, three working phases, a terminal done. */
function work(grants: { planning?: string[]; execute?: string[]; review?: string[] } = {}) {
  return [
    { key: 'intake', name: 'Intake', kind: 'resting' },
    { key: 'planning', name: 'Planning', kind: 'working', tools: grants.planning ?? null },
    { key: 'execute', name: 'Building', kind: 'working', tools: grants.execute ?? null },
    { key: 'pr-review', name: 'Review', kind: 'working', tools: grants.review ?? null },
    { key: 'done', name: 'Done', kind: 'terminal' },
  ];
}

describe('phase tool access', () => {
  const board = work({ execute: [CREATE], review: [REVIEW] });

  it('lets a phase call what it grants and what no phase grants', () => {
    expect(usableTools(board, 'execute', CATALOG)).toEqual([CREATE, MERGE]);
    expect(usableTools(board, 'pr-review', CATALOG)).toEqual([REVIEW, MERGE]);
    expect(usableTools(board, 'planning', CATALOG)).toEqual([MERGE]);
  });

  it('says which phases may call a tool', () => {
    expect(accessSummary(board, CREATE)).toBe('Only in Building');
    expect(accessSummary(board, MERGE)).toBe('Every phase');
  });

  it('grants a tool every phase may call to the phases that keep it when one turns it off', () => {
    const changes = withToolAccess(board, 'planning', [], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [CREATE, MERGE], 'pr-review': [REVIEW, MERGE] });
  });

  it('adds a phase to a grant when it turns the tool on', () => {
    const changes = withToolAccess(board, 'execute', [CREATE, REVIEW, MERGE], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [CREATE, REVIEW] });
  });

  it('grants a tool nowhere once every working phase may call it again', () => {
    const narrowed = work({ execute: [MERGE], review: [MERGE] });
    const changes = withToolAccess(narrowed, 'planning', [CREATE, REVIEW, MERGE], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: null, 'pr-review': null });
  });

  it("leaves the order of a phase's grants alone when its access doesn't change", () => {
    const ordered = work({ execute: [MERGE, CREATE], review: [REVIEW, MERGE] });
    const changes = withToolAccess(ordered, 'execute', [MERGE, CREATE, REVIEW], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [MERGE, CREATE, REVIEW] });
  });

  it("can't turn off a tool only this phase may call, and keeps the switch locked", () => {
    expect(soleTools(board, 'execute', CATALOG)).toEqual([CREATE]);
    expect(withToolAccess(board, 'execute', [MERGE], CATALOG).size).toBe(0);
  });

  it('takes back a granted tool the catalog no longer lists from this phase only', () => {
    const stale = work({ execute: [CREATE, 'removed_tool'], review: ['removed_tool'] });
    expect(usableTools(stale, 'execute', CATALOG)).toEqual([CREATE, REVIEW, MERGE, 'removed_tool']);
    const changes = withToolAccess(stale, 'execute', [CREATE, REVIEW, MERGE], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [CREATE] });
  });
});
