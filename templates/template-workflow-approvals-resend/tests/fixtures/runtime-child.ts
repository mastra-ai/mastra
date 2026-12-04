import { checkpointAt, fixtureRuntime, record, snapshotAt, until } from './workflow-runtime.ts';
import { serviceRuntime } from './approval-service.ts';

const [mode, root, checkpointName] = process.argv.slice(2);
if (!root) throw new Error('Fixture directory is required');
const approvals = mode === 'recover' ? serviceRuntime(root, Date.now) : undefined;

function report(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error('IPC is required'));
    process.send(value, error => (error ? reject(error) : resolve()));
  });
}

function waitForRelease(): Promise<void> {
  return new Promise(resolve => {
    const onMessage = (message: unknown) => {
      if (message !== 'release') return;
      process.off('message', onMessage);
      resolve();
    };
    process.on('message', onMessage);
  });
}

const release = mode === 'interrupt' || mode === 'recover' ? waitForRelease() : undefined;
const runtime = fixtureRuntime(
  root,
  release
    ? async runId => {
        if (mode === 'recover' && runId !== (await checkpointAt(root, checkpointName)).runId) return;
        await report({ event: 'barrier', state: runtime.recoveryWorker.state });
        await release;
      }
    : undefined,
  approvals &&
    (async () => {
      for await (const request of approvals.repository.unresolved(Date.now()))
        await approvals.service.activate(request.id);
    }),
  checkpointName,
);

async function main() {
  if (mode === 'suspend') {
    const run = await runtime.workflow.createRun();
    const result = await run.start({ inputData: { operation: 'approve a simulated refund' } });
    if (result.status !== 'suspended') throw new Error('Fixture did not suspend');
  } else {
    const checkpoint = await checkpointAt(root, checkpointName);
    if (mode === 'recover') {
      await runtime.start();
      await report({ event: 'worker-started', state: runtime.recoveryWorker.state });
      await release;
      await until(
        () => snapshotAt(runtime, checkpoint.runId),
        snapshot => snapshot?.status === 'success',
      );
    } else if (mode === 'resume' || mode === 'interrupt') {
      await record(root, 'resume-dispatch', checkpoint.runId);
      const outcome = await runtime.checkpoints.resume(checkpoint, checkpoint.approvalId);
      if (outcome !== 'consumed') throw new Error('Fixture resume was not durably consumed');
    } else {
      throw new Error('Unknown fixture mode');
    }
  }

  const checkpoint = await checkpointAt(root, checkpointName);
  const state = await runtime.checkpoints.read(checkpoint);
  const replay = state === 'consumed' ? await runtime.checkpoints.resume(checkpoint, checkpoint.approvalId) : state;
  const snapshot = await snapshotAt(runtime, checkpoint.runId);
  await runtime.mastra.shutdown();
  await approvals?.mastra.shutdown();
  await report({ event: 'done', checkpoint, state, replay, snapshot, worker: runtime.recoveryWorker.state });
  process.disconnect();
}

main().catch(async error => {
  process.exitCode = 1;
  await Promise.allSettled([
    report({ event: 'error', message: error instanceof Error ? error.message : 'Fixture failed' }),
    runtime.mastra.shutdown({ drainTimeout: 100 }),
    approvals?.mastra.shutdown({ drainTimeout: 100 }),
  ]);
  if (process.connected) process.disconnect();
});
