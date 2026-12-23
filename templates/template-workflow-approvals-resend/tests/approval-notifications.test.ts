import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import type { FactoryStorageOps } from '@mastra/core/storage';
import { format } from 'node:util';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderApprovalEmail } from '../src/mastra/approvals/email.ts';
import {
  NotificationCoordinator,
  PROVIDER_WINDOW_MS,
  type NotificationEvent,
} from '../src/mastra/approvals/notifications.ts';
import { NOTIFICATIONS, REQUESTS } from '../src/mastra/approvals/repository.ts';
import { ResendApprovalAdapter } from '../src/mastra/approvals/resend.ts';
import { RECOVERY_WORKER_NAME } from '../src/mastra/recovery-worker.ts';
import { linkInput, proposal, serviceRuntime } from './fixtures/approval-service.ts';
import { fixtureCleanup } from './fixtures/cleanup.ts';
import { notificationProvider } from './fixtures/notification-provider.ts';
import { until } from './fixtures/workflow-runtime.ts';

const SENDER = 'Review Team <approvals@example.test>';
const OPERATION_CANARY = 'PRIVATE_OPERATION_CANARY_NEVER_PROJECT';
const ERROR_CANARY = 'RAW_PROVIDER_ERROR_CANARY_NEVER_LOG';
type Runtime = ReturnType<typeof serviceRuntime>;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'approval-notification-proof-'));
  const cleanup = fixtureCleanup(t, 'Approval notification fixture');
  cleanup(() => rm(root, { recursive: true, force: true }));
  const provider = await notificationProvider();
  cleanup(provider.close);
  const events: NotificationEvent[] = [];
  let now = 1_800_000_000_000;
  const coordinator = (
    runtime: Runtime,
    changes: Partial<ConstructorParameters<typeof NotificationCoordinator>[0]> = {},
  ) =>
    new NotificationCoordinator({
      repository: runtime.repository,
      service: runtime.service,
      checkpoints: runtime.checkpoints,
      email: provider.adapter(),
      sender: SENDER,
      now: () => now,
      timeoutMs: 500,
      leaseMs: 1_000,
      log: event => events.push(event),
      ...changes,
    });
  const open = () => {
    let delivery: NotificationCoordinator;
    const runtime = serviceRuntime(
      root,
      () => now,
      () => delivery.reconcile(),
    );
    cleanup(() => runtime.mastra.shutdown());
    delivery = coordinator(runtime);
    return { runtime, delivery };
  };
  const current = open();
  const staged = async (runtime = current.runtime, expiresInMs = 3 * PROVIDER_WINDOW_MS) =>
    runtime.stage({
      ...proposal,
      title: 'Review <synthetic> publication',
      description: 'Approve the safe summary after checking the proposed revision.',
      details: [{ label: 'Draft', value: 'Synthetic <draft> & revision 2' }],
      operation: { ...proposal.operation, secret: OPERATION_CANARY },
      policy: { ...proposal.policy, expiresInMs },
    });
  const pending = async (runtime = current.runtime, expiresInMs?: number) => {
    const request = await staged(runtime, expiresInMs);
    assert.equal((await runtime.suspend(request)).status, 'suspended');
    return request;
  };
  return {
    ...current,
    root,
    provider,
    events,
    open,
    coordinator,
    staged,
    pending,
    time: () => now,
    setTime: (value: number) => {
      now = value;
    },
  };
}

