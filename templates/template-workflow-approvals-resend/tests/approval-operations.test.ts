import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { createApprovalStep, approvalOutputSchema } from '../src/mastra/approvals/step.ts';
import { proposalSchema } from '../src/mastra/approvals/policy.ts';
import { ResumeCoordinator } from '../src/mastra/approvals/dispatch.ts';
import { DISPATCHES, OUTCOMES, REQUESTS, type ApprovalRequest } from '../src/mastra/approvals/repository.ts';
import { APPROVAL_SUBMISSION_CONTENT_TYPE } from '../src/mastra/approvals/submission.ts';
import { RECOVERY_WORKER_NAME } from '../src/mastra/recovery-worker.ts';
import { CANARY, CONTROL, form, httpFixture, ORIGIN, rawRequest } from './fixtures/approval-http.ts';
import { command, copyTemplateApp, SECRET, standalone } from './fixtures/approval-operations.ts';
import { proposal } from './fixtures/approval-service.ts';
import { until } from './fixtures/workflow-runtime.ts';

async function request(base: string, alias: string) {
  const response = await fetch(base + '/api/workflows/' + alias + '/start-async', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputData: { request: 'Synthetic ' + alias + ' for recovery' } }),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()) as { status: string; runId: string };
  assert.equal(result.status, 'suspended');
  return result.runId;
}
async function choose(base: string, link: string) {
  const url = new URL(link);
  const page = await fetch(base + url.pathname + url.search);
  assert.equal(page.status, 200);
  const payload = form(await page.text());
  const response = await fetch(base + url.pathname, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 202);
}
async function snapshot(fixture: Awaited<ReturnType<typeof standalone>>, entry: ApprovalRequest) {
  const store = await fixture.reader.mastra.getStorage()!.getStore('workflows');
  return store!.loadWorkflowSnapshot({ workflowName: entry.workflowId, runId: entry.runId });
}

test('a stalled operations command terminates with the output from its subprocess', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'approval-command-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { stalled: 'node stalled.cjs' } }));
  await writeFile(
    join(dir, 'stalled.cjs'),
    `console.log('operations command started');
console.error('waiting for input');
setTimeout(() => console.log('subprocess reached its fallback exit'), 5_000);`,
  );
  await assert.rejects(command(['run', 'stalled'], {}, dir, 2_000), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Timed out waiting for npm command to close/);
    assert.match(error.message, /operations command started/);
    assert.match(error.message, /waiting for input/);
    assert.doesNotMatch(error.message, /subprocess reached its fallback exit/);
    return true;
  });
});

// Real npm launcher, localhost HTTP, SIGKILL and a separately opened persisted-state reader.
test(
  'the default local database preserves approvals and effects across dev restarts',
  { timeout: 180_000 },
  async t => {
    const fixture = await standalone(t, { defaultDatabase: true });
    let server = await fixture.start({ interval: 60_000 });
    const runId = await request(server.base, 'deployment');
    const entry = await fixture.reader.storage.ops.findOne<ApprovalRequest>(REQUESTS, { runId });
    assert.ok(entry);
    await fixture.approvals.coordinator.reconcile();
    assert.equal(fixture.provider.logicalSends(), 1);
    await server.stop('SIGKILL');
    server = await fixture.start({ interval: 60_000 });
    assert.equal((await snapshot(fixture, entry))!.status, 'suspended');
    assert.equal(fixture.provider.logicalSends(), 1);
    await choose(server.base, (await fixture.approvals.service.links(entry.id)).approve);
    assert.equal((await fixture.approvals.repository.dispatch(entry.id))!.state, 'queued');
    assert.equal(await fixture.approvals.repository.outcome(entry.id), null);
    await server.stop('SIGKILL');
    server = await fixture.start({ interval: 60_000, interrupt: 'resume' });
    await until(
      async () => server.output,
      value => value.includes('FIXTURE_NATIVE_ACTION_PERSISTED'),
    );
    assert.equal((await snapshot(fixture, entry))!.status, 'success');
    assert.equal((await fixture.approvals.repository.dispatch(entry.id))!.state, 'dispatching');
    assert.equal((await fixture.approvals.repository.outcome(entry.id))!.protectedEffect, true);
    await server.stop('SIGKILL');
    fixture.setTime(entry.createdAt + 31_000);
    server = await fixture.start({ interval: 25 });
    await until(
      () => fixture.approvals.repository.dispatch(entry.id),
      value => value?.state === 'resumed',
    );
    assert.equal((await snapshot(fixture, entry))!.status, 'success');
    assert.equal(await fixture.reader.storage.ops.count!(OUTCOMES, {}), 1);
    assert.equal(fixture.provider.logicalSends(), 1);
    assert.equal(fixture.provider.requests.length, 1);
    await server.stop();
  },
);

