import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleWorkflowCode, DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { describe, expect, it } from 'vitest';

import { buildTemporalWorkflowModule } from './workflows';

// The replay Worker logs every state change at INFO, which buries this file's own output.
Runtime.install({ logger: new DefaultLogger('WARN') });

const WORKFLOW_ID = 'parallel-replay';
const TASK_QUEUE = 'mastra-tracing-replay';
const STARTED_AT = Date.parse('2026-01-01T00:00:00Z');
const CHILD = {
  namespace: 'default',
  workflowType: { name: 'packingWorkflow' },
  // The SDK derives the child's id from the run id below, so the two go together.
  workflowExecution: {
    workflowId: 'de04ac4f-1c13-4ae0-89db-a7c9574e88d1',
    runId: '01a28b86-2b43-74d6-b389-e2633da2e755',
  },
};

function jsonPayload(value: unknown) {
  return {
    metadata: { encoding: Buffer.from('json/plain').toString('base64') },
    data: Buffer.from(JSON.stringify(value)).toString('base64'),
  };
}

function workflowTask(events: unknown[]) {
  events.push({
    eventId: String(events.length + 1),
    eventType: 'WorkflowTaskScheduled',
    workflowTaskScheduledEventAttributes: {
      taskQueue: { name: TASK_QUEUE, kind: 'Normal' },
      startToCloseTimeout: '10s',
      attempt: 1,
    },
  });
  events.push({
    eventId: String(events.length + 1),
    eventType: 'WorkflowTaskStarted',
    workflowTaskStartedEventAttributes: {
      scheduledEventId: String(events.length),
      identity: 'replay-test',
      historySizeBytes: '1',
    },
  });
  events.push({
    eventId: String(events.length + 1),
    eventType: 'WorkflowTaskCompleted',
    workflowTaskCompletedEventAttributes: {
      scheduledEventId: String(events.length - 1),
      startedEventId: String(events.length),
      identity: 'replay-test',
    },
  });
}

/**
 * The history a Worker from before tracing recorded for `.parallel([packingWorkflow, side])`: it
 * started the child Workflow, then scheduled the step's Activity, in one Workflow Task. A client
 * with tracing started the run, so the run asks for a trace that this Worker never recorded: no
 * `mastra.tracing` patch marker and no span Activity.
 *
 * Written by hand because the suite has no Temporal server to record one, mirroring the events and
 * ids of a run on the last Worker without tracing.
 */
function preTracingHistory() {
  const input = { inputData: { city: 'Delhi' }, runId: 'run-1', tracing: {} };
  const events: unknown[] = [
    {
      eventId: '1',
      eventType: 'WorkflowExecutionStarted',
      workflowExecutionStartedEventAttributes: {
        workflowType: { name: 'parallelReplayWorkflow' },
        taskQueue: { name: TASK_QUEUE, kind: 'Normal' },
        workflowExecutionTimeout: '0s',
        workflowRunTimeout: '0s',
        workflowTaskTimeout: '10s',
        originalExecutionRunId: '01a28b86-2b1a-7a19-959c-2ae4a308ec03',
        firstWorkflowTaskBackoff: '0s',
        attempt: 1,
        header: {},
        memo: {},
        searchAttributes: {},
        input: { payloads: [jsonPayload(input)] },
      },
    },
  ];

  workflowTask(events); // ids 2-4: starts the child, then schedules the Activity
  events.push({
    eventId: '5',
    eventType: 'StartChildWorkflowExecutionInitiated',
    startChildWorkflowExecutionInitiatedEventAttributes: {
      namespace: CHILD.namespace,
      workflowId: CHILD.workflowExecution.workflowId,
      workflowType: CHILD.workflowType,
      taskQueue: { name: TASK_QUEUE, kind: 'Normal' },
      input: { payloads: [jsonPayload({ inputData: input.inputData, runId: input.runId })] },
      workflowTaskCompletedEventId: '4',
      header: {},
    },
  });
  events.push({
    eventId: '6',
    eventType: 'ActivityTaskScheduled',
    activityTaskScheduledEventAttributes: {
      activityId: '1',
      activityType: { name: 'side' },
      taskQueue: { name: TASK_QUEUE, kind: 'Normal' },
      header: {},
      startToCloseTimeout: '60s',
      workflowTaskCompletedEventId: '4',
    },
  });
  events.push({
    eventId: '7',
    eventType: 'ChildWorkflowExecutionStarted',
    childWorkflowExecutionStartedEventAttributes: { ...CHILD, initiatedEventId: '5', header: {} },
  });
  events.push({
    eventId: '8',
    eventType: 'ActivityTaskStarted',
    activityTaskStartedEventAttributes: { scheduledEventId: '6', identity: 'replay-test', attempt: 1 },
  });
  events.push({
    eventId: '9',
    eventType: 'ActivityTaskCompleted',
    activityTaskCompletedEventAttributes: {
      result: { payloads: [jsonPayload({ city: 'Delhi' })] },
      scheduledEventId: '6',
      startedEventId: '8',
    },
  });
  events.push({
    eventId: '10',
    eventType: 'ChildWorkflowExecutionCompleted',
    childWorkflowExecutionCompletedEventAttributes: {
      ...CHILD,
      result: { payloads: [jsonPayload({ status: 'success', result: { city: 'Delhi' }, steps: {} })] },
      initiatedEventId: '5',
      startedEventId: '7',
    },
  });
  workflowTask(events); // ids 11-13: the Workflow Task after both branches finished
  events.push({
    eventId: '14',
    eventType: 'WorkflowExecutionCompleted',
    workflowExecutionCompletedEventAttributes: {
      workflowTaskCompletedEventId: '13',
      result: { payloads: [jsonPayload({ status: 'success' })] },
    },
  });

  return {
    events: events.map((event, index) => ({
      ...(event as Record<string, unknown>),
      eventTime: new Date(STARTED_AT + index * 1_000).toISOString(),
    })),
  };
}

describe('tracing replay', () => {
  it('replays a history from before tracing without a non-determinism error', async () => {
    // The bundle's Webpack pass resolves `@temporalio/workflow` from the workflow file's directory
    // upwards, so the workflow has to live inside the package rather than in the system temp dir.
    const workingDirectory = fileURLToPath(new URL('../../node_modules/.cache/tracing-replay/', import.meta.url));
    await mkdir(workingDirectory, { recursive: true });
    const directory = await mkdtemp(path.join(workingDirectory, 'run-'));

    try {
      const inputPath = path.join(directory, 'tracing-replay-workflow.mjs');
      await writeFile(
        inputPath,
        `
        import { createStep, createWorkflow } from '@mastra/core/workflows';

        const pack = createStep({ id: 'pack', execute: async ({ inputData }) => inputData });
        const side = createStep({ id: 'side', execute: async ({ inputData }) => inputData });

        export const packingWorkflow = createWorkflow({ id: 'packing' }).then(pack).commit();
        export const parallelReplayWorkflow = createWorkflow({ id: '${WORKFLOW_ID}' }).parallel([packingWorkflow, side]).commit();
      `,
      );
      const { outputPath } = await buildTemporalWorkflowModule(inputPath, directory, 'workflow.mjs');
      const workflowBundle = await bundleWorkflowCode({
        workflowsPath: outputPath,
        logger: new DefaultLogger('ERROR'),
      });

      await expect(
        Worker.runReplayHistory({ workflowBundle }, preTracingHistory(), WORKFLOW_ID),
      ).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
