import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createWorkflow } from '@mastra/core/workflows';
import { parseHTML } from 'linkedom';
import {
  createApprovalStep,
  createEmailApproval,
  type ReviewerIdentityResolver,
} from '../src/mastra/approvals/index.ts';
import { proposalSchema } from '../src/mastra/approvals/policy.ts';
import { DISPATCHES, NOTIFICATIONS, OUTCOMES, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { approvalOutputSchema } from '../src/mastra/approvals/step.ts';
import { form, HTTP_SIGNING_KEY, httpFixture, ORIGIN } from './fixtures/approval-http.ts';
import { proposal, SIGNING_KEY } from './fixtures/approval-service.ts';

const WORKFLOW = 'reviewer-identity-proof';
const STEP = 'review-with-confirmation';
const REVIEWER_ID = 'synthetic-reviewer-principal';
const OTHER_REVIEWER_ID = 'synthetic-unintended-principal';
const IDENTITY_ERROR = 'SYNTHETIC_SESSION_PROVIDER_ERROR';
const DENIAL = 'This approval submission could not be verified.';

const identityProposal = {
  ...proposal,
  reviewerId: REVIEWER_ID,
  policy: { ...proposal.policy, requireReviewerIdentity: true, expiresInMs: 900_000 },
};

function identityFixture(t: TestContext, resolveReviewerIdentity: ReviewerIdentityResolver) {
  return httpFixture(t, {
    resolveReviewerIdentity,
    registerWorkflows: runtime => {
      const approval = createApprovalStep({
        id: STEP,
        workflowId: WORKFLOW,
        service: () => runtime.getApprovals().service,
      });
      const workflow = createWorkflow({ id: WORKFLOW, inputSchema: proposalSchema, outputSchema: approvalOutputSchema })
        .then(approval)
        .commit();
      runtime.mastra.addWorkflow(workflow);
    },
  });
}

const session = (key: string) => ({ Cookie: `test-session=${key}` });
const tokenFrom = (link: string) => new URL(link).searchParams.get('token')!;
const decodedPayload = (credential: string) => Buffer.from(credential.split('.')[0], 'base64url').toString('utf8');

async function deniedPage(response: Response) {
  assert.equal(response.status, 403);
  const { document } = parseHTML(await response.text());
  assert.equal(document.getElementById('status')!.textContent, DENIAL);
  assert.equal(document.querySelector('script,button'), null);
}

async function deniedSubmission(response: Response) {
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { message: `${DENIAL} Reopen the original email link and confirm again.` });
}