test('email renders both action links and persists provider acceptance', async t => {
  const fixture = await setup(t);
  const { runtime, provider } = fixture;
  const premature = await fixture.staged();
  await fixture.delivery.reconcile();
  assert.equal(provider.requests.length, 0, 'Staging alone must not notify the reviewer');
  assert.equal((await runtime.repository.notification(premature.id))!.state, 'blocked');
  const wrong = await fixture.staged();
  await runtime.suspend(wrong, { operationDigest: 'wrong-operation-digest' });
  await fixture.delivery.reconcile();
  assert.equal(provider.requests.length, 0, 'A conflicting durable checkpoint must not notify');
  await runtime.service.close(wrong.id, 'revoked');
  await runtime.service.close(premature.id, 'revoked');

  const request = await fixture.pending();
  // The explicit serialized worker recovers the staged suspension with no application HTTP traffic.
  await runtime.mastra.startWorkers(RECOVERY_WORKER_NAME);
  const notification = await until(
    () => runtime.repository.notification(request.id),
    row => row?.state === 'accepted',
  );
  await runtime.mastra.stopWorkers();
  assert.equal(notification!.acceptedId, 'email-fixture-1');
  assert.equal(notification!.attempts, 1);
  assert.equal(notification!.firstAttemptAt, fixture.time());
  assert.equal(notification!.providerKey, `approval/${request.id}/notification/v1`);
  assert.equal((await runtime.repository.get(request.id))!.state, 'pending');
  assert.equal(await runtime.checkpoints.read({ ...request, approvalId: request.id }), 'suspended');
  const wire = provider.requests[0];
  const email = JSON.parse(wire.body) as { from: string; to: string; html: string; text: string; subject: string };
  const links = await runtime.service.links(request.id);
  assert.equal(email.from, SENDER);
  assert.equal(email.to, proposal.reviewerEmail);
  for (const body of [email.html, email.text]) {
    assert.equal(body.includes(links.approve), true, 'Approve URL must remain usable');
    assert.equal(body.includes(links.decline), true, 'Decline URL must remain usable');
    assert.equal(body.includes(new Date(request.expiresAt).toISOString()), true);
    assert.equal(body.includes('Approve'), true);
    assert.equal(body.includes('Decline'), true);
    assert.equal(body.includes('workflow is paused'), true);
    assert.equal(body.includes(OPERATION_CANARY), false);
  }
  assert.equal(email.html.includes('&lt;synthetic&gt;'), true);
  assert.equal(email.html.includes('width:100%'), true);
  assert.equal(email.text.includes('Draft: Synthetic <draft> & revision 2'), true);
  assert.match(email.text, /\sDecline https:\/\//);
  const { document } = parseHTML(email.html);
  assert.ok(
    [...document.querySelectorAll('p')].some(row => row.textContent === 'Draft: Synthetic <draft> & revision 2'),
  );
  assert.equal(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content'), 'light dark');
  assert.match(document.querySelector('head style')!.textContent!, /@media \(prefers-color-scheme: dark\)/);
  assert.deepEqual(
    [...document.querySelectorAll('a')].map(link => link.getAttribute('href')),
    [links.approve, links.decline],
  );
  assert.equal(notification!.payloadFingerprint!.startsWith('approval-email-v1:'), true);
  const safeSurfaces = JSON.stringify({ notification, events: fixture.events });
  for (const secret of [
    proposal.reviewerEmail,
    OPERATION_CANARY,
    ERROR_CANARY,
    linkInput(links.approve, 'approve').token,
    're_synthetic_fixture_key',
  ]) {
    assert.equal(safeSurfaces.includes(secret), false, 'Notification diagnostics persisted a private canary');
  }
  assert.equal(
    fixture.events.some(event => event.event === 'provider-accepted'),
    true,
  );
});

test('renderer metadata cannot redirect a frozen reviewer email or change its envelope', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  const previewAddress = 'preview@example.test';
  const delivery = fixture.coordinator(fixture.runtime, {
    render: async input => ({
      ...(await renderApprovalEmail(input)),
      from: previewAddress,
      to: previewAddress,
      cc: previewAddress,
      subject: 'Preview subject',
    }),
  });
  await delivery.reconcile();

  const [wire] = fixture.provider.requests;
  const email = JSON.parse(wire.body);
  assert.equal(email.to, request.proposal.reviewerEmail);
  assert.equal(email.from, SENDER);
  assert.equal(email.subject, request.proposal.title);
  assert.equal(email.cc, undefined);
  const links = await fixture.runtime.service.links(request.id);
  assert.ok(email.html.includes(links.approve));
  assert.ok(email.text.includes(links.decline));
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
});

test('notification survives a lost provider response without duplicate sends', async t => {
  for (const { name, reply, sendsBeforeRetry } of [
    { name: 'disconnect before provider acceptance', reply: 'reset-before-acceptance', sendsBeforeRetry: 0 },
    { name: 'disconnect after provider acceptance', reply: 'reset', sendsBeforeRetry: 1 },
  ] as const) {
    await t.test(name, async t => {
      const fixture = await setup(t);
      const request = await fixture.pending();
      assert.equal((await fixture.runtime.repository.get(request.id))!.state, 'awaiting_suspension');
      await fixture.runtime.mastra.shutdown();
      const restarted = fixture.open();
      fixture.provider.replies.push(reply);
      await restarted.delivery.reconcile();
      const first = (await restarted.runtime.repository.notification(request.id))!;
      assert.equal(first.state, 'retry_due');
      assert.equal(first.errorCategory, 'transport-ambiguous');
      assert.equal(first.acceptedId, null);
      assert.equal(fixture.provider.logicalSends(), sendsBeforeRetry);
      assert.equal(fixture.provider.requests.length, 1);
      await restarted.runtime.mastra.shutdown();
      fixture.setTime(first.nextAttemptAt!);
      const recovered = fixture.open();
      // The frozen sender survives a local configuration change, alongside the identical rendered body.
      await fixture.coordinator(recovered.runtime, { sender: 'Changed Sender <other@example.test>' }).reconcile();
      const accepted = (await recovered.runtime.repository.notification(request.id))!;
      assert.equal(accepted.state, 'accepted');
      assert.equal(accepted.acceptedId, 'email-fixture-1');
      assert.equal(accepted.firstAttemptAt, first.firstAttemptAt);
      assert.equal(accepted.providerKey, first.providerKey);
      assert.equal(accepted.payloadFingerprint, first.payloadFingerprint);
      assert.equal(accepted.attempts, 2);
      assert.equal(fixture.provider.logicalSends(), 1);
      assert.equal(fixture.provider.requests.length, 2);
      const [before, after] = fixture.provider.requests;
      assert.equal(before.body === after.body, true, 'Full provider body changed after restart');
      assert.equal(before.headers['idempotency-key'] === after.headers['idempotency-key'], true);
      assert.equal(before.headers.authorization === after.headers.authorization, true);
      await recovered.delivery.reconcile();
      assert.equal(fixture.provider.requests.length, 2, 'Accepted notification must not send again');
    });
  }
});

test('notification retry stops on permanent failure expiry changed payload or deduplication deadline', async t => {
  await t.test(
    'permanent provider rejection and conflicting payload stop, while only temporary quota errors retry',
    async t => {
      const cases = [
        { status: 401, name: 'invalid_api_key', state: 'attention_required', category: 'configuration' },
        { status: 422, name: 'validation_error', state: 'attention_required', category: 'provider-rejected' },
        { status: 409, name: 'invalid_idempotent_request', state: 'attention_required', category: 'payload-conflict' },
        { status: 429, name: 'monthly_quota_exceeded', state: 'attention_required', category: 'provider-rejected' },
        { status: 429, name: 'rate_limit_exceeded', state: 'retry_due', category: 'rate-limit' },
        { status: 409, name: 'concurrent_idempotent_requests', state: 'retry_due', category: 'concurrent-request' },
        { status: 503, name: 'internal_server_error', state: 'retry_due', category: 'provider-unavailable' },
      ];
      for (const scenario of cases)
        await t.test(scenario.name, async t => {
          const output: string[] = [];
          t.mock.method(console, 'error', (...args: unknown[]) => output.push(format(...args)));
          const fixture = await setup(t);
          const request = await fixture.pending();
          fixture.provider.replies.push({ ...scenario, message: ERROR_CANARY });
          await fixture.delivery.reconcile();
          const row = (await fixture.runtime.repository.notification(request.id))!;
          assert.equal(row.state, scenario.state);
          assert.equal(row.errorCategory, scenario.category);
          assert.equal(JSON.stringify({ row, events: fixture.events }).includes(ERROR_CANARY), false);
          assert.equal(
            output.join('\n').includes(ERROR_CANARY),
            false,
            'SDK diagnostic output leaked the raw provider body',
          );
          await fixture.delivery.reconcile();
          assert.equal(fixture.provider.requests.length, 1);
          if (scenario.state === 'retry_due') {
            fixture.setTime(row.nextAttemptAt!);
            await fixture.delivery.reconcile();
            assert.equal((await fixture.runtime.repository.notification(request.id))!.state, 'accepted');
            assert.equal(fixture.provider.requests[0].body === fixture.provider.requests[1].body, true);
            assert.equal(
              fixture.provider.requests[0].headers['idempotency-key'] ===
                fixture.provider.requests[1].headers['idempotency-key'],
              true,
            );
          } else {
            fixture.setTime(fixture.time() + 60_000);
            await fixture.delivery.reconcile();
            assert.equal(fixture.provider.requests.length, 1);
          }
        });
    },
  );

  await t.test('daily quota retries at UTC midnight only when the retry fits', async t => {
    for (const lifetime of [5_000, 30_000])
      await t.test(`lifetime ${lifetime} ms`, async t => {
        const fixture = await setup(t);
        const midnight = Date.UTC(2027, 0, 16);
        fixture.setTime(midnight - 5_000);
        const request = await fixture.pending(fixture.runtime, lifetime);
        fixture.provider.replies.push({ status: 429, name: 'daily_quota_exceeded' });
        await fixture.delivery.reconcile();
        const row = (await fixture.runtime.repository.notification(request.id))!;
        if (lifetime === 5_000) {
          assert.equal(row.state, 'attention_required');
          assert.equal(row.errorCategory, 'retry-window-ended');
          assert.equal(row.nextAttemptAt, null);
          return;
        }
        assert.equal(row.state, 'retry_due');
        assert.equal(row.errorCategory, 'daily-quota');
        assert.equal(row.nextAttemptAt, midnight);
        fixture.setTime(midnight - 1);
        await fixture.delivery.reconcile();
        assert.equal(fixture.provider.requests.length, 1);
        fixture.setTime(midnight);
        await fixture.delivery.reconcile();
        assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
        assert.equal(fixture.provider.requests.length, 2);
      });
  });

  await t.test('daily quota rejection received after midnight can retry in the new UTC day', async t => {
    for (const retryAfter of [undefined, '4']) {
      await t.test(retryAfter ? 'honors the provider retry delay' : 'backs off briefly after the reset', async t => {
        const fixture = await setup(t);
        const midnight = Date.UTC(2027, 0, 16);
        fixture.setTime(midnight - 1_000);
        const request = await fixture.pending(fixture.runtime, 30_000);
        fixture.provider.replies.push('hold');
        const delivery = fixture.coordinator(fixture.runtime, { timeoutMs: 5_000, leaseMs: 10_000 });
        const sending = delivery.reconcile();
        try {
          await until(
            async () => fixture.provider.held.length,
            length => length === 1,
            3_000,
          );
          fixture.setTime(midnight + 1_000);
        } finally {
          fixture.provider.held[0]?.({
            status: 429,
            name: 'daily_quota_exceeded',
            headers: retryAfter ? { 'Retry-After': retryAfter } : undefined,
          });
          await sending;
        }
        const row = await fixture.runtime.repository.notification(request.id);
        assert.equal(row?.state, 'retry_due');
        assert.equal(row.errorCategory, 'daily-quota');
        assert.equal(row.nextAttemptAt, fixture.time() + (retryAfter ? 4_000 : 1_000));
        await delivery.reconcile();
        assert.equal(fixture.provider.requests.length, 1);
        fixture.setTime(row.nextAttemptAt!);
        await delivery.reconcile();
        assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
        const [first, second] = fixture.provider.requests;
        assert.ok(first.headers['idempotency-key']);
        assert.equal(second.headers['idempotency-key'], first.headers['idempotency-key']);
        assert.equal(second.body, first.body);
      });
    }
  });

  await t.test('expired requests close before any provider I/O, including expiration during rendering', async t => {
    const fixture = await setup(t);
    const request = await fixture.pending();
    fixture.setTime(request.expiresAt);
    await fixture.delivery.reconcile();
    assert.equal((await fixture.runtime.repository.get(request.id))!.state, 'expired');
    assert.equal((await fixture.runtime.repository.notification(request.id))!.state, 'closed');
    assert.equal(fixture.provider.requests.length, 0);
    const late = await fixture.pending();
    await fixture
      .coordinator(fixture.runtime, {
        render: async props => {
          const email = await renderApprovalEmail(props);
          fixture.setTime(late.expiresAt);
          return email;
        },
      })
      .reconcile();
    assert.equal((await fixture.runtime.repository.get(late.id))!.state, 'expired');
    assert.equal((await fixture.runtime.repository.notification(late.id))!.state, 'closed');
    assert.equal(fixture.provider.requests.length, 0);
  });

  await t.test('changed rendering or provider credentials prohibit ambiguous replay', async t => {
    for (const change of ['render', 'provider'] as const)
      await t.test(change, async t => {
        const fixture = await setup(t);
        const request = await fixture.pending();
        fixture.provider.replies.push('reset');
        await fixture.delivery.reconcile();
        const first = (await fixture.runtime.repository.notification(request.id))!;
        fixture.setTime(first.nextAttemptAt!);
        const changes =
          change === 'provider'
            ? { email: fixture.provider.adapter('re_changed_synthetic_key') }
            : {
                render: async (props: Parameters<typeof renderApprovalEmail>[0]) => ({
                  ...(await renderApprovalEmail(props)),
                  text: 'Changed template body',
                }),
              };
        await fixture.coordinator(fixture.runtime, changes).reconcile();
        const row = (await fixture.runtime.repository.notification(request.id))!;
        assert.equal(row.state, 'attention_required');
        assert.equal(row.errorCategory, 'payload-or-provider-changed');
        assert.equal(row.firstAttemptAt, first.firstAttemptAt);
        assert.equal(fixture.provider.requests.length, 1);
        assert.equal(fixture.provider.logicalSends(), 1);
      });
  });

  await t.test('retry must fit strictly inside the first attempt 24 hour provider window', async t => {
    for (const offset of [-500, -499, 0, 1])
      await t.test(`cutoff offset ${offset}`, async t => {
        const fixture = await setup(t);
        const request = await fixture.pending();
        fixture.provider.replies.push('reset');
        await fixture.delivery.reconcile();
        const first = (await fixture.runtime.repository.notification(request.id))!;
        fixture.setTime(first.firstAttemptAt! + PROVIDER_WINDOW_MS + offset);
        await fixture.delivery.reconcile();
        const row = (await fixture.runtime.repository.notification(request.id))!;
        assert.equal(row.state, 'attention_required');
        assert.equal(row.errorCategory, 'retry-window-ended');
        assert.equal(fixture.provider.requests.length, 1);
        assert.equal(
          fixture.events.some(event => event.event === 'attention-required' && event.category === 'retry-window-ended'),
          true,
        );
      });
  });
});

test('a daily quota rejection near midnight preserves only an earlier uncertain delivery window', async t => {
  for (const uncertain of [false, true]) {
    await t.test(uncertain ? 'previous response lost' : 'first send rejected', async t => {
      const fixture = await setup(t);
      const midnight = Date.UTC(2027, 0, 16);
      const first = midnight - PROVIDER_WINDOW_MS + 15_000;
      fixture.setTime(first);
      const request = await fixture.pending();
      const timing = { timeoutMs: 30_000, leaseMs: 35_000 };
      const delivery = fixture.coordinator(fixture.runtime, timing);
      if (uncertain) {
        fixture.provider.replies.push('reset');
        await delivery.reconcile();
        fixture.setTime((await fixture.runtime.repository.notification(request.id))!.nextAttemptAt!);
      }
      fixture.provider.replies.push({ status: 429, name: 'daily_quota_exceeded' });
      await delivery.reconcile();
      const row = (await fixture.runtime.repository.notification(request.id))!;
      assert.equal(row.state, uncertain ? 'attention_required' : 'retry_due');
      assert.equal(row.errorCategory, uncertain ? 'retry-window-ended' : 'daily-quota');
      assert.equal(row.nextAttemptAt, uncertain ? null : midnight);
      assert.equal(row.firstAttemptAt, uncertain ? first : null);
      await fixture.runtime.mastra.shutdown();

      const restarted = fixture.open().runtime;
      fixture.setTime(midnight);
      await fixture.coordinator(restarted, timing).reconcile();
      const final = (await restarted.repository.notification(request.id))!;
      assert.equal(final.state, uncertain ? 'attention_required' : 'accepted');
      assert.equal(final.firstAttemptAt, uncertain ? first : midnight);
      assert.equal(final.attempts, 2);
      assert.equal(fixture.provider.logicalSends(), 1);
      assert.equal(fixture.provider.requests.length, 2);
      const [before, after] = fixture.provider.requests;
      assert.equal(before.headers['idempotency-key'], after.headers['idempotency-key']);
      assert.equal(before.body === after.body, true);
    });
  }
});

test('a zero React body becomes visible email content', async t => {
  const provider = await notificationProvider();
  t.after(provider.close);
  const result = await provider
    .adapter()
    .send(
      { from: SENDER, to: 'reviewer@example.test', subject: 'Review request', react: 0 },
      { idempotencyKey: 'react-zero', signal: AbortSignal.timeout(5_000) },
    );
  assert.equal(result.status, 'accepted');
  const payload = JSON.parse(provider.requests[0].body);
  const markup = payload.html.replace(/^<!doctype[^>]*>/i, '');
  assert.equal(parseHTML('<html><body>' + markup + '</body></html>').document.body.textContent, '0');
});

test('a broken React email stops locally and a valid one survives a lost provider response', async t => {
  const provider = await notificationProvider();
  t.after(provider.close);
  const adapter = provider.adapter();
  const options = { idempotencyKey: 'react-email', signal: AbortSignal.timeout(5_000) };
  const fields = { from: SENDER, to: 'reviewer@example.test', subject: 'Review request' };
  const broken = createElement(() => {
    throw new Error(ERROR_CANARY);
  });
  assert.deepEqual(await adapter.send({ ...fields, react: broken }, options), {
    status: 'stop',
    category: 'payload-unavailable',
  });
  assert.equal(provider.requests.length, 0);
  let status = 'Ready for review';
  const react = createElement(() => createElement('p', null, status));
  provider.replies.push('reset');
  assert.deepEqual(await adapter.send({ ...fields, react }, options), {
    status: 'retry',
    category: 'transport-ambiguous',
  });
  status = 'Updated for review';
  assert.deepEqual(await adapter.send({ ...fields, react }, options), { status: 'accepted', id: 'email-fixture-1' });
  assert.equal(provider.logicalSends(), 1);
  assert.equal(provider.requests.length, 2);
  assert.equal(provider.requests[0].body, provider.requests[1].body);
  assert.match(JSON.parse(provider.requests[1].body).html, /<p>Ready for review<\/p>/);

  const next = await adapter.send({ ...fields, react }, { ...options, idempotencyKey: 'next-react-email' });
  assert.deepEqual(next, { status: 'accepted', id: 'email-fixture-2' });
  assert.match(JSON.parse(provider.requests[2].body).html, /<p>Updated for review<\/p>/);
});

test('a failing diagnostic sink leaves notification delivery running', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  const events: string[] = [];
  const delivery = fixture.coordinator(fixture.runtime, {
    log: event => {
      events.push(event.event);
      if (event.event === 'send-started') return Promise.reject(new Error('Synthetic async sink failure'));
      throw new Error('Synthetic synchronous sink failure');
    },
  });
  await delivery.reconcile();
  assert.deepEqual(events, ['send-started', 'provider-accepted']);
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
});