test('another approval resumes while the first workflow is still running downstream', async t => {
  let releaseDownstream!: () => void;
  const downstream = new Promise<void>(resolve => {
    releaseDownstream = resolve;
  });
  const effects: string[] = [];
  let slowRunId: string | undefined;
  const fixture = await httpFixture(t, {
    registerWorkflows: runtime => {
      const workflow = createWorkflow({
        id: 'slow-approval',
        inputSchema: proposalSchema,
        outputSchema: approvalOutputSchema,
      })
        .then(
          createApprovalStep({
            id: 'review',
            workflowId: 'slow-approval',
            service: () => runtime.getApprovals().service,
          }),
        )
        .then(
          createStep({
            id: 'downstream',
            inputSchema: approvalOutputSchema,
            outputSchema: approvalOutputSchema,
            execute: async ({ inputData, runId }) => {
              if (runId === slowRunId) await downstream;
              effects.push(runId);
              return inputData;
            },
          }),
        )
        .commit();
      runtime.mastra.addWorkflow(workflow, 'slow-approval');
    },
  });
  const first = await fixture.deliveredApproval(await fixture.start('slow-approval', proposal));
  const second = await fixture.deliveredApproval(await fixture.start('slow-approval', proposal));
  const slow = first.request;
  const fast = second.request;
  const { repository } = fixture.approvals;
  slowRunId = slow.runId;
  let slowRunning = false;
  try {
    await (await fixture.browser(first.links.approve)).click();
    await fixture.runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
    await until(
      () => fixture.snapshot(slow.runId, slow.workflowId),
      snapshot => snapshot?.status === 'running' && snapshot.context[slow.stepId]?.status === 'success',
    );
    slowRunning = true;
    await (await fixture.browser(second.links.approve)).click();
    await until(
      () => fixture.snapshot(fast.runId, fast.workflowId),
      snapshot => snapshot?.status === 'success',
      3_000,
    );
    await until(
      () => repository.dispatch(slow.id),
      row => row?.state === 'resumed',
    );
    await until(
      () => repository.dispatch(fast.id),
      row => row?.state === 'resumed',
    );
    assert.equal((await fixture.snapshot(slow.runId, slow.workflowId))?.status, 'running');
    assert.deepEqual(effects, [fast.runId]);
    assert.equal((await repository.dispatch(slow.id))?.attempts, 1);
    assert.equal((await repository.dispatch(fast.id))?.attempts, 1);
  } finally {
    releaseDownstream();
    if (slowRunning) {
      await until(
        () => fixture.snapshot(slow.runId, slow.workflowId),
        snapshot => snapshot?.status === 'success',
      );
    }
  }
});

test('a failed dispatch claim leaves the decision queued and allows later decisions to resume', async t => {
  const fixture = await httpFixture(t);
  const entries = [await fixture.pending('claim-a'), await fixture.pending('claim-b')];
  for (const entry of entries) await fixture.browser(entry.links.approve);
  const { repository, dispatch } = fixture.approvals;
  const rows = await repository.dispatches();
  assert.equal(rows.length, 2);
  const [blocked, ready] = rows;
  const database = fixture.storage.authDatabase();
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  await client.execute(
    `CREATE TRIGGER fail_dispatch_claim BEFORE UPDATE ON "${DISPATCHES}"
     WHEN OLD."approvalId" = '${blocked.approvalId}' AND NEW."state" = 'dispatching'
     BEGIN SELECT RAISE(ABORT, 'Synthetic dispatch claim failure'); END`,
  );
  try {
    await dispatch.reconcile();
    assert.deepEqual(await repository.dispatch(blocked.approvalId), blocked);
    assert.equal(await repository.outcome(blocked.approvalId), null);
    await until(
      () => fixture.snapshot(ready.runId),
      snapshot => snapshot?.status === 'success',
    );
    assert.equal((await repository.outcome(ready.approvalId))?.protectedEffect, true);
    assert.deepEqual(
      (fixture.events as Array<{ event: string }>).filter(event => event.event === 'dispatch-reconciliation-failed'),
      [{ approvalId: blocked.approvalId, event: 'dispatch-reconciliation-failed', category: 'storage-or-checkpoint' }],
    );
  } finally {
    await client.execute('DROP TRIGGER fail_dispatch_claim');
  }
  await fixture.finishDispatch(entries.find(entry => entry.request.id === blocked.approvalId)!.request);
  assert.equal((await repository.dispatch(blocked.approvalId))?.state, 'resumed');
  assert.equal((await repository.outcome(blocked.approvalId))?.protectedEffect, true);
  const readyDispatch = await until(
    () => repository.dispatch(ready.approvalId),
    row => row?.state === 'resumed',
  );
  assert.equal(readyDispatch?.attempts, 1);
});

