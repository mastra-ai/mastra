import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApprovalRuntime } from '../src/mastra/bootstrap.ts';
import { RecoveryIO } from '../src/mastra/recovery-io.ts';
import { REQUESTS } from '../src/mastra/approvals/repository.ts';
import { RecoveryWorker } from '../src/mastra/recovery-worker.ts';
import { serviceRuntime } from './fixtures/approval-service.ts';
import { copyTemplateApp } from './fixtures/approval-operations.ts';
import { observeChild, withinFixtureDeadline } from './fixtures/child-process.ts';
import { startDevLauncher } from './fixtures/dev-launcher.ts';
import { fixtureCleanup } from './fixtures/cleanup.ts';
import {
  APPROVAL_STEP_ID,
  approve,
  checkpointAt,
  eventsAt,
  fixtureRuntime,
  snapshotAt,
  until,
} from './fixtures/workflow-runtime.ts';

const templateRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const childPath = join(templateRoot, 'tests/fixtures/runtime-child.ts');

test('recovery intervals must fit in a Node.js timer', () => {
  assert.doesNotThrow(() => new RecoveryWorker());
  assert.doesNotThrow(() => new RecoveryWorker(2_147_483_647));
  for (const interval of [0, -1, Infinity, 2_147_483_648, 2_592_000_000])
    assert.throws(() => new RecoveryWorker(interval), /Recovery interval/);
});

function localEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, LANG } = process.env;
  return { PATH, HOME, TMPDIR, LANG, DO_NOT_TRACK: '1', MASTRA_TELEMETRY_DISABLED: 'true' };
}
const cleanups = new WeakMap<TestContext, ReturnType<typeof fixtureCleanup>>();

function cleanup(t: TestContext, action: () => Promise<unknown>): void {
  let add = cleanups.get(t);
  if (!add) {
    add = fixtureCleanup(t, 'Workflow persistence fixture');
    cleanups.set(t, add);
  }
  add(action);
}

async function temporaryRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mastra-approval-proof-'));
  cleanup(t, () => rm(root, { recursive: true, force: true }));
  return root;
}