test('authenticated confirmation binds the intended reviewer on get and post', async t => {
  const sessions = new Map([
    ['reviewer-session', { reviewer: REVIEWER_ID, expiresAt: 10 }],
    ['expiring-session', { reviewer: REVIEWER_ID, expiresAt: 1 }],
    ['other-session', { reviewer: OTHER_REVIEWER_ID, expiresAt: 10 }],
    ['invalid-principal', { reviewer: ' ', expiresAt: 10 }],
  ]);
  let sessionTime = 0;
  const fixture = await identityFixture(t, async request => {
    const key = request.headers.get('cookie')?.match(/^test-session=([^;]+)$/)?.[1];
    if (key === 'provider-down') throw new Error(IDENTITY_ERROR);
    const verifiedSession = key ? sessions.get(key) : undefined;
    return verifiedSession && sessionTime < verifiedSession.expiresAt ? verifiedSession.reviewer : null;
  });
  const entry = await fixture.deliveredApproval(await fixture.start(WORKFLOW, identityProposal));
  const neighbor = await fixture.deliveredApproval(await fixture.start(WORKFLOW, identityProposal));
  const before = await fixture.durable(entry.request);
  const neighborBefore = await fixture.durable(neighbor.request);
  assert.equal(before.request!.proposal.reviewerId, REVIEWER_ID);
  assert.equal(before.request!.proposal.policy.requireReviewerIdentity, true);
  assert.equal(before.request!.verifiedReviewerId, null);
  assert.equal(before.snapshot!.status, 'suspended');
  const link = entry.links.approve;
  const token = tokenFrom(link);
  const rawClaims = decodedPayload(token);
  const claims = JSON.parse(rawClaims) as { reviewerBinding: string };
  const expectedBinding = createHmac('sha256', HTTP_SIGNING_KEY)
    .update('approval-reviewer-v1\n')
    .update(JSON.stringify([entry.request.id, REVIEWER_ID]))
    .digest('base64url');
  assert.equal(claims.reviewerBinding, expectedBinding);
  assert.notEqual(
    claims.reviewerBinding,
    JSON.parse(decodedPayload(tokenFrom(neighbor.links.approve))).reviewerBinding,
  );
  assert.equal(rawClaims.includes(REVIEWER_ID), false);
  assert.equal(
    fixture.provider.requests.some(request => request.body.includes(REVIEWER_ID)),
    false,
  );

  const current = session('reviewer-session');
  const expiring = session('expiring-session');
  const verifiedPage = await fixture.get(link, expiring);
  assert.equal(verifiedPage.status, 200);
  const html = await verifiedPage.text();
  const staleForm = form(html);
  assert.equal(html.includes(REVIEWER_ID), false);
  assert.equal(decodedPayload(staleForm.proof).includes(REVIEWER_ID), false);
  assert.deepEqual(await fixture.durable(entry.request), before);

  // The same still-current form can outlive its host session. The POST resolves the session again.
  sessionTime = 1;
  for (const headers of [
    {},
    expiring,
    session('other-session'),
    session('invalid-principal'),
    session('provider-down'),
  ]) {
    await deniedPage(await fixture.get(link, headers));
    await deniedSubmission(await fixture.submit(link, staleForm, headers));
  }
  await deniedSubmission(await fixture.submit(link, staleForm, { ...current, Origin: 'https://other.example.test' }));
  fixture.setTime(fixture.time() + 300_000);
  await deniedSubmission(await fixture.submit(link, staleForm, current));
  assert.deepEqual(await fixture.durable(entry.request), before);

  const browser = await fixture.browser(link, current);
  assert.equal(browser.document.getElementById('confirm-decision')!.textContent, 'Confirm approval');
  assert.equal(browser.calls.length, 0);
  assert.deepEqual(await fixture.durable(entry.request), before);
  const freshForm = form(browser.html);
  const database = fixture.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  await client.execute(
    `CREATE TRIGGER fail_identity_enqueue BEFORE INSERT ON ${DISPATCHES} BEGIN SELECT RAISE(ABORT, 'synthetic enqueue failure'); END`,
  );
  try {
    const failed = await fixture.submit(link, freshForm, current);
    assert.equal(failed.status, 503);
    assert.deepEqual(await fixture.durable(entry.request), before);
  } finally {
    await client.execute('DROP TRIGGER fail_identity_enqueue');
  }

  await browser.click();
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].credentials, 'same-origin');
  assert.match(browser.document.getElementById('status')!.textContent!, /Approval recorded/);
  const committed = await fixture.durable(entry.request);
  assert.equal(committed.request!.state, 'approved');
  assert.equal(committed.request!.decisionSource, 'email');
  assert.equal(committed.request!.verifiedReviewerId, REVIEWER_ID);
  assert.equal(committed.dispatch!.state, 'queued');
  assert.equal(committed.dispatch!.workflowId, WORKFLOW);
  assert.equal(committed.dispatch!.stepId, STEP);
  assert.equal(committed.dispatch!.runId, entry.request.runId);
  assert.equal(committed.dispatch!.createdAt, committed.request!.decidedAt);
  assert.equal(committed.snapshot!.status, 'suspended');

  // A caller without the intended session cannot distinguish the completed request from the pending one.
  await deniedPage(await fixture.get(entry.links.decline, session('other-session')));
  await deniedSubmission(await fixture.submit(link, freshForm));
  assert.equal((await fixture.submit(link, freshForm, current)).status, 409);
  assert.deepEqual(await fixture.durable(entry.request), committed);

  sessions.clear();
  await fixture.finishDispatch(entry.request);
  const finished = await fixture.durable(entry.request);
  assert.equal(finished.dispatch!.state, 'resumed');
  assert.equal(finished.dispatch!.attempts, 1);
  assert.equal(finished.snapshot!.status, 'success');
  const step = finished.snapshot!.context[STEP];
  assert.ok(step.status === 'success');
  assert.equal(step.resumePayload, entry.request.id);
  assert.deepEqual(step.output, {
    approvalId: entry.request.id,
    operationDigest: entry.request.operationDigest,
    decision: 'approved',
  });
  assert.equal(await fixture.storage.ops.count!(DISPATCHES, { approvalId: entry.request.id }), 1);
  assert.deepEqual(await fixture.durable(neighbor.request), neighborBefore);
  fixture.assertSafeLogs(REVIEWER_ID, OTHER_REVIEWER_ID, IDENTITY_ERROR, token, staleForm.proof, freshForm.proof);
});