test('dispatch retries a failed decision lookup and flags incompatible stored decisions', async t => {
  const fixture = await httpFixture(t);
  const resume = await fixture.pending('lookup-resume');
  const cancel = await fixture.pending('lookup-cancel');
  const incompatible = await fixture.pending('lookup-incompatible');
  for (const entry of [resume, incompatible]) {
    const browser = await fixture.browser(entry.links.approve);
    assert.match(browser.document.getElementById('status')!.textContent!, /Approval recorded/);
  }
  fixture.setTime(cancel.request.expiresAt);
  assert.equal((await fixture.approvals.service.intervene(cancel.request.id, 'cancel')).status, 'recorded');
  const { repository, dispatch } = fixture.approvals;
  const database = fixture.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  // Temporarily make approval reads fail at the SQL boundary while leaving the dispatch queue available.
  await client.execute(`ALTER TABLE "${REQUESTS}" RENAME TO unavailable_approval_requests`);
  try {
    await dispatch.reconcile();
    for (const entry of [resume, cancel, incompatible]) {
      const row = await repository.dispatch(entry.request.id);
      assert.equal(row?.state, 'retry_due');
      assert.equal(row.attempts, 1);
      assert.equal(row.errorCategory, 'decision-lookup-failed');
      assert.equal(row.nextAttemptAt, fixture.time() + 1_000);
      assert.equal((await fixture.snapshot(entry.request.runId))?.status, 'suspended');
    }
  } finally {
    await client.execute(`ALTER TABLE unavailable_approval_requests RENAME TO "${REQUESTS}"`);
  }
  await fixture.storage.ops.updateMany(REQUESTS, { id: incompatible.request.id }, { decidedAt: null });
  await dispatch.reconcile();
  assert.equal((await repository.dispatch(resume.request.id))?.attempts, 1);
  fixture.setTime(fixture.time() + 1_000);
  await fixture.finishDispatch(resume.request);
  assert.equal((await repository.dispatch(resume.request.id))?.state, 'resumed');
  assert.equal((await repository.outcome(resume.request.id))?.protectedEffect, true);
  assert.equal((await repository.dispatch(cancel.request.id))?.state, 'canceled');
  assert.equal((await fixture.snapshot(cancel.request.runId))?.status, 'canceled');
  const rejected = await repository.dispatch(incompatible.request.id);
  assert.equal(rejected?.state, 'attention_required');
  assert.equal(rejected.errorCategory, 'decision-incompatible');
  assert.equal(rejected.nextAttemptAt, null);
  assert.equal((await fixture.snapshot(incompatible.request.runId))?.status, 'suspended');
});

test('decisions continue to dispatch during a stalled or failed notification scan', async t => {
  const fixture = await httpFixture(t);
  const first = await fixture.pending('already-recorded');
  const second = await fixture.pending('during-notification-scan');
  await fixture.browser(first.links.approve);
  const { repository } = fixture.approvals;
  let started!: () => void;
  const running = new Promise<void>(resolve => {
    started = resolve;
  });
  let fail!: () => void;
  const stalled = new Promise<void>(resolve => {
    fail = resolve;
  });
  t.mock.method(repository, 'unresolved', async function* () {
    started();
    await stalled;
    throw new Error('Synthetic notification query failure');
  });
  const worker = fixture.runtime.recoveryWorker;
  await fixture.runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
  try {
    await running;
    await until(
      () => repository.dispatch(first.request.id),
      row => row?.state === 'resumed',
    );
    await fixture.browser(second.links.approve);
    await until(
      () => repository.dispatch(second.request.id),
      row => row?.state === 'resumed',
    );
  } finally {
    fail();
  }
  await until(
    async () => worker.state.failures,
    count => count > 0,
  );
  assert.equal((await repository.outcome(second.request.id))?.protectedEffect, true);
});

