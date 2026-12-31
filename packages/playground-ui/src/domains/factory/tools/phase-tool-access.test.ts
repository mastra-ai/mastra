import { describe, expect, it } from 'vitest';

import {
  accessSummary,
  lockedReason,
  lockedTools,
  toolsCanDiffer,
  usableTools,
  withToolAccess,
} from './phase-tool-access';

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

  it('names a phase ending with a tool among those that may call it', () => {
    const ending = board.map(phase => (phase.key === 'pr-review' ? { ...phase, exitTool: { id: CREATE } } : phase));
    expect(accessSummary(ending, CREATE)).toBe('Only in Building, Review');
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

  it('keeps opening change requests granted, by every working phase, since Factory finds the self-review by that grant', () => {
    const changes = withToolAccess(work({ execute: [CREATE] }), 'planning', [CREATE, REVIEW, MERGE], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ planning: [CREATE] });
    const everywhere = work({ planning: [CREATE], execute: [CREATE] });
    expect(Object.fromEntries(withToolAccess(everywhere, 'pr-review', [CREATE, REVIEW, MERGE], CATALOG))).toEqual({
      'pr-review': [CREATE],
    });
  });

  it("keeps a grant the catalog couldn't check on while only this phase holds it, so it can't open to every phase", () => {
    const board = work({
      execute: ['linear_update_issue'],
      review: ['slack_post', 'jira_comment'],
      planning: ['jira_comment'],
    });
    expect(lockedTools(board, 'execute', CATALOG, ['linear_update_issue'])).toContain('linear_update_issue');
    expect(lockedReason(board, 'execute', 'linear_update_issue', ['linear_update_issue'])).toMatch(
      /until the tools load/,
    );
    // Shared with another phase, it can be taken back here.
    expect(lockedTools(board, 'pr-review', CATALOG, ['slack_post', 'jira_comment'])).toEqual(['slack_post']);
  });

  it("keeps this phase's exit tool locked on when the catalog couldn't check it, even while another phase grants it", () => {
    const board = work({
      planning: ['jira_comment'],
      execute: ['deploy_preview'],
      review: ['deploy_preview', 'jira_comment'],
    }).map(phase => (phase.key === 'pr-review' ? { ...phase, exitTool: { id: 'deploy_preview' } } : phase));
    const unchecked = ['deploy_preview', 'jira_comment'];
    expect(lockedTools(board, 'pr-review', CATALOG, unchecked)).toEqual(['deploy_preview']);
    expect(lockedReason(board, 'pr-review', 'deploy_preview', unchecked)).toBe(
      "This phase's exit tool, so it can always call it.",
    );
  });

  it("leaves the order of a phase's grants alone when its access doesn't change", () => {
    const ordered = work({ execute: [MERGE, CREATE], review: [REVIEW, MERGE] });
    const changes = withToolAccess(ordered, 'execute', [MERGE, CREATE, REVIEW], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [MERGE, CREATE, REVIEW] });
  });

  it("can't turn off a tool only this phase may call, and keeps the switch locked", () => {
    expect(lockedTools(board, 'execute', CATALOG)).toEqual([CREATE]);
    expect(lockedReason(board, 'execute', CREATE)).toBe('Only this phase may call it, so it stays on.');
    expect(withToolAccess(board, 'execute', [MERGE], CATALOG).size).toBe(0);
  });

  it('takes back a granted tool the catalog no longer lists from this phase only', () => {
    const stale = work({ execute: [CREATE, 'removed_tool'], review: ['removed_tool'] });
    expect(usableTools(stale, 'execute', CATALOG)).toEqual([CREATE, REVIEW, MERGE, 'removed_tool']);
    const changes = withToolAccess(stale, 'execute', [CREATE, REVIEW, MERGE], CATALOG);
    expect(Object.fromEntries(changes)).toEqual({ execute: [CREATE] });
  });

  it('lets a phase call its exit tool whatever the grants say, and keeps that switch locked', () => {
    const exits = work({ execute: [CREATE] }).map(phase =>
      phase.key === 'pr-review' ? { ...phase, exitTool: { id: CREATE } } : phase,
    );
    expect(usableTools(exits, 'pr-review', CATALOG)).toEqual([CREATE, REVIEW, MERGE]);
    expect(lockedTools(exits, 'pr-review', CATALOG)).toEqual([CREATE]);
    expect(lockedReason(exits, 'pr-review', CREATE)).toBe("This phase's exit tool, so it can always call it.");
    // Turning everything off leaves the exit tool alone and grants the rest to the other working phases.
    expect(Object.fromEntries(withToolAccess(exits, 'pr-review', [CREATE], CATALOG))).toEqual({
      planning: [REVIEW, MERGE],
      execute: [CREATE, REVIEW, MERGE],
    });
  });

  it('knows when a board has only one working phase, whose tools nothing can narrow', () => {
    expect(toolsCanDiffer(board)).toBe(true);
    expect(toolsCanDiffer(board.filter(phase => phase.key !== 'planning' && phase.key !== 'pr-review'))).toBe(false);
  });

  it('never makes a pull-request review phase the self-review by turning the create tool off elsewhere', () => {
    const board = [
      { key: 'make', name: 'Make', kind: 'working', runner: { context: 'work' } },
      { key: 'pr', name: 'PR review', kind: 'working', runner: { context: 'review' } },
    ];
    expect(lockedTools(board, 'make', CATALOG)).toEqual([CREATE]);
    expect(lockedReason(board, 'make', CREATE)).toBe(
      'Changing it here would move which phase is the self-review or the pull request review. Switch it on in the phase that should self-review, or end that phase with factory_self_review or this tool.',
    );
    expect(Object.fromEntries(withToolAccess(board, 'make', [REVIEW, MERGE], CATALOG))).toEqual({});
    // Turning it off in the review phase grants it to the work phase only, which is fine.
    expect(Object.fromEntries(withToolAccess(board, 'pr', [REVIEW, MERGE], CATALOG))).toEqual({ make: [CREATE] });
    // A review phase that ends by opening the change request already is the self-review, so it can take the grant.
    const selfReview = board.map(phase => (phase.key === 'pr' ? { ...phase, exitTool: { id: CREATE } } : phase));
    expect(lockedTools(selfReview, 'make', CATALOG)).toEqual([]);
    expect(Object.fromEntries(withToolAccess(selfReview, 'make', [REVIEW, MERGE], CATALOG))).toEqual({ pr: [CREATE] });
  });

  it('keeps the pull request review where it is when another phase turns the create tool off', () => {
    // PR review ends by opening the change request but grants nothing, and keeps a card while it waits for changes.
    const board = [
      { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' } },
      {
        key: 'pr',
        name: 'PR review',
        kind: 'working',
        runner: { context: 'review' },
        exitTool: { id: CREATE },
        outcomes: [{ to: 'pr' }, { to: 'build' }],
      },
    ];
    expect(lockedTools(board, 'build', CATALOG)).toContain(CREATE);
    expect(Object.fromEntries(withToolAccess(board, 'build', [REVIEW, MERGE], CATALOG))).toEqual({});
  });

  it('keeps a self-review with no exit tool when an earlier review phase would gain the create tool', () => {
    const board = [
      { key: 'make', name: 'Make', kind: 'working', runner: { context: 'work' }, tools: [CREATE] },
      { key: 'qa', name: 'QA', kind: 'working', runner: { context: 'review' } },
      { key: 'self', name: 'Self-review', kind: 'working', runner: { context: 'review' }, tools: [CREATE] },
    ];
    // QA comes first, so granting it there would take the self-review from Self-review.
    expect(lockedTools(board, 'qa', CATALOG)).toContain(CREATE);
    expect(Object.fromEntries(withToolAccess(board, 'qa', [CREATE, REVIEW, MERGE], CATALOG))).toEqual({});
    // Make turning it off grants it to Self-review alone, which already is the self-review.
    expect(lockedTools(board, 'make', CATALOG)).not.toContain(CREATE);
    expect(Object.fromEntries(withToolAccess(board, 'make', [REVIEW, MERGE], CATALOG))).toEqual({ make: null });
  });
});