test('a diagnostic clock failure during a send leaves provider acceptance durable', async t => {
  for (const logging of [true, false]) {
    await t.test(logging ? 'with a logger' : 'without a logger', async t => {
      const fixture = await setup(t);
      const request = await fixture.pending();
      const adapter = fixture.provider.adapter();
      let sending: ReturnType<typeof adapter.send> | undefined;
      const delivery = fixture.coordinator(fixture.runtime, {
        now: () => (sending ? NaN : fixture.time()),
        log: logging ? event => fixture.events.push(event) : undefined,
        email: {
          identity: adapter.identity,
          send(payload, options) {
            sending = adapter.send(payload, options).finally(() => {
              sending = undefined;
            });
            return sending;
          },
        },
      });
      try {
        await delivery.reconcile();
      } finally {
        await sending;
      }
      const row = await fixture.runtime.repository.notification(request.id);
      assert.equal(row?.state, 'accepted');
      assert.equal(row.acceptedId, 'email-fixture-1');
      assert.equal(row.attempts, 1);
      assert.equal(fixture.provider.logicalSends(), 1);
      const started = fixture.events.filter(event => event.event === 'send-started');
      assert.deepEqual(
        started.map(event => event.at),
        logging ? [fixture.time()] : [],
      );
    });
  }
});

