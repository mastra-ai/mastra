import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RecoveryWorker } from '../src/mastra/recovery-worker.ts';
import { serviceRuntime } from './fixtures/approval-service.ts';
import { observeChild, withinFixtureDeadline } from './fixtures/child-process.ts';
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

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  return address.port;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}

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
  await cp(join(templateRoot, 'src'), join(app, 'src'), { recursive: true });
  await cp(join(templateRoot, 'package.json'), join(app, 'package.json'));
  await cp(join(templateRoot, 'tsconfig.json'), join(app, 'tsconfig.json'));
  await symlink(join(templateRoot, 'node_modules'), join(app, 'node_modules'), 'dir');
  const port = await unusedPort();
  const child = spawn('npm', ['run', 'dev'], {
    cwd: app,
    detached: true,
    env: {
      ...localEnvironment(),
      HOST: '127.0.0.1',
      MASTRA_HOST: '127.0.0.1',
      PORT: String(port),
      MASTRA_STORAGE_URL: `file:${join(root, 'launcher.db')}`,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', value => (output += value));
  child.stderr!.on('data', value => (output += value));
  const { closed, checkError } = observeChild(child, 'Mastra dev launcher fixture');
  cleanup(t, async () => {
    signalGroup(child, 'SIGKILL');
    await withinFixtureDeadline(closed, 'Mastra dev launcher to close during cleanup');
  });
  const base = `http://127.0.0.1:${port}`;
  await until(
    async () => {
      checkError();
      assert.equal(child.exitCode, null, output);
      assert.equal(child.signalCode, null, output);
      try {
        return await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) });
      } catch {
        return undefined;
      }
    },
    response => response?.status === 200,
    60_000,
  );
  const lifecycleCount = (event: string) =>
    [...output.matchAll(new RegExp(`event['"]?:\\s*['"]${event}['"]`, 'g'))].length;
  await until(
    async () => output,
    value => /Mastra dev server started|ready in/.test(value),
  );
  assert.equal(lifecycleCount('started'), 1, output);
  assert.equal(lifecycleCount('stopped'), 0, output);
  const workerStart = output.search(
    /Approval recovery lifecycle[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*?\bevent['"]?:\s*['"]started['"]/,
  );
  assert.ok(workerStart >= 0, output);
  assert.ok(workerStart < output.search(/Mastra dev server started|ready in/), output);
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { success: true });
  const studio = await fetch(base);
  assert.equal(studio.status, 200, output);
  assert.match(await studio.text(), /<html/i);
  signalGroup(child, 'SIGTERM');
  await until(
    async () => lifecycleCount('stopped'),
    count => count === 1,
    10_000,
  );
  await withinFixtureDeadline(closed, 'Mastra dev launcher to close after SIGTERM');
  checkError();
  assert.equal(lifecycleCount('started'), 1, output);
  assert.equal(lifecycleCount('stopped'), 1, output);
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
  assert.equal(await reader.checkpoints.read(checkpoint), 'consumed');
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