test('a stalled final reopen reaches operator attention and cannot resume late', async t => {
  const fixture = await httpFixture(t);
  const { request, links } = await fixture.pending('delayed-resume');
  await fixture.browser(links.approve);
  const { repository, dispatch } = fixture.approvals;
  await fixture.storage.ops.updateMany(DISPATCHES, { approvalId: request.id }, { attempts: 7, claimVersion: 7 });

  const workflow = fixture.runtime.mastra.getWorkflowById(request.workflowId);
  const createRun = workflow.createRun.bind(workflow);
  let releaseReopen!: () => void;
  const reopening = new Promise<void>(resolve => {
    releaseReopen = resolve;
  });
  const delayed = t.mock.method(workflow, 'createRun', async (...args: Parameters<typeof createRun>) => {
    // Delay reopening after the coordinator verified the suspension, before native resume.
    await reopening;
    return createRun(...args);
  });
  try {
    await dispatch.reconcile();
    await until(async () => delayed.mock.callCount(), Boolean);
    const claim = await repository.dispatch(request.id);
    assert.equal(claim?.state, 'dispatching');
    assert.equal(claim.attempts, 8);
    assert.ok(claim.claimExpiresAt);

    fixture.setTime(claim.claimExpiresAt + 60_000);
    await dispatch.reconcile();
    const stillDispatching = await repository.dispatch(request.id);
    assert.equal(stillDispatching?.state, 'attention_required');
    assert.equal(stillDispatching.attempts, 8);
    assert.equal(delayed.mock.callCount(), 1);
    assert.equal((await fixture.snapshot(request.runId))?.status, 'suspended');
    assert.equal(await repository.outcome(request.id), null);
  } finally {
    releaseReopen();
    if (delayed.mock.callCount() > 0) await delayed.mock.calls[0].result;
  }

  await dispatch.reconcile();
  const finished = await repository.dispatch(request.id);
  assert.equal(finished?.state, 'attention_required');
  assert.equal(finished.attempts, 8);
  assert.equal(finished.claimExpiresAt, null);
  assert.equal((await fixture.snapshot(request.runId))?.status, 'suspended');
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { approvalId: request.id }), 0);
});

test('worker shutdown waits for a pending native reopen without waiting for workflow execution', async t => {
  const fixture = await httpFixture(t);
  const { request, links } = await fixture.pending('shutdown-during-reopen');
  await fixture.browser(links.approve);
  const workflow = fixture.runtime.mastra.getWorkflowById(request.workflowId);
  let release!: () => void;
  const paused = new Promise<void>(resolve => {
    release = resolve;
  });
  const reopen = t.mock.method(workflow, 'createRun', async () => {
    await paused;
    throw new Error('Synthetic reopen failure');
  });
  const worker = fixture.runtime.recoveryWorker;
  await fixture.runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
  let stopped = false;
  try {
    await until(async () => reopen.mock.callCount(), Boolean);
    await worker.reconcile();
    const stop = worker.stop({ drainTimeout: 2_000 }).then(() => {
      stopped = true;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    await stop;
  } finally {
    release();
  }
  assert.equal(stopped, true);
});

test('a second coordinator reconciles late native success without another resume', async t => {
  const fixture = await httpFixture(t);
  const { request, links } = await fixture.pending('late-resume');
  await fixture.browser(links.approve);
  const { repository, checkpoints, service, dispatch } = fixture.approvals;
  const second = new ResumeCoordinator({ repository, checkpoints, service, now: fixture.time });
  await fixture.storage.ops.updateMany(DISPATCHES, { approvalId: request.id }, { attempts: 7, claimVersion: 7 });
  const workflow = fixture.runtime.mastra.getWorkflowById(request.workflowId);
  const run = await workflow.createRun({ runId: request.runId });
  const resume = run.resume.bind(run);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const paused = t.mock.method(run, 'resume', async (...args: Parameters<typeof resume>) => {
    await waiting;
    return resume(...args);
  });
  t.mock.method(workflow, 'createRun', async () => run);
  try {
    await dispatch.reconcile();
    await until(async () => paused.mock.callCount(), Boolean);
    const row = await repository.dispatch(request.id);
    assert.ok(row?.claimExpiresAt);
    fixture.setTime(row.claimExpiresAt + 1);
    await second.reconcile();
    assert.equal((await repository.dispatch(request.id))?.state, 'attention_required');
  } finally {
    release();
  }

  await until(
    () => fixture.snapshot(request.runId),
    snapshot => snapshot?.status === 'success',
  );
  await second.reconcile();
  assert.equal((await repository.dispatch(request.id))?.state, 'resumed');
  assert.equal(paused.mock.callCount(), 1);
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { approvalId: request.id }), 1);
});

