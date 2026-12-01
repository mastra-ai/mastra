import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { digest } from '../src/mastra/approvals/policy.ts';
import { DISPATCHES, OUTCOMES, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { APPROVAL_SUBMISSION_CONTENT_TYPE } from '../src/mastra/approvals/submission.ts';
import { RECOVERY_WORKER_NAME } from '../src/mastra/recovery-worker.ts';
import {
  CANARY,
  CONTROL,
  form,
  gateway,
  httpFixture,
  ORIGIN,
  rawRequest,
  route,
  STEP,
} from './fixtures/approval-http.ts';
import { until } from './fixtures/workflow-runtime.ts';

test('log leak checks find credentials in captured errors and their causes', async t => {
  const { logger, assertSafeLogs } = await httpFixture(t);
  for (const detail of [
    new Error(CANARY),
    { error: Object.assign(new Error('Request failed'), { stack: CANARY }) },
    new Error('Request failed', { cause: new Error('Lookup failed', { cause: new Error(CANARY) }) }),
  ]) {
    logger.error('Approval request failed', detail);
    assert.throws(() => assertSafeLogs(), /Application logs leaked a synthetic credential/);
    logger.entries.pop();
  }
  logger.error('Approval request failed', new Error('Connection closed'));
  assertSafeLogs();
});

test('simulation rejects draft IDs that cannot be stored before preparing a proposal', async t => {
  const fixture = await httpFixture(t);
  for (const draftId of ['draft\0revision', 'draft\uD800', 'draft\uDC00']) {
    const response = await fetch(fixture.local + '/api/workflows/simulation/start-async', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputData: { reviewerEmail: 'reviewer@example.test', draftId, revision: 2 } }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /Draft ID contains text that cannot be stored/);
  }
  assert.equal(await fixture.storage.ops.count!(REQUESTS, {}), 0);
  assert.equal(fixture.provider.requests.length, 0);

  const draftId = ' 原稿 🚀 e\u0301 ';
  const { request } = await fixture.pending(draftId);
  const stored = await fixture.approvals.repository.get(request.id);
  assert.deepEqual(stored?.proposal.operation, { kind: 'simulated-publication', draftId, revision: 2 });
  assert.equal(stored?.proposal.details?.find(detail => detail.label === 'Draft')?.value, draftId);
});

test('demo page auto posts while GET-only scans preserve durable state', async t => {
  const fixture = await httpFixture(t);
  const { request, links } = await fixture.pending();
  const before = await fixture.durable(request);
  const response = await fixture.get(links.approve);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const html = await response.text();
  assert.match(html, /Processing your decision/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /<noscript>/);
  assert.doesNotMatch(html, /<(button|input|form)\b/i);
  const { document } = parseHTML(html);
  const style = document.querySelector('head style');
  assert.ok(style);
  const nonce = style.getAttribute('nonce');
  assert.ok(nonce);
  assert.ok(response.headers.get('content-security-policy')!.includes(`style-src 'nonce-${nonce}'`));
  assert.match(style.textContent!, /@media \(prefers-color-scheme: dark\)/);
  form(html);
  await (await fixture.get(links.decline)).text();
  assert.deepEqual(await fixture.durable(request), before);
  const browser = await fixture.browser(links.approve);
  assert.equal(browser.calls.length, 1);
  assert.deepEqual(Object.keys(browser.calls[0].payload as object).sort(), ['proof', 'token']);
  assert.equal(browser.calls[0].url, ORIGIN + new URL(links.approve).pathname);
  assert.equal(browser.calls[0].method, 'POST');
  assert.equal(browser.calls[0].mode, 'same-origin');
  assert.equal(browser.calls[0].credentials, 'same-origin');
  assert.equal(browser.current.search, '');
  assert.equal(
    browser.document.getElementById('status')!.textContent,
    'Approval recorded. Workflow resumption was queued.',
  );
  assert.equal((await fixture.approvals.repository.get(request.id))!.state, 'approved');
  assert.equal((await fixture.approvals.repository.dispatch(request.id))!.state, 'queued');
  assert.equal(await fixture.approvals.repository.outcome(request.id), null);
  await (await fixture.get(links.approve.replace(/token=.*/, 'token=' + CANARY))).text();
  fixture.assertSafeLogs(
    new URL(links.approve).searchParams.get('token')!,
    new URL(links.decline).searchParams.get('token')!,
  );
});