test('identity policy fails closed without adapter or intended principal', async t => {
  const fixture = await identityFixture(t, () => REVIEWER_ID);
  const noSessionAdapter = createEmailApproval({
    storage: fixture.storage,
    mastra: fixture.runtime.mastra,
    origin: ORIGIN,
    signingSecret: SIGNING_KEY,
    sender: 'Review Team <approvals@example.test>',
    email: fixture.provider.adapter(),
  });
  const correlation = () => ({ workflowId: WORKFLOW, stepId: STEP, runId: randomUUID() });
  await assert.rejects(
    noSessionAdapter.service.stage(correlation(), identityProposal),
    /need a reviewer identity resolver/,
  );

  for (const [input, reason] of [
    [{ ...proposal, policy: identityProposal.policy }, /reviewer ID is required/],
    [{ ...identityProposal, reviewerId: ' ' }, /reviewerId/],
    [{ ...identityProposal, reviewerId: 'invalid\nprincipal' }, /reviewerId/],
    [{ ...identityProposal, reviewerId: 123 }, /reviewerId/],
    [{ ...identityProposal, policy: proposal.policy }, /reviewer ID is required/],
    [
      { ...identityProposal, policy: { ...identityProposal.policy, allowAutomaticSubmission: true } },
      /requires explicit confirmation/,
    ],
    [
      {
        ...identityProposal,
        policy: { ...identityProposal.policy, mode: 'one-click-demo', allowAutomaticSubmission: true },
      },
      /requires explicit confirmation/,
    ],
  ] as const) {
    await assert.rejects(fixture.approvals.service.stage(correlation(), input), reason);
  }
  await fixture.approvals.coordinator.reconcile();
  for (const table of [REQUESTS, NOTIFICATIONS, DISPATCHES, OUTCOMES])
    assert.equal(await fixture.storage.ops.count!(table, {}), 0);
  assert.equal(fixture.provider.requests.length, 0);
});

test('verified reviewer integration preserves core decisions and operator recovery', async t => {
  let resolverCalls = 0;
  const fixture = await identityFixture(t, () => {
    resolverCalls++;
    throw new Error(IDENTITY_ERROR);
  });
  // A pre-existing serialized bearer proposal has no identity field to opt in.
  const bearer = await fixture.deliveredApproval(await fixture.start(WORKFLOW, JSON.parse(JSON.stringify(proposal))));
  const browser = await fixture.browser(bearer.links.decline);
  const payload = form(browser.html);
  assert.equal(Object.hasOwn(JSON.parse(decodedPayload(payload.token)), 'reviewerBinding'), false);
  assert.equal(Object.hasOwn(bearer.request.proposal.policy, 'requireReviewerIdentity'), false);
  assert.equal(browser.calls.length, 0);
  await browser.click();
  assert.match(browser.document.getElementById('status')!.textContent!, /Request declined/);

  const demo = await fixture.pending('legacy-one-click');
  const oneClick = await fixture.browser(demo.links.approve);
  assert.equal(oneClick.document.querySelector('button'), null);
  assert.equal(oneClick.calls.length, 1);
  for (const [entry, decision] of [
    [bearer, 'declined'],
    [demo, 'approved'],
  ] as const) {
    const recorded = await fixture.approvals.repository.get(entry.request.id);
    assert.equal(recorded!.state, decision);
    assert.equal(recorded!.decisionSource, 'email');
    assert.equal(recorded!.verifiedReviewerId, null);
  }
  await fixture.finishDispatch(bearer.request);
  await fixture.finishDispatch(demo.request);
  assert.equal((await fixture.snapshot(bearer.request.runId, WORKFLOW))!.status, 'success');
  assert.equal((await fixture.approvals.repository.outcome(demo.request.id))!.protectedEffect, true);

  const operators = [];
  for (const action of ['approve', 'cancel'] as const) {
    const entry = await fixture.deliveredApproval(await fixture.start(WORKFLOW, identityProposal));
    fixture.setTime(entry.request.expiresAt);
    assert.deepEqual(await fixture.approvals.service.intervene(entry.request.id, action), {
      status: 'recorded',
      action,
    });
    const queued = await fixture.durable(entry.request);
    assert.equal(queued.request!.decisionSource, 'operator');
    assert.equal(queued.request!.verifiedReviewerId, null);
    assert.equal(queued.snapshot!.status, 'suspended');
    assert.equal(queued.dispatch!.state, 'queued');
    assert.equal(queued.dispatch!.action, action === 'approve' ? 'resume' : 'cancel');
    operators.push({ action, entry });
  }
  for (const { entry, action } of operators) {
    await fixture.finishDispatch(entry.request, action === 'approve' ? 'resumed' : 'canceled');
    const finished = await fixture.durable(entry.request);
    assert.equal(finished.dispatch!.state, action === 'approve' ? 'resumed' : 'canceled');
    assert.equal(finished.snapshot!.status, action === 'approve' ? 'success' : 'canceled');
    assert.equal(finished.request!.verifiedReviewerId, null);
  }
  assert.equal(resolverCalls, 0, 'Bearer and operator decisions resolved an identity session');
});