test('exhausted daily quota pauses queued sends while approval deadlines still apply', async t => {
  const fixture = await setup(t);
  const { repository } = fixture.runtime;
  const midnight = Date.UTC(2027, 0, 16);
  fixture.setTime(midnight - PROVIDER_WINDOW_MS - 1_000);
  const older = await fixture.pending();
  fixture.provider.replies.push('reset-before-acceptance');
  await fixture.delivery.reconcile();
  // Seed an independently delayed retry without imposing a shared provider pause.
  await fixture.runtime.storage.ops.updateMany(
    NOTIFICATIONS,
    { approvalId: older.id },
    { nextAttemptAt: midnight - 2_000 },
  );

  fixture.setTime(midnight - 5_000);
  const quotaExceeded = await fixture.pending(fixture.runtime, 4_000);
  fixture.provider.replies.push({ status: 429, name: 'daily_quota_exceeded' });
  await fixture.delivery.reconcile();
  assert.equal((await repository.notification(quotaExceeded.id))?.errorCategory, 'retry-window-ended');

  const expiring = await fixture.pending(fixture.runtime, 2_000);
  const queued = await fixture.pending();
  await fixture.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 2);
  for (const request of [expiring, queued]) {
    const row = await repository.notification(request.id);
    assert.equal(row?.state, 'queued');
    assert.equal(row.attempts, 0);
    assert.equal(row.firstAttemptAt, null);
  }

  const reads = t.mock.method(repository, 'notification');
  await fixture.delivery.reconcile();
  assert.equal(reads.mock.callCount(), 0, 'Paused passes must leave fresh queued rows in storage');
  reads.mock.restore();

  fixture.setTime(midnight - 1_500);
  await fixture.delivery.reconcile();
  assert.equal((await repository.get(expiring.id))?.state, 'expired');
  assert.equal((await repository.notification(expiring.id))?.state, 'closed');
  const ended = await repository.notification(older.id);
  assert.equal(ended?.state, 'attention_required');
  assert.equal(ended.errorCategory, 'retry-window-ended');
  assert.equal(ended.attempts, 1);

  fixture.setTime(midnight - 1);
  await fixture.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 2);
  fixture.setTime(midnight);
  await fixture.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 3);
  assert.equal((await repository.notification(queued.id))?.state, 'accepted');
});

test('a longer quota pause respects the approval deadline after a definite rejection', async t => {
  const fixture = await setup(t);
  const midnight = Date.UTC(2027, 0, 16);
  fixture.setTime(midnight - 5_000);
  const request = await fixture.pending(fixture.runtime, 6_500);
  fixture.provider.replies.push({ status: 429, name: 'daily_quota_exceeded' });
  await fixture.delivery.reconcile();
  const { repository } = fixture.runtime;
  assert.equal((await repository.notification(request.id))?.nextAttemptAt, midnight);

  fixture.setTime(midnight);
  await fixture.pending();
  // Wait for the existing provider pause, then let a different request extend it.
  await fixture.runtime.storage.ops.updateMany(
    NOTIFICATIONS,
    { approvalId: request.id },
    { nextAttemptAt: midnight + 500 },
  );
  const delivery = fixture.coordinator(fixture.runtime);
  fixture.provider.replies.push({ status: 429, name: 'daily_quota_exceeded', headers: { 'Retry-After': '5' } });
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 2);
  assert.equal((await repository.notification(request.id))?.state, 'retry_due');

  fixture.setTime(request.expiresAt - 500);
  await delivery.reconcile();
  const row = (await repository.notification(request.id))!;
  assert.equal(row.state, 'attention_required');
  assert.equal(row.errorCategory, 'retry-window-ended');
  assert.equal(row.firstAttemptAt, null);
  assert.equal(fixture.provider.requests.length, 2);
});

test('a worker renders again if an unsent claim is restored during rendering', async t => {
  const fixture = await setup(t);
  const { repository, service, storage } = fixture.runtime;
  const request = await fixture.pending();
  assert.equal(await service.activate(request.id), true);
  const firstSender = 'Earlier sender <earlier@example.test>';
  await storage.ops.updateMany(
    NOTIFICATIONS,
    { approvalId: request.id },
    {
      state: 'sending',
      claimVersion: 1,
      claimExpiresAt: fixture.time() - 1,
      frozenInputs: { version: 1, sender: firstSender },
    },
  );
  let rendered = false;
  const delivery = fixture.coordinator(fixture.runtime, {
    render: async input => {
      if (!rendered) {
        rendered = true;
        await storage.ops.updateMany(
          NOTIFICATIONS,
          { approvalId: request.id, claimVersion: 1 },
          {
            state: 'queued',
            claimExpiresAt: null,
            frozenInputs: null,
          },
        );
      }
      return renderApprovalEmail(input);
    },
  });
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 0);
  assert.equal((await repository.notification(request.id))?.state, 'queued');
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal(JSON.parse(fixture.provider.requests[0].body).from, SENDER);
  assert.equal((await repository.notification(request.id))?.state, 'accepted');
});

test('a failed render cannot stop a retry scheduled by another worker', { timeout: 10_000 }, async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  const other = fixture.open();
  let startedRendering!: () => void;
  let failRender!: () => void;
  const rendering = new Promise<void>(resolve => (startedRendering = resolve));
  const blocked = new Promise<void>(resolve => (failRender = resolve));
  const staleWorker = fixture
    .coordinator(fixture.runtime, {
      render: async () => {
        startedRendering();
        await blocked;
        throw new Error('Synthetic render failure');
      },
    })
    .reconcile();
  const renderDeadline = new AbortController();
  try {
    await Promise.race([
      rendering,
      staleWorker.then(() => assert.fail('Stale worker finished before starting to render')),
      delay(3_000, undefined, { signal: renderDeadline.signal }).then(() =>
        assert.fail('Timed out waiting for the stale worker to start rendering'),
      ),
    ]).finally(() => renderDeadline.abort());
    fixture.provider.replies.push({ status: 503, name: 'service_unavailable' });
    await other.delivery.reconcile();
    const retry = (await other.runtime.repository.notification(request.id))!;
    assert.equal(retry.state, 'retry_due');
    failRender();
    await staleWorker;
    assert.deepEqual(await other.runtime.repository.notification(request.id), retry);
    fixture.setTime(retry.nextAttemptAt!);
    await other.delivery.reconcile();
    assert.equal((await other.runtime.repository.notification(request.id))?.state, 'accepted');
  } finally {
    failRender();
    await staleWorker;
  }
});

