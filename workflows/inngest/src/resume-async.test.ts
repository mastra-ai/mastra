import { Mastra } from '@mastra/core/mastra';
import { MockStore } from '@mastra/core/storage';
import type { WorkflowRunStatus } from '@mastra/core/workflows';
import { Inngest } from 'inngest';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import type { InngestRun } from './run';
import { init } from './index';

/**
 * Focused unit tests for InngestRun.resumeAsync().
 *
 * These tests do NOT require a live Inngest dev server. They mock `inngest.send()`
 * and assert the core invariant from issue #17156: `resumeAsync()` dispatches the
 * resume event and returns immediately with `{ runId }`, WITHOUT polling via
 * `getRunOutput()`.
 */
describe('InngestRun.resumeAsync()', () => {
  let inngest: Inngest;
  let sendMock: ReturnType<typeof vi.fn>;

  function buildWorkflow() {
    const { createWorkflow, createStep } = init(inngest);

    const step1 = createStep({
      id: 'step1',
      inputSchema: z.object({ value: z.string() }),
      resumeSchema: z.object({ resumed: z.string() }),
      suspendSchema: z.object({}),
      outputSchema: z.object({ result: z.string() }),
      execute: async ({ inputData, resumeData, suspend }) => {
        if (!resumeData) {
          return suspend({});
        }
        return { result: `${inputData.value}:${resumeData.resumed}` };
      },
    });

    const workflow = createWorkflow({
      id: 'resume-async-wf',
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({ result: z.string() }),
      steps: [step1],
    });
    workflow.then(step1).commit();

    return { workflow, step1 };
  }

  async function createSuspendedRun(status: WorkflowRunStatus = 'suspended') {
    const { workflow, step1 } = buildWorkflow();

    const mastra = new Mastra({
      storage: new MockStore(),

      workflows: { 'resume-async-wf': workflow as any },
    });

    const run = (await workflow.createRun()) as unknown as InngestRun;

    // Seed a suspended snapshot directly so we don't need to run the workflow.
    const storage = mastra.getStorage()!;
    const workflowsStore = await storage.getStore('workflows');
    await workflowsStore!.persistWorkflowSnapshot({
      workflowName: 'resume-async-wf',
      runId: run.runId,
      snapshot: {
        runId: run.runId,
        serializedStepGraph: run.serializedStepGraph,
        status,
        value: {},
        result: status === 'success' ? { result: 'hello:done' } : undefined,
        error: status === 'failed' ? { name: 'Error', message: 'boom' } : undefined,

        context: { input: { value: 'hello' } } as any,
        activePaths: [],
        suspendedPaths: { step1: [0] },
        activeStepsPath: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      },
    });

    return { run, step1, mastra, workflowsStore: workflowsStore! };
  }

  beforeEach(() => {
    sendMock = vi.fn().mockResolvedValue({ ids: ['evt_123'] });
    inngest = new Inngest({ id: 'mastra-test', baseUrl: 'http://localhost:9999' });
    // Replace the real transport with our mock.

    (inngest as any).send = sendMock;
  });

  it('returns { runId } immediately and does NOT poll getRunOutput', async () => {
    const { run } = await createSuspendedRun();

    const getRunOutputSpy = vi.spyOn(run, 'getRunOutput');

    const result = await run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } });

    expect(result).toEqual({ runId: run.runId });
    expect(getRunOutputSpy).not.toHaveBeenCalled();
  });

  it('dispatches the resume event with the correct payload', async () => {
    const { run } = await createSuspendedRun();

    await run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const sentEvent = sendMock.mock.calls[0][0];
    expect(sentEvent.name).toBe('workflow.resume-async-wf');
    expect(sentEvent.data.runId).toBe(run.runId);
    expect(sentEvent.data).not.toHaveProperty('initialState');
    expect(sentEvent.data).not.toHaveProperty('stepResults');
    expect(sentEvent.data.resume.steps).toEqual(['step1']);
    expect(sentEvent.data.resume).not.toHaveProperty('stepResults');
    expect(sentEvent.data.resume.resumePayload).toEqual({ resumed: 'world' });
  });

  it('resumes a run still in memory under the resourceId it is reopened with (#32405)', async () => {
    const { run, mastra, workflowsStore } = await createSuspendedRun();
    const workflow = mastra.getWorkflow('resume-async-wf');
    await workflow.createRun({ runId: run.runId, resourceId: 'user-1' });
    const reopened = await workflow.createRun({ runId: run.runId, resourceId: 'user-2' });
    expect(reopened).toBe(run);
    // Reopening without one keeps the current owner.
    await workflow.createRun({ runId: run.runId });

    await run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } });

    const stored = await workflowsStore.getWorkflowRunById({ workflowName: 'resume-async-wf', runId: run.runId });
    expect(stored?.resourceId).toBe('user-2');
  });

  it('updates the snapshot to running before sending the event', async () => {
    const { run, workflowsStore } = await createSuspendedRun();

    let statusAtSendTime: string | undefined;
    sendMock.mockImplementation(async () => {
      const snap = await workflowsStore.loadWorkflowSnapshot({
        workflowName: 'resume-async-wf',
        runId: run.runId,
      });
      statusAtSendTime = snap?.status;
      return { ids: ['evt_123'] };
    });

    await run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } });

    expect(statusAtSendTime).toBe('running');
  });

  it('rolls back the snapshot to suspended when event send fails', async () => {
    const { run, workflowsStore } = await createSuspendedRun();

    sendMock.mockRejectedValueOnce(new Error('inngest send failed'));

    await expect(run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } })).rejects.toThrow(
      'inngest send failed',
    );

    const snap = await workflowsStore.loadWorkflowSnapshot({
      workflowName: 'resume-async-wf',
      runId: run.runId,
    });
    expect(snap?.status).toBe('suspended');
  });

  describe.each(['success', 'failed', 'running'] as const)('when the run is %s', status => {
    it.each(['resume', 'resumeAsync'] as const)(
      '%s() rejects with WORKFLOW_RUN_NOT_SUSPENDED and leaves the snapshot untouched',
      async method => {
        const { run, workflowsStore } = await createSuspendedRun(status);
        const before = await workflowsStore.loadWorkflowSnapshot({ workflowName: 'resume-async-wf', runId: run.runId });

        await expect(run[method]({ step: 'step1', resumeData: { resumed: 'world' } })).rejects.toMatchObject({
          id: 'WORKFLOW_RUN_NOT_SUSPENDED',
        });

        const after = await workflowsStore.loadWorkflowSnapshot({ workflowName: 'resume-async-wf', runId: run.runId });
        expect(after).toEqual(before);
        expect(after?.status).toBe(status);
        expect(sendMock).not.toHaveBeenCalled();
      },
    );
  });

  it('waits for a running run to persist its suspension before resuming it', async () => {
    // A step can trigger resume right after suspend(), before the suspended snapshot is written.
    const { run, workflowsStore } = await createSuspendedRun('running');
    const running = await workflowsStore.loadWorkflowSnapshot({ workflowName: 'resume-async-wf', runId: run.runId });

    const resumePromise = run.resumeAsync({ step: 'step1', resumeData: { resumed: 'world' } });
    await new Promise(resolve => setTimeout(resolve, 50));
    await workflowsStore.persistWorkflowSnapshot({
      workflowName: 'resume-async-wf',
      runId: run.runId,
      snapshot: { ...running!, status: 'suspended', timestamp: Date.now() },
    });

    await expect(resumePromise).resolves.toEqual({ runId: run.runId });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const snap = await workflowsStore.loadWorkflowSnapshot({ workflowName: 'resume-async-wf', runId: run.runId });
    expect(snap?.status).toBe('running');
  });

  it('lets only one of two concurrent resumes of the same suspension dispatch an event', async () => {
    const { run, workflowsStore } = await createSuspendedRun();

    const results = await Promise.allSettled([
      run.resumeAsync({ step: 'step1', resumeData: { resumed: 'first' } }),
      run.resumeAsync({ step: 'step1', resumeData: { resumed: 'second' } }),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ id: 'WORKFLOW_RESUME_ALREADY_CLAIMED' });
    expect(sendMock).toHaveBeenCalledTimes(1);

    const snap = await workflowsStore.loadWorkflowSnapshot({ workflowName: 'resume-async-wf', runId: run.runId });
    expect(snap?.status).toBe('running');
  });
});