test('expired final dispatch attempts leave suspended workflows for operator attention', async t => {
  const fixture = await httpFixture(t);
  const resume = await fixture.pending('exhausted-resume');
  const cancel = await fixture.pending('exhausted-cancel');
  await fixture.browser(resume.links.approve);
  fixture.setTime(cancel.request.expiresAt);
  assert.equal((await fixture.approvals.service.intervene(cancel.request.id, 'cancel')).status, 'recorded');
  const { repository, dispatch } = fixture.approvals;
  const entries = [resume, cancel];
  for (const { request } of entries)
    await fixture.storage.ops.updateMany(DISPATCHES, { approvalId: request.id }, { attempts: 7, claimVersion: 7 });

  const database = fixture.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  const store = (await fixture.runtime.mastra.getStorage()!.getStore('workflows'))!;
  const load = store.loadWorkflowSnapshot;
  // Lose checkpoint access and the terminal dispatch write on the final attempt.
  await client.execute(
    `CREATE TRIGGER fail_dispatch_finish BEFORE UPDATE ON "${DISPATCHES}"
     WHEN OLD."state" = 'dispatching' AND NEW."state" = 'attention_required'
     BEGIN SELECT RAISE(ABORT, 'Synthetic dispatch finish failure'); END`,
  );
  store.loadWorkflowSnapshot = async () => {
    throw new Error('Synthetic checkpoint read failure');
  };
  try {
    await dispatch.reconcile();
    for (const { request } of entries) {
      const row = await repository.dispatch(request.id);
      assert.equal(row?.state, 'dispatching');
      assert.equal(row.attempts, 8);
      assert.equal(row.claimExpiresAt, fixture.time() + 30_000);
    }
    await client.execute('DROP TRIGGER fail_dispatch_finish');
    fixture.setTime(fixture.time() + 30_000);
    await dispatch.reconcile();
    for (const { request } of entries) {
      const row = await repository.dispatch(request.id);
      assert.equal(row?.state, 'dispatching');
      assert.equal(row.attempts, 8);
    }
  } finally {
    store.loadWorkflowSnapshot = load;
    await client.execute('DROP TRIGGER IF EXISTS fail_dispatch_finish');
  }

  fixture.setTime(fixture.time() + 30_000);
  await dispatch.reconcile();
  for (const { request } of entries) {
    const row = await repository.dispatch(request.id);
    assert.equal(row?.attempts, 8);
    assert.equal(row.state, 'attention_required');
    assert.equal(row.errorCategory, 'attempt-limit-reached');
    assert.equal(row.claimExpiresAt, null);
    assert.equal(row.nextAttemptAt, null);
    assert.equal((await fixture.snapshot(request.runId))?.status, 'suspended');
    assert.equal(await repository.outcome(request.id), null);
  }
});

test('incompatible checkpoint is flagged and lifecycle telemetry redacts canaries', async t => {
  const fixture = await httpFixture(t);
  const entry = await fixture.pending(CANARY);
  const token = new URL(entry.links.approve).searchParams.get('token')!;
  await fixture.browser(entry.links.approve);
  // Represent an incompatible persisted checkpoint without replacing the native storage boundary.
  const store = await fixture.runtime.mastra.getStorage()!.getStore('workflows');
  const incompatible = await fixture.snapshot(entry.request.runId);
  assert.ok(incompatible);
  const step = incompatible.context[entry.request.stepId];
  if (step.status !== 'suspended') throw new Error('Expected suspension');
  step.suspendPayload = { approvalId: entry.request.id, operationDigest: CANARY };
  await store!.persistWorkflowSnapshot({
    workflowName: entry.request.workflowId,
    runId: entry.request.runId,
    snapshot: incompatible,
  });
  await fixture.approvals.dispatch.reconcile();
  assert.equal((await fixture.approvals.repository.dispatch(entry.request.id))!.state, 'attention_required');
  assert.equal(
    (await fixture.approvals.repository.dispatch(entry.request.id))!.errorCategory,
    'checkpoint-incompatible',
  );
  assert.equal((await fixture.snapshot(entry.request.runId))!.status, 'suspended');
  assert.equal(await fixture.approvals.repository.outcome(entry.request.id), null);
  const expired = await fixture.pending('safe-expiry');
  fixture.setTime(expired.request.expiresAt);
  await fixture.approvals.coordinator.reconcile();
  const events = fixture.events as Array<{ event: string; approvalId: string; at: number }>;
  for (const event of [
    'request-staged',
    'provider-accepted',
    'link-inspected',
    'decision-recorded',
    'request-closed',
    'dispatch-started',
    'dispatch-result',
  ])
    assert.ok(
      events.some(value => value.event === event),
      'Missing lifecycle event: ' + event,
    );
  assert.ok(events.every(value => Number.isSafeInteger(value.at)));
  fixture.assertSafeLogs(
    token,
    Buffer.alloc(32, 29).toString('base64url'),
    'reviewer@example.test',
    're_synthetic_fixture_key',
  );
});