test('a short-lived approval gets a first send with the default timeout', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending(fixture.runtime, 5_000);
  await fixture.coordinator(fixture.runtime, { timeoutMs: undefined, leaseMs: undefined }).reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
});

test('a four-second approval retries a confirmed rate limit within its remaining lifetime', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending(fixture.runtime, 4_000);
  const { repository } = fixture.runtime;
  const delivery = fixture.coordinator(fixture.runtime, { timeoutMs: undefined, leaseMs: undefined });
  const started = fixture.time();
  fixture.provider.replies.push({ status: 429, name: 'rate_limit_exceeded' });
  await delivery.reconcile();
  const retry = (await repository.notification(request.id))!;
  assert.equal(retry.state, 'retry_due');
  assert.equal(retry.firstAttemptAt, null);
  assert.equal(retry.nextAttemptAt, started + 1_000);
  fixture.setTime(retry.nextAttemptAt! - 1);
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);

  fixture.setTime(retry.nextAttemptAt!);
  await delivery.reconcile();
  const accepted = (await repository.notification(request.id))!;
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.attempts, 2);
  assert.equal(accepted.firstAttemptAt, retry.nextAttemptAt);
  assert.equal(fixture.provider.logicalSends(), 1);
  assert.equal(fixture.provider.requests[1].headers['idempotency-key'], retry.providerKey);
});

test('a rate limit retry waits for Retry-After and still has to fit before expiry', async t => {
  const errorBodies = {
    'structured rate limit error': { name: 'rate_limit_exceeded' },
    'plain-text 429': { plainText: 'Too Many Requests' },
  };
  for (const [description, body] of Object.entries(errorBodies)) {
    await t.test(description, async t => {
      const fixture = await setup(t);
      for (const lifetime of [30_500, 30_000]) {
        const request = await fixture.pending(fixture.runtime, lifetime);
        const attempts = fixture.provider.requests.length;
        const sentAt = fixture.time();
        fixture.provider.replies.push({ status: 429, ...body, headers: { 'Retry-After': '30' } });
        await fixture.delivery.reconcile();
        const row = (await fixture.runtime.repository.notification(request.id))!;
        assert.equal(fixture.provider.requests.length, attempts + 1);
        if (lifetime === 30_000) {
          assert.equal(row.state, 'attention_required');
          assert.equal(row.errorCategory, 'retry-window-ended');
          assert.equal(row.nextAttemptAt, null);
          continue;
        }
        assert.equal(row.state, 'retry_due');
        assert.equal(row.errorCategory, 'rate-limit');
        assert.equal(row.nextAttemptAt, sentAt + 30_000);
        const neighbor = await fixture.pending();
        fixture.setTime(sentAt + 29_999);
        await fixture.delivery.reconcile();
        assert.equal(fixture.provider.requests.length, attempts + 1);
        assert.equal((await fixture.runtime.repository.notification(neighbor.id))?.attempts, 0);
        fixture.setTime(sentAt + 30_000);
        await fixture.delivery.reconcile();
        assert.equal(fixture.provider.requests.length, attempts + 3);
        assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
        assert.equal((await fixture.runtime.repository.notification(neighbor.id))?.state, 'accepted');
      }
    });
  }
});

test('a restarted email worker honors the provider pause for other approvals', async t => {
  const fixture = await setup(t);
  const first = await fixture.pending();
  const now = fixture.time();
  fixture.provider.replies.push({
    status: 429,
    name: 'rate_limit_exceeded',
    headers: { 'Retry-After': '30' },
  });
  await fixture.delivery.reconcile();
  assert.equal((await fixture.runtime.repository.notification(first.id))?.nextAttemptAt, now + 30_000);

  const second = await fixture.pending();
  const restarted = fixture.open();
  fixture.setTime(now + 1_000);
  await restarted.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal((await restarted.runtime.repository.notification(second.id))?.attempts, 0);
  fixture.setTime(now + 30_000);
  await restarted.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 3);
  assert.equal((await restarted.runtime.repository.notification(second.id))?.state, 'accepted');
});

test('a rate limit received during another claim commit defers that send without consuming an attempt', t =>
  verifyLimitDuringClaim(t, 'rate-limit'));

test('exhausted daily quota restores a concurrent claim without consuming an attempt', t =>
  verifyLimitDuringClaim(t, 'daily-quota'));

test('a rate limit received during an ambiguous retry claim respects the provider window', async t => {
  for (const [name, cutoffOffset] of [
    ['retry and timeout fit', 1],
    ['timeout reaches the cutoff', 0],
    ['retry starts after the cutoff', -250_000],
  ] as const) {
    await t.test(name, t => verifyLimitDuringClaim(t, 'rate-limit', cutoffOffset));
  }
});

async function verifyLimitDuringClaim(t: TestContext, quota: 'rate-limit' | 'daily-quota', cutoffOffset?: number) {
  const fixture = await setup(t);
  const { repository, service } = fixture.runtime;
  const midnight = Date.UTC(2027, 0, 16);
  const retryAfterMs = 300_000;
  const timeoutMs = 10_000;
  const beforeReset = midnight - retryAfterMs;
  fixture.setTime(cutoffOffset === undefined ? beforeReset : midnight + timeoutMs + cutoffOffset - PROVIDER_WINDOW_MS);
  const second = await fixture.pending();
  assert.equal(await service.activate(second.id), true);
  if (cutoffOffset !== undefined) {
    fixture.provider.replies.push('reset');
    await fixture.delivery.reconcile();
  }
  const previous = await repository.notification(second.id);
  assert.ok(previous);
  assert.equal(previous.state, cutoffOffset === undefined ? 'queued' : 'retry_due');
  if (cutoffOffset !== undefined) {
    assert.equal(previous.errorCategory, 'transport-ambiguous');
    assert.equal(previous.attempts, 1);
    assert.equal(previous.firstAttemptAt, fixture.time());
    assert.equal(fixture.provider.logicalSends(), 1);
  }
  const requestsBefore = fixture.provider.requests.length;
  fixture.setTime(beforeReset);
  const first = await fixture.pending(fixture.runtime, retryAfterMs + 60_000);
  assert.equal(await service.activate(first.id), true);
  fixture.provider.replies.push('hold');

  const transaction = repository.transaction.bind(repository);
  let releaseCommit!: () => void;
  const waitForCommit = new Promise<void>(resolve => {
    releaseCommit = resolve;
  });
  let secondCommitted = false;
  t.mock.method(repository, 'transaction', async <T>(work: (ops: FactoryStorageOps) => Promise<T>) => {
    let claiming = false;
    const result = await transaction(ops => {
      const updateMany = ops.updateMany.bind(ops);
      ops.updateMany = async (collection, where, set) => {
        const changed = await updateMany(collection, where, set);
        if (changed && collection === NOTIFICATIONS && where.approvalId === second.id && set.state === 'sending')
          claiming = true;
        return changed;
      };
      return work(ops);
    });
    if (claiming && !secondCommitted) {
      secondCommitted = true;
      await waitForCommit;
    }
    return result;
  });

  const delivery = fixture.coordinator(fixture.runtime, {
    timeoutMs,
    leaseMs: 15_000,
    render: async input => {
      if (new URL(input.approveUrl).pathname.split('/')[2] === second.id) {
        await until(async () => fixture.provider.requests.length > requestsBefore, Boolean, 5_000);
      }
      return renderApprovalEmail(input);
    },
  });
  const sending = delivery.reconcile();
  try {
    await until(
      async () => fixture.provider.held.length === 1 && secondCommitted,
      ready => ready,
      5_000,
    );
    assert.equal((await repository.notification(second.id))?.state, 'sending');
    fixture.provider.held[0](
      quota === 'daily-quota'
        ? { status: 429, name: 'daily_quota_exceeded' }
        : { status: 429, name: 'rate_limit_exceeded', headers: { 'Retry-After': String(retryAfterMs / 1_000) } },
    );
    await until(
      () => repository.notification(first.id),
      row => row?.state === 'retry_due',
      5_000,
    );
  } finally {
    releaseCommit();
    await sending;
  }

  assert.equal(fixture.provider.requests.length, requestsBefore + 1);
  const deferred = await repository.notification(second.id);
  const windowEnded = cutoffOffset !== undefined && cutoffOffset <= 0;
  assert.equal(deferred?.state, windowEnded ? 'attention_required' : quota === 'daily-quota' ? 'queued' : 'retry_due');
  assert.deepEqual(deferred, {
    ...previous,
    claimVersion: previous.claimVersion + 1,
    ...(quota === 'rate-limit' && {
      state: windowEnded ? 'attention_required' : 'retry_due',
      nextAttemptAt: windowEnded ? null : midnight,
      errorCategory: windowEnded ? 'retry-window-ended' : 'rate-limit',
    }),
  });
  fixture.setTime(midnight);
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, requestsBefore + (windowEnded ? 2 : 3));
  assert.equal((await repository.notification(first.id))?.state, 'accepted');
  const recovered = await repository.notification(second.id);
  if (windowEnded) {
    assert.deepEqual(recovered, deferred);
  } else {
    assert.equal(recovered?.state, 'accepted');
    assert.equal(recovered?.attempts, previous.attempts + 1);
    if (previous.providerKey) {
      assert.equal(recovered?.providerKey, previous.providerKey);
      assert.equal(recovered?.acceptedId, 'email-fixture-1');
    }
  }
}