test('restored confirmation proposals with a missing mode cannot issue decision links', async t => {
  const fixture = await httpFixture(t, {
    proposalProvider: {
      async generate() {
        return { title: 'Review rollout', description: 'Review this proposed rollout.', content: 'Deploy a demo.' };
      },
    },
    useCaseConfiguration: () => ({
      reviewerEmail: 'reviewer@example.test',
      policy: { mode: 'confirmation', allowAutomaticSubmission: false, expiresInMs: 60_000 },
    }),
  });
  const { request, links } = await fixture.useCase('deployment');
  const confirmation = await fixture.get(links.approve);
  assert.equal(confirmation.status, 200);
  assert.match(await confirmation.text(), /Confirm approval/);
  const { mode, ...policy } = request.proposal.policy;
  assert.equal(mode, 'confirmation');
  const proposal = { ...request.proposal, policy };
  await fixture.storage.ops.updateMany(REQUESTS, { id: request.id }, { proposal, proposalDigest: digest(proposal) });
  const before = await fixture.durable(request);

  await assert.rejects(fixture.approvals.service.links(request.id), /Approval links unavailable/);
  const response = await fixture.get(links.approve);
  assert.equal(response.status, 400);
  assert.doesNotMatch(await response.text(), /Processing your decision|Confirm approval/);
  assert.deepEqual(await fixture.durable(request), before);
});

test('decision routes report terminal and invalid states without mutating them', async t => {
  const fixture = await httpFixture(t);
  const revoked = await fixture.pending('revoked');
  const revokedForm = form(await (await fixture.get(revoked.links.approve)).text());
  await fixture.approvals.service.close(revoked.request.id, 'revoked');
  const revokedBefore = await fixture.durable(revoked.request);
  for (const response of [
    await fixture.get(revoked.links.approve),
    await fixture.submit(revoked.links.approve, revokedForm),
  ]) {
    assert.equal(response.status, 410);
    assert.match(await response.text(), /no longer available/);
  }
  assert.deepEqual(await fixture.durable(revoked.request), revokedBefore);

  const expired = await fixture.pending('expired');
  fixture.setTime(expired.request.expiresAt - 1);
  const expiredForm = form(await (await fixture.get(expired.links.decline)).text());
  fixture.setTime(expired.request.expiresAt);
  const expiredBefore = await fixture.durable(expired.request);
  for (const response of [
    await fixture.get(expired.links.decline),
    await fixture.submit(expired.links.decline, expiredForm),
  ]) {
    assert.equal(response.status, 410);
    assert.match(await response.text(), /has expired/);
  }
  assert.deepEqual(await fixture.durable(expired.request), expiredBefore);

  const replay = await fixture.pending('replayed');
  const replayForm = form(await (await fixture.get(replay.links.decline)).text());
  assert.equal((await fixture.submit(replay.links.decline, replayForm)).status, 202);
  const replayBefore = await fixture.durable(replay.request);
  for (const response of [
    await fixture.get(replay.links.approve),
    await fixture.get(replay.links.decline),
    await fixture.submit(replay.links.decline, replayForm),
  ]) {
    assert.equal(response.status, 409);
    assert.match(await response.text(), /already been resolved/);
  }
  assert.deepEqual(await fixture.durable(replay.request), replayBefore);

  const pending = await fixture.pending('invalid-bindings');
  const pendingBefore = await fixture.durable(pending.request);
  const token = new URL(pending.links.approve).searchParams.get('token')!;
  const invalidLinks = [
    pending.links.approve.replace(token, CANARY),
    pending.links.approve.replace('/approve?', '/decline?'),
    pending.links.approve + '&token=' + token,
    pending.links.approve.replace(pending.request.id, randomUUID()),
    pending.links.approve.split('?')[0],
  ];
  for (const link of invalidLinks) {
    const response = await fixture.get(link);
    assert.equal(response.status, 400);
    const html = await response.text();
    assert.match(html, /link is invalid/);
    assert.doesNotMatch(html, /<script/);
  }
  const payload = form(await (await fixture.get(pending.links.approve)).text());
  // The public gateway rejects malformed paths before the registered Mastra routes see them.
  for (const path of ['/approvals/malformed-request-id/approve', `/approvals/${pending.request.id}/cancel`]) {
    const url = new URL(path, fixture.local);
    url.searchParams.set('token', token);
    const get = await fetch(url);
    assert.equal(get.status, 400);
    assert.match(await get.text(), /link is invalid/);
    const post = await fetch(new URL(path, fixture.local), {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE },
      body: JSON.stringify(payload),
    });
    assert.equal(post.status, 400);
    assert.match(await post.text(), /link is invalid/);
  }
  assert.deepEqual(await fixture.durable(pending.request), pendingBefore);
  fixture.assertSafeLogs(token);
});

