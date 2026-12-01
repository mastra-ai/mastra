import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { digest } from '../src/mastra/approvals/policy.ts';
import { DISPATCHES, NOTIFICATIONS, OUTCOMES, REQUESTS } from '../src/mastra/approvals/repository.ts';
import {
  DEPLOYMENT_APPROVAL_STEP_ID,
  DEPLOYMENT_WORKFLOW_ID,
  PUBLISHING_APPROVAL_STEP_ID,
  PUBLISHING_WORKFLOW_ID,
} from '../src/mastra/workflows/use-cases.ts';
import { form, httpFixture, ORIGIN } from './fixtures/approval-http.ts';
import { proposalContent, proposalProvider } from './fixtures/proposal-provider.ts';

const configuration = () => ({
  reviewerEmail: 'trusted-reviewer@example.test',
  policy: { mode: 'confirmation' as const, allowAutomaticSubmission: false, expiresInMs: 900_000 },
});

async function useCases(t: TestContext) {
  const proposals = await proposalProvider(t.after.bind(t));
  const fixture = await httpFixture(t, { proposalProvider: proposals.adapter, useCaseConfiguration: configuration });
  return { ...fixture, proposals };
}

test('a proposal generator failure returns an HTTP error and the provider serves the next request', async t => {
  const proposals = await proposalProvider(t.after.bind(t), input => {
    if (input.request === 'fail') throw new Error('Synthetic generation failure');
    return proposalContent(input);
  });
  const failed = await fetch(proposals.endpoint, {
    method: 'POST',
    body: JSON.stringify({ profile: 'deployment', request: 'fail' }),
  });
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), '');
  await assert.rejects(proposals.adapter.generate({ profile: 'deployment', request: 'fail' }), {
    actual: 500,
    expected: 200,
  });
  const retry = await proposals.adapter.generate({ profile: 'deployment', request: 'retry' });
  assert.deepEqual(retry, proposalContent({ profile: 'deployment', request: 'retry' }));
});

test(
  'a proposal generation deadline aborts a stalled request and leaves the provider available',
  { timeout: 5_000 },
  async t => {
    const proposals = await proposalProvider(
      t.after.bind(t),
      input => (input.request === 'stall' ? new Promise(() => {}) : proposalContent(input)),
      1_000,
    );
    await assert.rejects(proposals.adapter.generate({ profile: 'deployment', request: 'stall' }), {
      name: 'TimeoutError',
    });
    assert.equal(proposals.requests[0]?.request, 'stall');
    const next = { profile: 'deployment', request: 'retry' } as const;
    assert.deepEqual(await proposals.adapter.generate(next), proposalContent(next));
  },
);

test('confirmation mode waits for an explicit reviewer action', async t => {
  const fixture = await useCases(t);
  const entry = await fixture.useCase('deployment');
  const before = await fixture.durable(entry.request);
  for (const action of ['approve', 'decline'] as const) {
    const page = await fixture.get(entry.links[action]);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    const html = await page.text();
    assert.match(html, new RegExp(action === 'approve' ? 'Confirm approval' : 'Confirm decline'));
    assert.doesNotMatch(html, new RegExp(action === 'approve' ? 'Confirm decline' : 'Confirm approval'));
    form(html);
  }
  const browser = await fixture.browser(entry.links.approve);
  assert.equal(browser.document.querySelectorAll('button').length, 1);
  const button = browser.document.getElementById('confirm-decision')!;
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.hidden, false);
  assert.equal(browser.calls.length, 0);
  assert.equal(browser.current.search, '');
  assert.deepEqual(await fixture.durable(entry.request), before);
  await browser.click();
  assert.equal(browser.calls.length, 1);
  assert.deepEqual(Object.keys(browser.calls[0].payload as object).sort(), ['proof', 'token']);
  assert.equal(browser.calls[0].url, ORIGIN + new URL(entry.links.approve).pathname);
  assert.equal(browser.calls[0].method, 'POST');
  assert.equal(browser.calls[0].mode, 'same-origin');
  assert.equal(browser.calls[0].credentials, 'same-origin');
  assert.match(browser.document.getElementById('status')!.textContent!, /Approval recorded/);
  assert.equal(button.hidden, true);
  assert.equal(browser.document.querySelector('main')!.dataset.state, 'approved');
  await browser.click();
  assert.equal(browser.calls.length, 1, 'Repeated activation submitted the same decision again');
  assert.equal((await fixture.approvals.repository.get(entry.request.id))!.state, 'approved');
  assert.equal(await fixture.storage.ops.count!(DISPATCHES, { approvalId: entry.request.id }), 1);
  await fixture.finishDispatch(entry.request);
  assert.equal((await fixture.snapshot(entry.request.runId, entry.request.workflowId))!.status, 'success');
  assert.equal((await fixture.approvals.repository.outcome(entry.request.id))!.protectedEffect, true);
  const payload = browser.calls[0].payload as { token: string; proof: string };
  fixture.assertSafeLogs(payload.token, payload.proof);
});

