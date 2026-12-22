import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { criticalFlag } from '../src/mastra/core/feature-flags/flag-definitions.ts';
import { featureFlags } from '../src/configs/feature-flags.ts';
import {
  checkCriticalAdmission,
  criticalPolicyFromEnvironment,
  type CriticalFlagProvider,
  type CriticalObservation,
} from '../src/mastra/core/feature-flags/critical-control.ts';
import { createPostHogFlagProvider } from '../src/mastra/core/feature-flags/posthog.ts';
import { createFlagRequestContext, readFlag } from '../src/mastra/core/feature-flags/request-context.ts';
import { resolveFlags, type FlagKey, type FlagProvider } from '../src/mastra/core/feature-flags/resolver.ts';

const flags = {
  advancedDocumentAnalysis: 'advanced-document-analysis',
  betaSupportAgent: 'beta-support-agent',
  experimentalModel: 'experimental-model',
  workflowV2: 'workflow-v2',
} as const satisfies Record<string, FlagKey>;

type WireRequest = Record<string, unknown> & { distinct_id: string };
type WireEvent = { uuid: string; event: string; distinct_id: string; properties: Record<string, unknown> };

async function postHogServer(
  t: TestContext,
  respond: (request: WireRequest, response: ServerResponse) => void,
  requestTimeoutMs?: number,
) {
  const evaluations: WireRequest[] = [];
  const events: WireEvent[] = [];
  const requestErrors: unknown[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    let batch: WireEvent[] | undefined;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const body: WireRequest = JSON.parse(
        (request.headers['content-encoding'] === 'gzip' ? gunzipSync(buffer) : buffer).toString(),
      );
      if (request.url?.startsWith('/flags/')) {
        evaluations.push(body);
        respond(body, response);
        return;
      }
      if (request.url === '/i/v1/analytics/events') {
        const received = body?.batch;
        if (!Array.isArray(received) || received.some(event => typeof event?.uuid !== 'string')) {
          throw new Error('The analytics request must contain a batch of events with UUIDs');
        }
        batch = received;
      }
    } catch (error) {
      requestErrors.push(error);
      response.writeHead(400).end();
      return;
    }
    if (batch) {
      events.push(...batch);
      const results = Object.fromEntries(batch.map(event => [event.uuid, { result: 'ok' }]));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results }));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const provider = createPostHogFlagProvider({
    projectApiKey: 'test-project',
    host: `http://127.0.0.1:${address.port}`,
    requestTimeoutMs,
  });
  let shutdown: Promise<void> | undefined;
  const shutdownProvider = () => (shutdown ??= provider.shutdown());
  t.after(async () => {
    try {
      if (!shutdown) await shutdownProvider();
    } finally {
      server.close();
      server.closeAllConnections();
      assert.deepEqual(requestErrors, [], 'The PostHog fixture received an unexpected SDK request');
    }
  });
  return { provider, shutdownProvider, evaluations, events };
}

function sendFlags(response: ServerResponse, records: Record<string, unknown>, errorsWhileComputingFlags = false) {
  response
    .writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ flags: records, errorsWhileComputingFlags, requestId: 'test-request' }));
}

test('evaluates_once_for_the_trusted_subject_and_requested_keys', async t => {
  let enabled = true;
  const server = await postHogServer(t, (_request, response) => {
    sendFlags(response, { [flags.advancedDocumentAnalysis]: { value: enabled }, [flags.workflowV2]: { value: false } });
  });
  const { provider } = server;
  const subject = {
    userId: 'alice',
    organizationId: 'acme',
    personProperties: { plan: 'team', email: 'private@example.invalid' },
    organizationProperties: { tier: 'pilot', billingAddress: 'private' },
  };
  const keys = [flags.advancedDocumentAnalysis, flags.workflowV2, flags.workflowV2];

  const first = await resolveFlags(provider, subject, keys);
  const context = createFlagRequestContext(first.snapshot);
  assert.deepEqual(readFlag(context, flags.advancedDocumentAnalysis), { value: true, source: 'provider' });
  assert.deepEqual(readFlag(context, flags.workflowV2), { value: false, source: 'provider' });
  assert.equal(readFlag(context, flags.experimentalModel), undefined);
  assert.equal(server.evaluations.length, 1);

  const [request] = server.evaluations;
  assert.equal(request.distinct_id, 'alice');
  assert.deepEqual(request.groups, { organization: 'acme' });
  assert.deepEqual(request.flag_keys_to_evaluate, [flags.advancedDocumentAnalysis, flags.workflowV2]);
  assert.deepEqual(request.person_properties, { plan: 'team' });
  assert.deepEqual(request.group_properties, { organization: { $group_key: 'acme', tier: 'pilot' } });

  enabled = false;
  const second = await resolveFlags(provider, subject, keys);
  assert.equal(second.snapshot.decisions[flags.advancedDocumentAnalysis]?.value, false);
  assert.equal(readFlag(context, flags.advancedDocumentAnalysis)?.value, true);
  assert.equal(server.evaluations.length, 2);
  await server.shutdownProvider();
  assert.deepEqual(server.events, []);
});