test('approve and decline resume only their matching persisted runs', async t => {
  const fixture = await httpFixture(t);
  const approved = await fixture.pending('approved-original');
  const declined = await fixture.pending('declined-original');
  const unrelated = await fixture.pending('unrelated-original');
  const unrelatedBefore = await fixture.durable(unrelated.request);
  const approveBrowser = await fixture.browser(approved.links.approve);
  const declineBrowser = await fixture.browser(declined.links.decline);
  assert.match(approveBrowser.document.getElementById('status')!.textContent!, /Approval recorded/);
  assert.match(declineBrowser.document.getElementById('status')!.textContent!, /Request declined/);
  await fixture.runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
  await Promise.all(
    [approved, declined].map(({ request }) =>
      until(
        () => fixture.approvals.repository.dispatch(request.id),
        value => value?.state === 'resumed',
      ),
    ),
  );
  await fixture.runtime.mastra.stopWorkers();
  for (const [entry, decision, effect] of [
    [approved, 'approved', true],
    [declined, 'declined', false],
  ] as const) {
    const snapshot = await until(
      () => fixture.snapshot(entry.request.runId),
      snapshot => snapshot?.status === 'success',
    );
    assert.ok(snapshot);
    assert.equal(snapshot.status, 'success');
    const outcome = await fixture.approvals.repository.outcome(entry.request.id);
    assert.deepEqual(outcome, {
      approvalId: entry.request.id,
      operationDigest: entry.request.operationDigest,
      decision,
      protectedEffect: effect,
    });
    const step = snapshot.context[STEP];
    assert.equal(step.status, 'success');
    if (step.status !== 'success') throw new Error('Expected completed native approval');
    assert.equal(step.resumePayload, entry.request.id);
    assert.equal(step.output.decision, decision);
    const dispatch = await fixture.approvals.repository.dispatch(entry.request.id);
    assert.equal(dispatch?.state, 'resumed');
    assert.equal(dispatch!.runId, entry.request.runId);
    assert.equal(dispatch!.attempts, 1);
  }
  assert.deepEqual(await fixture.durable(unrelated.request), unrelatedBefore);
  await fixture.approvals.dispatch.reconcile();
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, {}), 2);

  // Real local control routes remain reachable, but their untrusted resume data cannot authorize a protected action.
  for (const resumeData of [
    approved.request.id,
    { approvalId: approved.request.id, decision: 'approved' },
    randomUUID(),
  ]) {
    const target = await fixture.pending('fabricated-resume');
    const response = await fetch(fixture.local + CONTROL + '/resume-async?runId=' + target.request.runId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step: STEP, resumeData }),
    });
    assert.equal(response.status, typeof resumeData === 'string' ? 200 : 400);
    if (typeof resumeData === 'string') assert.equal(((await response.json()) as { status: string }).status, 'failed');
    else assert.equal((await fixture.snapshot(target.request.runId))!.status, 'suspended');
    assert.equal((await fixture.approvals.repository.get(target.request.id))!.state, 'pending');
    assert.equal(await fixture.approvals.repository.outcome(target.request.id), null);
    assert.equal(await fixture.approvals.repository.dispatch(target.request.id), null);
  }
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { protectedEffect: true }), 1);
});

