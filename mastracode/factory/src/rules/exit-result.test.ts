import { submitPlanTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';

import { exitApproved, exitOutcome, exitRefused, readExitResult } from './exit-result.js';

/** What core's submit_plan returns once a person (or the auto-approve loop) answers it. */
async function answeredPlan(resumeData: { action: 'approved' | 'rejected'; feedback?: string }) {
  const result: unknown = await submitPlanTool.execute!({ path: 'plans/fix.md' }, {
    agent: { resumeData: { path: 'plans/fix.md', ...resumeData }, suspend: async () => undefined },
  } as never);
  // Stored results are JSON, as the transcript holds them.
  return JSON.parse(JSON.stringify(result)) as unknown;
}

describe('readExitResult', () => {
  it("reads core's submit_plan answer: an approved plan approves, one sent back refuses", async () => {
    expect(readExitResult('submit_plan', 'success', await answeredPlan({ action: 'approved' }))).toMatchObject({
      factoryExit: 'approved',
    });
    expect(
      readExitResult('submit_plan', 'success', await answeredPlan({ action: 'rejected', feedback: 'Split it.' })),
    ).toMatchObject({ factoryExit: 'refused', reason: expect.stringContaining('Split it.') });
    expect(readExitResult('submit_plan', 'success', await answeredPlan({ action: 'rejected' }))).toMatchObject({
      factoryExit: 'refused',
    });
  });

  it('never reads a submit_plan result that neither approves nor sends back a plan as either', () => {
    expect(readExitResult('submit_plan', 'success', { content: 'Plan submitted for review.' })).toBeUndefined();
    expect(readExitResult('submit_plan', 'success', { content: 'Cannot submit plan: no file.', isError: true })).toBe(
      undefined,
    );
  });

  it('takes a branded result at its word, and any other successful call as approval', () => {
    expect(readExitResult('task_check', 'success', exitRefused({ reason: 'No.' }))).toEqual({
      factoryExit: 'refused',
      reason: 'No.',
    });
    expect(readExitResult('task_check', 'success', exitApproved({ reason: 'Yes.' }))).toMatchObject({
      factoryExit: 'approved',
    });
    expect(readExitResult('task_check', 'success', { done: true })).toMatchObject({ factoryExit: 'approved' });
    const named = exitOutcome({ outcome: 'park', reason: 'Third round.' });
    expect(readExitResult('task_check', 'success', JSON.parse(JSON.stringify(named)))).toEqual(named);
    // A result naming no outcome isn't one: the call reads as a plain success.
    expect(readExitResult('task_check', 'success', { factoryExit: 'outcome', reason: 'x' })).toMatchObject({
      factoryExit: 'approved',
    });
  });

  it('reads no result from a call that failed, however it says so', () => {
    expect(readExitResult('task_check', 'error', 'boom')).toBeUndefined();
    expect(readExitResult('task_check', 'success', { content: 'boom', isError: true })).toBeUndefined();
    expect(readExitResult('task_check', 'success', { error: 'boom' })).toBeUndefined();
    expect(readExitResult('task_check', 'success', { error: { message: 'boom' } })).toBeUndefined();
  });
});