test('accepted notifications expire across bounded metadata pages without loading their proposals', async t => {
  const fixture = await setup(t);
  const { storage, repository } = fixture.runtime;
  const input = { ...proposal, operation: { ...proposal.operation, content: 'x'.repeat(768 * 1024) } };
  const accepted = await fixture.runtime.stage(input);
  await fixture.runtime.suspend(accepted);
  await fixture.delivery.reconcile();
  assert.equal((await repository.notification(accepted.id))?.state, 'accepted');

  // Seed additional already-delivered approvals with the same expiry and creation times.
  const additionalIds: string[] = [];
  for (let index = 0; index < 34; index++) additionalIds.push((await fixture.runtime.stage()).id);
  await repository.transaction(async ops => {
    await ops.updateMany(REQUESTS, { id: { in: additionalIds } }, { state: 'pending' });
    await ops.updateMany(NOTIFICATIONS, { approvalId: { in: additionalIds } }, { state: 'accepted' });
    await ops.deleteMany(NOTIFICATIONS, { approvalId: additionalIds[0] });
  });
  const database = storage.authDatabase();
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  type ReadableDatabase = { execute(input: unknown): Promise<{ rows: Record<string, unknown>[] }> };
  const client = database.client as ReadableDatabase & { transaction(mode: string): Promise<ReadableDatabase> };
  const requestReads: number[] = [];
  let proposalsRead = 0;
  let notificationsRead = 0;
  const observeReads = (database: ReadableDatabase) => {
    const execute = database.execute.bind(database);
    t.mock.method(database, 'execute', async (statement: unknown) => {
      const result = await execute(statement);
      proposalsRead += result.rows.filter(row => 'proposal' in row).length;
      notificationsRead += result.rows.filter(row => 'firstAttemptAt' in row).length;
      if (result.rows[0] && 'expiresAt' in result.rows[0]) {
        requestReads.push(result.rows.length);
      }
      return result;
    });
  };
  observeReads(client);
  const transaction = client.transaction.bind(client);
  t.mock.method(client, 'transaction', async (mode: string) => {
    const tx = await transaction(mode);
    observeReads(tx);
    return tx;
  });

  await fixture.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal(proposalsRead, 0);
  assert.equal(requestReads.length, 0);
  assert.equal(notificationsRead, 0);
  assert.equal((await repository.notification(accepted.id))?.state, 'accepted');

  fixture.setTime(accepted.expiresAt);
  await fixture.delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal(proposalsRead, 0);
  assert.ok(requestReads.length > 1);
  assert.ok(requestReads.every(count => count <= 32));
  assert.equal(
    requestReads.reduce((total, count) => total + count, 0),
    35,
  );
  assert.equal(await storage.ops.count!(REQUESTS, { state: 'expired' }), 35);
  assert.equal(await storage.ops.count!(NOTIFICATIONS, { state: 'closed' }), 34);
  assert.equal((await repository.get(additionalIds[0]))?.state, 'expired');
  assert.equal(await repository.notification(additionalIds[0]), null);
  assert.equal((await repository.notification(accepted.id))?.acceptedId, 'email-fixture-1');
});

test('short deadlines get priority while slow sends occupy a bounded number of provider slots', async t => {
  const fixture = await setup(t);
  for (let index = 0; index < 5; index++) await fixture.pending();
  const urgent = await fixture.pending(fixture.runtime, 90_000);
  fixture.provider.replies.push('hold', 'hold', 'hold', 'hold', 'hold');
  const { repository } = fixture.runtime;
  const unresolved = repository.unresolved.bind(repository);
  let scheduled = 0;
  let firstAdmitted: string | undefined;
  t.mock.method(repository, 'unresolved', (...args: Parameters<typeof unresolved>) => {
    const requests = unresolved(...args);
    const next = requests.next.bind(requests);
    requests.next = async (...args) => {
      scheduled++;
      const result = await next(...args);
      if (!result.done) firstAdmitted ??= result.value.id;
      return result;
    };
    return requests;
  });
  let pacingTime = 0;
  let pacingWait: { at: number; resume: () => void } | undefined;
  let autoAdvance = false;
  const advancePacing = async (ms: number) => {
    pacingTime += ms;
    if (pacingWait && pacingWait.at <= pacingTime) {
      const { resume } = pacingWait;
      pacingWait = undefined;
      resume();
    }
    await nextTurn();
  };
  const sendStarts: number[] = [];
  const delivery = fixture.coordinator(fixture.runtime, {
    timeoutMs: 10_000,
    leaseMs: 15_000,
    pacing: {
      now: () => pacingTime,
      wait: ms =>
        autoAdvance
          ? advancePacing(ms)
          : new Promise<void>(resume => {
              assert.equal(pacingWait, undefined);
              pacingWait = { at: pacingTime + ms, resume };
            }),
    },
    log: event => {
      if (event.event === 'send-started') sendStarts.push(pacingTime);
    },
  });
  const sending = delivery.reconcile();
  try {
    await until(async () => fixture.provider.held.length, Boolean, 2_000);
    assert.equal(firstAdmitted, urgent.id, 'The earliest deadline is admitted first');

    for (let number = 2; number <= 4; number++) {
      await until(async () => pacingWait, Boolean, 2_000);
      await advancePacing(100);
      await until(
        async () => fixture.provider.held.length,
        length => length >= number,
        2_000,
      );
    }
    // Run pacing callbacks due at the fifth slot before releasing any response.
    // Count iterator reads at admission, before rendering, storage or socket I/O can stall a send.
    await advancePacing(100);
    assert.equal(scheduled, 4, 'A fifth delivery was scheduled while four slots were occupied');
    assert.equal(fixture.provider.requests.length, 4);
    assert.equal((await repository.notification(urgent.id))?.state, 'sending');

    fixture.provider.held[0]!();
    await until(
      async () => fixture.provider.held.length,
      length => length === 4,
    );
    assert.equal(fixture.provider.requests.length, 5, 'Releasing one slot should allow exactly one more send');
  } finally {
    autoAdvance = true;
    await advancePacing(100);
    fixture.provider.releaseHeldResponses();
    await sending;
  }
  assert.equal(fixture.provider.requests.length, 6);
  assert.equal(sendStarts.length, fixture.provider.requests.length);
  assert.equal((await fixture.runtime.repository.notification(urgent.id))?.state, 'accepted');
  assert.ok(sendStarts.every((at, index) => index === 0 || at - sendStarts[index - 1] >= 100));
});