test('a stalled confirmation response directs the reviewer back to the original link', async t => {
  const proposals = await proposalProvider(t.after.bind(t));
  const fixture = await httpFixture(t, {
    proposalProvider: proposals.adapter,
    useCaseConfiguration: configuration,
    stallDecisionResponse: true,
  });
  const { request, links } = await fixture.useCase('publishing');
  const browser = await fixture.browser(links.approve);
  await browser.click();
  assert.deepEqual(browser.responseStatuses, [202], 'The response headers arrived before the body stalled');
  assert.equal(
    browser.document.getElementById('status')!.textContent,
    'We could not confirm whether your decision was recorded. Open the original link in your email to check its status. If the link has expired, contact the workflow operator to check the run and its approval record.',
  );
  assert.equal(browser.current.search, '');
  assert.equal(browser.document.querySelector('main')!.dataset.state, 'notice');
  assert.equal(browser.document.getElementById('confirm-decision')!.hidden, true);
  await browser.click();
  assert.equal(browser.calls.length, 1);
  assert.equal((await fixture.approvals.repository.get(request.id))?.state, 'approved');
  assert.equal((await fixture.approvals.repository.dispatch(request.id))?.state, 'queued');
  const reopened = await fixture.get(links.approve);
  assert.equal(reopened.status, 409);
  assert.match(await reopened.text(), /already been resolved/i);
});

test('a stalled one-click response explains that reopening may resubmit', async t => {
  const fixture = await httpFixture(t, { stallDecisionResponse: true });
  const { request, links } = await fixture.pending('one-click-recovery-guidance');
  const browser = await fixture.browser(links.approve);
  assert.equal(browser.calls.length, 1);
  assert.match(
    browser.document.getElementById('status')!.textContent!,
    /Reopening the original link may submit your decision again/,
  );
  assert.equal((await fixture.approvals.repository.get(request.id))?.state, 'approved');
});

test('signed link confirmation works for simulated profiles without reviewer sign in', async t => {
  const fixture = await useCases(t);
  for (const profile of ['deployment', 'publishing'] as const) {
    const entry = await fixture.useCase(profile);
    const browser = await fixture.browser(entry.links.decline);
    assert.equal(browser.calls.length, 0);
    assert.equal(browser.document.querySelectorAll('input,form').length, 0);
    assert.equal(browser.document.getElementById('confirm-decision')!.textContent, 'Confirm decline');
    const payload = form(browser.html);
    const before = await fixture.durable(entry.request);
    assert.equal(
      (await fixture.submit(entry.links.decline, payload, { Origin: 'https://other.example.test' })).status,
      403,
    );
    assert.equal((await fixture.submit(entry.links.approve, payload)).status, 403);
    assert.deepEqual(await fixture.durable(entry.request), before);
    await browser.click();
    assert.match(browser.document.getElementById('status')!.textContent!, /Request declined/);
    assert.equal(browser.document.getElementById('confirm-decision')!.hidden, true);
    assert.equal(browser.document.querySelector('main')!.dataset.state, 'declined');
    assert.equal((await fixture.approvals.repository.get(entry.request.id))!.decisionSource, 'email');
    await fixture.finishDispatch(entry.request);
    assert.equal((await fixture.approvals.repository.outcome(entry.request.id))!.protectedEffect, false);
    assert.equal((await fixture.snapshot(entry.request.runId, entry.request.workflowId))!.status, 'success');
  }
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 0);
  // Explicit simulated one-click remains available beside confirmation mode.
  const demo = await fixture.pending('one-click-neighbor');
  const browser = await fixture.browser(demo.links.approve);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.document.querySelectorAll('button').length, 0);
  await fixture.finishDispatch(demo.request);
  assert.equal((await fixture.approvals.repository.outcome(demo.request.id))!.protectedEffect, true);
});