test('standalone quickstart reaches both outcomes with deterministic dependencies', { timeout: 90_000 }, async t => {
  const fixture = await standalone(t);
  const server = await fixture.start({ interval: 25 });
  const studio = await fetch(server.base + '/');
  assert.equal(studio.status, 200);
  const studioHtml = await studio.text();
  assert.match(studioHtml, /<div id="root"/);
  const script = /<script[^>]+src="([^"]+)"/.exec(studioHtml);
  assert.ok(script, 'Studio HTML omitted its script asset');
  assert.equal((await fetch(new URL(script[1], server.base))).status, 200);
  for (const [alias, action, effect] of [
    ['deployment', 'approve', true],
    ['publishing', 'decline', false],
  ] as const) {
    const runId = await request(server.base, alias);
    const entry = await fixture.reader.storage.ops.findOne<ApprovalRequest>(REQUESTS, { runId });
    assert.ok(entry);
    const notification = await until(
      () => fixture.approvals.repository.notification(entry.id),
      value => value?.state === 'accepted',
    );
    assert.ok(notification);
    const links = fixture.provider.deliveredLinks(entry.id, notification.providerKey, ORIGIN);
    await choose(server.base, links[action]);
    await until(
      () => snapshot(fixture, entry),
      value => value?.status === 'success',
    );
    assert.equal((await fixture.approvals.repository.outcome(entry.id))!.protectedEffect, effect);
    assert.equal((await fixture.approvals.repository.get(entry.id))!.decisionSource, 'email');
  }
  assert.equal(fixture.provider.logicalSends(), 2);
  assert.equal(fixture.proposals.requests.length, 2);
  assert.equal(await fixture.reader.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
  await server.stop();
});