test('a temporary approval read failure leaves the notification eligible for delivery', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  const { repository, service } = fixture.runtime;
  assert.equal(await service.activate(request.id), true);
  const get = repository.get.bind(repository);
  let reads = 0;
  let clockAvailable = true;
  const delivery = fixture.coordinator(fixture.runtime, { now: () => (clockAvailable ? fixture.time() : NaN) });
  t.mock.method(repository, 'get', async (id: string) => {
    if (++reads === 2) {
      clockAvailable = false;
      throw new Error('Synthetic temporary storage failure');
    }
    return get(id);
  });
  await delivery.reconcile();
  assert.deepEqual(fixture.events, [
    { approvalId: request.id, event: 'reconciliation-failed', category: 'storage-or-checkpoint' },
  ]);
  assert.equal(reads, 2);
  assert.equal(fixture.provider.requests.length, 0);
  assert.equal((await repository.notification(request.id))?.attempts, 0);

  clockAvailable = true;
  fixture.setTime(fixture.time() + 1_000);
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 1);
  assert.equal((await repository.notification(request.id))?.state, 'accepted');
});

test('an expired claim acknowledged late leaves time for another worker to make the first send', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending(fixture.runtime, 25_000);
  const { repository, service } = fixture.runtime;
  assert.equal(await service.activate(request.id), true);
  const queued = (await repository.notification(request.id))!;
  const transaction = repository.transaction.bind(repository);
  t.mock.method(repository, 'transaction', async (callback: Parameters<typeof transaction>[0]) => {
    const result = await transaction(callback);
    if (result && typeof result === 'object' && 'claim' in result) fixture.setTime(fixture.time() + 16_000);
    return result;
  });
  await fixture.coordinator(fixture.runtime, { timeoutMs: undefined, leaseMs: undefined }).reconcile();
  assert.equal(fixture.provider.requests.length, 0);
  const other = fixture.open();
  const restored = await repository.notification(request.id);
  await fixture.coordinator(other.runtime, { timeoutMs: undefined, leaseMs: undefined }).reconcile();
  const delivered = (await other.runtime.repository.notification(request.id))!;
  assert.equal(delivered.state, 'accepted');
  assert.deepEqual(restored, { ...queued, claimVersion: queued.claimVersion + 1 });
  assert.equal(delivered.claimVersion, queued.claimVersion + 2);
  assert.equal(delivered.firstAttemptAt, fixture.time());
  assert.equal(delivered.attempts, 1);
  assert.equal(fixture.provider.requests.length, 1);
});

test(
  'an in-flight send cannot overwrite a winning decision and retains late provider acceptance',
  { timeout: 30_000 },
  async t => {
    const fixture = await setup(t);
    const delivery = fixture.coordinator(fixture.runtime, { timeoutMs: 5_000, leaseMs: 10_000 });
    // Wait for each real socket handoff before committing the decision and releasing the response.
    for (let round = 0; round < 20; round++) {
      const request = await fixture.pending();
      fixture.provider.replies.push('hold');
      const sending = delivery.reconcile();
      try {
        await until(
          async () => fixture.provider.held.length,
          length => length === 1,
          4_000,
        );
        const links = await fixture.runtime.service.links(request.id);
        assert.equal((await fixture.runtime.service.decide(linkInput(links.approve, 'approve'))).status, 'recorded');
      } finally {
        fixture.provider.held[0]?.();
        await sending;
      }
      const row = (await fixture.runtime.repository.notification(request.id))!;
      assert.equal(row.state, 'closed');
      assert.equal(row.acceptedId, `email-fixture-${round + 1}`);
      assert.equal((await fixture.runtime.repository.get(request.id))!.state, 'approved');
      assert.equal((await fixture.runtime.repository.dispatch(request.id))!.state, 'queued');
    }
    assert.equal(fixture.provider.logicalSends(), 20);
  },
);

test('an active delivery claim excludes another worker until the provider replies', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  fixture.provider.replies.push('hold');
  const other = fixture.open();
  const sending = fixture.coordinator(fixture.runtime, { timeoutMs: 60_000, leaseMs: 65_000 }).reconcile();
  let release: (() => void) | undefined;
  try {
    await until(
      async () => fixture.provider.held.length,
      length => length === 1,
      5_000,
    );
    const claim = await fixture.runtime.repository.notification(request.id);
    assert.equal(claim?.state, 'sending');
    assert.ok(claim.claimExpiresAt! > fixture.time());
    await other.delivery.reconcile();
    assert.equal(fixture.provider.requests.length, 1);
    assert.deepEqual(await other.runtime.repository.notification(request.id), claim);
  } finally {
    release = fixture.provider.held[0];
    release?.();
    await sending;
  }
  assert.equal((await fixture.runtime.repository.notification(request.id))?.state, 'accepted');
  assert.equal(fixture.provider.held.length, 0, 'A released response must leave the queue');
  release?.();
  fixture.provider.releaseHeldResponses();
  assert.equal(fixture.provider.logicalSends(), 1);
});

test('an abandoned provider response releases the claim for retry after the send timeout', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  fixture.provider.replies.push('hold');
  let expire: (() => void) | undefined;
  const delivery = fixture.coordinator(fixture.runtime, {
    timeoutMs: 6_000,
    leaseMs: 10_000,
    scheduleTimeout: (onTimeout, timeoutMs) => {
      const fire = () => {
        cancel();
        onTimeout();
      };
      const timer = setTimeout(fire, timeoutMs);
      const cancel = () => {
        clearTimeout(timer);
        expire = undefined;
      };
      expire = fire;
      return cancel;
    },
  });
  const sending = delivery.reconcile();
  try {
    await until(
      async () => fixture.provider.held.length,
      length => length === 1,
      5_000,
    );
  } finally {
    expire?.();
    await sending;
  }
  const row = (await fixture.runtime.repository.notification(request.id))!;
  assert.equal(row.state, 'retry_due');
  assert.equal(row.errorCategory, 'transport-ambiguous');
  assert.equal(row.claimExpiresAt, null);
  assert.ok(row.nextAttemptAt !== null && row.nextAttemptAt > fixture.time());
  assert.equal(fixture.events.filter(event => event.event === 'send-started').length, 1);
  fixture.setTime(row.nextAttemptAt);
  await delivery.reconcile();
  assert.equal(fixture.provider.requests.length, 2);
  assert.equal(fixture.provider.requests[1].headers['idempotency-key'], row.providerKey);
  const accepted = await fixture.runtime.repository.notification(request.id);
  assert.equal(accepted?.state, 'accepted');
  assert.equal(accepted?.acceptedId, 'email-fixture-1');
  assert.equal(accepted?.attempts, 2);
});

