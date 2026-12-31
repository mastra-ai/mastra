import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleWorkflowCode, DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { describe, expect, it } from 'vitest';

import { buildTemporalWorkflowModule } from './workflows';

// The replay Worker logs every state change at INFO, which buries this file's own output.
Runtime.install({ logger: new DefaultLogger('WARN') });

// A bare name that also parses as a date is the case that broke: the pre-fix transform emitted it
// as a string and the runtime read it as a literal deadline.
const DATE_LIKE_IDENTIFIER = 'jan1';
const WORKFLOW_TYPE = 'sleepUntilReplayWorkflow';
const WORKFLOW_ID = 'sleep-until-replay';
const TASK_QUEUE = 'mastra-sleep-until-replay';
const STARTED_AT = Date.parse('2026-01-01T00:00:00Z');

function jsonPayload(value: unknown) {
  return {
    metadata: { encoding: Buffer.from('json/plain').toString('base64') },
    data: Buffer.from(JSON.stringify(value)).toString('base64'),
  };
}

function scheduledTask(events: unknown[]) {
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
 * The history a pre-fix Worker recorded for `.sleepUntil(jan1)`: it started a Timer for the deadline
 * the identifier name resolved to, and never scheduled the deadline Activity.
 *
 * Written by hand because the suite has no Temporal server to record one, mirroring the events the
 * core history builder produces for a single Timer. A run carrying the
 * `mastra.sleep-until-identifier-activity` patch marker schedules the Activity instead, so this
 * history replays only while the runtime keeps the Timer as the fallback for old runs.
 */
function preUpgradeTimerHistory() {
  const events: unknown[] = [
    {
      eventId: '1',
      eventType: 'WorkflowExecutionStarted',
      workflowExecutionStartedEventAttributes: {
        workflowType: { name: WORKFLOW_TYPE },
        taskQueue: { name: TASK_QUEUE, kind: 'Normal' },
        workflowExecutionTimeout: '0s',
        workflowRunTimeout: '0s',
        workflowTaskTimeout: '10s',
        originalExecutionRunId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
        firstWorkflowTaskBackoff: '0s',
        attempt: 1,
        workflowExecutionExpirationTime: new Date(STARTED_AT + 86_400_000).toISOString(),
        header: {},
        memo: {},
        searchAttributes: {},
        input: { payloads: [jsonPayload({ inputData: { orderId: 'order-1' } })] },
      },
    },
  ];

  scheduledTask(events); // ids 2-4: schedules the Timer, as the pre-fix runtime did
  events.push({
    eventId: '5',
    eventType: 'TimerStarted',
    timerStartedEventAttributes: {
      timerId: '1',
      startToFireTimeout: '0.001s',
      workflowTaskCompletedEventId: '4',
    },
  });
  events.push({
    eventId: '6',
    eventType: 'TimerFired',
    timerFiredEventAttributes: { timerId: '1', startedEventId: '5' },
  });
  scheduledTask(events); // ids 7-9: the Workflow Task after the Timer fired
  events.push({
    eventId: '10',
    eventType: 'WorkflowExecutionCompleted',
    workflowExecutionCompletedEventAttributes: {
      workflowTaskCompletedEventId: '9',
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

describe('sleepUntil date-like identifier replay', () => {
  // The sleep's options (#31056) and its new step records change no command, so a custom id must
  // replay the same history.
  it.each([
    ['without options', ''],
    ['with a custom id', ", { id: 'deadline' }"],
  ])('replays a pre-fix Timer history %s without a non-determinism error', async (_label, options) => {
    // The bundle's Webpack pass resolves `@temporalio/workflow` from the workflow file's directory
    // upwards, so the workflow has to live inside the package rather than in the system temp dir.
    const workingDirectory = fileURLToPath(new URL('../../node_modules/.cache/sleep-until-replay/', import.meta.url));
    await mkdir(workingDirectory, { recursive: true });
    const directory = await mkdtemp(path.join(workingDirectory, 'run-'));

    try {
      const inputPath = path.join(directory, 'sleep-until-replay-workflow.mjs');
      await writeFile(
        inputPath,
        `
        import { createWorkflow } from '@mastra/core/workflows';

        const ${DATE_LIKE_IDENTIFIER} = '2099-01-01T00:00:00.000Z';

        export const ${WORKFLOW_TYPE} = createWorkflow({ id: '${WORKFLOW_ID}' }).sleepUntil(${DATE_LIKE_IDENTIFIER}${options}).commit();
      `,
      );
      const { outputPath } = await buildTemporalWorkflowModule(inputPath, directory, 'workflow.mjs');
      const workflowBundle = await bundleWorkflowCode({
        workflowsPath: outputPath,
        logger: new DefaultLogger('ERROR'),
      });

      await expect(
        Worker.runReplayHistory({ workflowBundle }, preUpgradeTimerHistory(), WORKFLOW_ID),
      ).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
