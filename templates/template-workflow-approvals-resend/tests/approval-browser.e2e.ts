import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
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

  for (const { action, entry } of [
    { action: 'approve', entry: await fixture.useCase('deployment') },
    { action: 'decline', entry: await fixture.pending() },
  ] as const) {
    const waitForDecision = () =>
      page.waitForResponse(response => response.request().method() === 'POST', { timeout: 5_000 });
    const visit = async () => {
      const response = await page.goto(entry.links[action]);
      assert.equal(response?.status(), 200);
      assert.equal(response?.headers()['referrer-policy'], 'no-referrer');
    };
    let response;
    if (action === 'approve') {
      await visit();
      assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, 'pending');
      [response] = await Promise.all([
        waitForDecision(),
        page.getByRole('button', { name: 'Confirm approval' }).click(),
      ]);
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
    assert.equal((await fixture.approvals.repository.get(entry.request.id))?.state, approved ? 'approved' : 'declined');
    assert.equal((await fixture.approvals.repository.dispatch(entry.request.id))?.state, 'queued');
  }
});