test('the approval provider fixture rejects requests without an idempotency key', async t => {
  const provider = await notificationProvider();
  t.after(() => provider.close());
  for (const body of [{ subject: 'First' }, { subject: 'Second' }]) {
    const response = await fetch(provider.baseUrl + '/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).name, 'invalid_idempotency_key');
  }
  assert.equal(provider.logicalSends(), 0);
});

test('a conflicting retry gets a provider error even when an accepted reply would be lost', async t => {
  const provider = await notificationProvider();
  t.after(provider.close);
  const send = (body: string) =>
    fetch(provider.baseUrl + '/emails', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'same-delivery' },
      body,
    });
  assert.equal((await send('first')).status, 200);
  for (const reset of ['reset', 'reset-before-acceptance'] as const) {
    provider.replies.push(reset);
    const conflict = await send('changed');
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).name, 'invalid_idempotent_request');
    provider.replies.push(reset);
    await assert.rejects(send('first'));
  }
  assert.equal(provider.logicalSends(), 1);
});

test('late provider acceptance clears attention on the matching delivery claim', { timeout: 10_000 }, async t => {
  const fixture = await setup(t);
  const { repository } = fixture.runtime;
  const request = await fixture.pending(fixture.runtime, 1_200);
  fixture.provider.replies.push('hold');
  const sending = fixture.coordinator(fixture.runtime, { scheduleTimeout: () => () => {} }).reconcile();
  let releasePersistence!: () => void;
  const persistence = new Promise<void>(resolve => {
    releasePersistence = resolve;
  });
  try {
    await until(
      async () => fixture.provider.held.length,
      count => count === 1,
      4_000,
    );
    // Delay access to real storage after the provider response, leaving the second coordinator free to reconcile.
    const transaction = repository.transaction.bind(repository);
    let persistenceWaiting = false;
    t.mock.method(repository, 'transaction', async <T>(work: (ops: FactoryStorageOps) => Promise<T>) => {
      persistenceWaiting = true;
      await persistence;
      return transaction(work);
    });
    fixture.provider.held[0]!();
    await until(
      async () => persistenceWaiting,
      waiting => waiting,
      4_000,
    );
    const claim = await repository.notification(request.id);
    assert.equal(claim?.state, 'sending');
    fixture.setTime(claim!.claimExpiresAt!);
    const other = fixture.open();
    await other.delivery.reconcile();
    const attention = await other.runtime.repository.notification(request.id);
    assert.equal(attention?.state, 'attention_required');
    assert.equal(attention?.errorCategory, 'retry-window-ended');
    assert.equal(attention?.claimVersion, claim?.claimVersion);
  } finally {
    releasePersistence();
    fixture.provider.releaseHeldResponses();
    await sending;
  }
  const accepted = await repository.notification(request.id);
  assert.equal(accepted?.state, 'accepted');
  assert.equal(accepted?.acceptedId, 'email-fixture-1');
  assert.equal(accepted?.errorCategory, null);
  assert.equal(accepted?.claimExpiresAt, null);
  assert.equal((await repository.get(request.id))?.state, 'pending');
  assert.equal(fixture.provider.requests.length, 1);
});

test('provider acceptance survives a lost local commit and an expired worker claim', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  // Initialize the schema before installing a one-use failure at the exact local acceptance write.
  await fixture.runtime.repository.notification(request.id);
  const database = fixture.runtime.storage.authDatabase();
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  const client = database.client as { execute(sql: string): Promise<unknown> };
  await client.execute(
    `CREATE TRIGGER fail_acceptance_update BEFORE UPDATE OF acceptedId ON ${NOTIFICATIONS} WHEN NEW.acceptedId IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic acceptance persistence failure'); END`,
  );
  await fixture.delivery.reconcile();
  const first = (await fixture.runtime.repository.notification(request.id))!;
  assert.equal(first.state, 'sending');
  assert.equal(first.acceptedId, null);
  assert.equal(fixture.provider.logicalSends(), 1);
  assert.equal(
    fixture.events.some(event => event.event === 'provider-accepted'),
    false,
    'Uncommitted acceptance must not be logged as durable',
  );
  assert.equal(
    fixture.events.some(event => event.event === 'reconciliation-failed'),
    true,
  );
  await client.execute('DROP TRIGGER fail_acceptance_update');
  await fixture.runtime.mastra.shutdown();
  fixture.setTime(first.claimExpiresAt!);
  const recovered = fixture.open();
  await recovered.delivery.reconcile();
  const row = (await recovered.runtime.repository.notification(request.id))!;
  assert.equal(row.state, 'accepted');
  assert.equal(row.acceptedId, 'email-fixture-1');
  assert.equal(row.claimVersion, first.claimVersion + 1);
  assert.equal(row.firstAttemptAt, first.firstAttemptAt);
  assert.equal(fixture.provider.logicalSends(), 1);
  assert.equal(fixture.provider.requests.length, 2);
  assert.equal(fixture.provider.requests[0].body === fixture.provider.requests[1].body, true);
  assert.equal(
    fixture.provider.requests[0].headers['idempotency-key'] === fixture.provider.requests[1].headers['idempotency-key'],
    true,
  );
});

test('former notification rows migrate additively and retain proposal and action token digests', async t => {
  const fixture = await setup(t);
  const request = await fixture.pending();
  const database = fixture.runtime.storage.authDatabase();
  assert.equal(database.dialect, 'libsql');
  if (database.dialect !== 'libsql') throw new Error('Expected LibSQL');
  const client = database.client as { execute(input: string | { sql: string; args: string[] }): Promise<unknown> };
  // Recreate the exact F2 table shape, preserving a staged legacy row that has never attempted I/O.
  await client.execute(`DROP TABLE ${NOTIFICATIONS}`);
  await client.execute(`CREATE TABLE ${NOTIFICATIONS} (approvalId TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL)`);
  await client.execute({
    sql: `INSERT INTO ${NOTIFICATIONS} (approvalId,state) VALUES (?,?)`,
    args: [request.id, 'blocked'],
  });
  await fixture.runtime.mastra.shutdown();
  const restarted = fixture.open();
  await restarted.delivery.reconcile();
  const after = (await restarted.runtime.repository.get(request.id))!;
  assert.equal(after.proposalDigest, request.proposalDigest);
  assert.equal(after.operationDigest, request.operationDigest);
  assert.equal(after.approveIdHash, request.approveIdHash);
  assert.equal(after.declineIdHash, request.declineIdHash);
  const row = (await restarted.runtime.repository.notification(request.id))!;
  assert.equal(row.state, 'accepted');
  assert.equal(row.attempts, 1);
  assert.equal(row.claimVersion, 1);
  assert.equal(row.acceptedId, 'email-fixture-1');
});

test('unsafe SDK diagnostics and incomplete provider configuration fail with generic errors', async () => {
  const previous = process.env.RESEND_DEBUG;
  try {
    process.env.RESEND_DEBUG = 'true';
    assert.throws(
      () => new ResendApprovalAdapter({ apiKey: 're_synthetic_fixture_key' }),
      /^Error: Unsafe or invalid approval email configuration$/,
    );
    delete process.env.RESEND_DEBUG;
    assert.throws(
      () => new ResendApprovalAdapter({ apiKey: '' }),
      /^Error: Unsafe or invalid approval email configuration$/,
    );
    for (const character of ['\r', '\n', '\0']) {
      const apiKey = `re_synthetic${character}credential_canary`;
      assert.throws(
        () => new ResendApprovalAdapter({ apiKey }),
        /^Error: Unsafe or invalid approval email configuration$/,
      );
    }
    assert.throws(
      () =>
        new ResendApprovalAdapter({
          apiKey: 're_synthetic_fixture_key',
          createClient: key => {
            throw new TypeError(`SDK error containing ${key}`);
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'Unsafe or invalid approval email configuration' &&
        error.cause === undefined,
    );
    new ResendApprovalAdapter({ apiKey: 're_synthetic \tfixture_key' });
  } finally {
    if (previous === undefined) delete process.env.RESEND_DEBUG;
    else process.env.RESEND_DEBUG = previous;
  }
});
