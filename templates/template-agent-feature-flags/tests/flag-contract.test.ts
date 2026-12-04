import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createPostHogFlagProvider } from '../src/mastra/feature-flags/posthog.ts';
import { createFlagRequestContext, readFlag } from '../src/mastra/feature-flags/request-context.ts';
import { resolveFlags, type FlagKey, type FlagProvider } from '../src/mastra/feature-flags/resolver.ts';

const flags = {
  advancedDocumentAnalysis: 'advanced-document-analysis',
  betaSupportAgent: 'beta-support-agent',
  experimentalModel: 'experimental-model',
  workflowV2: 'workflow-v2',
} as const satisfies Record<string, FlagKey>;

type WireRequest = Record<string, unknown> & { distinct_id: string };
type WireEvent = { uuid: string; event: string; distinct_id: string; properties: Record<string, unknown> };

async function postHogServer(t: TestContext, respond: (request: WireRequest, response: ServerResponse) => void) {
  const evaluations: WireRequest[] = [];
  const events: WireEvent[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    const body = JSON.parse((request.headers['content-encoding'] === 'gzip' ? gunzipSync(buffer) : buffer).toString());
    if (request.url?.startsWith('/flags/')) {
      evaluations.push(body);
      respond(body, response);
    } else if (request.url === '/i/v1/analytics/events') {
      const batch: WireEvent[] = body.batch;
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
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { host: `http://127.0.0.1:${address.port}`, evaluations, events };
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
  const provider = createPostHogFlagProvider({ projectApiKey: 'test-project', host: server.host });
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
  await provider.shutdown();
  assert.deepEqual(server.events, []);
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

  await t.test('distinguishes empty, partial, and failed SDK responses and reports only consumed variants', async t => {
    const variants: Record<string, unknown> = {
      control: 'stable',
      treatment: 'beta',
      unread: 'beta',
      unknown: 'surprise',
      mismatchedVariant: 'stable',
      invalidPayload: 'beta',
      inactive: false,
    };
    const server = await postHogServer(t, ({ distinct_id: id }, response) => {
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
          [flags.betaSupportAgent]: { value: 42 },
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
              payload: JSON.stringify(id === 'invalidPayload' ? { maxSteps: 0 } : { maxSteps: 3 }),
            },
          },
        },
        id === 'control',
      );
    });
    const provider = createPostHogFlagProvider({
      projectApiKey: 'test-project',
      host: server.host,
      requestTimeoutMs: 350,
    });
    const run = (userId: string) => resolveFlags(provider, { userId, organizationId: 'acme' });
    const [
      control,
      treatment,
      unread,
      unknown,
      invalidPayload,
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
      run('inactive'),
      run('empty'),
      run('unavailable'),
      run('timeout'),
      run('legacy'),
      run('mismatchedVariant'),
    ]);
    assert.equal(server.evaluations.length, 11);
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

    for (const [execution, reason] of [
      [unknown, 'invalid-value'],
      [invalidPayload, 'invalid-payload'],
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
    await provider.shutdown();
    assert.equal(server.evaluations.length, 12);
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