test('policy rejects one click for an operation outside a simulated profile', async t => {
  const fixture = await useCases(t);
  const unsafe = {
    reviewerEmail: 'trusted-reviewer@example.test',
    title: 'Review an unsupported operation',
    description: 'A caller-provided label cannot grant permission to submit automatically.',
    operation: { kind: 'simulated-deployment', content: 'Synthetic operation' },
    policy: { mode: 'one-click-demo', allowAutomaticSubmission: true, expiresInMs: 900_000 },
  };
  for (const binding of [
    { workflowId: 'external-operation', stepId: DEPLOYMENT_APPROVAL_STEP_ID },
    { workflowId: DEPLOYMENT_WORKFLOW_ID, stepId: PUBLISHING_APPROVAL_STEP_ID },
  ]) {
    await assert.rejects(
      fixture.approvals.service.stage({ ...binding, runId: randomUUID() }, unsafe),
      /One-click mode requires a trusted simulated profile/,
    );
  }
  for (const table of [REQUESTS, NOTIFICATIONS, DISPATCHES, OUTCOMES])
    assert.equal(await fixture.storage.ops.count!(table, {}), 0);
  assert.equal(fixture.provider.requests.length, 0);
  // A legitimate trusted example can still automatically submit.
  const entry = await fixture.pending('trusted-one-click');
  await fixture.browser(entry.links.approve);
  await fixture.finishDispatch(entry.request);
  assert.equal((await fixture.approvals.repository.outcome(entry.request.id))!.protectedEffect, true);
});

test('deployment and publishing scenarios share the approval contract with opposite outcomes', async t => {
  const fixture = await useCases(t);
  const deployment = await fixture.useCase('deployment', 'Ship the reviewed build');
  const publishing = await fixture.useCase('publishing', 'Prepare the weekly article');
  const untouched = await fixture.pending('unrelated-run');
  const untouchedBefore = await fixture.durable(untouched.request);
  for (const [entry, profile, workflowId, stepId, action, decision, protectedEffect] of [
    [deployment, 'deployment', DEPLOYMENT_WORKFLOW_ID, DEPLOYMENT_APPROVAL_STEP_ID, 'approve', 'approved', true],
    [publishing, 'publishing', PUBLISHING_WORKFLOW_ID, PUBLISHING_APPROVAL_STEP_ID, 'decline', 'declined', false],
  ] as const) {
    const input = fixture.proposals.requests.find(value => value.profile === profile)!;
    const generated = proposalContent(input);
    assert.equal(entry.request.workflowId, workflowId);
    assert.equal(entry.request.stepId, stepId);
    assert.equal(entry.request.proposal.reviewerEmail, configuration().reviewerEmail);
    assert.deepEqual(entry.request.proposal.policy, configuration().policy);
    assert.equal(entry.request.expiresAt - entry.request.createdAt, configuration().policy.expiresInMs);
    assert.equal(entry.request.proposal.title, generated.title);
    assert.equal(entry.request.proposal.description, generated.description);
    assert.equal(entry.request.proposal.proposedContent, generated.content);
    assert.ok(generated.content.length > 1000);
    const email = fixture.provider.requests
      .map(value => JSON.parse(value.body) as { html: string; text: string })
      .find(value => value.html.includes(entry.request.id))!;
    const { document } = parseHTML(email.html);
    assert.equal(document.querySelector('pre')?.textContent, generated.content);
    assert.ok(email.text.includes(generated.content), 'Plain text omitted or changed the complete multiline proposal');
    assert.ok(email.html.includes('&lt;script&gt;alert(&quot;review&quot;)&lt;/script&gt; &amp; quoted text.'));
    assert.equal(document.querySelectorAll('script').length, 0, 'Generated text became executable email markup');
    for (const body of [document.body.textContent ?? '', email.html, email.text]) {
      assert.equal(body.includes(JSON.stringify(input)), false, 'Email exposed raw provider request JSON');
      assert.equal(
        body.includes(JSON.stringify(entry.request.proposal.operation)),
        false,
        'Email exposed operation JSON',
      );
      assert.equal(body.includes(`simulated-${profile}`), false, 'Email exposed operation metadata');
    }
    assert.deepEqual(entry.request.proposal.operation, {
      kind: `simulated-${profile}`,
      request: input.request,
      content: generated.content,
    });
    assert.equal(entry.request.operationDigest, digest(entry.request.proposal.operation));
    const browser = await fixture.browser(entry.links[action]);
    assert.equal(browser.calls.length, 0);
    await browser.click();
    await fixture.finishDispatch(entry.request);
    const outcome = {
      approvalId: entry.request.id,
      operationDigest: entry.request.operationDigest,
      decision,
      protectedEffect,
    };
    assert.deepEqual(await fixture.approvals.repository.outcome(entry.request.id), outcome);
    const snapshot = await fixture.snapshot(entry.request.runId, workflowId);
    assert.equal(snapshot!.status, 'success');
    const approval = snapshot!.context[stepId];
    assert.equal(approval.status, 'success');
    if (approval.status !== 'success') throw new Error('Expected the original approval step to finish');
    assert.equal(approval.resumePayload, entry.request.id);
    assert.equal(approval.output.decision, decision);
    const effect = snapshot!.context[`record-simulated-${profile}`];
    assert.equal(effect.status, 'success');
    if (effect.status !== 'success') throw new Error('Expected a persisted use case outcome');
    assert.deepEqual(effect.output, outcome);
    const dispatch = await fixture.approvals.repository.dispatch(entry.request.id);
    assert.equal(dispatch!.workflowId, workflowId);
    assert.equal(dispatch!.runId, entry.request.runId);
    assert.equal(dispatch!.stepId, stepId);
    assert.equal(dispatch!.attempts, 1);
    assert.equal(dispatch!.state, 'resumed');
    assert.equal((await fixture.get(entry.links[action])).status, 409);
  }
  await fixture.approvals.dispatch.reconcile();
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, {}), 2);
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
  assert.deepEqual(await fixture.durable(untouched.request), untouchedBefore);
  assert.deepEqual(fixture.proposals.requests, [
    { profile: 'deployment', request: 'Ship the reviewed build' },
    { profile: 'publishing', request: 'Prepare the weekly article' },
  ]);
});