test('cancels a pending ordinary PostHog request', { timeout: 4_000 }, async t => {
  const requestDeadlineMs = 10_000;
  const opened = new AbortController();
  const closed = new AbortController();
  const { provider, evaluations } = await postHogServer(
    t,
    (_request, response) => {
      response.once('close', () => closed.abort());
      opened.abort();
    },
    requestDeadlineMs,
  );
  const controller = new AbortController();
  const subject = { userId: 'alice' };
  const keys = [flags.experimentalModel];
  const transportClosed = once(closed.signal, 'abort');
  const resolution = resolveFlags(provider, subject, keys, requestDeadlineMs, controller.signal);
  const rejection = assert.rejects(resolution, { name: 'AbortError' });
  await once(opened.signal, 'abort');
  controller.abort();
  await rejection;
  await transportClosed;
  await assert.rejects(resolveFlags(provider, subject, keys, requestDeadlineMs, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(evaluations.length, 1);
});

test('preserves_valid_flags_and_exposes_only_consumed_assignments', async t => {
  await t.test('normalizes mixed mock results and gives each execution a bounded wait', async () => {
    const exposed: string[] = [];
    const payload = { maxSteps: 3 };
    const provider: FlagProvider = {
      async evaluate() {
        return {
          flags: {
            [flags.advancedDocumentAnalysis]: { value: false },
            [flags.betaSupportAgent]: { value: 'true' },
            [flags.experimentalModel]: { value: 'beta', payload },
          },
          expose(key) {
            exposed.push(key);
            throw new Error('analytics unavailable');
          },
        };
      },
    };

    const execution = await resolveFlags(provider, { userId: 'alice' });
    const { decisions, evaluatedAt } = execution.snapshot;
    assert.equal(new Date(evaluatedAt).toISOString(), evaluatedAt);
    assert.deepEqual(decisions[flags.advancedDocumentAnalysis], { value: false, source: 'provider' });
    assert.deepEqual(decisions[flags.betaSupportAgent], { value: false, source: 'default', reason: 'invalid-value' });
    assert.deepEqual(decisions[flags.workflowV2], { value: false, source: 'default', reason: 'missing' });
    assert.deepEqual(JSON.parse(JSON.stringify(execution.snapshot)), execution.snapshot);
    const assignment = decisions[flags.experimentalModel];
    assert.ok(assignment?.source === 'provider');
    assert.equal(assignment.value, 'beta');
    assert.ok(Object.isFrozen(execution.snapshot) && Object.isFrozen(decisions) && Object.isFrozen(assignment));
    assert.ok(Object.isFrozen(assignment.payload));
    payload.maxSteps = 9;
    assert.deepEqual(assignment.payload, { maxSteps: 3 });
    assert.deepEqual(exposed, []);
    assert.equal(execution.consume(flags.experimentalModel), assignment);
    assert.equal(execution.consume(flags.experimentalModel), assignment);
    assert.deepEqual(exposed, [flags.experimentalModel]);

    const neverReturns: FlagProvider = { evaluate: () => new Promise(() => {}) };
    const [timeout, noProvider] = await Promise.all([
      resolveFlags(neverReturns, { userId: 'alice' }, [flags.experimentalModel], 10),
      resolveFlags(undefined, { userId: 'alice' }, [flags.experimentalModel]),
    ]);
    assert.deepEqual(timeout.consume(flags.experimentalModel), {
      value: 'stable',
      source: 'default',
      reason: 'timeout',
    });
    assert.deepEqual(noProvider.consume(flags.experimentalModel), {
      value: 'stable',
      source: 'default',
      reason: 'provider-unavailable',
    });
  });

  await t.test('uses the default when a provider blocks past the rollout deadline', async () => {
    const provider: FlagProvider = {
      async evaluate() {
        // Block the event loop so the provider can resolve before the overdue timer runs.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        return { flags: { [flags.experimentalModel]: { value: 'beta' } } };
      },
    };

    const execution = await resolveFlags(provider, { userId: 'alice' }, [flags.experimentalModel], 10);
    assert.deepEqual(execution.consume(flags.experimentalModel), {
      value: 'stable',
      source: 'default',
      reason: 'timeout',
    });
  });

  await t.test('classifies provider rejections using the rollout deadline', async () => {
    const provider: FlagProvider = {
      async evaluate({ userId }) {
        if (userId === 'late') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        throw new Error('provider rejected');
      },
    };

    const key = flags.experimentalModel;
    const prompt = await resolveFlags(provider, { userId: 'prompt' }, [key]);
    const late = await resolveFlags(provider, { userId: 'late' }, [key], 10);
    assert.deepEqual(prompt.consume(key), { value: 'stable', source: 'default', reason: 'provider-error' });
    assert.deepEqual(late.consume(key), { value: 'stable', source: 'default', reason: 'timeout' });
  });

  await t.test('distinguishes absent and explicit null payloads in enabled variant responses', async t => {
    const key = flags.experimentalModel;
    const server = await postHogServer(t, ({ distinct_id }, response) => {
      sendFlags(response, {
        [key]: {
          key,
          enabled: true,
          variant: 'beta',
          metadata: { payload: distinct_id === 'absent' ? null : 'null' },
        },
      });
    });
    const { provider } = server;
    const absent = await resolveFlags(provider, { userId: 'absent' }, [key]);
    const explicit = await resolveFlags(provider, { userId: 'explicit' }, [key]);
    assert.deepEqual(absent.snapshot.decisions[key], { value: 'beta', source: 'provider' });
    assert.deepEqual(explicit.snapshot.decisions[key], {
      value: 'stable',
      source: 'default',
      reason: 'invalid-payload',
    });
  });

  await t.test('normalizes SDK responses and reports only consumed variants', { timeout: 5_000 }, async t => {
    const variants: Record<string, unknown> = {
      control: 'stable',
      treatment: 'beta',
      unread: 'beta',
      unknown: 'surprise',
      mismatchedVariant: 'stable',
      invalidPayload: 'beta',
      absentPayload: 'beta',
      nullPayload: 'beta',
      inactive: false,
    };
    const respond = ({ distinct_id: id }: WireRequest, response: ServerResponse) => {
      if (id === 'timeout') return;
      if (id === 'unavailable') {
        response.writeHead(503).end();
        return;
      }
      if (id === 'empty') {
        sendFlags(response, {});
        return;
      }
      if (id === 'legacy') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            featureFlags: { [flags.advancedDocumentAnalysis]: false, [flags.betaSupportAgent]: 42 },
          }),
        );
        return;
      }
      const variant = variants[id];
      sendFlags(
        response,
        {
          [flags.advancedDocumentAnalysis]:
            id === 'mismatchedVariant' ? { value: true, metadata: { id: 'invalid' } } : { value: false },
          [flags.betaSupportAgent]:
            id === 'mismatchedVariant' ? { value: false, metadata: { id: 'invalid' } } : { value: 42 },
          [flags.workflowV2]: { value: true, failed: true },
          [flags.experimentalModel]: {
            value: variant,
            reason: { code: 'experiment_split' },
            metadata: {
              id: 42,
              version: 1,
              config_version: 2,
              rule_type: 'experiment',
              rule_id: 'd8436614-7bba-4887-a373-77570bc8f95d',
              variant_key: id === 'mismatchedVariant' ? 'beta' : variant || undefined,
              payload:
                id === 'absentPayload'
                  ? null
                  : JSON.stringify(
                      id === 'nullPayload' ? null : id === 'invalidPayload' ? { maxSteps: 0 } : { maxSteps: 3 },
                    ),
            },
          },
        },
        id === 'control',
      );
    };
    const server = await postHogServer(t, respond, 350);
    const { provider } = server;
    const run = (userId: string) => resolveFlags(provider, { userId, organizationId: 'acme' });
    const [
      control,
      treatment,
      unread,
      unknown,
      invalidPayload,
      absentPayload,
      nullPayload,
      inactive,
      empty,
      unavailable,
      timeout,
      legacy,
      mismatch,
    ] = await Promise.all([
      run('control'),
      run('treatment'),
      run('unread'),
      run('unknown'),
      run('invalidPayload'),
      run('absentPayload'),
      run('nullPayload'),
      run('inactive'),
      run('empty'),
      run('unavailable'),
      run('timeout'),
      run('legacy'),
      run('mismatchedVariant'),
    ]);
    assert.equal(server.evaluations.length, 13);
    assert.deepEqual(control.consume(flags.workflowV2), { value: false, source: 'default', reason: 'provider-error' });
    assert.deepEqual(control.consume(flags.advancedDocumentAnalysis), { value: false, source: 'provider' });
    assert.deepEqual(control.consume(flags.betaSupportAgent), {
      value: false,
      source: 'default',
      reason: 'invalid-value',
    });
    assert.deepEqual(legacy.consume(flags.advancedDocumentAnalysis), { value: false, source: 'provider' });
    assert.deepEqual(legacy.consume(flags.betaSupportAgent), {
      value: false,
      source: 'default',
      reason: 'invalid-value',
    });
    assert.deepEqual(mismatch.consume(flags.advancedDocumentAnalysis), {
      value: false,
      source: 'default',
      reason: 'invalid-value',
    });
    assert.deepEqual(mismatch.consume(flags.betaSupportAgent), {
      value: false,
      source: 'default',
      reason: 'invalid-value',
    });
    assert.deepEqual(control.consume(flags.experimentalModel), {
      value: 'stable',
      source: 'provider',
      payload: { maxSteps: 3 },
    });
    assert.deepEqual(treatment.consume(flags.experimentalModel), {
      value: 'beta',
      source: 'provider',
      payload: { maxSteps: 3 },
    });
    assert.equal(unread.snapshot.decisions[flags.experimentalModel]?.value, 'beta');
    assert.deepEqual(absentPayload.snapshot.decisions[flags.experimentalModel], { value: 'beta', source: 'provider' });

    for (const [execution, reason] of [
      [unknown, 'invalid-value'],
      [invalidPayload, 'invalid-payload'],
      [nullPayload, 'invalid-payload'],
      [inactive, 'inactive'],
      [empty, 'missing'],
      [unavailable, 'provider-error'],
      [timeout, 'timeout'],
      [mismatch, 'invalid-value'],
    ] as const) {
      assert.deepEqual(execution.consume(flags.experimentalModel), { value: 'stable', source: 'default', reason });
    }

    control.consume(flags.experimentalModel);
    const repeatedTreatment = await run('treatment');
    repeatedTreatment.consume(flags.experimentalModel);
    await server.shutdownProvider();
    assert.equal(server.evaluations.length, 14);
    assert.equal(server.events.length, 4);
    for (const [person, variant] of [
      ['control', 'stable'],
      ['treatment', 'beta'],
    ]) {
      const events = server.events.filter(event => event.distinct_id === person);
      assert.deepEqual(events.map(event => event.event).sort(), ['$experiment_exposure', '$feature_flag_called']);
      assert.deepEqual(
        events.map(event => event.properties.$feature_flag_variant_key),
        [variant, variant],
      );
      assert.ok(events.every(event => event.properties.$feature_flag === flags.experimentalModel));
      assert.ok(events.every(event => !JSON.stringify(event).includes('maxSteps')));
    }
  });
});