function childFixture(t: TestContext, root: string, mode: string, checkpointName = 'checkpoint') {
  const child = spawn(process.execPath, ['--experimental-strip-types', childPath, mode, root, checkpointName], {
    cwd: templateRoot,
    env: {
      ...localEnvironment(),
      MASTRA_AGENT_THREAD_LEASE_TTL_MS: '600',
      MASTRA_AGENT_THREAD_LEASE_RENEW_INTERVAL_MS: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  child.stdout!.on('data', data => (output += data));
  child.stderr!.on('data', data => (output += data));
  const messages: Array<Record<string, any>> = [];
  child.on('message', value => messages.push(value as Record<string, any>));
  const label = `Workflow fixture (${mode})`;
  const { closed, checkError } = observeChild(child, label);
  cleanup(t, async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await withinFixtureDeadline(closed, `${label} to close during cleanup`);
  });
  async function message(event: string) {
    return until(
      async () => {
        checkError();
        const error = messages.find(value => value.event === 'error');
        assert.equal(error, undefined, `${JSON.stringify(error)}\n${output}`);
        const found = messages.find(value => value.event === event);
        if (!found && (child.exitCode !== null || child.signalCode !== null)) {
          assert.fail(`Fixture exited before ${event}: ${output}`);
        }
        return found;
      },
      value => value !== undefined,
    ).then(value => value!);
  }
  return { child, closed, checkError, message };
}

async function completeFixture(t: TestContext, root: string, mode: string, checkpointName?: string) {
  const fixture = childFixture(t, root, mode, checkpointName);
  const done = await fixture.message('done');
  const status = await withinFixtureDeadline(fixture.closed, `workflow fixture (${mode}) to exit after done`);
  fixture.checkError();
  assert.deepEqual(status, { code: 0, signal: null });
  return done;
}

test('persisted approval checkpoint resumes in a fresh Mastra runtime', async t => {
  const root = await temporaryRoot(t);
  const suspended = await completeFixture(t, root, 'suspend');
  const checkpoint = await checkpointAt(root);
  assert.equal(suspended.state, 'suspended');
  assert.equal(suspended.snapshot.runId, checkpoint.runId);
  assert.equal(suspended.snapshot.context[APPROVAL_STEP_ID].suspendPayload.approvalId, checkpoint.approvalId);
  assert.deepEqual(await eventsAt(root), []);

  await approve(root);
  const resumed = await completeFixture(t, root, 'resume');
  assert.equal(resumed.checkpoint.runId, checkpoint.runId);
  assert.equal(resumed.snapshot.status, 'success');
  assert.equal(resumed.snapshot.result.completed, true);
  assert.equal(resumed.state, 'consumed');
  assert.equal(resumed.replay, 'consumed');
  assert.deepEqual(await eventsAt(root), [
    { event: 'resume-dispatch', runId: checkpoint.runId },
    { event: 'approval-entered', runId: checkpoint.runId },
    { event: 'protected-effect', runId: checkpoint.runId },
  ]);
});

test('mismatched resume reference cannot reach the protected branch', async t => {
  const root = await temporaryRoot(t);
  await completeFixture(t, root, 'suspend');
  await approve(root);
  const checkpoint = await checkpointAt(root);
  const runtime = fixtureRuntime(root);
  cleanup(t, () => runtime.mastra.shutdown());

  assert.equal(await runtime.checkpoints.resume(checkpoint, 'fabricated-reference'), 'incompatible');
  assert.equal(await runtime.checkpoints.resume(checkpoint, undefined as unknown as string), 'incompatible');
  for (const invalid of [
    { ...checkpoint, workflowId: 'another-workflow' },
    { ...checkpoint, runId: 'another-run' },
    { ...checkpoint, stepId: 'another-step' },
    { ...checkpoint, operationDigest: 'altered-operation' },
    { ...checkpoint, approvalId: 'another-approval' },
    { ...checkpoint, operationDigest: undefined as unknown as string },
  ]) {
    assert.notEqual(await runtime.checkpoints.resume(invalid, invalid.approvalId), 'consumed');
  }
  assert.equal(await runtime.checkpoints.read(checkpoint), 'suspended');
  assert.deepEqual(await eventsAt(root), []);
  assert.equal((await snapshotAt(runtime, checkpoint.runId))!.status, 'suspended');

  // Even a direct native call must pass the approval step's stored decision boundary.
  const run = await runtime.workflow.createRun({ runId: checkpoint.runId });
  const rejected = await run.resume({ step: APPROVAL_STEP_ID, resumeData: 'fabricated-reference' });
  assert.equal(rejected.status, 'failed');
  assert.equal((await snapshotAt(runtime, checkpoint.runId))!.status, 'failed');
  assert.deepEqual(await eventsAt(root), []);
  assert.equal(await runtime.checkpoints.read(checkpoint), 'incompatible');
});

test('approval passes continue while pending native recovery sweeps are capped', async t => {
  const root = await temporaryRoot(t);
  const approvals = serviceRuntime(root, Date.now);
  cleanup(t, () => approvals.mastra.shutdown());
  const runtime = fixtureRuntime(root, undefined, async () => {
    for await (const request of approvals.repository.unresolved(Date.now()))
      await approvals.service.activate(request.id);
  });
  cleanup(t, () => runtime.mastra.shutdown());
  const storage = runtime.mastra.getStorage()!;
  const getStore = storage.getStore.bind(storage);
  let releaseSweeps!: () => void;
  const blocked = new Promise<void>(resolve => {
    releaseSweeps = resolve;
  });
  let nativeReads = 0;
  t.mock.method(storage, 'getStore', async (name: Parameters<typeof getStore>[0]) => {
    if (name === 'workflows') {
      nativeReads += 1;
      await blocked;
    }
    return getStore(name);
  });

  try {
    await runtime.start();
    await until(
      async () => nativeReads,
      reads => reads >= 2,
      3_000,
    );
    const request = await approvals.stage();
    assert.equal((await approvals.suspend(request)).status, 'suspended');
    await until(
      () => approvals.repository.notification(request.id),
      notification => notification?.state === 'queued',
      3_000,
    );
    assert.equal((await approvals.repository.get(request.id))?.state, 'pending');
    await until(
      async () => runtime.recoveryWorker.state.passes,
      passes => passes >= 6,
      3_000,
    );
    assert.equal(nativeReads, 2);
    assert.equal(runtime.recoveryWorker.state.inFlight, true);
  } finally {
    releaseSweeps();
  }

  await until(
    async () => nativeReads,
    reads => reads >= 3,
    3_000,
  );
});

test('the first configured recovery pass uses its snapshot and later passes reuse the service', async t => {
  const root = await temporaryRoot(t);
  const fixture = serviceRuntime(root, Date.now);
  cleanup(t, () => fixture.mastra.shutdown());
  let reads = 0;
  const runtime = createApprovalRuntime({
    storage: fixture.storage,
    intervalMs: 60_000,
    configuration: () =>
      ++reads === 2
        ? {
            origin: 'https://approvals.example.test',
            signingSecret: Buffer.alloc(32, 29),
            sender: 'review@example.test',
            resendApiKey: 're_fixture',
          }
        : undefined,
  });
  cleanup(t, () => runtime.mastra.shutdown());
  await runtime.mastra.startWorkers();
  await until(
    async () => runtime.recoveryWorker.state,
    state => state.passes === 1 && !state.inFlight,
  );
  assert.equal(reads, 1);
  assert.equal(await fixture.storage.collectionExists(REQUESTS), false);
  await runtime.recoveryWorker.reconcile();
  assert.equal(reads, 2);
  assert.equal(await fixture.storage.collectionExists(REQUESTS), true);
  await runtime.recoveryWorker.reconcile();
  assert.equal(reads, 2);
  assert.equal(runtime.recoveryWorker.state.failures, 0);
});

test('a timed-out recovery transaction rolls back and its late continuation cannot write', async t => {
  const root = await temporaryRoot(t);
  const runtime = serviceRuntime(root, Date.now);
  cleanup(t, () => runtime.mastra.shutdown());
  const request = await runtime.stage();
  const io = new RecoveryIO(100);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => (release = resolve));
  let late!: Promise<void>;
  let enter!: () => void;
  const entered = new Promise<void>(resolve => (enter = resolve));
  const expired = io.run(() =>
    runtime.repository.transaction(ops => {
      late = (async () => {
        await ops.updateMany(REQUESTS, { id: request.id }, { state: 'expired' });
        enter();
        await barrier;
        await ops.updateMany(REQUESTS, { id: request.id }, { state: 'approved' });
      })();
      return late;
    }),
  );
  try {
    await Promise.race([entered, expired]);
    await assert.rejects(expired, /timed out/);
    await withinFixtureDeadline(io.drain(), 'the timed-out transaction to drain');
    assert.equal((await runtime.repository.get(request.id))?.state, 'awaiting_suspension');
    await io.run(() =>
      runtime.repository.transaction(ops => ops.updateMany(REQUESTS, { id: request.id }, { state: 'revoked' })),
    );
  } finally {
    release();
  }
  await assert.rejects(late, /timed out/);
  assert.equal((await runtime.repository.get(request.id))?.state, 'revoked');
});

test('a lost commit acknowledgement keeps subsequent recovery writes fenced until the driver settles', async t => {
  const root = await temporaryRoot(t);
  const runtime = serviceRuntime(root, Date.now);
  cleanup(t, () => runtime.mastra.shutdown());
  const request = await runtime.stage();
  const io = new RecoveryIO(100);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let committed!: () => void;
  const commitReached = new Promise<void>(resolve => (committed = resolve));
  let acknowledge!: () => void;
  const delayed = new Promise<void>(resolve => (acknowledge = resolve));
  const transaction = runtime.storage.withTransaction.bind(runtime.storage);
  const driver = t.mock.method(runtime.storage, 'withTransaction', async (work: Parameters<typeof transaction>[0]) => {
    const result = await transaction(work);
    committed();
    await delayed;
    return result;
  });
  const update = (state: string) =>
    io.run(() => runtime.repository.transaction(ops => ops.updateMany(REQUESTS, { id: request.id }, { state })));
  try {
    const timedOut = assert.rejects(update('expired'), /timed out/);
    await withinFixtureDeadline(commitReached, 'the transaction to commit with its acknowledgement blocked');
    t.mock.timers.tick(100);
    await timedOut;
    assert.equal((await runtime.repository.get(request.id))?.state, 'expired');
    await assert.rejects(update('approved'), /unsettled/);
    assert.equal(driver.mock.callCount(), 1);
  } finally {
    acknowledge();
    await io.drain();
  }
  assert.equal(await update('revoked'), 1);
  assert.equal((await runtime.repository.get(request.id))?.state, 'revoked');
});

test('native recovery continues across stop and restart while an approval pass is stalled', async t => {
  const root = await temporaryRoot(t);
  let release!: () => void;
  const stalled = new Promise<void>(resolve => (release = resolve));
  let approvals = 0;
  const runtime = fixtureRuntime(root, undefined, async () => {
    approvals++;
    await stalled;
  });
  cleanup(t, () => runtime.mastra.shutdown());
  const sweeps = t.mock.method(runtime.mastra, 'restartAllActiveWorkflowRuns');
  try {
    await runtime.start();
    await until(
      async () => sweeps.mock.callCount(),
      count => count >= 2,
      1_000,
    );
    await runtime.recoveryWorker.stop({ drainTimeout: 1 });
    const before = sweeps.mock.callCount();
    await runtime.recoveryWorker.start();
    await until(
      async () => sweeps.mock.callCount(),
      count => count >= before + 2,
      1_000,
    );
    assert.equal(approvals, 1);
  } finally {
    release();
  }
  await until(
    async () => approvals,
    count => count >= 2,
    1_000,
  );
});

test('launcher runs one recovery loop before traffic and stops it on exit', { timeout: 90_000 }, async t => {
  const root = await temporaryRoot(t);
  await completeFixture(t, root, 'suspend');
  const runtime = fixtureRuntime(root);
  cleanup(t, () => runtime.mastra.shutdown());
  await runtime.start();
  await runtime.mastra.startWorkers();
  await until(
    async () => runtime.recoveryWorker.state,
    state => state.passes >= 3 && !state.inFlight,
  );
  assert.equal(runtime.recoveryWorker.state.starts, 1);
  assert.equal(runtime.recoveryWorker.state.failures, 0);
  await runtime.mastra.shutdown();
  const stopped = runtime.recoveryWorker.state;
  await new Promise(resolve => setTimeout(resolve, 175));
  assert.deepEqual(runtime.recoveryWorker.state, stopped);
  assert.equal(stopped.running, false);
  assert.equal(stopped.inFlight, false);

  const app = join(root, 'launcher');
  await copyTemplateApp(app);
  const launcher = await startDevLauncher(app, {
    ...localEnvironment(),
    HOST: '127.0.0.1',
    MASTRA_HOST: '127.0.0.1',
    MASTRA_STORAGE_URL: `file:${join(root, 'launcher.db')}`,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  });
  cleanup(t, () => launcher.stop('SIGKILL'));
  const { base } = launcher;
  const lifecycleCount = (event: string) =>
    [...launcher.output.matchAll(new RegExp(`event['"]?:\\s*['"]${event}['"]`, 'g'))].length;
  assert.equal(lifecycleCount('started'), 1, launcher.output);
  assert.equal(lifecycleCount('stopped'), 0, launcher.output);
  const workerStart = launcher.output.search(
    /Approval recovery lifecycle[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*?\bevent['"]?:\s*['"]started['"]/,
  );
  assert.ok(workerStart >= 0, launcher.output);
  assert.ok(workerStart < launcher.output.search(/Mastra dev server started|ready in/), launcher.output);
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { success: true });
  const studio = await fetch(base);
  assert.equal(studio.status, 200, launcher.output);
  assert.match(await studio.text(), /<html/i);
  await launcher.stop();
  assert.equal(lifecycleCount('started'), 1, launcher.output);
  assert.equal(lifecycleCount('stopped'), 1, launcher.output);
  await assert.rejects(fetch(`${base}/health`, { signal: AbortSignal.timeout(500) }));
});

test('interrupted accepted resume is recovered from durable Mastra progress', { timeout: 45_000 }, async t => {
  const root = await temporaryRoot(t);
  await completeFixture(t, root, 'suspend');
  await approve(root);
  const checkpoint = await checkpointAt(root);
  const interrupted = childFixture(t, root, 'interrupt');
  await interrupted.message('barrier');

  const reader = fixtureRuntime(root);
  cleanup(t, () => reader.mastra.shutdown());
  const accepted = await until(
    () => snapshotAt(reader, checkpoint.runId),
    snapshot => snapshot?.status === 'running' && snapshot.context[APPROVAL_STEP_ID]?.status === 'running',
  );
  assert.equal(
    (accepted!.context[APPROVAL_STEP_ID] as { resumePayload?: unknown }).resumePayload,
    checkpoint.approvalId,
  );
  assert.equal(await reader.checkpoints.read(checkpoint), 'accepted');
  assert.equal((await eventsAt(root)).filter(value => value.event === 'protected-effect').length, 0);
  interrupted.child.kill('SIGKILL');
  assert.deepEqual(await interrupted.closed, { code: null, signal: 'SIGKILL' });
  await reader.mastra.shutdown();

  const recovered = childFixture(t, root, 'recover');
  await recovered.message('worker-started');
  const barrier = await recovered.message('barrier');
  assert.equal(barrier.state.starts, 1);
  assert.ok(barrier.state.passes >= 1);
  assert.equal(barrier.state.inFlight, true);
  // A new approval must be picked up on a later tick while the original restart is still blocked.
  const approvals = serviceRuntime(root, Date.now);
  cleanup(t, () => approvals.mastra.shutdown());
  const unrelated = await approvals.stage();
  assert.equal((await approvals.suspend(unrelated)).status, 'suspended');
  await until(
    () => approvals.repository.notification(unrelated.id),
    notification => notification?.state === 'queued',
    3_000,
  );
  assert.equal((await approvals.repository.get(unrelated.id))?.state, 'pending');
  assert.equal((await eventsAt(root)).filter(value => value.event === 'approval-entered').length, 2);
  assert.equal((await eventsAt(root)).filter(value => value.event === 'protected-effect').length, 0);

  // Orphan a second run after the first sweep has already started its restart.
  await completeFixture(t, root, 'suspend', 'later-checkpoint');
  await approve(root, 'later-checkpoint');
  const later = await checkpointAt(root, 'later-checkpoint');
  const laterProcess = childFixture(t, root, 'interrupt', 'later-checkpoint');
  await laterProcess.message('barrier');
  laterProcess.child.kill('SIGKILL');
  assert.deepEqual(await laterProcess.closed, { code: null, signal: 'SIGKILL' });
  const observer = fixtureRuntime(root);
  cleanup(t, () => observer.mastra.shutdown());
  await until(
    () => snapshotAt(observer, later.runId),
    snapshot => snapshot?.status === 'success',
    5_000,
  );
  assert.equal((await snapshotAt(observer, checkpoint.runId))?.status, 'running');

  recovered.child.send('release');
  const done = await recovered.message('done');
  assert.deepEqual(await withinFixtureDeadline(recovered.closed, 'workflow fixture (recover) to exit after done'), {
    code: 0,
    signal: null,
  });
  recovered.checkError();
  assert.equal(done.snapshot.runId, checkpoint.runId);
  assert.equal(done.snapshot.status, 'success');
  assert.equal(done.snapshot.result.completed, true);
  assert.equal(done.state, 'consumed');
  assert.equal(done.replay, 'consumed');
  assert.equal(done.worker.starts, 1);
  assert.equal(done.worker.failures, 0);
  assert.equal(done.worker.running, false);
  const events = (await eventsAt(root)).filter(value => value.runId === checkpoint.runId);
  assert.equal(events.filter(value => value.event === 'resume-dispatch').length, 1);
  assert.equal(events.filter(value => value.event === 'approval-entered').length, 2);
  assert.equal(events.filter(value => value.event === 'protected-effect').length, 1);
  assert.deepEqual(
    (await eventsAt(root)).filter(value => value.event === 'protected-effect').map(value => value.runId),
    [later.runId, checkpoint.runId],
  );
});