test('native resume rejects malformed approval references before changing the suspended run', async t => {
  const fixture = await httpFixture(t);
  const entry = await fixture.pending('malformed-approval-reference');
  const run = await fixture.runtime.workflow.createRun({ runId: entry.request.runId });

  for (const resumeData of ['', 'invalid-uuid']) {
    await assert.rejects(run.resume({ step: STEP, resumeData }), /Invalid resume data/);
    assert.equal((await fixture.snapshot(entry.request.runId))?.status, 'suspended');
  }
  await fixture.browser(entry.links.approve);
  await fixture.finishDispatch(entry.request);
  assert.equal((await fixture.approvals.repository.outcome(entry.request.id))?.decision, 'approved');
});

test('native resume rejects restored approval evidence with extra fields', async t => {
  const fixture = await httpFixture(t);
  const entry = await fixture.pending('invalid-restored-evidence');
  await fixture.browser(entry.links.approve);
  assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, 'approved');

  const store = await fixture.runtime.mastra.getStorage()!.getStore('workflows');
  const snapshot = await fixture.snapshot(entry.request.runId);
  assert.ok(snapshot);
  const step = snapshot.context[STEP];
  if (step.status !== 'suspended') throw new Error('Expected suspension');
  step.suspendPayload = { ...step.suspendPayload, extra: 'unexpected evidence' };
  await store!.persistWorkflowSnapshot({
    workflowName: entry.request.workflowId,
    runId: entry.request.runId,
    snapshot,
  });

  const run = await fixture.runtime.workflow.createRun({ runId: entry.request.runId });
  const result = await run.resume({ step: STEP, resumeData: entry.request.id });
  assert.equal(result.status, 'failed');
  assert.equal(await fixture.approvals.repository.outcome(entry.request.id), null);
});

test('native resume validates the restored proposal against the step input schema', async t => {
  const fixture = await httpFixture(t);
  const entry = await fixture.pending('invalid-restored-proposal');
  await fixture.browser(entry.links.approve);
  assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, 'approved');

  const store = await fixture.runtime.mastra.getStorage()!.getStore('workflows');
  const snapshot = await fixture.snapshot(entry.request.runId);
  assert.ok(snapshot);
  const suspended = snapshot.context[STEP];
  assert.ok(suspended.status === 'suspended');
  suspended.payload = { ...entry.request.proposal, title: '' };
  await store!.persistWorkflowSnapshot({
    workflowName: entry.request.workflowId,
    runId: entry.request.runId,
    snapshot,
  });

  const run = await fixture.runtime.workflow.createRun({ runId: entry.request.runId });
  const result = await run.resume({ step: STEP, resumeData: entry.request.id });
  assert.equal(result.status, 'failed');
  const step = result.steps[STEP];
  assert.ok(step.status === 'failed');
  assert.match(step.error.message, /Step input validation failed/);
  assert.equal(await fixture.approvals.repository.outcome(entry.request.id), null);
});