test('configured HTTPS forwarding preserves private operations and secret redaction', async t => {
  const fixture = await httpFixture(t);
  const entry = await fixture.pending(CANARY);
  for (const path of ['/', '/health', CONTROL + '/start-async', CONTROL + '/resume', '/api/workflows']) {
    const response = await rawRequest(fixture.ingress.base, path);
    assert.equal(response.status, 404);
  }
  for (const method of ['PUT', 'DELETE', 'OPTIONS', 'HEAD'])
    assert.equal((await rawRequest(fixture.ingress.base, new URL(entry.links.approve).pathname, method)).status, 404);
  assert.equal(
    (
      await rawRequest(fixture.ingress.base, new URL(entry.links.approve).pathname, 'GET', {
        'x-fixture-scheme': 'http',
      })
    ).status,
    404,
  );
  assert.equal((await fetch(fixture.local + '/health')).status, 200);
  assert.equal((await fetch(fixture.local)).status, 200);
  assert.equal((await fixture.get(entry.links.approve)).status, 200);
  await fixture.browser(entry.links.decline);
  await fixture.finishDispatch(entry.request);
  assert.equal((await fixture.approvals.repository.outcome(entry.request.id))!.protectedEffect, false);
  const tunnel = fileURLToPath(new URL('../scripts/approval-tunnel.mjs', import.meta.url));
  await writeFile(join(fixture.root, 'ngrok'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const { stdout } = await promisify(execFile)(process.execPath, [tunnel], {
    cwd: fixture.root,
    env: { PATH: fixture.root, APPROVAL_BASE_URL: ORIGIN },
    timeout: 5_000,
  });
  const args = stdout.trimEnd().split('\n');
  assert.equal(args[0], 'http');
  assert.deepEqual(
    args.filter(arg => arg === '--inspect' || arg.startsWith('--inspect=')),
    ['--inspect=false'],
  );
  fixture.assertSafeLogs(new URL(entry.links.approve).searchParams.get('token')!);
});

test('operator approves or cancels an expired request with a plain text action', async t => {
  const fixture = await httpFixture(t);
  fixture.setTime(Date.now() - 2 * 60 * 60 * 1000);
  const approve = await fixture.pending('operator-approve');
  const cancel = await fixture.pending('operator-cancel');
  const app = join(fixture.root, 'operator-app');
  await copyTemplateApp(app);
  const env = {
    DATABASE_PROVIDER: 'local',
    MASTRA_STORAGE_URL: `file:${fixture.root}/mastra.db`,
    APPROVAL_SIGNING_SECRET: SECRET,
    APPROVAL_BASE_URL: ORIGIN,
    RESEND_API_KEY: 're_fixture',
    RESEND_FROM: 'Approvals <approvals@example.test>',
  };
  fixture.setTime(Date.now());
  for (const [entry, action] of [
    [approve, 'approve'],
    [cancel, 'cancel'],
  ] as const) {
    assert.equal((await fixture.snapshot(entry.request.runId))!.status, 'suspended');
    const result = await command(['run', 'approval:resolve', '--', entry.request.id, action], env, app);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /"status":"recorded"/);
    assert.equal((await fixture.approvals.repository.get(entry.request.id))!.decisionSource, 'operator');
    assert.equal((await fixture.approvals.repository.get(entry.request.id))!.expiresAt, entry.request.expiresAt);
    assert.equal((await fixture.approvals.repository.dispatch(entry.request.id))!.state, 'queued');
    assert.equal((await fixture.snapshot(entry.request.runId))!.status, 'suspended');
    assert.equal((await fixture.get(entry.links.approve)).status, 410);
  }
  await fixture.runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
  await until(
    () => fixture.approvals.repository.dispatch(cancel.request.id),
    row => row?.state === 'canceled',
  );
  assert.equal((await fixture.snapshot(cancel.request.runId))!.status, 'canceled');
  assert.equal(await fixture.approvals.repository.outcome(cancel.request.id), null);
  await until(
    () => fixture.snapshot(approve.request.runId),
    snapshot => snapshot?.status === 'success',
  );
  assert.equal((await fixture.approvals.repository.outcome(approve.request.id))!.protectedEffect, true);
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
});

test(
  'the operator command resolves a workflow registered through the integration guide',
  { timeout: 90_000 },
  async t => {
    const fixture = await standalone(t);
    const guide = await readFile(new URL('../docs/add-email-approval.md', import.meta.url), 'utf8');
    const [example, registration] = [...guide.matchAll(/^\x60{3}ts\n([\s\S]+?)^\x60{3}$/gm)].map(match => match[1]);
    assert.ok(example);
    assert.ok(registration);
    await writeFile(join(fixture.app, 'src/mastra/workflows/report-export.ts'), example);
    const optionsPath = join(fixture.app, 'src/mastra/runtime.ts');
    const options = await readFile(optionsPath, 'utf8');
    await writeFile(
      optionsPath,
      "import { createReportExportWorkflow } from './workflows/report-export.ts';\n" +
        options.replace(
          '    storage,\n    logger,',
          '    storage,\n    logger,\n' + registration.replace('reviewer@example.com', 'reviewer@example.test'),
        ),
    );

    fixture.setTime(Date.now() - 65 * 60 * 1_000);
    const server = await fixture.start({ interval: 60_000 });
    const workflowId = 'report-export';
    const workflows = await fetch(server.base + '/api/workflows?partial=true');
    assert.equal(workflows.status, 200);
    assert.ok(Object.hasOwn(await workflows.json(), workflowId));
    const response = await fetch(server.base + '/api/workflows/' + workflowId + '/start-async', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputData: { reportId: 'weekly-inventory' } }),
    });
    assert.equal(response.status, 200);
    const created = await response.json();
    assert.equal(created.status, 'suspended');
    const entry = await fixture.reader.storage.ops.findOne<ApprovalRequest>(REQUESTS, { runId: created.runId });
    assert.ok(entry);
    assert.equal(entry.workflowId, workflowId);
    await server.stop();

    const result = await command(['run', 'approval:resolve', '--', entry.id, 'approve'], fixture.env, fixture.app);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /"status":"recorded"/);
    assert.equal((await fixture.approvals.repository.dispatch(entry.id))?.state, 'queued');
    fixture.setTime(Date.now());
    const restarted = await fixture.start({ interval: 25 });
    const resumed = await until(
      () => snapshot(fixture, entry),
      workflow => workflow?.status === 'success',
    );
    assert.equal(resumed?.result?.decision, 'approved');
    assert.equal(resumed?.runId, entry.runId);
    await restarted.stop();
  },
);