test('simulated use cases reject identity-required policies before generating a proposal', async t => {
  const proposals = await proposalProvider(t.after.bind(t));
  const fixture = await httpFixture(t, {
    proposalProvider: proposals.adapter,
    useCaseConfiguration: () => {
      const configured = configuration();
      return { ...configured, policy: { ...configured.policy, requireReviewerIdentity: true } };
    },
  });

  for (const profile of ['deployment', 'publishing'] as const) {
    const result = await fixture.start(profile, { request: 'Prepare an operation for a verified reviewer' });
    assert.equal(result.status, 'failed');
  }
  assert.equal(proposals.requests.length, 0);
  assert.equal(await fixture.storage.ops.count!(REQUESTS, {}), 0);
  assert.equal(await fixture.storage.ops.count!(NOTIFICATIONS, {}), 0);
});

test('use cases reject requests that cannot be stored before calling the proposal provider', async t => {
  const fixture = await useCases(t);
  for (const profile of ['deployment', 'publishing'] as const) {
    for (const request of ['publish\0draft', 'publish\uD800draft']) {
      const response = await fetch(fixture.local + '/api/workflows/' + profile + '/start-async', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputData: { request } }),
      });
      assert.equal(response.status, 400);
      await response.text();
    }
  }
  assert.equal(fixture.proposals.requests.length, 0);
  assert.equal(await fixture.storage.ops.count!(REQUESTS, {}), 0);
  const request = 'Publish the draft 🌱';
  const entry = await fixture.useCase('publishing', '  ' + request + '  ');
  assert.deepEqual(fixture.proposals.requests, [{ profile: 'publishing', request }]);
  assert.equal((entry.request.proposal.operation as { request: string }).request, request);
});

test('invalid generated content cannot create an approval or override trusted policy', async t => {
  const request = 'Synthetic proposal for review';
  let output: unknown;
  const proposals = await proposalProvider(t.after.bind(t), () => output);
  const fixture = await httpFixture(t, { proposalProvider: proposals.adapter, useCaseConfiguration: configuration });
  for (const candidate of [
    { title: '', description: 'Description', content: 'Content' },
    { title: 'Title', description: 'Description', content: 42 },
    { title: 'Title', description: 'Description', content: 'x'.repeat(16001) },
    { title: 'Title', description: 'Description', content: 'Content', reviewerEmail: 'other@example.test' },
    {
      title: 'Title',
      description: 'Description',
      content: 'Content',
      policy: { mode: 'one-click-demo', allowAutomaticSubmission: true },
    },
  ]) {
    output = candidate;
    for (const profile of ['deployment', 'publishing'] as const) {
      const before = proposals.requests.length;
      const result = await fixture.start(profile, { request });
      assert.deepEqual(proposals.requests.slice(before), [{ profile, request }]);
      assert.equal(result.status, 'failed');
      const workflowId = profile === 'deployment' ? DEPLOYMENT_WORKFLOW_ID : PUBLISHING_WORKFLOW_ID;
      assert.equal((await fixture.snapshot(result.runId, workflowId))!.status, 'failed');
    }
  }
  for (const table of [REQUESTS, NOTIFICATIONS, DISPATCHES, OUTCOMES])
    assert.equal(await fixture.storage.ops.count!(table, {}), 0);
  await fixture.approvals.coordinator.reconcile();
  assert.equal(fixture.provider.requests.length, 0);
  for (const profile of ['deployment', 'publishing'] as const) {
    output = proposalContent({ profile, request });
    const before = proposals.requests.length;
    const valid = await fixture.useCase(profile, request);
    assert.deepEqual(proposals.requests.slice(before), [{ profile, request }]);
    assert.equal(valid.request.proposal.reviewerEmail, configuration().reviewerEmail);
    assert.deepEqual(valid.request.proposal.policy, configuration().policy);
  }
});