test('checks independent critical flags for the same subject and reads changes before the next action', async t => {
  const publish = criticalFlag('publish-enabled');
  const beta = featureFlags.betaRuntimeEnabled;
  let available: Record<string, { value: boolean }> = {
    [publish.key]: { value: true },
    [beta.key]: { value: false },
  };
  const server = await postHogServer(t, (_request, response) => sendFlags(response, available));
  const subject = { userId: 'editor' };
  const read = (flag: ReturnType<typeof criticalFlag>) => checkCriticalAdmission(flag, server.provider, subject);

  const [publishing, support] = await Promise.all([read(publish), read(beta)]);
  assert.equal(publishing.outcome, 'allowed');
  assert.equal(support.outcome, 'stopped');
  available = { [beta.key]: { value: true } };
  assert.equal((await read(publish)).reason, 'missing');
  assert.deepEqual(server.evaluations.map(request => request.flag_keys_to_evaluate).sort(), [
    [beta.key],
    [publish.key],
    [publish.key],
  ]);
  await server.shutdownProvider();
  assert.deepEqual(server.events, []);
});

test('rejects_critical_permits_without_fresh_remote_evidence', async t => {
  const flag = featureFlags.betaRuntimeEnabled;
  const key = flag.key;
  const response = (flag: unknown, extra: Record<string, unknown> = {}) => ({
    flags: { [key]: flag },
    errorsWhileComputingFlags: false,
    ...extra,
  });
  const cases: [string, unknown, string, number?][] = [
    ['permit', response({ value: true }), 'permit'],
    ['stop', response({ value: false }), 'kill-switch-active'],
    ['legacy-permit', { featureFlags: { [key]: true }, errorsWhileComputingFlags: false }, 'permit'],
    ['enabled-permit', response({ enabled: true }), 'permit'],
    ['missing', response(undefined), 'missing'],
    ['truthy-string', response({ value: 'true' }), 'invalid-value'],
    ['truthy-number', response({ value: 1 }), 'invalid-value'],
    ['truthy-object', response({ value: {} }), 'invalid-value'],
    ['variant', response({ enabled: true, variant: 'beta' }), 'invalid-value'],
    ['legacy-truthy', { featureFlags: { [key]: 'true' }, errorsWhileComputingFlags: false }, 'invalid-value'],
    ['conflicting-boolean', response({ value: true, enabled: false }), 'invalid-value'],
    ['conflicting-formats', response({ value: true }, { featureFlags: { [key]: false } }), 'invalid-value'],
    ['malformed-metadata', response({ value: true, metadata: { id: '42' } }), 'invalid-value'],
    ['failed-flag', response({ value: true, failed: true }), 'provider-error'],
    ['partial', response({ value: true }, { errorsWhileComputingFlags: true }), 'provider-error'],
    ['quota', response({ value: true }, { quotaLimited: ['feature_flags'] }), 'provider-error'],
    ['missing-completeness', { flags: { [key]: { value: true } } }, 'provider-error'],
    ['partial-http', response({ value: true }), 'provider-error', 206],
    ['unavailable', response({ value: true }), 'provider-error', 503],
  ];
  const server = await postHogServer(t, ({ distinct_id }, reply) => {
    const scenario = cases.find(([name]) => name === distinct_id);
    assert.ok(scenario, `Unexpected critical flag subject: ${JSON.stringify(distinct_id)}`);
    reply.writeHead(scenario[3] ?? 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(scenario[1]));
  });
  const { provider } = server;
  for (const [name, , reason] of cases) {
    await t.test(name, async () => {
      const admission = await checkCriticalAdmission(flag, provider, { userId: name, organizationId: 'acme' });
      assert.equal(admission.reason, reason);
      assert.equal(
        admission.outcome,
        reason === 'permit' ? 'allowed' : reason === 'kill-switch-active' ? 'stopped' : 'uncertain',
      );
      assert.equal(admission.mode, 'remote');
    });
  }
  assert.equal(server.evaluations.length, cases.length);
  assert.ok(
    server.evaluations.every(request => JSON.stringify(request.flag_keys_to_evaluate) === JSON.stringify([key])),
  );
  assert.ok(
    server.evaluations.every(request => JSON.stringify(request.groups) === JSON.stringify({ organization: 'acme' })),
  );
  await server.shutdownProvider();
  assert.deepEqual(server.events, [], 'Critical reads must never report experiment or flag exposure');

  await t.test('uses configured monotonic age and deadline and rejects unsupported evidence', async () => {
    const policy = criticalPolicyFromEnvironment({
      CRITICAL_REQUEST_TIMEOUT_MS: '40',
      BETA_CRITICAL_REQUEST_TIMEOUT_MS: '200',
      BETA_CRITICAL_MAX_AGE_MS: '10',
    });
    assert.deepEqual(policy, { requestTimeoutMs: 40, maxAgeMs: 10 });
    const subject = { userId: 'clock-subject' };
    const observation = { mode: 'remote', startedAtMs: 100, completedAtMs: 105, value: true } as const;
    async function check(value: CriticalObservation, end: number, expected: string) {
      let reads = 0;
      const result = await checkCriticalAdmission(flag, { evaluateCritical: async () => value }, subject, {
        policy,
        nowMs: () => (reads++ === 0 ? 100 : end),
      });
      assert.equal(result.reason, expected);
      assert.equal(result.durationMs, end - 100);
    }
    await check(observation, 110, 'permit');
    await check(observation, 111, 'stale');
    await check(observation, 141, 'timeout');
    await check({ ...observation, startedAtMs: 99 }, 105, 'invalid-value');
    await check({ ...observation, completedAtMs: 106 }, 105, 'invalid-value');
    await check({ ...observation, completedAtMs: Number.NaN }, 105, 'invalid-value');
    await check({ ...observation, mode: 'unsupported' }, 105, 'unsupported');
    await check({ ...observation, value: 'true' as unknown as boolean }, 105, 'invalid-value');
    await check({ ...observation, failure: 'provider-error' }, 105, 'provider-error');
    assert.equal((await checkCriticalAdmission(flag, undefined, subject, { policy })).reason, 'provider-unavailable');
    assert.equal(
      (await checkCriticalAdmission(flag, {} as CriticalFlagProvider, subject, { policy })).reason,
      'unsupported',
    );
    assert.equal(
      (
        await checkCriticalAdmission(
          flag,
          {
            evaluateCritical: async () => {
              throw new Error('provider rejected');
            },
          },
          subject,
          { policy },
        )
      ).reason,
      'provider-error',
    );
    let pendingSignal: AbortSignal | undefined;
    const pending = await checkCriticalAdmission(
      flag,
      {
        evaluateCritical: (_subject, { signal }) => {
          pendingSignal = signal;
          return new Promise(() => {});
        },
      },
      subject,
      { policy: { requestTimeoutMs: 10, maxAgeMs: 10 } },
    );
    assert.equal(pending.reason, 'timeout');
    assert.equal(pendingSignal?.aborted, true, 'The deadline cancels the remote transport');
  });

  await t.test('admits a timely permit and discards the same evidence after the deadline', async () => {
    const policy = { requestTimeoutMs: 10, maxAgeMs: 20 };
    function requestPermit() {
      let now = 100;
      let deliver!: () => void;
      const result = checkCriticalAdmission(
        flag,
        {
          evaluateCritical: () => {
            const startedAtMs = now;
            return new Promise(resolve => {
              deliver = () => resolve({ mode: 'remote', startedAtMs, completedAtMs: startedAtMs + 5, value: true });
            });
          },
        },
        { userId: 'clock-subject' },
        { policy, nowMs: () => now },
      );
      return {
        result,
        deliver,
        advanceClock(elapsedMs: number) {
          now += elapsedMs;
        },
      };
    }

    const timely = requestPermit();
    timely.advanceClock(5);
    timely.deliver();
    assert.equal((await timely.result).reason, 'permit');

    const overdue = requestPermit();
    overdue.advanceClock(11);
    overdue.deliver();
    assert.equal((await overdue.result).reason, 'timeout', 'An overdue reply cannot win before the timer runs');

    const afterTimer = requestPermit();
    afterTimer.advanceClock(11);
    const late = await afterTimer.result;
    afterTimer.deliver();
    await Promise.resolve();
    assert.equal(late.reason, 'timeout', 'A late permit cannot replace the completed decision');
    assert.equal(late.outcome, 'uncertain');
  });
});

test('rejects a critical permit that expires during provider cleanup', async () => {
  const flag = criticalFlag('cleanup-permit');
  for (const [policy, reason] of [
    [{ requestTimeoutMs: 10, maxAgeMs: 20 }, 'timeout'],
    [{ requestTimeoutMs: 20, maxAgeMs: 10 }, 'stale'],
  ] as const) {
    let now = 100;
    const admission = await checkCriticalAdmission(
      flag,
      {
        async evaluateCritical(_subject, { signal }) {
          signal.addEventListener(
            'abort',
            () => {
              now = 111;
            },
            { once: true },
          );
          now = 105;
          return { mode: 'remote', startedAtMs: 100, completedAtMs: now, value: true };
        },
      },
      { userId: 'alice' },
      { policy, nowMs: () => now },
    );
    assert.equal(admission.durationMs, 11);
    assert.equal(admission.reason, reason);
    assert.equal(admission.outcome, 'uncertain');
  }
});
