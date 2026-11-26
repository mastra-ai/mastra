import { createHash, randomUUID } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Mastra } from '@mastra/core/mastra';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { z } from 'zod';
import { ApprovalCheckpoints, type ApprovalCheckpoint } from '../../src/mastra/approvals/approval-checkpoints.ts';
import { RecoveryWorker, RECOVERY_WORKER_NAME } from '../../src/mastra/recovery-worker.ts';

export const WORKFLOW_ID = 'persisted-approval-proof';
export const APPROVAL_STEP_ID = 'approve-operation';
const operationSchema = z.object({ operation: z.string() });
const evidenceSchema = z.object({ approvalId: z.string(), operationDigest: z.string() });
const resultSchema = evidenceSchema.extend({ completed: z.boolean() });

export async function checkpointAt(root: string, checkpointName = 'checkpoint'): Promise<ApprovalCheckpoint> {
  return JSON.parse(await readFile(join(root, `${checkpointName}.json`), 'utf8'));
}

export async function record(root: string, event: string, runId: string): Promise<void> {
  await appendFile(join(root, 'events.jsonl'), JSON.stringify({ event, runId }) + '\n');
}

export async function eventsAt(root: string): Promise<Array<{ event: string; runId: string }>> {
  try {
    return (await readFile(join(root, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function approve(root: string, checkpointName?: string): Promise<void> {
  const checkpoint = await checkpointAt(root, checkpointName);
  await writeFile(
    join(root, `decision-${checkpoint.runId}.json`),
    JSON.stringify({ ...checkpoint, decision: 'approved' }),
  );
}

export function fixtureRuntime(
  root: string,
  barrier?: (runId: string) => Promise<void>,
  reconcileApprovals?: () => Promise<void>,
  checkpointName = 'checkpoint',
) {
  const approvalStep = createStep({
    id: APPROVAL_STEP_ID,
    inputSchema: operationSchema,
    outputSchema: evidenceSchema,
    suspendSchema: evidenceSchema,
    resumeSchema: z.string(),
    execute: async ({ inputData, resumeData, suspendData, suspend, runId }) => {
      const operationDigest = createHash('sha256').update(inputData.operation).digest('hex');
      if (resumeData === undefined) {
        const checkpoint: ApprovalCheckpoint = {
          workflowId: WORKFLOW_ID,
          runId,
          stepId: APPROVAL_STEP_ID,
          approvalId: randomUUID(),
          operationDigest,
        };
        await writeFile(join(root, `${checkpointName}.json`), JSON.stringify(checkpoint));
        return suspend({ approvalId: checkpoint.approvalId, operationDigest });
      }

      const decision = JSON.parse(await readFile(join(root, `decision-${runId}.json`), 'utf8'));
      if (
        !suspendData ||
        resumeData !== suspendData.approvalId ||
        decision.approvalId !== resumeData ||
        decision.operationDigest !== operationDigest ||
        suspendData.operationDigest !== operationDigest ||
        decision.workflowId !== WORKFLOW_ID ||
        decision.runId !== runId ||
        decision.stepId !== APPROVAL_STEP_ID ||
        decision.decision !== 'approved'
      ) {
        throw new Error('Approval correlation rejected');
      }
      await record(root, 'approval-entered', runId);
      if (barrier) await barrier(runId);
      return { approvalId: resumeData, operationDigest };
    },
  });
  const protectedStep = createStep({
    id: 'perform-protected-operation',
    inputSchema: evidenceSchema,
    outputSchema: resultSchema,
    execute: async ({ inputData, runId }) => {
      // Every execution is recorded; no deduplication can hide duplicate effects.
      await record(root, 'protected-effect', runId);
      return { ...inputData, completed: true };
    },
  });
  const workflow = createWorkflow({
    id: WORKFLOW_ID,
    inputSchema: operationSchema,
    outputSchema: resultSchema,
  })
    .then(approvalStep)
    .then(protectedStep)
    .commit();
  const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url: `file:${join(root, 'mastra.db')}` });
  const recoveryWorker = new RecoveryWorker(50, reconcileApprovals);
  const mastra = new Mastra({
    storage: storage.getMastraStorage(),
    workflows: { proof: workflow },
    logger: false,
    workers: [recoveryWorker],
    recovery: { workflows: 'off', workflowGraceMs: 0 },
  });
  return {
    mastra,
    storage,
    recoveryWorker,
    start: () => mastra.startWorkers(RECOVERY_WORKER_NAME),
    workflow,
    checkpoints: new ApprovalCheckpoints(mastra),
  };
}

export async function snapshotAt(runtime: ReturnType<typeof fixtureRuntime>, runId: string) {
  const store = await runtime.mastra.getStorage()!.getStore('workflows');
  return store!.loadWorkflowSnapshot({ workflowName: WORKFLOW_ID, runId });
}

export async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const timer = new AbortController();
  const poll = async () => {
    while (true) {
      const value = await read();
      timer.signal.throwIfAborted();
      if (ready(value)) return value;
      await delay(25, undefined, { signal: timer.signal });
    }
  };
  try {
    return await Promise.race([
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error('Timed out waiting for persisted workflow progress');
      }),
      poll(),
    ]);
  } finally {
    timer.abort();
  }
}