test('submission rollback and recorded resume failure have different results', async t => {
  const fixture = await httpFixture(t);
  const pending = await fixture.pending('rollback-then-recover');
  const payload = form(await (await fixture.get(pending.links.approve)).text());
  const decline = form(await (await fixture.get(pending.links.decline)).text());
  const database = fixture.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  const before = await fixture.durable(pending.request);
  await client.execute(
    `CREATE TRIGGER fail_f4_enqueue BEFORE INSERT ON ${DISPATCHES} BEGIN SELECT RAISE(ABORT, 'synthetic enqueue failure'); END`,
  );
  const failedBrowser = await fixture.browser(pending.links.approve);
  assert.match(
    failedBrowser.document.getElementById('status')!.textContent!,
    /could not confirm whether your decision was recorded/,
  );
  const failed = await fixture.submit(pending.links.approve, payload);
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /could not confirm whether your decision was recorded/);
  assert.deepEqual(await fixture.durable(pending.request), before);
  await client.execute('DROP TRIGGER fail_f4_enqueue');
  assert.equal((await fixture.submit(pending.links.approve, payload)).status, 202);

  const store = (await fixture.runtime.mastra.getStorage()!.getStore('workflows'))!;
  const load = store.loadWorkflowSnapshot.bind(store);
  // Inject a storage outage at the native boundary while retaining the genuine suspended run and its DB.
  store.loadWorkflowSnapshot = async options => {
    if (options.runId === pending.request.runId) throw new Error('Synthetic native storage outage');
    return load(options);
  };
  try {
    await fixture.approvals.dispatch.reconcile();
  } finally {
    store.loadWorkflowSnapshot = load;
  }
  const dispatch = await fixture.approvals.repository.dispatch(pending.request.id);
  assert.equal(dispatch!.state, 'retry_due');
  assert.equal(dispatch!.errorCategory, 'native-resume-failed');
  assert.equal((await fixture.approvals.repository.get(pending.request.id))!.state, 'approved');
  assert.equal(await fixture.approvals.repository.outcome(pending.request.id), null);
  const recorded = await fixture.durable(pending.request);
  for (const response of [
    await fixture.submit(pending.links.decline, decline),
    await fixture.get(pending.links.approve),
    await fixture.submit(pending.links.approve, payload),
  ]) {
    assert.equal(response.status, 409);
    assert.match(await response.text(), /A decision was already recorded, and workflow resumption is pending recovery/);
  }
  assert.deepEqual(await fixture.durable(pending.request), recorded);
  // Make the dispatch table unavailable while the recorded request remains readable.
  await client.execute(`ALTER TABLE ${DISPATCHES} RENAME TO unavailable_dispatches`);
  try {
    for (const response of [
      await fixture.get(pending.links.approve),
      await fixture.submit(pending.links.approve, payload),
      await fixture.submit(pending.links.decline, decline),
    ]) {
      assert.equal(response.status, 409);
      assert.match(await response.text(), /This approval request has already been resolved/);
    }
  } finally {
    await client.execute(`ALTER TABLE unavailable_dispatches RENAME TO ${DISPATCHES}`);
  }
  assert.deepEqual(await fixture.durable(pending.request), recorded);
  fixture.setTime(dispatch!.nextAttemptAt!);
  await fixture.finishDispatch(pending.request);
  assert.equal((await fixture.approvals.repository.dispatch(pending.request.id))!.state, 'resumed');
  assert.equal((await fixture.approvals.repository.outcome(pending.request.id))!.protectedEffect, true);
  assert.equal((await fixture.snapshot(pending.request.runId))!.status, 'success');
  await fixture.approvals.dispatch.reconcile();
  assert.equal(await fixture.storage.ops.count!(OUTCOMES, { approvalId: pending.request.id }), 1);
});

