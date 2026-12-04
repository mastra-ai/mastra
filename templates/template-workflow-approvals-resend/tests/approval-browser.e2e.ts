import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Request as BrowserRequest } from 'playwright-core';
import { httpFixture } from './fixtures/approval-http.ts';

test('Chromium records email decisions in confirmation and one-click modes', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'approval-browser-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cert = join(directory, 'cert.pem');
  const key = join(directory, 'key.pem');
  await promisify(execFile)(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { timeout: 10_000, killSignal: 'SIGKILL' },
  );
  const fixture = await httpFixture(t, {
    tls: { cert: await readFile(cert), key: await readFile(key) },
    proposalProvider: {
      async generate() {
        return { title: 'Synthetic rollout', description: 'Review the proposed rollout.', content: 'Deploy a demo.' };
      },
    },
    useCaseConfiguration: () => ({
      reviewerEmail: 'reviewer@example.test',
      policy: { mode: 'confirmation', allowAutomaticSubmission: false, expiresInMs: 60_000 },
    }),
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.addInitScript(() => {
    document.addEventListener(
      'click',
      event => {
        if (event.isTrusted && event.target instanceof Element && event.target.closest('#confirm-decision'))
          performance.mark('approval-interaction', { detail: 'click' });
      },
      { capture: true },
    );
    const fetch = window.fetch.bind(window);
    window.fetch = (resource, init) => {
      const url = new URL(resource instanceof Request ? resource.url : String(resource), location.href);
      const method = init?.method ?? (resource instanceof Request ? resource.method : 'GET');
      if (method.toUpperCase() === 'POST' && url.origin === location.origin && url.pathname === location.pathname)
        performance.mark('approval-interaction', { detail: 'post' });
      return fetch(resource, init);
    };
  });

  for (const { action, entry } of [
    { action: 'approve', entry: await fixture.useCase('deployment') },
    { action: 'decline', entry: await fixture.pending() },
  ] as const) {
    const decisionUrl = new URL(entry.links[action]);
    decisionUrl.search = '';
    const decisionRequests: BrowserRequest[] = [];
    const observeDecision = (request: BrowserRequest) => {
      if (request.method() !== 'POST') return;
      const url = new URL(request.url());
      if (url.origin === decisionUrl.origin && url.pathname === decisionUrl.pathname) decisionRequests.push(request);
    };
    page.on('request', observeDecision);
    const waitForDecision = () =>
      page.waitForResponse(response => response.request().method() === 'POST' && response.url() === decisionUrl.href, {
        timeout: 5_000,
      });
    const visit = async () => {
      const response = await page.goto(entry.links[action]);
      assert.equal(response?.status(), 200);
      assert.equal(response?.headers()['referrer-policy'], 'no-referrer');
    };
    let response;
    if (action === 'approve') {
      await visit();
      const button = page.getByRole('button', { name: 'Confirm approval' });
      await button.click({ trial: true, timeout: 5_000 });
      assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, 'pending');
      assert.equal(decisionRequests.length, 0, 'Navigation started a decision POST before confirmation');
      [response] = await Promise.all([waitForDecision(), button.click()]);
    } else {
      [response] = await Promise.all([waitForDecision(), visit()]);
    }
    const headers = await response.request().allHeaders();
    assert.equal(headers.origin, fixture.ingress.base);
    assert.equal(
      headers.referer === fixture.ingress.base + '/',
      true,
      'The POST should send only the origin as Referer',
    );
    assert.equal(response.status(), 202);
    assert.equal(new URL(page.url()).search, '');
    const approved = action === 'approve';
    await page
      .getByRole('status')
      .filter({ hasText: approved ? 'Approval recorded.' : 'Request declined.' })
      .waitFor();
    assert.equal(decisionRequests.length, 1, 'The page should submit exactly one decision');
    assert.ok(decisionRequests[0].url() === decisionUrl.href, 'The decision POST should use the query-free URL');
    assert.ok(decisionRequests[0] === response.request(), 'The observed decision request should produce the response');
    assert.deepEqual(
      await page.evaluate(() =>
        performance.getEntriesByName('approval-interaction', 'mark').map(entry => (entry as PerformanceMark).detail),
      ),
      approved ? ['click', 'post'] : ['post'],
    );
    page.off('request', observeDecision);
    assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, approved ? 'approved' : 'declined');
    assert.equal((await fixture.approvals.repository.dispatch(entry.request.id))?.state, 'queued');
  }
});
