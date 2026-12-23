import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CollectionWhere, FactoryStorageOps } from '@mastra/core/storage';
import { DISPATCHES, NOTIFICATIONS, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { digest } from '../src/mastra/approvals/policy.ts';
import { ApprovalService, type LinkInput, type LinkResult } from '../src/mastra/approvals/service.ts';
import { ApprovalTokens } from '../src/mastra/approvals/tokens.ts';
import {
  linkInput,
  ORIGIN,
  proposal,
  serviceRuntime,
  SIGNING_KEY,
  STEP_ID,
  WORKFLOW_ID,
} from './fixtures/approval-service.ts';
import { fixtureCleanup } from './fixtures/cleanup.ts';
import { observeChild, withinFixtureDeadline } from './fixtures/child-process.ts';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'approval-service-proof-'));
  const cleanup = fixtureCleanup(t, 'Approval persistence fixture');
  cleanup(() => rm(root, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const open = () => {
    const runtime = serviceRuntime(root, () => now);
    cleanup(() => runtime.mastra.shutdown());
    return runtime;
  };
  const runtime = open();
  const pending = async () => {
    const request = await runtime.stage();
    assert.equal((await runtime.suspend(request)).status, 'suspended');
    assert.equal(await runtime.service.activate(request.id), true);
    const links = await runtime.service.links(request.id);
    return { request, approve: linkInput(links.approve, 'approve'), decline: linkInput(links.decline, 'decline') };
  };
  return {
    root,
    cleanup,
    runtime,
    open,
    pending,
    time: () => now,
    setTime: (value: number) => {
      now = value;
    },
  };
}

test('removing a simulated profile allows closure while preventing activation and link authorization', async t => {
  const fixture = await setup(t);
  const { runtime } = fixture;
  const enabled = new ApprovalService({
    repository: runtime.repository,
    checkpoints: runtime.checkpoints,
    tokens: runtime.tokens,
    now: fixture.time,
    simulatedProfiles: [{ workflowId: WORKFLOW_ID, stepId: STEP_ID }],
  });
  const stage = () =>
    enabled.stage(
      { workflowId: WORKFLOW_ID, stepId: STEP_ID, runId: randomUUID() },
      { ...proposal, policy: { ...proposal.policy, mode: 'one-click-demo', allowAutomaticSubmission: true } },
    );
  const pending = await stage();
  await runtime.suspend(pending);
  assert.equal(await enabled.activate(pending.id), true);
  const links = await enabled.links(pending.id);
  assert.equal((await runtime.service.inspect(linkInput(links.approve, 'approve'))).status, 'invalid');
  assert.equal(await runtime.service.close(pending.id, 'revoked'), true);
  assert.equal((await runtime.repository.get(pending.id))?.state, 'revoked');
  assert.equal((await runtime.repository.notification(pending.id))?.state, 'closed');

  const staged = await stage();
  await runtime.suspend(staged);
  assert.equal(await runtime.service.activate(staged.id), false);
  fixture.setTime(staged.expiresAt);
  assert.equal(await runtime.service.close(staged.id, 'expired'), true);
  assert.equal((await runtime.repository.get(staged.id))?.state, 'expired');
  assert.equal((await runtime.repository.notification(staged.id))?.state, 'closed');
});

test('staging is idempotent and activation requires persisted suspension', async t => {
  const fixture = await setup(t);
  const { runtime } = fixture;
  for (const policy of [{ mode: 'one-click-demo' }, { mode: 'one-click-demo', allowAutomaticSubmission: false }]) {
    await assert.rejects(runtime.stage({ ...proposal, policy }));
  }
  const request = await runtime.stage({ ...proposal, policy: {} });
  assert.equal(request.proposal.policy.mode, 'confirmation');
  assert.equal(request.proposal.policy.allowAutomaticSubmission, false);
  assert.equal(request.proposal.policy.expiresInMs, 60 * 60 * 1000);
  fixture.setTime(fixture.time() + 1000);
  const retry = await runtime.service.stage(
    { workflowId: WORKFLOW_ID, runId: request.runId, stepId: STEP_ID },
    {
      ...proposal,
      operation: { revision: 2, draftId: 'synthetic-draft', kind: 'publication' },
      policy: request.proposal.policy,
    },
  );
  assert.equal(retry.id, request.id);
  assert.equal(retry.expiresAt, request.expiresAt);
  assert.equal(await runtime.storage.ops.count!(REQUESTS, {}), 1);
  for (const input of [
    { ...request.proposal, operation: { ...proposal.operation, revision: 3 } },
    { ...request.proposal, reviewerEmail: 'other@example.test' },
    { ...proposal, policy: { ...proposal.policy, expiresInMs: 120_000 } },
    { ...request.proposal, title: 'Changed summary' },
  ])
    await assert.rejects(
      runtime.service.stage({ workflowId: WORKFLOW_ID, runId: request.runId, stepId: STEP_ID }, input),
      /conflicts/,
    );
  assert.equal(await runtime.service.activate(request.id), false);
  assert.equal((await runtime.repository.get(request.id))!.state, 'awaiting_suspension');
  assert.equal((await runtime.repository.notification(request.id))!.state, 'blocked');
  await assert.rejects(runtime.service.links(request.id), /unavailable/);
  const premature = {
    requestId: request.id,
    action: 'approve' as const,
    token: runtime.tokens.sign({
      version: 1,
      requestId: request.id,
      action: 'approve',
      workflowId: request.workflowId,
      runId: request.runId,
      stepId: request.stepId,
      operationDigest: request.operationDigest,
      policyDigest: digest(request.proposal.policy),
      expiresAt: request.expiresAt,
      tokenId: runtime.tokens.identifier(request.nonce, 'approve'),
    }),
  };
  assert.equal((await runtime.service.decide(premature)).status, 'invalid');
  assert.equal((await runtime.suspend(request)).status, 'suspended');
  assert.equal(await runtime.service.activate(request.id), true);
  assert.equal(await runtime.service.activate(request.id), true);
  assert.equal((await runtime.repository.notification(request.id))!.state, 'queued');

  const broken = await runtime.stage();
  await runtime.suspend(broken);
  await runtime.storage.ops.deleteMany(NOTIFICATIONS, { approvalId: broken.id });
  await assert.rejects(runtime.service.activate(broken.id), /inconsistent/);
  assert.equal((await runtime.repository.get(broken.id))!.state, 'awaiting_suspension');

  for (const changes of [{ approvalId: randomUUID() }, { operationDigest: digest('wrong-operation') }]) {
    const wrong = await runtime.stage();
    await runtime.suspend(wrong, changes);
    assert.equal(await runtime.service.activate(wrong.id), false);
    assert.equal((await runtime.repository.get(wrong.id))!.state, 'awaiting_suspension');
  }
  for (const [field, incorrect] of [
    ['workflowId', 'other-workflow'],
    ['stepId', 'other-step'],
    ['runId', 'other-run'],
  ] as const) {
    const original = await runtime.stage();
    assert.equal((await runtime.suspend(original)).status, 'suspended');
    await runtime.storage.ops.updateMany(REQUESTS, { id: original.id }, { [field]: incorrect });
    assert.equal(await runtime.service.activate(original.id), false);
    assert.equal((await runtime.repository.get(original.id))?.state, 'awaiting_suspension');
    await runtime.storage.ops.updateMany(REQUESTS, { id: original.id }, { [field]: original[field] });
    assert.equal(await runtime.service.activate(original.id), true);
  }
  const unsent = await runtime.stage();
  fixture.setTime(unsent.expiresAt);
  assert.equal(await runtime.service.activate(unsent.id), false);
  assert.equal((await runtime.repository.get(unsent.id))!.state, 'expired');
  assert.equal((await runtime.repository.notification(unsent.id))!.state, 'closed');
});

test('activation closes overdue approvals even when native checkpoint storage is unavailable', async t => {
  const { runtime, pending, setTime } = await setup(t);
  const staged = await runtime.stage();
  const { request: activated } = await pending();
  const expiring = await runtime.stage();
  assert.equal((await runtime.suspend(expiring)).status, 'suspended');
  const store = (await runtime.mastra.getStorage()!.getStore('workflows'))!;
  const load = store.loadWorkflowSnapshot.bind(store);
  const read = t.mock.method(store, 'loadWorkflowSnapshot', async (options: Parameters<typeof load>[0]) => {
    if (options.runId !== expiring.runId) throw new Error('Native checkpoint storage is unavailable');
    const snapshot = await load(options);
    setTime(expiring.expiresAt);
    return snapshot;
  });

  setTime(staged.expiresAt);
  for (const request of [staged, activated]) {
    assert.equal(await runtime.service.activate(request.id), false);
    assert.equal((await runtime.repository.get(request.id))?.state, 'expired');
    assert.equal((await runtime.repository.notification(request.id))?.state, 'closed');
  }
  assert.equal(read.mock.callCount(), 0);

  setTime(expiring.expiresAt - 1);
  assert.equal(await runtime.service.activate(expiring.id), false);
  assert.equal(read.mock.callCount(), 1);
  assert.equal((await runtime.repository.get(expiring.id))?.state, 'expired');
  assert.equal((await runtime.repository.notification(expiring.id))?.state, 'closed');
});

test('staging rejects correlation IDs that cannot round-trip through PostgreSQL', async t => {
  const { runtime } = await setup(t);
  await runtime.repository.initialize();
  const correlation = { workflowId: WORKFLOW_ID, runId: ' synthetic/原稿 🚀 e\u0301 ', stepId: STEP_ID };
  for (const field of ['workflowId', 'runId', 'stepId'] as const) {
    for (const invalid of ['\0', '\uD800', '\uDC00']) {
      await assert.rejects(runtime.service.stage({ ...correlation, [field]: correlation[field] + invalid }, proposal));
    }
  }
  assert.equal(await runtime.storage.ops.count!(REQUESTS, {}), 0);
  assert.equal(await runtime.storage.ops.count!(NOTIFICATIONS, {}), 0);
  const staged = await runtime.service.stage(correlation, proposal);
  assert.equal((await runtime.repository.get(staged.id))?.runId, correlation.runId);
});

test('staging preserves the original deadline when a retry would overflow', async t => {
  const { runtime, time, setTime } = await setup(t);
  const binding = { workflowId: WORKFLOW_ID, stepId: STEP_ID, runId: randomUUID() };
  const input = {
    ...proposal,
    policy: { ...proposal.policy, expiresInMs: Number.MAX_SAFE_INTEGER - time() },
  };
  const original = await runtime.service.stage(binding, input);
  assert.equal(original.expiresAt, Number.MAX_SAFE_INTEGER);

  setTime(time() + 1);
  const retry = await runtime.service.stage(binding, input);
  assert.equal(retry.id, original.id);
  assert.equal(retry.expiresAt, original.expiresAt);
  await assert.rejects(runtime.service.stage({ ...binding, runId: randomUUID() }, input), /Invalid approval deadline/);
  assert.equal(await runtime.storage.ops.count!(REQUESTS, {}), 1);
  assert.equal(await runtime.storage.ops.count!(NOTIFICATIONS, {}), 1);
});

test('staging preserves the proposal as it was when called, including nested operation data', async t => {
  const { runtime } = await setup(t);
  const binding = { workflowId: WORKFLOW_ID, stepId: STEP_ID, runId: randomUUID() };
  const input = structuredClone(proposal);
  const staging = runtime.service.stageValidated(binding, input);
  input.title = 'Changed while staging';
  input.operation.revision++;
  input.policy.expiresInMs++;

  const request = await staging;
  assert.deepEqual((await runtime.repository.get(request.id))?.proposal, proposal);
  assert.equal(request.operationDigest, digest(proposal.operation));
  assert.equal((await runtime.service.stageValidated(binding, proposal)).id, request.id);
  assert.equal((await runtime.suspend(request)).status, 'suspended');
  assert.equal(await runtime.service.activate(request.id), true);
});

test('action links remain reproducible and distinct across restart', async t => {
  const { runtime, open, pending } = await setup(t);
  const { request } = await pending();
  const before = await runtime.service.links(request.id);
  assert.equal(before.approve !== before.decline, true);
  assert.equal(new URL(before.approve).pathname, `/approvals/${request.id}/approve`);
  assert.equal(new URL(before.decline).pathname, `/approvals/${request.id}/decline`);
  assert.equal(
    Buffer.from(linkInput(before.approve, 'approve').token.split('.')[0], 'base64url')
      .toString()
      .includes(proposal.reviewerEmail),
    false,
  );
  await runtime.mastra.shutdown();
  const restarted = open();
  const after = await restarted.service.links(request.id);
  assert.equal(before.approve === after.approve, true, 'Approve link changed after restart');
  assert.equal(before.decline === after.decline, true, 'Decline link changed after restart');
  assert.equal((await restarted.service.inspect(linkInput(after.approve, 'approve'))).status, 'pending');
  assert.equal((await restarted.service.inspect(linkInput(after.decline, 'decline'))).status, 'pending');
  assert.equal((await restarted.repository.get(request.id))!.expiresAt, request.expiresAt);
  assert.equal(await restarted.repository.dispatch(request.id), null);
});

test('invalid expired revoked or mismatched links cannot resolve a request', async t => {
  const fixture = await setup(t);
  const { runtime } = fixture;
  const { request, approve, decline } = await fixture.pending();
  const claims = runtime.tokens.verify(approve.token)!;
  const invalid = [
    { ...approve, token: 'invalid' },
    { ...approve, requestId: randomUUID() },
    { ...approve, action: 'decline' as const },
    { ...decline, token: approve.token },
    ...[
      { requestId: randomUUID() },
      { workflowId: 'different' },
      { runId: 'different' },
      { stepId: 'different' },
      { operationDigest: digest('changed') },
      { policyDigest: digest('wrong-policy') },
      { expiresAt: claims.expiresAt + 1 },
      { tokenId: 'B'.repeat(43) },
    ].map(changes => {
      const changed = { ...claims, ...changes };
      return { ...approve, token: runtime.tokens.sign(changed) };
    }),
  ];
  for (const input of invalid) {
    assert.equal((await runtime.service.inspect(input)).status, 'invalid');
    assert.equal((await runtime.service.decide(input)).status, 'invalid');
  }
  assert.equal((await runtime.repository.get(request.id))!.state, 'pending');
  assert.equal(await runtime.repository.dispatch(request.id), null);
  await runtime.storage.ops.updateMany(
    REQUESTS,
    { id: request.id },
    { proposal: { ...proposal, operation: { ...proposal.operation, revision: 999 } } },
  );
  assert.equal((await runtime.service.decide(approve)).status, 'invalid');
  await runtime.storage.ops.updateMany(
    REQUESTS,
    { id: request.id },
    { proposal: { ...proposal, policy: { ...proposal.policy, allowAutomaticSubmission: true } } },
  );
  assert.equal((await runtime.service.decide(approve)).status, 'invalid');
  const changedPolicyProposal = { ...proposal, policy: { ...proposal.policy, allowAutomaticSubmission: true } };
  await runtime.storage.ops.updateMany(
    REQUESTS,
    { id: request.id },
    { proposal: changedPolicyProposal, proposalDigest: digest(changedPolicyProposal) },
  );
  assert.equal((await runtime.service.decide(approve)).status, 'invalid');
  assert.equal((await runtime.repository.get(request.id))!.state, 'pending');
  assert.equal(await runtime.repository.dispatch(request.id), null);
  await runtime.storage.ops.updateMany(REQUESTS, { id: request.id }, { proposal, proposalDigest: digest(proposal) });
  const changedKey = new ApprovalService({
    repository: runtime.repository,
    checkpoints: runtime.checkpoints,
    tokens: new ApprovalTokens(Buffer.alloc(32, 9), ORIGIN),
    now: fixture.time,
  });
  assert.equal((await changedKey.decide(approve)).status, 'invalid');
  const closedAfterRotation = await fixture.pending();
  assert.equal(await changedKey.close(closedAfterRotation.request.id, 'revoked'), true);
  assert.equal((await runtime.service.decide(closedAfterRotation.approve)).status, 'revoked');
  assert.equal(await runtime.service.close(request.id, 'expired'), false);
  assert.equal(await runtime.service.close(request.id, 'revoked'), true);
  assert.equal(await runtime.service.close(request.id, 'revoked'), false);
  assert.equal((await runtime.service.decide(approve)).status, 'revoked');
  assert.equal((await runtime.service.decide(decline)).status, 'revoked');
  await assert.rejects(runtime.service.links(request.id), /unavailable/);
  assert.equal(await runtime.repository.dispatch(request.id), null);

  const expiresDuringValidation = await fixture.pending();
  let timeReads = 0;
  const deadlineService = new ApprovalService({
    repository: runtime.repository,
    checkpoints: runtime.checkpoints,
    tokens: runtime.tokens,
    now: () => expiresDuringValidation.request.expiresAt - (timeReads++ === 0 ? 1 : 0),
  });
  assert.equal((await deadlineService.decide(expiresDuringValidation.approve)).status, 'expired');
  assert.equal((await runtime.repository.get(expiresDuringValidation.request.id))!.state, 'pending');
  assert.equal(await runtime.repository.dispatch(expiresDuringValidation.request.id), null);

  const expired = await fixture.pending();
  fixture.setTime(expired.request.expiresAt - 1);
  assert.equal((await runtime.service.inspect(expired.approve)).status, 'pending');
  fixture.setTime(expired.request.expiresAt);
  assert.equal((await runtime.service.inspect(expired.approve)).status, 'expired');
  assert.equal(
    (await runtime.repository.get(expired.request.id))!.state,
    'pending',
    'Inspection must not mutate expiry',
  );
  assert.equal((await runtime.service.decide(expired.approve)).status, 'expired');
  assert.equal((await runtime.service.decide(expired.decline)).status, 'expired');
  assert.equal(await runtime.repository.dispatch(expired.request.id), null);
  assert.equal(await runtime.service.close(expired.request.id, 'expired'), true);
  assert.equal((await runtime.repository.get(expired.request.id))!.state, 'expired');
  assert.equal((await runtime.repository.notification(expired.request.id))!.state, 'closed');
});

test('a native cancellation after the email is issued rejects the pending decision', async t => {
  const fixture = await setup(t);
  const { request, approve } = await fixture.pending();
  const { runtime } = fixture;
  assert.equal((await runtime.service.inspect(approve)).status, 'pending');
  const run = await runtime.workflow.createRun({ runId: request.runId });
  await run.cancel();
  assert.equal((await runtime.service.decide(approve)).status, 'revoked');
  assert.equal(await runtime.repository.dispatch(request.id), null);
  assert.equal((await runtime.repository.get(request.id))?.decidedAt, null);
});

async function openDecisionProcess(fixture: Awaited<ReturnType<typeof setup>>) {
  const script = fileURLToPath(new URL('./fixtures/decision-child.ts', import.meta.url));
  const child = fork(script, [fixture.root, String(fixture.time())], {
    execArgv: ['--experimental-strip-types'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { MASTRA_TELEMETRY_DISABLED: 'true' },
  });
  const { closed, checkError } = observeChild(child, 'approval decision fixture');
  fixture.cleanup(async () => {
    if (child.connected) child.send('stop');
    try {
      await withinFixtureDeadline(closed, 'decision fixture to close');
      checkError();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
  const [message] = await withinFixtureDeadline(once(child, 'message'), 'decision fixture to open the database');
  assert.deepEqual(message, { ready: true });
  return async (input: LinkInput): Promise<LinkResult> => {
    const reply = once(child, 'message');
    child.send(input);
    const [{ result, error }] = await withinFixtureDeadline(reply, 'decision fixture to submit');
    assert.equal(error, undefined);
    return result;
  };
}

test('competing decisions across processes yield one durable winner and one queued resume', async t => {
  const fixture = await setup(t);
  const { runtime } = fixture;
  const other = fixture.open();
  const [firstDecision, secondDecision] = await Promise.all([
    openDecisionProcess(fixture),
    openDecisionProcess(fixture),
  ]);
  for (let round = 0; round < 24; round++) {
    const { request, approve, decline } = await fixture.pending();
    const calls =
      round % 2 === 0
        ? [firstDecision(approve), secondDecision(decline)]
        : [secondDecision(decline), firstDecision(approve)];
    const results = await Promise.all(calls);
    assert.equal(results.filter(result => result.status === 'recorded').length, 1);
    assert.equal(results.filter(result => result.status === 'resolved').length, 1);
    const stored = (await other.repository.get(request.id))!;
    assert.equal(stored.state === 'approved' || stored.state === 'declined', true);
    for (const result of results) {
      assert.equal('decision' in result && result.decision === stored.state, true);
    }
    assert.equal(stored.decidedAt, fixture.time());
    assert.equal(stored.decisionSource, 'email');
    assert.equal((await other.repository.notification(request.id))?.state, 'closed');
    const dispatch = (await other.repository.dispatch(request.id))!;
    assert.deepEqual(dispatch, {
      approvalId: request.id,
      workflowId: WORKFLOW_ID,
      runId: request.runId,
      stepId: STEP_ID,
      action: 'resume',
      state: 'queued',
      createdAt: fixture.time(),
      attempts: 0,
      claimVersion: 0,
      claimExpiresAt: null,
      nextAttemptAt: null,
      errorCategory: null,
    });
    assert.equal(await runtime.storage.ops.count!(DISPATCHES, { approvalId: request.id }), 1);
    assert.equal((await runtime.service.decide(approve)).status, 'resolved');
    assert.equal((await other.service.decide(decline)).status, 'resolved');
  }
  // Prove each action maps to its correct durable resolution, regardless of race scheduling.
  for (const action of ['approve', 'decline'] as const) {
    const pending = await fixture.pending();
    const result = await runtime.service.decide(pending[action]);
    assert.equal('decision' in result && result.decision === (action === 'approve' ? 'approved' : 'declined'), true);
    assert.equal((await runtime.repository.notification(pending.request.id))!.state, 'closed');
    fixture.setTime(pending.request.expiresAt);
    assert.equal((await runtime.service.inspect(pending[action])).status, 'expired');
    assert.equal((await runtime.service.decide(pending[action])).status, 'expired');
    assert.equal(await runtime.service.close(pending.request.id, 'expired'), false);
    assert.equal((await runtime.repository.dispatch(pending.request.id))!.state, 'queued');
  }
});

test('a worker with an earlier clock records a resumable decision', async t => {
  const fixture = await setup(t);
  const { request, approve } = await fixture.pending();
  const binding = { workflowId: request.workflowId, runId: request.runId, stepId: request.stepId };
  fixture.setTime(request.expiresAt);
  assert.equal((await fixture.runtime.service.decide(approve)).status, 'expired');
  fixture.setTime(Number.NaN);
  await assert.rejects(fixture.runtime.service.decide(approve), /Invalid approval clock/);
  assert.equal((await fixture.runtime.repository.get(request.id))?.state, 'pending');
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'queued');
  assert.equal(await fixture.runtime.repository.dispatch(request.id), null);

  fixture.setTime(request.createdAt - 1_000);
  const decidingWorker = fixture.open();
  assert.equal((await decidingWorker.service.decide(approve)).status, 'recorded');
  const recorded = await fixture.runtime.service.recorded(binding, request.id);
  assert.equal(recorded.decidedAt, request.createdAt);
  assert.equal((await fixture.runtime.repository.dispatch(request.id))?.createdAt, request.createdAt);
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'closed');
});

test('a decision that passes the write-boundary check remains resumable if commit crosses expiry', async t => {
  const { runtime, open, pending, time, setTime } = await setup(t);
  const other = open();
  const database = runtime.storage.authDatabase();
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  type Transaction = { commit(): Promise<void> };
  const client = database.client as { transaction(mode: string): Promise<Transaction> };
  const transaction = client.transaction.bind(client);

  for (const crossesDeadline of [false, true]) {
    const { request, approve, decline } = await pending();
    const binding = { workflowId: request.workflowId, runId: request.runId, stepId: request.stepId };
    const eligibleAt = request.expiresAt - 2;
    setTime(eligibleAt);
    let observedCommitAt: number | undefined;
    const hook = t.mock.method(client, 'transaction', async (mode: string) => {
      const tx = await transaction(mode);
      const commit = tx.commit.bind(tx);
      t.mock.method(tx, 'commit', async () => {
        setTime(crossesDeadline ? request.expiresAt : request.expiresAt - 1);
        await commit();
        observedCommitAt = time();
      });
      return tx;
    });
    const link = crossesDeadline ? decline : approve;
    const decision = crossesDeadline ? 'declined' : 'approved';
    try {
      assert.deepEqual(await runtime.service.decide(link), { status: 'recorded', decision });
    } finally {
      hook.mock.restore();
    }
    assert.equal(observedCommitAt, crossesDeadline ? request.expiresAt : request.expiresAt - 1);
    setTime(request.expiresAt);
    assert.equal((await other.service.inspect(link)).status, 'expired');
    const recorded = await other.service.recorded(binding, request.id);
    assert.equal(recorded.state, decision);
    assert.equal(recorded.decidedAt, eligibleAt);
    const dispatch = await other.repository.dispatch(request.id);
    assert.equal(dispatch?.state, 'queued');
    assert.equal(dispatch.createdAt, eligibleAt);
    assert.equal((await other.repository.notification(request.id))?.state, 'closed');
  }
});

test('an operator can retry at the deadline after the clock moves backward before recording', async t => {
  const { runtime, pending, setTime } = await setup(t);
  const { repository } = runtime;
  const transaction = repository.transaction.bind(repository);
  for (const action of ['approve', 'cancel'] as const) {
    const { request } = await pending();
    const binding = { workflowId: request.workflowId, runId: request.runId, stepId: request.stepId };
    const before = await runtime.repository.get(request.id);
    setTime(request.expiresAt);
    let reachedWritePhase = false;
    const writeHook = t.mock.method(repository, 'transaction', <T>(work: (ops: FactoryStorageOps) => Promise<T>) =>
      transaction(ops => {
        const findOne = ops.findOne.bind(ops);
        t.mock.method(
          ops,
          'findOne',
          async <Row extends Record<string, unknown>>(collection: string, where: CollectionWhere) => {
            const row = await findOne<Row>(collection, where);
            // Move the clock after the transaction validates eligibility and checks for an existing dispatch.
            if (collection === DISPATCHES) {
              reachedWritePhase = true;
              setTime(request.expiresAt - 1);
            }
            return row;
          },
        );
        return work(ops);
      }),
    );
    const result = await runtime.service.intervene(request.id, action);
    writeHook.mock.restore();
    assert.equal(reachedWritePhase, true, 'The transaction reached the write phase');
    assert.deepEqual(result, { status: 'rejected', category: 'ineligible' });
    assert.deepEqual(await runtime.repository.get(request.id), before);
    assert.equal(await runtime.repository.dispatch(request.id), null);
    assert.equal((await runtime.repository.notification(request.id))?.state, 'queued');

    setTime(request.expiresAt);
    assert.deepEqual(await runtime.service.intervene(request.id, action), { status: 'recorded', action });
    const recorded = await (action === 'approve'
      ? runtime.service.recorded(binding, request.id)
      : runtime.service.recordedCancellation(binding, request.id));
    assert.equal(recorded.decidedAt, request.expiresAt);
    assert.equal((await runtime.repository.dispatch(request.id))?.createdAt, request.expiresAt);
  }
});

test('failed decision transaction leaves the approval pending', async t => {
  const { runtime, pending, open } = await setup(t);
  const { request, approve } = await pending();
  const database = runtime.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  // Force a real database error after the decision UPDATE and before the transaction can commit.
  await client.execute(
    `CREATE TRIGGER fail_resume_insert BEFORE INSERT ON ${DISPATCHES} BEGIN SELECT RAISE(ABORT, 'forced resume enqueue fault'); END`,
  );
  await assert.rejects(runtime.service.decide(approve), /forced resume enqueue fault/);
  const reader = open();
  const stored = (await reader.repository.get(request.id))!;
  assert.equal(stored.state, 'pending');
  assert.equal(stored.decidedAt, null);
  assert.equal(stored.decisionSource, null);
  assert.equal(await reader.repository.dispatch(request.id), null);
  assert.equal((await reader.repository.notification(request.id))!.state, 'queued');
  await client.execute('DROP TRIGGER fail_resume_insert');
  assert.equal((await reader.service.decide(approve)).status, 'recorded');
  assert.equal((await runtime.repository.get(request.id))!.state, 'approved');
  assert.equal(await runtime.storage.ops.count!(DISPATCHES, { approvalId: request.id }), 1);
});