test('a raw HTTP response preserves UTF-8 split across chunks', async t => {
  const expected = 'Approval 🚀 ready';
  const bytes = Buffer.from(expected);
  const split = Buffer.byteLength('Approval ') + 2;
  const server = createServer((_request, response) => {
    response.write(bytes.subarray(0, split), () => {
      setTimeout(() => response.end(bytes.subarray(split)), 25);
    });
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.deepEqual(await rawRequest(`http://127.0.0.1:${address.port}`, '/'), { status: 200, body: expected });
});

test('two HTTP fixtures leave the Studio environment untouched throughout setup and teardown', async t => {
  const previousStudioPath = process.env.MASTRA_STUDIO_PATH;
  await t.test('both listeners serve requests in the same test context', async subtest => {
    const first = await httpFixture(subtest);
    const second = await httpFixture(subtest);
    for (const fixture of [first, second]) assert.equal((await fetch(fixture.local + '/health')).status, 200);
    assert.equal(process.env.MASTRA_STUDIO_PATH, previousStudioPath);
  });
  assert.equal(process.env.MASTRA_STUDIO_PATH, previousStudioPath);
});

test('public boundary forwards only approval paths and methods', async t => {
  const fixture = await httpFixture(t);
  const pending = await fixture.pending('public-path-policy');
  const path = new URL(pending.links.approve).pathname;
  const page = await fixture.get(pending.links.approve);
  assert.equal(page.status, 200);
  const payload = form(await page.text());
  const response = await fixture.submit(pending.links.approve, payload, {
    'Content-Type': 'Application/Vnd.Mastra.Approval+Json',
  });
  assert.equal(response.status, 202);
  const forwarded = fixture.ingress.forwarded.length;
  for (const method of ['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
    assert.equal((await rawRequest(fixture.ingress.base, path, method)).status, 404);
  }
  const deniedTypes = [
    'application/json',
    'text/plain',
    APPROVAL_SUBMISSION_CONTENT_TYPE + '; charset=utf-8',
    APPROVAL_SUBMISSION_CONTENT_TYPE + ', ' + APPROVAL_SUBMISSION_CONTENT_TYPE,
  ];
  assert.equal((await rawRequest(fixture.ingress.base, path, 'POST')).status, 404);
  for (const contentType of deniedTypes) {
    assert.equal((await rawRequest(fixture.ingress.base, path, 'POST', { 'Content-Type': contentType })).status, 404);
  }
  for (const denied of [
    '/',
    '/health',
    '/studio',
    '/assets/index.js',
    '/openapi.json',
    '/api/workflows',
    CONTROL + '/start-async',
    CONTROL + '/resume-async?runId=' + pending.request.runId,
    path + '/',
    path.replace('/approvals/', '/%61pprovals/'),
    path.replace('/approve', '/%61pprove'),
    '/extra/..' + path,
    '/.' + path,
    path.replace('/approvals/', '//approvals/'),
    path.replace('/approve', '/%2e%2e/approve'),
    path.replace('/approve', '/approve%2f'),
    path.replace('/approve', '/approve%3f'),
    path.replace('/approve', '/approve%00'),
    path.replace('/approvals/', '/approvals%2f'),
    path.replace('/approve', '/APPROVE'),
    '/approvals/not-a-uuid/approve',
    path.replace('/approvals/', '/approvals\\'),
    path.replace('/approvals/', '/approvals%5c'),
  ]) {
    const response = await rawRequest(fixture.ingress.base, denied);
    assert.equal(response.status, 404, 'Public policy exposed a noncanonical path');
    assert.equal(response.body, 'Not found');
  }
  const privatePost = await rawRequest(fixture.ingress.base, CONTROL + '/start-async', 'POST');
  assert.equal(privatePost.status, 404);
  assert.equal(privatePost.body, 'Not found');
  assert.equal((await rawRequest(fixture.ingress.base, path, 'GET', { 'x-fixture-scheme': 'http' })).status, 404);
  assert.equal(fixture.ingress.forwarded.length, forwarded);
  assert.deepEqual(
    fixture.ingress.forwarded.map(item => item.method),
    ['GET', 'POST'],
  );
  const health = await fetch(fixture.local + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { success: true });
  // The local start route was exercised by pending(); built-in resume remains reachable locally too.
  const localResume = await fetch(fixture.local + CONTROL + '/resume-async?runId=' + randomUUID(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ step: STEP, resumeData: CANARY }),
  });
  assert.equal(localResume.status, 404);
  fixture.assertSafeLogs(new URL(pending.links.approve).searchParams.get('token')!);
});

test('cross origin and invalid form proof cannot record a decision', async t => {
  const fixture = await httpFixture(t);
  const target = await fixture.pending('form-bound-target');
  const other = await fixture.pending('form-bound-other');
  const payload = form(await (await fixture.get(target.links.approve)).text());
  const otherPayload = form(await (await fixture.get(other.links.approve)).text());
  const before = await fixture.durable(target.request);
  const otherBefore = await fixture.durable(other.request);
  for (const headers of [
    { Origin: 'https://attacker.example.test' },
    { Origin: 'null' },
    { Origin: '' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ] as Array<Record<string, string>>)
    assert.equal((await fixture.submit(target.links.approve, payload, headers)).status, 403);
  const wrongContentType = await fetch(fixture.local + new URL(target.links.approve).pathname, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(wrongContentType.status, 403);
  for (const candidate of [
    { ...payload, proof: CANARY },
    { ...payload, proof: otherPayload.proof },
    { ...payload, token: otherPayload.token },
    { ...payload, action: 'approve' },
    { token: payload.token },
    { ...payload, token: 'x'.repeat(20_001) },
  ])
    assert.equal((await fixture.submit(target.links.approve, candidate)).status, 403);
  assert.equal((await fixture.submit(target.links.decline, payload)).status, 403);
  const malformed = await fetch(fixture.ingress.base + new URL(target.links.approve).pathname, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE },
    body: '{',
  });
  assert.equal(malformed.status, 403);
  fixture.setTime(fixture.time() + 300_000);
  const stale = await fixture.submit(target.links.approve, payload);
  assert.equal(stale.status, 403);
  assert.deepEqual(await stale.json(), {
    message: 'This approval submission could not be verified. Reopen the original email link and confirm again.',
  });
  assert.deepEqual(await fixture.durable(target.request), before);
  assert.deepEqual(await fixture.durable(other.request), otherBefore);
  assert.equal(await fixture.storage.ops.count!(DISPATCHES, {}), 0);
  fixture.assertSafeLogs(payload.token, payload.proof, otherPayload.token);
  // Reopening the original link mints a fresh proof.
  await fixture.browser(target.links.approve);
  assert.equal((await fixture.approvals.repository.get(target.request.id))!.state, 'approved');
  assert.equal(await fixture.storage.ops.count!(REQUESTS, { state: 'approved' }), 1);
});

test('an incomplete decision POST is rejected while the approval remains usable', { timeout: 12_000 }, async t => {
  const fixture = await httpFixture(t);
  const { request, links } = await fixture.pending();
  const before = await fixture.durable(request);
  const { status, body } = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const outgoing = httpRequest(
      fixture.ingress.base + new URL(links.approve).pathname,
      {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE, 'Content-Length': '512' },
        signal: AbortSignal.timeout(8_000),
      },
      async response => {
        try {
          let body = '';
          for await (const chunk of response) body += chunk;
          resolve({ status: response.statusCode, body });
        } catch (error) {
          reject(error);
        } finally {
          outgoing.destroy();
        }
      },
    );
    outgoing.once('error', reject);
    outgoing.write('{');
  });
  assert.equal(status, 403);
  assert.match(body, /Reopen the original email link/);
  assert.deepEqual(await fixture.durable(request), before);
  const payload = form(await (await fixture.get(links.approve)).text());
  assert.equal((await fixture.submit(links.approve, payload)).status, 202);
  assert.equal((await fixture.approvals.repository.get(request.id))?.state, 'approved');
});

test('the gateway closes an incomplete upstream POST when the client disconnects', { timeout: 12_000 }, async t => {
  let upstreamComplete: boolean | undefined;
  const upstream = createServer(incoming => {
    incoming.once('close', () => {
      upstreamComplete = incoming.complete;
    });
    incoming.once('data', () => client.destroy());
  });
  upstream.listen(0, '127.0.0.1');
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const ingress = await gateway(() => `http://127.0.0.1:${address.port}`);
  t.after(() => {
    ingress.server.closeAllConnections();
    ingress.server.close();
  });
  const client = httpRequest(`${ingress.base}/approvals/${randomUUID()}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE, 'Content-Length': '512' },
    signal: AbortSignal.timeout(8_000),
  });
  client.once('error', () => {});
  t.after(() => client.destroy());
  client.write('{');
  assert.equal(
    await until(
      async () => upstreamComplete,
      complete => complete !== undefined,
      3_000,
    ),
    false,
  );
});