test('expired link and competing operator actions cannot create duplicate dispatch', async t => {
  const fixture = await httpFixture(t);
  const expired = await fixture.pending('race-expired');
  const unexpired = await fixture.pending('still-pending');
  const revoked = await fixture.pending('revoked');
  await fixture.approvals.service.close(revoked.request.id, 'revoked');
  fixture.setTime(expired.request.expiresAt);
  assert.deepEqual(await fixture.approvals.service.intervene(revoked.request.id, 'approve'), {
    status: 'rejected',
    category: 'ineligible',
  });
  const payload = {
    token: new URL(expired.links.approve).searchParams.get('token')!,
    proof: fixture.approvals.forms.mint({
      requestId: expired.request.id,
      action: 'approve',
      token: new URL(expired.links.approve).searchParams.get('token')!,
    }),
  };
  const results = await Promise.all([
    fixture.approvals.service.intervene(expired.request.id, 'approve'),
    fixture.approvals.service.intervene(expired.request.id, 'cancel'),
  ]);
  const recorded = results.filter(result => result.status === 'recorded');
  assert.equal(recorded.length, 1);
  const [winner] = recorded;
  assert.equal((await fixture.submit(expired.links.approve, payload)).status, 410);
  for (const action of ['approve', 'cancel'] as const)
    assert.equal((await fixture.approvals.service.intervene(expired.request.id, action)).status, 'rejected');
  assert.equal(await fixture.storage.ops.count!(DISPATCHES, { approvalId: expired.request.id }), 1);
  const approved = winner.action === 'approve';
  await fixture.finishDispatch(expired.request, approved ? 'resumed' : 'canceled');
  const row = await fixture.approvals.repository.dispatch(expired.request.id);
  assert.equal(row?.state, approved ? 'resumed' : 'canceled');
  assert.equal((await fixture.snapshot(expired.request.runId))?.status, approved ? 'success' : 'canceled');
  assert.equal((await fixture.get(expired.links.decline)).status, 410);
  fixture.setTime(unexpired.request.createdAt);
  assert.equal((await fixture.approvals.service.intervene(unexpired.request.id, 'approve')).status, 'rejected');
  assert.equal(await fixture.approvals.repository.dispatch(unexpired.request.id), null);
});

test('restart recovers native progress from the final attempt', { timeout: 180_000 }, async t => {
  const fixture = await standalone(t);
  for (const action of ['approve', 'cancel'] as const) {
    let server = await fixture.start({ interval: 60_000 });
    const runId = await request(server.base, action === 'approve' ? 'deployment' : 'publishing');
    const entry = await fixture.reader.storage.ops.findOne<ApprovalRequest>(REQUESTS, { runId });
    assert.ok(entry);
    await fixture.approvals.coordinator.reconcile();
    await server.stop('SIGKILL');
    fixture.setTime(entry.expiresAt);
    assert.equal((await fixture.approvals.service.intervene(entry.id, action)).status, 'recorded');
    assert.equal((await fixture.approvals.repository.dispatch(entry.id))!.state, 'queued');
    await fixture.reader.storage.ops.updateMany(DISPATCHES, { approvalId: entry.id }, { attempts: 7, claimVersion: 7 });
    server = await fixture.start({ interval: 60_000, interrupt: action === 'approve' ? 'resume' : 'cancel' });
    await until(
      async () => server.output,
      value => value.includes('FIXTURE_NATIVE_ACTION_PERSISTED'),
    );
    assert.equal((await snapshot(fixture, entry))!.status, action === 'approve' ? 'success' : 'canceled');
    const interrupted = await fixture.approvals.repository.dispatch(entry.id);
    assert.equal(interrupted?.state, 'dispatching');
    assert.equal(interrupted.attempts, 8);
    await server.stop('SIGKILL');
    fixture.setTime(entry.expiresAt + 31_000);
    server = await fixture.start({ interval: 25 });
    const recovered = await until(
      () => fixture.approvals.repository.dispatch(entry.id),
      row => row?.state === (action === 'approve' ? 'resumed' : 'canceled'),
    );
    assert.equal(recovered?.attempts, 8);
    assert.equal((await snapshot(fixture, entry))!.status, action === 'approve' ? 'success' : 'canceled');
    assert.equal((await fixture.approvals.service.intervene(entry.id, action)).status, 'rejected');
    assert.equal(await fixture.reader.storage.ops.count!(DISPATCHES, { approvalId: entry.id }), 1);
    if (action === 'cancel') assert.equal(await fixture.approvals.repository.outcome(entry.id), null);
    else assert.equal((await fixture.approvals.repository.outcome(entry.id))!.protectedEffect, true);
    await server.stop();
  }
  assert.equal(await fixture.reader.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
  assert.equal(fixture.provider.logicalSends(), 2);
});
