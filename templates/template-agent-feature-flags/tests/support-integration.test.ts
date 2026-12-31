import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { ProcessorRunner, ProcessorState } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { featureFlags, isSupportRollout, type SupportRollout } from '../src/configs/feature-flags.ts';
import { type FlagKey } from '../src/mastra/core/feature-flags/resolver.ts';
import { observeRoutedTools } from '../src/mastra/core/routed-tool-outcomes.ts';
import { releasePolicyScorer } from '../src/mastra/scorers/support-policy-scorer.ts';

const {
  advancedDocumentAnalysis: { key: advancedDocumentAnalysis },
  betaSupportAgent: { key: betaSupportAgent },
  experimentalModel: { key: experimentalModel },
  workflowV2: { key: workflowV2 },
} = featureFlags;
const stableFlags = {
  [advancedDocumentAnalysis]: false,
  [betaSupportAgent]: false,
  [experimentalModel]: 'stable',
  [workflowV2]: false,
} as const satisfies Record<SupportRollout['key'], boolean | string>;
const betaFlags = {
  [advancedDocumentAnalysis]: true,
  [betaSupportAgent]: true,
  [experimentalModel]: 'beta',
  [workflowV2]: true,
} as const satisfies Record<SupportRollout['key'], boolean | string>;

type ModelRequest = {
  model: string;
  input: unknown[];
  tools?: { name: string }[];
  stream?: boolean;
  max_output_tokens?: number;
};

type ExposureEvent = {
  uuid: string;
  distinct_id: string;
  event: string;
  properties: { $feature_flag: string; $feature_flag_response: string };
};

type TraceEvent = {
  event: string;
  distinct_id?: string;
  properties: Record<string, unknown>;
};

type ExportedMetric = {
  name: string;
  value: number;
  traceId?: string;
  spanId?: string;
  labels: Record<string, string>;
  costContext?: { estimatedCost?: number };
};

const document = '# Sync incident\n##   \n- [ ] \t\n- [ ] Check the queue';
const policyAgreementPrompt = 'Check that the tool and model use the same policy.';
const privateModelError = 'private-fixture-model-error-8d6a';
const expectedAnalysis = { wordCount: 5, headings: ['Sync incident'], actionItems: ['Check the queue'] };
const stableDecision = { documentAnalysis: false, modelVariant: 'stable', workflowVariant: 'stable' };
const betaDecision = { documentAnalysis: true, modelVariant: 'beta', workflowVariant: 'beta' };
const demoTokens = {
  DEMO_ALICE_TOKEN: 'fixture-token-alice',
  DEMO_BOB_TOKEN: 'fixture-token-bob',
  DEMO_CHARLIE_TOKEN: 'fixture-token-charlie',
};

async function supportServices(
  t: TestContext,
  flags: (userId: string) => Partial<Record<FlagKey, boolean | string>>,
  telemetry?: { reject?: 'posthog' | 'platform'; experiment?: boolean; maxSteps?: number },
  critical?: (userId: string, response: ServerResponse) => void | Promise<void>,
  retryStoppedDocument = false,
  beforeModelResponse?: (response: ServerResponse) => Promise<void>,
) {
  const evaluations: string[] = [];
  const criticalEvaluations: { userId: string; keys: string[] }[] = [];
  const targeting: { userId: string; organizationId: string }[] = [];
  const requestedFlags: string[][] = [];
  const requests: ModelRequest[] = [];
  const exposures: ExposureEvent[] = [];
  const analyticsErrors: unknown[] = [];
  const traces: TraceEvent[] = [];
  const metrics: ExportedMetric[] = [];
  const rejected: string[] = [];
  const exposureWaiters: { count: number; resolve: () => void }[] = [];
  const criticalWaiters: { count: number; resolve: () => void }[] = [];
  const modelWaiters: { count: number; resolve: () => void }[] = [];
  const criticalResponses: Promise<void | { error: unknown }>[] = [];
  let criticalObserverStatus = 204;

  async function assertCriticalResponses() {
    const failure = (await Promise.all(criticalResponses)).find(result => result !== undefined);
    if (failure) throw failure.error;
  }

  const server = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);

    if (request.url?.startsWith('/flags/')) {
      const { distinct_id, groups, flag_keys_to_evaluate } = JSON.parse(Buffer.concat(chunks).toString());
      if (flag_keys_to_evaluate?.includes(featureFlags.betaRuntimeEnabled.key)) {
        criticalEvaluations.push({ userId: distinct_id, keys: flag_keys_to_evaluate });
        for (const waiter of criticalWaiters) if (criticalEvaluations.length >= waiter.count) waiter.resolve();
        if (critical) {
          const reply = Promise.resolve()
            .then(() => critical(distinct_id, response))
            .catch((error: unknown) => {
              if (!response.headersSent) response.statusCode = 500;
              response.end();
              return { error };
            });
          criticalResponses.push(reply);
        } else {
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              featureFlags: { [featureFlags.betaRuntimeEnabled.key]: true },
              errorsWhileComputingFlags: false,
            }),
          );
        }
        return;
      }
      evaluations.push(distinct_id);
      targeting.push({ userId: distinct_id, organizationId: groups?.organization });
      requestedFlags.push(flag_keys_to_evaluate);
      response.setHeader('content-type', 'application/json');
      const values = flags(distinct_id);
      const records = Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          key,
          {
            value,
            ...(key === experimentalModel && (value === 'stable' || value === 'beta')
              ? {
                  reason: { code: 'experiment_split' },
                  metadata: {
                    id: 42,
                    version: 1,
                    config_version: 2,
                    rule_type: 'experiment',
                    rule_id: 'd8436614-7bba-4887-a373-77570bc8f95d',
                    variant_key: value,
                    payload: JSON.stringify({ maxSteps: telemetry?.maxSteps ?? 3 }),
                  },
                }
              : {}),
          },
        ]),
      );
      response.end(
        JSON.stringify({
          ...(telemetry?.experiment ? { flags: records } : { featureFlags: values }),
          errorsWhileComputingFlags: false,
        }),
      );
      return;
    }

    if (request.url === '/i/v1/analytics/events') {
      let batch: ExposureEvent[];
      try {
        const buffer = Buffer.concat(chunks);
        const body = request.headers['content-encoding'] === 'gzip' ? gunzipSync(buffer) : buffer;
        const envelope: { batch?: ExposureEvent[] } | null = JSON.parse(body.toString());
        if (!Array.isArray(envelope?.batch) || envelope.batch.some(event => typeof event?.uuid !== 'string')) {
          throw new Error('The analytics request must contain a batch of events with UUIDs');
        }
        batch = envelope.batch;
      } catch (error) {
        analyticsErrors.push(error);
        response.writeHead(400).end();
        return;
      }
      exposures.push(...batch.filter(event => ['$feature_flag_called', '$experiment_exposure'].includes(event.event)));
      for (const waiter of exposureWaiters) if (exposures.length >= waiter.count) waiter.resolve();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results: Object.fromEntries(batch.map(event => [event.uuid, { result: 'ok' }])) }));
      return;
    }

    if (request.url === '/i/v0/ai/batch/' || request.url === '/i/v1/ai/events') {
      const buffer = Buffer.concat(chunks);
      const body = request.headers['content-encoding'] === 'gzip' ? gunzipSync(buffer) : buffer;
      const { batch }: { batch: TraceEvent[] } = JSON.parse(body.toString());
      if (telemetry?.reject === 'posthog') {
        rejected.push('posthog');
        response.writeHead(401).end();
      } else {
        traces.push(...batch);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ status: 1 }));
      }
      return;
    }

    if (request.url?.endsWith('/metrics/publish')) {
      if (telemetry?.reject === 'platform') {
        rejected.push('platform');
        response.writeHead(401).end();
      } else {
        metrics.push(...(JSON.parse(Buffer.concat(chunks).toString()).metrics as ExportedMetric[]));
        response.writeHead(204).end();
      }
      return;
    }

    if (request.url?.startsWith('/wait-for-critical')) {
      const count = Number(new URL(request.url, 'http://localhost').searchParams.get('count'));
      if (criticalEvaluations.length < count)
        await new Promise<void>(resolve => criticalWaiters.push({ count, resolve }));
      response.writeHead(criticalObserverStatus).end();
      return;
    }

    if (request.url?.startsWith('/wait-for-model')) {
      const count = Number(new URL(request.url, 'http://localhost').searchParams.get('count'));
      if (requests.length < count) await new Promise<void>(resolve => modelWaiters.push({ count, resolve }));
      response.writeHead(204).end();
      return;
    }

    if (request.url?.startsWith('/wait-for-exposure')) {
      const count = Number(new URL(request.url, 'http://localhost').searchParams.get('count') ?? 1);
      if (exposures.length < count) await new Promise<void>(resolve => exposureWaiters.push({ count, resolve }));
      response.writeHead(204).end();
      return;
    }

    if (request.url === '/v1/chat/completions') {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; messages: unknown[] };
      requests.push({ model: body.model, input: body.messages });
      response.setHeader('content-type', 'text/event-stream');
      const send = (choice: object) =>
        response.write(`data: ${JSON.stringify({ id: 'chat_support', model: body.model, choices: [choice] })}\n\n`);
      send({
        index: 0,
        delta: {
          role: 'assistant',
          content: 'I will look up the shipment.',
          tool_calls: [
            {
              index: 0,
              id: 'call_client_lookup',
              type: 'function',
              function: { name: 'lookupShipment', arguments: '{}' },
            },
          ],
        },
        finish_reason: null,
      });
      send({ index: 0, delta: {}, finish_reason: 'stop' });
      response.end('data: [DONE]\n\n');
      return;
    }

    if (request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }

    const body: ModelRequest = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    for (const waiter of modelWaiters) if (requests.length >= waiter.count) waiter.resolve();
    if (beforeModelResponse) {
      await beforeModelResponse(response);
      if (response.destroyed) return;
    }
    const content = JSON.stringify(body.input);
    if (content.includes(privateModelError)) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: privateModelError, type: 'invalid_request_error' } }));
      return;
    }
    let toolCall: { name: string; input: object; callId?: string } | undefined;
    const toolOutputs = body.input.filter(
      item => typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output',
    );
    if (
      toolOutputs.length === 1 &&
      (content.includes('Analyze the supplied document twice') || (retryStoppedDocument && content.includes('stopped')))
    ) {
      toolCall = { name: 'analyzeDocument', input: { document } };
    }
    if (!content.includes('function_call_output')) {
      if (
        content.includes('Analyze the supplied document') &&
        body.tools?.some(tool => tool.name === 'analyzeDocument')
      ) {
        toolCall = { name: 'analyzeDocument', input: { document } };
      }
      if (
        content.includes('Confirm the express shipment.') &&
        body.tools?.some(tool => tool.name === 'confirmShipment')
      ) {
        toolCall = { name: 'confirmShipment', input: {} };
      }
      if (content.includes('Record the shipment notice.') && body.tools?.some(tool => tool.name === 'recordNotice')) {
        toolCall = { name: 'recordNotice', input: {} };
      }
      if (
        content.includes('Record the private shipment notice.') &&
        body.tools?.some(tool => tool.name === 'recordNotice')
      ) {
        toolCall = { name: 'recordNotice', input: { hideResult: true } };
      }
      if (
        content.includes('Look up the shipment in the client.') &&
        body.tools?.some(tool => tool.name === 'lookupShipment')
      ) {
        toolCall = { name: 'lookupShipment', input: {} };
      }
    }
    if (content.includes('Read the tracking number before looking up the shipment in the client.')) {
      toolCall = toolOutputs.length
        ? { name: 'lookupShipment', input: {}, callId: 'call_support_0' }
        : { name: 'readTrackingNumber', input: {} };
    }
    const refreshWithUpdate = content.includes('Refresh the private tracking number and queue a shipment update.');
    const lookupWithUpdate = content.includes('Queue a shipment update while looking up client shipment details.');
    if (content.includes('Refresh the private shipment tracking number.') || refreshWithUpdate || lookupWithUpdate) {
      toolCall = {
        name: 'readTrackingNumber',
        input: toolOutputs.length
          ? { hideResult: !lookupWithUpdate, sendUpdate: refreshWithUpdate || lookupWithUpdate }
          : {},
        callId: lookupWithUpdate ? undefined : 'call_support_0',
      };
    }
    const privateClientCheck = content.includes('Refresh tracking using the client after the private check.');
    if (privateClientCheck) {
      toolCall = {
        name: 'readTrackingNumber',
        input: toolOutputs.length ? {} : { hideStepFinish: true },
        callId: 'call_support_0',
      };
    }
    if (content.includes('Check approval again without showing the result.')) {
      toolCall = { name: 'checkApproval', input: { hideResult: toolOutputs.length > 0 }, callId: 'call_support_0' };
    }
    const verifyingPolicy = content.includes(policyAgreementPrompt);
    if (verifyingPolicy && toolOutputs.length === 0) toolCall = { name: 'checkPolicy', input: {} };
    let answer = 'Check the sync queue.';
    if (content.includes('shipping requests.')) answer = 'Check the tracking number.';
    if (content.includes('Check the carrier note.')) answer = 'Internal carrier note.';
    if (verifyingPolicy && toolOutputs.length) answer = 'The tool and model used the same policy.';
    let textWithTool: string | undefined;
    if (toolCall) {
      if (content.includes('Include a brief preamble.')) textWithTool = 'I will check the document.';
      if (toolCall.name === 'recordNotice') textWithTool = 'Your shipment arrives Friday.';
      if (toolCall.name === 'lookupShipment') textWithTool = 'I will look up the shipment.';
      if (toolCall.name === 'readTrackingNumber' && toolOutputs.length) {
        textWithTool =
          lookupWithUpdate || privateClientCheck ? 'I will look up the shipment.' : 'I refreshed the tracking number.';
      }
      if (toolCall.name === 'checkApproval' && toolOutputs.length) textWithTool = 'The notice was already approved.';
    }
    const item = toolCall
      ? {
          type: 'function_call' as const,
          id: `fc_support_${toolOutputs.length}`,
          name: toolCall.name,
          call_id: toolCall.callId ?? `call_support_${toolOutputs.length}`,
          arguments: JSON.stringify(toolCall.input),
        }
      : {
          type: 'message' as const,
          id: 'msg_support',
          role: 'assistant',
          content: [{ type: 'output_text', text: answer, annotations: [] }],
        };
    const output = textWithTool
      ? [
          {
            type: 'message' as const,
            id: 'msg_support_preamble',
            role: 'assistant',
            content: [{ type: 'output_text', text: textWithTool, annotations: [] }],
          },
          item,
        ]
      : [item];
    if (lookupWithUpdate && toolOutputs.length) {
      output.push({
        type: 'function_call',
        id: 'fc_client_lookup',
        name: 'lookupShipment',
        call_id: 'call_support_0',
        arguments: '{}',
      });
    }
    const incompleteReason = content.includes('Reach the model output limit.')
      ? 'max_output_tokens'
      : content.includes('Filter the model output.')
        ? 'content_filter'
        : undefined;
    const payload = {
      id: 'resp_support',
      model: body.model,
      created_at: 0,
      status: incompleteReason ? 'incomplete' : 'completed',
      incomplete_details: incompleteReason ? { reason: incompleteReason } : undefined,
      usage: { input_tokens: 30, output_tokens: 8 },
      output,
    };

    if (!body.stream) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(payload));
      return;
    }

    response.setHeader('content-type', 'text/event-stream');
    const send = (event: object) => response.write(`data: ${JSON.stringify(event)}\n\n`);
    send({ type: 'response.created', response: { ...payload, status: 'in_progress', output: [] } });
    for (const [outputIndex, outputItem] of output.entries()) {
      const field = { output_index: outputIndex, item_id: outputItem.id };
      if (outputItem.type === 'function_call') {
        send({ type: 'response.output_item.added', ...field, item: { ...outputItem, arguments: '' } });
        send({ type: 'response.function_call_arguments.delta', ...field, delta: outputItem.arguments });
      } else {
        send({ type: 'response.output_item.added', ...field, item: { ...outputItem, content: [] } });
        send({ type: 'response.output_text.delta', ...field, delta: outputItem.content[0].text });
      }
      send({ type: 'response.output_item.done', ...field, item: { ...outputItem, status: 'completed' } });
    }
    send({ type: incompleteReason ? 'response.incomplete' : 'response.completed', response: payload });
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  t.after(() => assert.deepEqual(analyticsErrors, [], 'Invalid PostHog analytics request'));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const directory = await mkdtemp(join(tmpdir(), 'mastra-support-'));
  t.after(async () => {
    try {
      await assertCriticalResponses();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const env = {
    ...demoTokens,
    DATABASE_PROVIDER: 'local',
    MASTRA_ENVIRONMENT_ID: '',
    MASTRA_ENVIRONMENT_NAME: '',
    MASTRA_PLATFORM_REGION: '',
    MASTRA_STORAGE_URL: pathToFileURL(join(directory, 'support.db')).href,
    CRITICAL_REQUEST_TIMEOUT_MS: '1000',
    CRITICAL_MAX_AGE_MS: '1500',
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: 'support-test-key',
    POSTHOG_HOST: url,
    POSTHOG_PROJECT_API_KEY: 'phc_support_test',
    MASTRA_PLATFORM_ACCESS_TOKEN: telemetry ? 'fixture-platform-token' : '',
    MASTRA_CLOUD_ACCESS_TOKEN: '',
    MASTRA_PROJECT_ID: 'fixture-project',
    MASTRA_CLOUD_TRACES_ENDPOINT: '',
    MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT: url,
  };
  return {
    evaluations,
    criticalEvaluations,
    targeting,
    requestedFlags,
    requests,
    exposures,
    traces,
    metrics,
    rejected,
    assertCriticalResponses,
    failCriticalObserver() {
      criticalObserverStatus = 503;
    },
    env,
  };
}

test('routes_stable_and_beta_with_one_native_context', { timeout: 30_000 }, async t => {
  let flags = stableFlags as Partial<Record<FlagKey, boolean | string>>;
  const { evaluations, requests, env, metrics } = await supportServices(t, () => flags, {});
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const { mastra } = await import('../src/mastra/index.ts');
  const { supportRouter } = await import('../src/configs/support-routing.ts');
  const { createSupportWorkflowContext } = await import('../src/mastra/workflows/support-workflow.ts');
  t.after(() => mastra.shutdown());
  const workflow = mastra.getWorkflow('supportWorkflow');
  const subject = { userId: 'alice', organizationId: 'acme' };
  const message = `Analyze the supplied document:\n${document}`;

  async function start(expectedAgent: string, expectedDecisions: typeof stableDecision) {
    const result = await (
      await workflow.createRun()
    ).start({
      inputData: { message },
      requestContext: createSupportWorkflowContext(subject),
    });
    assert.equal(result.status, 'success', result.status === 'failed' ? result.error.message : undefined);
    assert.deepEqual(result.result, {
      agentId: expectedAgent,
      answer: 'Check the sync queue.',
      decisions: expectedDecisions,
    });
  }

  await start('support-agent', stableDecision);
  assert.equal(requests[0].model, 'gpt-5-nano');
  assert.match(JSON.stringify(requests[0].input), /one practical next step/);
  assert.doesNotMatch(JSON.stringify(requests[0].input), /most likely cause/);
  assert.deepEqual(requests[0].tools ?? [], []);
  assert.deepEqual(evaluations, ['alice']);

  flags = betaFlags;
  await start('support-agent-v2', betaDecision);
  assert.equal(requests[1].model, 'gpt-5-mini');
  assert.match(JSON.stringify(requests[1].input), /prioritized troubleshooting steps/);
  assert.match(JSON.stringify(requests[1].input), /use the analyzeDocument tool/);
  assert.match(JSON.stringify(requests[1].input), /most likely cause/);
  assert.deepEqual(
    requests[1].tools?.map(tool => tool.name),
    ['analyzeDocument'],
  );
  const toolOutput = requests[2].input.find(
    (item): item is { type: string; output: string } =>
      typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output',
  );
  assert.ok(toolOutput);
  assert.deepEqual(JSON.parse(toolOutput.output), expectedAnalysis);
  assert.deepEqual(evaluations, ['alice', 'alice']);

  flags = { [betaSupportAgent]: true };
  const mixed = await supportRouter.route(mastra, 'Check the sync status.', subject);
  assert.equal(mixed.agentId, 'support-agent-v2');
  assert.deepEqual(mixed.decisions, stableDecision);
  assert.equal(requests[3].model, 'gpt-5-nano');
  assert.deepEqual(requests[3].tools ?? [], []);

  flags = { [advancedDocumentAnalysis]: true };
  await start('support-agent', { ...stableDecision, documentAnalysis: true });
  assert.equal(requests[4].model, 'gpt-5-nano');
  assert.deepEqual(
    requests[4].tools?.map(tool => tool.name),
    ['analyzeDocument'],
  );

  const untrusted = new RequestContext<unknown>([
    ['featureFlags', { decisions: betaFlags }],
    ['supportSubject', { userId: 'alice' }],
  ]);
  await assert.rejects(
    mastra.getAgent('supportAgentV2').generate(message, { requestContext: untrusted }),
    /trusted feature flag snapshot/,
  );
  const refused = await (await workflow.createRun()).start({ inputData: { message }, requestContext: untrusted });
  assert.equal(refused.status, 'failed');
  assert.match(refused.error.message, /trusted support subject/);
  assert.deepEqual(evaluations, ['alice', 'alice', 'alice', 'alice']);
  assert.equal(requests.length, 6);
  const sampleDuration = 12_345;
  mastra.observability.getDefaultInstance()?.getMetricsContext?.().emit('support_release_duration_ms', sampleDuration, {
    release_outcome: 'success',
    constructor: 'private-fixture-label',
  });
  await mastra.observability.flush();
  assert.deepEqual(
    metrics.find(metric => metric.name === 'support_release_duration_ms' && metric.value === sampleDuration)?.labels,
    { release_outcome: 'success' },
  );

  await t.test('counts canonically equivalent words without counting standalone marks', async () => {
    const { createProtectedActionContext, runDocumentAnalysis } =
      await import('../src/mastra/core/feature-flags/protected-actions.ts');
    const context = createProtectedActionContext({ evaluatedAt: new Date().toISOString(), decisions: {} }, subject);
    for (const [text, wordCount] of [
      ['caféine', 1],
      ['cafe\u0301ine', 1],
      ['\u0301', 0],
    ] as const) {
      assert.deepEqual(await runDocumentAnalysis(context, text), { wordCount, headings: [], actionItems: [] });
    }
  });

  await t.test('extracts headings and tasks outside code blocks', async () => {
    const { createProtectedActionContext, runDocumentAnalysis } =
      await import('../src/mastra/core/feature-flags/protected-actions.ts');
    const { documentAnalysis } = await import('../src/mastra/tools/document-analysis.ts');
    const context = createProtectedActionContext({ evaluatedAt: new Date().toISOString(), decisions: {} }, subject);
    const text = [
      '# Before',
      '##\tTabbed heading',
      '#\u00a0Restart',
      '',
      '    - [ ] Indented example',
      '',
      '   ````md',
      '# Example',
      '```',
      '~~~~',
      '```` with text',
      '- [ ] Example task',
      '   ````` \t',
      '- Item',
      '',
      '  ~~~',
      '  - [ ] Nested example',
      '- [ ] After',
      '~~~',
      '# Unclosed example',
      '- [ ] Unclosed task',
    ].join('\r\n');
    assert.deepEqual(await runDocumentAnalysis(context, text), {
      wordCount: 20,
      headings: ['Before', 'Tabbed heading'],
      actionItems: ['After'],
    });
    const assignment = (await supportRouter.evaluate(subject)).snapshot;
    const contextEntries = [...createProtectedActionContext(assignment, subject).entries()];
    const requestContext = new RequestContext<{ [key: string]: unknown; featureFlags: unknown }>(
      contextEntries.filter(entry => entry !== undefined),
    );
    const result = await documentAnalysis.execute!(
      { document: '\n \t\n    - [ ] Code example\n\n- [ ] Real task\n' },
      { requestContext },
    );
    assert.deepEqual(result, { wordCount: 4, headings: [], actionItems: ['Real task'] });

    const markdown = [
      'Sync incident',
      '=============',
      '',
      '## Follow-up ##',
      '',
      '<div>',
      '- [ ] This is raw HTML content',
      '</div>',
      '',
      '> - [ ] Verify the **token**',
      '>   before restarting.',
      '> - [x] Read the logs',
      '',
      '1. [ ] Notify support',
    ].join('\n');
    const parsed = await runDocumentAnalysis(context, markdown);
    assert.ok('headings' in parsed);
    assert.deepEqual(parsed.headings, ['Sync incident', 'Follow-up']);
    assert.deepEqual(parsed.actionItems, ['Verify the token before restarting.', 'Notify support']);

    const atLimit = 'x'.repeat(12_000);
    assert.deepEqual(await documentAnalysis.execute!({ document: `${atLimit}\n` }, { requestContext }), {
      wordCount: 1,
      headings: [],
      actionItems: [],
    });
    for (const invalidDocument of [`${atLimit}x\n`, '  \n']) {
      const validation = await documentAnalysis.execute!({ document: invalidDocument }, { requestContext });
      assert.ok(validation && 'error' in validation && validation.error);
      assert.match(validation.message, /Document must contain between 1 and 12,000 characters/);
    }
    const oversizedInput = await documentAnalysis.execute!(
      { document: 'Notes\n'.padEnd(16_001, '\n') },
      { requestContext },
    );
    assert.ok(oversizedInput && 'error' in oversizedInput && oversizedInput.error);
    assert.match(oversizedInput.message, /Document input must contain at most 16,000 characters/);
  });
});

test('resumes_persisted_assignment_and_rejects_invalid_state', { timeout: 30_000 }, async t => {
  let flags: Record<string, boolean | string> = betaFlags;
  const { evaluations, requests, exposures, metrics, env } = await supportServices(t, () => flags, {
    experiment: true,
  });
  const fixture = fileURLToPath(new URL('./fixtures/support-restart.ts', import.meta.url));

  async function run(operation: string, ...ids: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', fixture, operation, ...ids],
      { env: { ...process.env, ...env }, timeout: 20_000 },
    );
    return JSON.parse(stdout.trimEnd().split('\n').at(-1)!);
  }

  const runIds: string[] = await run('suspend');
  assert.deepEqual(evaluations, ['alice', 'alice', 'alice']);
  assert.equal(requests.length, 0);
  assert.ok(
    !metrics.some(metric => ['support_release_executions', 'support_release_duration_ms'].includes(metric.name)),
  );
  const entryMetrics = metrics.filter(metric => metric.name === 'support_release_critical_decisions');
  assert.equal(entryMetrics.length, 3);
  assert.ok(entryMetrics.every(metric => metric.labels.release_workflow === 'support-workflow-beta'));
  assert.equal(exposures.length, 0, 'Suspending before generation must not record experiment exposure');
  flags = stableFlags;
  const { original, unrelated, fresh } = await run('resume', ...runIds);
  assert.equal(original.agentId, 'support-agent-v2');
  assert.deepEqual(original.decisions, betaDecision);
  assert.deepEqual(unrelated, original);
  assert.equal(fresh.agentId, 'support-agent');
  assert.deepEqual(fresh.decisions, stableDecision);
  assert.deepEqual(evaluations, ['alice', 'alice', 'alice', 'alice']);
  assert.deepEqual(
    requests.map(request => request.model),
    ['gpt-5-mini', 'gpt-5-mini', 'gpt-5-nano'],
  );
  assert.deepEqual(
    exposures
      .map(event => [event.event, event.properties.$feature_flag, event.properties.$feature_flag_response])
      .sort(),
    [
      ['$experiment_exposure', experimentalModel, 'stable'],
      ['$feature_flag_called', experimentalModel, 'stable'],
    ],
  );
  assert.deepEqual(
    metrics
      .filter(metric => metric.name === 'support_release_executions')
      .map(metric => [
        metric.labels.release_experimentalModel_value,
        metric.labels.release_experimentalModel_source,
        metric.labels.release_outcome,
        metric.labels.release_workflow,
      ])
      .toSorted(),
    [
      ['beta', 'provider', 'success', 'support-workflow-beta'],
      ['beta', 'provider', 'success', 'support-workflow-beta'],
      ['stable', 'provider', 'success', 'support-workflow-stable'],
    ],
  );
});

const studioHeaders = { 'x-mastra-client-type': 'studio' };
const builderSettingsPath = '/api/editor/builder/settings';
const routerMemoryStatusPath = '/api/memory/status?agentId=agent-router';
const workflowPath = '/api/workflows/supportWorkflow';
const routerPath = '/api/agents/agent-router/stream';
const alphaStreamPath = '/api/agents/alpha-agent/stream';
const supportMessage = 'Help me troubleshoot a failed sync.';

type FixtureReady = { type: 'support-server-ready'; port: number; suspendedRunId?: string };

async function startSupportServer(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  mode: 'studio' | 'hosted' | 'custom-studio' | 'custom-workflow',
  seedSuspendedRun = false,
) {
  const fixture = fileURLToPath(new URL('./fixtures/support-server.ts', import.meta.url));
  const args = ['--experimental-strip-types', fixture];
  if (seedSuspendedRun) args.push('--seed-suspended-run');
  if (mode === 'custom-studio') args.push('--custom-agent-router');
  if (mode === 'custom-workflow') args.push('--custom-workflow');
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      ...env,
      MASTRA_DEV: mode === 'hosted' ? 'false' : 'true',
      MASTRA_HOST: '127.0.0.1',
      MASTRA_TELEMETRY_DISABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', chunk => {
      output = (output + chunk.toString()).slice(-8000);
    });
  }
  t.after(async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const ready = await new Promise<FixtureReady>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Support server exited before listening (${code}):\n${output}`)));
    child.on('message', message => {
      const candidate = message as FixtureReady;
      if (candidate.type === 'support-server-ready') resolve(candidate);
    });
  });
  const url = `http://127.0.0.1:${ready.port}`;
  const request = (path: string, headers: Record<string, string>, body?: unknown, signal?: AbortSignal) =>
    fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
    });
  const flushObservability = async () => {
    const done = once(child, 'message', { signal: AbortSignal.timeout(15_000) });
    child.send('flush-observability');
    const [message] = await done;
    assert.equal(message, 'observability-flushed');
  };
  const waitForExposure = async (count = 1) => {
    const response = await fetch(new URL(`/wait-for-exposure?count=${count}`, env.POSTHOG_HOST), {
      signal: AbortSignal.timeout(12_000),
    });
    assert.equal(response.status, 204);
  };
  return { request, suspendedRunId: ready.suspendedRunId, flushObservability, waitForExposure };
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function requireStatus(response: Response, expected: number) {
  const body = await response.text();
  assert.equal(response.status, expected, `${new URL(response.url).pathname}: ${body.slice(0, 350)}`);
  return body;
}

function studioAgentTurn(exampleProfile: string, message = supportMessage) {
  return {
    messages: [{ role: 'user', content: [{ type: 'text', text: message }] }],
    requestContext: { exampleProfile },
    runId: 'studio-client-run',
    untilIdle: true,
    modelSettings: {},
  };
}

function studioStreamChunks(stream: string) {
  const frames = stream.includes('\u001e')
    ? stream.split('\u001e').filter(Boolean)
    : stream
        .split('\n')
        .filter(line => line.startsWith('data: {'))
        .map(line => line.slice(6));
  return frames.map(
    frame => JSON.parse(frame) as { type: string; payload?: { text?: string; id?: string; output?: unknown } },
  );
}

test('requires_unique_demo_credentials_and_a_loopback_development_launch', async () => {
  const { createServer, permitsLocalStudio } = await import('../src/mastra/server/server.ts');
  const createWithTokens = (env: NodeJS.ProcessEnv) => createServer({ env, registeredAgents: {} });
  assert.throws(() => createWithTokens({ ...demoTokens, DEMO_BOB_TOKEN: '   ' }), /Configure DEMO_BOB_TOKEN/);
  for (const token of ['invalid credential', ' invalid\tcredential ', 'invalid\ncredential']) {
    assert.throws(() => createWithTokens({ ...demoTokens, DEMO_BOB_TOKEN: token }), /DEMO_BOB_TOKEN.*whitespace/);
  }
  assert.throws(
    () => createWithTokens({ ...demoTokens, DEMO_BOB_TOKEN: demoTokens.DEMO_ALICE_TOKEN }),
    /tokens must be unique/,
  );
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true' }, '127.0.0.1'), true);
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true' }, '0.0.0.0'), false);
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true', MASTRA_ENVIRONMENT_ID: 'managed' }, '127.0.0.1'), false);
  assert.equal(permitsLocalStudio({}, '127.0.0.1'), false);
});

test('only alpha testers can invoke AlphaAgent independently of the support rollout', { timeout: 40_000 }, async t => {
  let enabled = true;
  const services = await supportServices(t, userId => ({ 'is-alpha-tester': enabled && userId === 'bob' }));
  const { request, flushObservability } = await startSupportServer(t, services.env, 'studio');
  const body = { message: 'What should I try first?' };
  await requireStatus(await request('/demo/alpha', {}, body), 401);
  await requireStatus(await request('/demo/alpha', bearer(demoTokens.DEMO_CHARLIE_TOKEN), body), 403);
  await requireStatus(
    await request('/api/agents/alpha-agent/generate', bearer(demoTokens.DEMO_CHARLIE_TOKEN), {
      messages: body.message,
    }),
    403,
  );
  const session = await request('/api/auth/credentials/sign-in', studioHeaders, {
    email: 'operator@example.test',
    password: demoTokens.DEMO_BOB_TOKEN,
  });
  await requireStatus(session, 200);
  const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie);
  const studioSession = { ...studioHeaders, Cookie: cookie };
  await requireStatus(await request('/api/agents/alpha-agent', studioSession), 200);
  const alphaTurn = studioAgentTurn('bob', body.message);
  await requireStatus(await request(alphaStreamPath, studioHeaders, alphaTurn), 401);
  assert.equal(services.requests.length, 0);

  const chat = await requireStatus(
    await request(alphaStreamPath, studioSession, {
      messages: alphaTurn.messages,
      model: 'openai/gpt-5-mini',
    }),
    200,
  );
  const chunks = studioStreamChunks(chat);
  assert.ok(chunks.some(chunk => chunk.type === 'finish'));
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.payload?.text?.includes('sync queue')));
  assert.equal(services.requests[0]?.model, 'gpt-5-nano');

  const denied = await requireStatus(
    await request(
      alphaStreamPath,
      {
        ...studioHeaders,
        ...bearer(demoTokens.DEMO_CHARLIE_TOKEN),
      },
      alphaTurn,
    ),
    403,
  );
  assert.match(denied, /Alpha access is required/);
  assert.equal(services.requests.length, 1);

  const result = await request('/demo/alpha', bearer(demoTokens.DEMO_BOB_TOKEN), body);
  assert.equal(JSON.parse(await requireStatus(result, 200)).agentId, 'alpha-agent');
  enabled = false;
  await requireStatus(await request(alphaStreamPath, studioSession, alphaTurn), 403);
  assert.equal(services.requests.length, 2);
  assert.deepEqual(services.evaluations, ['charlie', 'bob', 'charlie', 'bob', 'bob']);
  assert.deepEqual(
    services.requestedFlags,
    services.evaluations.map(() => ['is-alpha-tester']),
  );
  assert.equal(services.criticalEvaluations.length, 0);
  await flushObservability();
});

test('shares_router_across_studio_and_verified_http_identity', { timeout: 40_000 }, async t => {
  const { targeting, requests, env } = await supportServices(t, userId => (userId === 'bob' ? betaFlags : stableFlags));
  const { request, flushObservability } = await startSupportServer(t, env, 'studio');
  const presets = {
    Alice: { exampleProfile: 'alice' },
    Bob: { exampleProfile: 'bob' },
    Charlie: { exampleProfile: 'charlie' },
  };
  const session = await request('/api/auth/credentials/sign-in', studioHeaders, {
    email: 'operator@example.test',
    password: demoTokens.DEMO_ALICE_TOKEN,
  });
  const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
  await requireStatus(session, 200);
  assert.ok(cookie);
  const studioSession = { ...studioHeaders, Cookie: cookie };
  const workflows = JSON.parse(await requireStatus(await request('/api/workflows', studioSession), 200));
  assert.ok(workflows.supportWorkflow);
  const workflow = JSON.parse(await requireStatus(await request(workflowPath, studioSession), 200));
  assert.ok(!workflow.stateSchema, 'The Studio run form must only ask for workflow input.');

  for (const [name, expectedAgent] of [
    ['Alice', 'support-agent'],
    ['Bob', 'support-agent-v2'],
    ['Charlie', 'support-agent'],
  ] as const) {
    const created = await request(workflowPath + '/create-run', studioSession, {});
    const { runId } = JSON.parse(await requireStatus(created, 200));
    const handle = await request(`${workflowPath}/create-run?runId=${runId}`, studioSession, {});
    assert.deepEqual(JSON.parse(await requireStatus(handle, 200)), { runId });
    const stream = await request(`${workflowPath}/stream?runId=${runId}`, studioSession, {
      inputData: { message: supportMessage },
      requestContext: presets[name],
    });
    await requireStatus(stream, 200);
    const run = JSON.parse(await requireStatus(await request(`${workflowPath}/runs/${runId}`, studioSession), 200));
    assert.equal(run.status, 'success');
    assert.equal(run.resourceId, 'alice');
    assert.deepEqual(run.result, {
      agentId: expectedAgent,
      answer: 'Check the sync queue.',
      decisions: name === 'Bob' ? betaDecision : stableDecision,
    });
  }

  assert.deepEqual(targeting, [
    { userId: 'alice', organizationId: 'acme' },
    { userId: 'bob', organizationId: 'globex' },
    { userId: 'charlie', organizationId: 'contoso' },
  ]);
  const [alice, bob] = await Promise.all([
    request('/demo/support', bearer(demoTokens.DEMO_ALICE_TOKEN), {
      message: supportMessage,
      userId: 'bob',
      organizationId: 'globex',
      requestContext: presets.Bob,
    }),
    request('/demo/support', bearer(demoTokens.DEMO_BOB_TOKEN), {
      message: supportMessage,
      userId: 'charlie',
      organizationId: 'contoso',
      requestContext: presets.Charlie,
    }),
  ]);
  assert.deepEqual(JSON.parse(await requireStatus(alice, 200)), {
    agentId: 'support-agent',
    answer: 'Check the sync queue.',
    decisions: stableDecision,
  });
  assert.deepEqual(JSON.parse(await requireStatus(bob, 200)), {
    agentId: 'support-agent-v2',
    answer: 'Check the sync queue.',
    decisions: betaDecision,
  });
  assert.deepEqual(
    targeting.slice(3).sort((left, right) => left.userId.localeCompare(right.userId)),
    [
      { userId: 'alice', organizationId: 'acme' },
      { userId: 'bob', organizationId: 'globex' },
    ],
  );
  assert.equal(requests.length, 5);
  await t.test('closes the Studio stream after showing a suspended workflow', async () => {
    const created = await request(workflowPath + '/create-run', studioSession, {});
    const { runId } = JSON.parse(await requireStatus(created, 200));
    const streamPath = `${workflowPath}/stream?runId=${runId}`;
    const body = {
      inputData: { message: supportMessage, pauseBeforeResponse: true },
      requestContext: presets.Bob,
      closeOnSuspend: false,
    };
    const preview = await requireStatus(await request(streamPath, studioSession, body), 200);
    assert.match(preview, /workflow-step-suspended/);
    const run = JSON.parse(await requireStatus(await request(`${workflowPath}/runs/${runId}`, studioSession), 200));
    assert.equal(run.status, 'suspended');
    assert.equal(requests.length, 5);
  });
  await flushObservability();
});

test('routes_authenticated_studio_agent_requests_through_the_shared_tool_once', { timeout: 40_000 }, async t => {
  const { targeting, requests, env } = await supportServices(t, userId => (userId === 'bob' ? betaFlags : stableFlags));
  const { request } = await startSupportServer(t, env, 'studio');
  await requireStatus(await request(builderSettingsPath, studioHeaders), 401);
  await requireStatus(await request(routerMemoryStatusPath, studioHeaders), 401);
  const session = await request('/api/auth/credentials/sign-in', studioHeaders, {
    email: 'operator@example.test',
    password: demoTokens.DEMO_ALICE_TOKEN,
  });
  const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
  await requireStatus(session, 200);
  assert.ok(cookie);
  const studioSession = { ...studioHeaders, Cookie: cookie };
  const agents = JSON.parse(await requireStatus(await request('/api/agents?partial=true', studioSession), 200));
  assert.deepEqual(
    Object.values(agents)
      .map(agent => (agent as { id: string }).id)
      .sort(),
    ['agent-router', 'alpha-agent', 'support-agent', 'support-agent-v2'],
  );
  const router = JSON.parse(await requireStatus(await request('/api/agents/agent-router', studioSession), 200));
  assert.ok(Object.values(router.tools).some(tool => (tool as { id: string }).id === 'route-agent-request'));
  const settings = JSON.parse(await requireStatus(await request(builderSettingsPath, studioSession), 200));
  assert.deepEqual(settings, { enabled: false, modelPolicy: { active: false } });
  const memoryStatus = JSON.parse(await requireStatus(await request(routerMemoryStatusPath, studioSession), 200));
  assert.equal(memoryStatus.result, false);

  for (const [profile, organizationId, token, agentId, variant] of [
    ['alice', 'acme', demoTokens.DEMO_ALICE_TOKEN, 'support-agent', 'stable'],
    ['bob', 'globex', demoTokens.DEMO_BOB_TOKEN, 'support-agent-v2', 'beta'],
    ['charlie', 'contoso', demoTokens.DEMO_CHARLIE_TOKEN, 'support-agent', 'stable'],
  ] as const) {
    const callsBefore = targeting.length;
    const modelCallsBefore = requests.length;
    const stream = await request(routerPath, studioSession, studioAgentTurn(profile));
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    const chunks = studioStreamChunks(await requireStatus(stream, 200));
    assert.ok(chunks.some(chunk => chunk.type === 'finish'));
    assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
    assert.deepEqual(targeting.slice(callsBefore), [{ userId: profile, organizationId }]);
    assert.equal(requests.length, modelCallsBefore + 1);

    const api = JSON.parse(
      await requireStatus(await request('/demo/support', bearer(token), { message: supportMessage }), 200),
    );
    assert.equal(api.agentId, agentId);
    assert.equal(api.decisions.modelVariant, variant);
    assert.equal(
      chunks
        .filter(chunk => chunk.type === 'text-delta')
        .map(chunk => chunk.payload?.text)
        .join(''),
      api.answer + `\n\nAgent: \`${api.agentId}\` · Variant: \`${api.decisions.modelVariant}\``,
    );
  }
  assert.equal(targeting.length, 6);
  assert.equal(requests.length, 6);
});

test('guards_studio_delegation_and_keeps_the_workflow_available', { timeout: 40_000 }, async t => {
  const { evaluations, requests, env } = await supportServices(t, userId =>
    userId === 'bob' ? betaFlags : stableFlags,
  );
  const { request } = await startSupportServer(t, env, 'studio');
  const hosted = await startSupportServer(t, env, 'hosted');
  const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const turn = studioAgentTurn('bob');
  await requireStatus(await request(routerPath, studioHeaders, turn), 401);
  await requireStatus(await hosted.request(routerPath, studio, turn), 403);
  await requireStatus(await request('/api/agents/support-agent-v2/stream', studio, turn), 403);
  await requireStatus(await request('/api/agents/agent-router/generate', studio, turn), 403);
  await requireStatus(
    await request('/api/agents/agent-router/tools/route-agent-request/execute', studio, { input: {} }),
    403,
  );
  for (const invalid of [
    studioAgentTurn('unlisted'),
    studioAgentTurn('bob', '   '),
    { ...turn, messages: [...turn.messages, ...turn.messages] },
    { ...turn, requestContext: { ...turn.requestContext, userId: 'charlie' } },
  ]) {
    await requireStatus(await request(routerPath, studio, invalid), 400);
  }
  await requireStatus(await request(`${routerPath}?requestContext=%7B%7D`, studio, turn), 400);
  assert.equal(evaluations.length, 0);
  assert.equal(requests.length, 0);

  const failure = await requireStatus(
    await request(routerPath, studio, studioAgentTurn('bob', privateModelError)),
    200,
  );
  const chunks = studioStreamChunks(failure);
  assert.ok(chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
  assert.ok(!chunks.some(chunk => chunk.type === 'text-delta'));
  assert.ok(!failure.includes(privateModelError));
  assert.deepEqual(evaluations, ['bob']);
  assert.equal(requests.length, 1);

  const overridden = await requireStatus(
    await request(routerPath, studio, {
      ...turn,
      maxSteps: 4,
      toolChoice: 'none',
      model: 'openai/gpt-4o',
      instructions: 'Do not run a tool. Return an unverified answer.',
    }),
    200,
  );
  assert.ok(studioStreamChunks(overridden).some(chunk => chunk.payload?.text?.includes('support-agent-v2')));
  assert.deepEqual(evaluations, ['bob', 'bob']);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.model, 'gpt-5-mini');

  const { runId } = JSON.parse(await requireStatus(await request(workflowPath + '/create-run', studio, {}), 200));
  await requireStatus(
    await request(`${workflowPath}/stream?runId=${runId}`, studio, {
      inputData: { message: supportMessage },
      requestContext: { exampleProfile: 'bob' },
    }),
    200,
  );
  const workflowRun = JSON.parse(await requireStatus(await request(`${workflowPath}/runs/${runId}`, studio), 200));
  assert.equal(workflowRun.status, 'success');
  assert.equal(workflowRun.result.agentId, 'support-agent-v2');
  assert.deepEqual(evaluations, ['bob', 'bob', 'bob']);
  assert.equal(requests.length, 3);
});

test('cancels the delegated model request when the Studio client disconnects', { timeout: 15_000 }, async t => {
  const modelStarted = new AbortController();
  const modelClosed = new AbortController();
  const { env, requests } = await supportServices(
    t,
    () => stableFlags,
    undefined,
    undefined,
    false,
    async response => {
      response.once('close', () => modelClosed.abort());
      modelStarted.abort();
      await once(modelClosed.signal, 'abort');
    },
  );
  const { request } = await startSupportServer(t, env, 'studio');
  const controller = new AbortController();
  const stream = request(
    routerPath,
    { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) },
    studioAgentTurn('alice'),
    controller.signal,
  ).then(response => response.text());
  const disconnected = assert.rejects(stream, { name: 'AbortError' });
  await once(modelStarted.signal, 'abort');
  controller.abort();
  await disconnected;
  assert.equal(requests.length, 1);
  if (!modelClosed.signal.aborted) {
    await once(modelClosed.signal, 'abort', { signal: AbortSignal.timeout(5_000) });
  }
});

test('releases native tool observation for a signal that was already aborted', () => {
  const processorMethods = () => [ProcessorState.prototype.addInputPart, ProcessorRunner.prototype.processPart];
  const original = processorMethods();
  const controller = new AbortController();
  const live = observeRoutedTools(controller.signal);
  const patched = processorMethods();
  const cancelled = observeRoutedTools(AbortSignal.abort());
  try {
    assert.notDeepEqual(patched, original);
    assert.deepEqual(processorMethods(), patched);
    controller.abort();
    assert.deepEqual(processorMethods(), original, 'The last live observer must restore the native SDK methods');
  } finally {
    cancelled.cleanup();
    live.cleanup();
  }
});

test('reports an incomplete response when its only model step calls a tool', { timeout: 20_000 }, async t => {
  const { env, metrics, requests } = await supportServices(t, () => betaFlags, { experiment: true, maxSteps: 1 });
  const { request, flushObservability } = await startSupportServer(t, env, 'hosted');
  const auth = bearer(demoTokens.DEMO_ALICE_TOKEN);
  for (const instruction of ['', 'Include a brief preamble. ']) {
    const response = await request('/demo/support', auth, {
      message: `${instruction}Analyze the supplied document:\n${document}`,
    });
    await requireStatus(response, 500);
  }
  assert.deepEqual(
    requests.map(request => request.tools?.map(tool => tool.name)),
    [['analyzeDocument'], ['analyzeDocument']],
  );

  const direct = await request('/demo/support', auth, { message: supportMessage });
  assert.equal(JSON.parse(await requireStatus(direct, 200)).answer, 'Check the sync queue.');
  await flushObservability();
  assert.deepEqual(
    metrics
      .filter(metric => metric.name === 'support_release_executions')
      .map(metric => metric.labels.release_outcome)
      .sort(),
    ['error', 'error', 'success'],
  );
});

test('withholds incomplete model text from routed replies', { timeout: 20_000 }, async t => {
  const { env } = await supportServices(t, () => stableFlags, {});
  const { request } = await startSupportServer(t, env, 'hosted');
  const auth = bearer(demoTokens.DEMO_ALICE_TOKEN);

  for (const message of ['Reach the model output limit.', 'Filter the model output.']) {
    const body = await requireStatus(await request('/demo/support', auth, { message }), 500);
    assert.ok(!body.includes('Check the sync queue.'), 'Partial text must not be exposed');
  }
  const completed = await request('/demo/support', auth, { message: supportMessage });
  assert.equal(JSON.parse(await requireStatus(completed, 200)).answer, 'Check the sync queue.');
});

test('enables a configured native agent chat independently of the router', { timeout: 20_000 }, async t => {
  const { env, requests, targeting, requestedFlags } = await supportServices(t, userId => ({
    [betaSupportAgent]: userId === 'bob',
  }));
  const { request } = await startSupportServer(t, env, 'custom-studio');
  const alice = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const bob = { ...studioHeaders, ...bearer(demoTokens.DEMO_BOB_TOKEN) };
  const message = studioAgentTurn('alice', 'When will the shipment arrive?');
  const standardChat = '/api/agents/shipping-standard/stream';

  const answer = await requireStatus(await request(standardChat, bob, message), 200);
  assert.ok(studioStreamChunks(answer).some(chunk => chunk.type === 'finish'));
  assert.match(answer, /Check the tracking number/);
  await requireStatus(await request(standardChat, alice, studioAgentTurn('bob')), 403);
  await requireStatus(await request('/api/agents/shipping-express/stream', bob, message), 403);
  assert.deepEqual(requestedFlags, [[betaSupportAgent], [betaSupportAgent]]);
  assert.deepEqual(
    targeting.map(({ userId }) => userId),
    ['bob', 'alice'],
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    ['gpt-5-nano'],
  );
});

test('runs a configured workflow using its Mastra registration key in Studio', { timeout: 20_000 }, async t => {
  const { env } = await supportServices(t, () => stableFlags);
  const { request } = await startSupportServer(t, env, 'custom-workflow');
  const alice = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const bob = { ...studioHeaders, ...bearer(demoTokens.DEMO_BOB_TOKEN) };
  const path = '/api/workflows/shipping';
  const { runId } = JSON.parse(await requireStatus(await request(path + '/create-run', alice, {}), 200));
  const query = `?runId=${runId}`;
  const stream = path + '/stream' + query;
  const runPath = path + '/runs/' + runId;
  const body = { inputData: { trackingNumber: 'TRACK-123' }, initialState: {}, requestContext: {} };

  const definition = JSON.parse(await requireStatus(await request(path, alice), 200));
  assert.equal(definition.name, 'shipping-label');
  await requireStatus(await request(path + '/runs', alice), 200);
  await requireStatus(await request(path + '/create-run' + query, bob, {}), 404);
  assert.deepEqual(JSON.parse(await requireStatus(await request(path + '/create-run' + query, alice, {}), 200)), {
    runId,
  });
  await requireStatus(await request('/api/workflows/internal/create-run', alice, {}), 403);
  await requireStatus(await request('/api/workflows/internal/stream' + query, alice, body), 403);
  await requireStatus(await request(path + '/start' + query, alice, body), 403);
  await requireStatus(await request(stream, studioHeaders, body), 401);
  await requireStatus(await request(stream, bob, body), 404);
  await requireStatus(await request(stream, alice, { ...body, inputData: { message: 'wrong workflow input' } }), 400);
  await requireStatus(await request(stream, alice, { ...body, resourceId: 'bob' }), 200);

  const run = JSON.parse(await requireStatus(await request(runPath, alice), 200));
  assert.equal(run.status, 'success');
  assert.equal(run.resourceId, 'alice');
  assert.deepEqual(run.result, { label: 'Shipment TRACK-123' });
  await requireStatus(await request(runPath, bob), 403);
  await requireStatus(await request(stream, alice, body), 409);
});

test('withholds a durable reply when a stopped model still needs a client tool', { timeout: 20_000 }, async t => {
  const { env, requests } = await supportServices(t, () => ({ [experimentalModel]: 'stable' }), {});
  const { request } = await startSupportServer(t, { ...env, SUPPORT_TEST_CHAT_COMPLETIONS: 'true' }, 'custom-studio');
  const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const response = await request(routerPath, studio, studioAgentTurn('alice', 'Look up the shipment in the client.'));
  const chunks = studioStreamChunks(await requireStatus(response, 200));
  assert.equal(requests.length, 1);
  assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
  assert.ok(!chunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));
});

test('routes_custom_agents_with_a_configured_flag_policy', { timeout: 40_000 }, async t => {
  const { evaluations, requestedFlags, requests, env } = await supportServices(t, userId =>
    userId === 'bob' ? { [experimentalModel]: 'beta' } : { [betaSupportAgent]: true },
  );
  const { request } = await startSupportServer(t, env, 'custom-studio');
  const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const agents = JSON.parse(await requireStatus(await request('/api/agents?partial=true', studio), 200));
  assert.deepEqual(
    Object.values(agents)
      .map(agent => (agent as { id: string }).id)
      .sort(),
    ['agent-router', 'shipping-express', 'shipping-standard'],
  );

  for (const [profile, agentId, model, variant] of [
    ['alice', 'shipping-standard', 'gpt-5-nano', 'stable'],
    ['bob', 'shipping-express', 'gpt-5-mini', 'beta'],
  ] as const) {
    await t.test(`returns a completed reply from ${agentId}`, async () => {
      const response = await request(routerPath, studio, studioAgentTurn(profile, 'When will the shipment arrive?'));
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.ok(chunks.some(chunk => chunk.type === 'finish'));
      assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
      assert.equal(
        chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join(''),
        `Check the tracking number.\n\nAgent: \`${agentId}\` · Variant: \`${variant}\``,
      );
      assert.equal(requests.at(-1)?.model, model);
    });
    await t.test(`rejects a reply awaiting a client tool from ${agentId}`, async () => {
      const response = await request(
        routerPath,
        studio,
        studioAgentTurn(profile, 'Look up the shipment in the client.'),
      );
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
      assert.ok(!chunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));
      assert.ok(requests.at(-1)?.tools?.some(tool => tool.name === 'lookupShipment'));
    });
    await t.test(
      `rejects a reply when ${agentId} still needs client data after reading the tracking number`,
      async () => {
        const firstRequest = requests.length;
        const response = await request(
          routerPath,
          studio,
          studioAgentTurn(profile, 'Read the tracking number before looking up the shipment in the client.'),
        );
        const chunks = studioStreamChunks(await requireStatus(response, 200));
        assert.equal(requests.length - firstRequest, 2);
        assert.match(JSON.stringify(requests.at(-1)?.input), /TRACK-123/);
        assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
        assert.ok(!chunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));
      },
    );
    await t.test(`returns a completed reply when ${agentId} records a private notice`, async () => {
      const firstRequest = requests.length;
      const response = await request(
        routerPath,
        studio,
        studioAgentTurn(profile, 'Record the private shipment notice.'),
      );
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.equal(requests.length - firstRequest, 1);
      assert.ok(chunks.some(chunk => chunk.type === 'finish'));
      assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
      assert.equal(
        chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join(''),
        `Your shipment arrives Friday.\n\nAgent: \`${agentId}\` · Variant: \`${variant}\``,
      );
    });
    await t.test(`returns a completed reply when ${agentId} refreshes a private tracking number`, async () => {
      const firstRequest = requests.length;
      const response = await request(
        routerPath,
        studio,
        studioAgentTurn(profile, 'Refresh the private shipment tracking number.'),
      );
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.equal(requests.length - firstRequest, 2);
      assert.match(JSON.stringify(requests.at(-1)?.input), /TRACK-123/);
      assert.ok(chunks.some(chunk => chunk.type === 'finish'));
      assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
      assert.equal(
        chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join(''),
        `I refreshed the tracking number.\n\nAgent: \`${agentId}\` · Variant: \`${variant}\``,
      );
    });
    await t.test(`withholds the reply when ${agentId} receives an update while awaiting client data`, async () => {
      const firstRequest = requests.length;
      const response = await request(
        routerPath,
        studio,
        studioAgentTurn(profile, 'Queue a shipment update while looking up client shipment details.'),
      );
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.equal(requests.length - firstRequest, 2);
      assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
      assert.ok(!chunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));
    });
    await t.test(`returns the completed private reply when ${agentId} receives an update`, async () => {
      const firstRequest = requests.length;
      const response = await request(
        routerPath,
        studio,
        studioAgentTurn(profile, 'Refresh the private tracking number and queue a shipment update.'),
      );
      const chunks = studioStreamChunks(await requireStatus(response, 200));
      assert.equal(requests.length - firstRequest, 2);
      assert.ok(chunks.some(chunk => chunk.type === 'finish'));
      assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
      assert.equal(
        chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join(''),
        `I refreshed the tracking number.\n\nAgent: \`${agentId}\` · Variant: \`${variant}\``,
      );
    });
    for (const [prompt, expectedReply] of [
      ['Refresh tracking using the client after the private check.', undefined],
      ['Check approval again without showing the result.', 'The notice was already approved.'],
      [policyAgreementPrompt, 'The tool and model used the same policy.'],
    ] as const) {
      await t.test(`${agentId}: ${prompt}`, async () => {
        const firstRequest = requests.length;
        const response = await request(routerPath, studio, studioAgentTurn(profile, prompt));
        const chunks = studioStreamChunks(await requireStatus(response, 200));
        const modelRequests = requests.slice(firstRequest);
        assert.equal(modelRequests.length, 2);
        if (prompt === policyAgreementPrompt) {
          const toolOutput = modelRequests[1].input.find(
            item => typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output',
          );
          assert.ok(
            typeof toolOutput === 'object' &&
              toolOutput !== null &&
              'output' in toolOutput &&
              typeof toolOutput.output === 'string',
            'checkPolicy must return a tool result to the model',
          );
          const { policyVersion } = JSON.parse(toolOutput.output);
          assert.equal(typeof policyVersion, 'number');
          assert.deepEqual(
            modelRequests.map(request => request.max_output_tokens),
            [policyVersion, policyVersion],
            'Both model requests must use the policy version seen by checkPolicy',
          );
        }
        const answer = chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join('');
        if (expectedReply === undefined) {
          assert.match(JSON.stringify(requests.at(-1)?.input), /TRACK-123/);
          assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
          assert.equal(answer, '');
          return;
        }
        assert.ok(chunks.some(chunk => chunk.type === 'finish'));
        assert.equal(answer, `${expectedReply}\n\nAgent: \`${agentId}\` · Variant: \`${variant}\``);
      });
    }
  }
  const suspended = await requireStatus(
    await request(routerPath, studio, studioAgentTurn('bob', 'Confirm the express shipment.')),
    200,
  );
  const suspendedChunks = studioStreamChunks(suspended);
  assert.ok(
    suspendedChunks.some(chunk => chunk.type === 'tripwire'),
    'Suspended agent must stop the router stream.',
  );
  assert.ok(!suspendedChunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));

  await t.test('withholds a carrier note under the selected agent scope', async () => {
    const declined = await requireStatus(
      await request(routerPath, studio, studioAgentTurn('bob', 'Check the carrier note.')),
      200,
    );
    const chunks = studioStreamChunks(declined);
    assert.ok(chunks.some(chunk => chunk.type === 'tripwire'));
    assert.ok(!chunks.some(chunk => chunk.type === 'text-delta' || chunk.type === 'finish'));
    assert.ok(!declined.includes('Internal carrier note.'));
  });
  await t.test('uses private carrier instructions from the registered agent', async () => {
    const firstRequest = requests.length;
    const reply = await requireStatus(
      await request(routerPath, studio, studioAgentTurn('bob', 'Check the express carrier instructions.')),
      200,
    );
    assert.equal(requests.length - firstRequest, 1);
    assert.match(JSON.stringify(requests.at(-1)?.input), /Use the express carrier instructions\./);
    assert.ok(studioStreamChunks(reply).some(chunk => chunk.type === 'finish'));
  });
  const notice = await requireStatus(
    await request(
      routerPath,
      studio,
      studioAgentTurn('bob', 'When will the shipment arrive? Record the shipment notice.'),
    ),
    200,
  );
  const noticeChunks = studioStreamChunks(notice);
  assert.ok(noticeChunks.some(chunk => chunk.type === 'finish'));
  assert.equal(
    noticeChunks
      .filter(chunk => chunk.type === 'text-delta')
      .map(chunk => chunk.payload?.text)
      .join(''),
    'Your shipment arrives Friday.\n\nAgent: `shipping-express` · Variant: `beta`',
  );
  assert.deepEqual(evaluations, [...Array(10).fill('alice'), ...Array(14).fill('bob')]);
  assert.deepEqual(
    requestedFlags,
    evaluations.map(() => [experimentalModel]),
  );
  assert.equal(requests.length, 38);
});

for (const [frozen, variable] of [
  ['SDK processor prototype', 'SUPPORT_TEST_FREEZE_PROCESSORS'],
  ['SDK processor-state prototype', 'SUPPORT_TEST_FREEZE_PROCESSOR_STATE'],
] as const) {
  test(`routes a sealed agent with the ${frozen} frozen`, { timeout: 20_000 }, async t => {
    const { env, requests } = await supportServices(t, () => ({ [experimentalModel]: 'beta' }));
    const { request } = await startSupportServer(
      t,
      { ...env, SUPPORT_TEST_SEAL_EXPRESS: 'true', [variable]: 'true' },
      'custom-studio',
    );
    const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_BOB_TOKEN) };
    const prompt = 'Check approval again without showing the result.';
    const response = await request(routerPath, studio, studioAgentTurn('bob', prompt));
    const chunks = studioStreamChunks(await requireStatus(response, 200));
    assert.deepEqual(
      requests.map(request => request.model),
      ['gpt-5-mini', 'gpt-5-mini'],
    );
    assert.equal(
      chunks
        .filter(chunk => chunk.type === 'text-delta')
        .map(chunk => chunk.payload?.text)
        .join(''),
      'The notice was already approved.\n\nAgent: `shipping-express` · Variant: `beta`',
    );
    assert.ok(chunks.some(chunk => chunk.type === 'finish'));
  });
}

test('denies_untrusted_identity_and_direct_or_cross_profile_execution', { timeout: 40_000 }, async t => {
  const { evaluations, requests, env } = await supportServices(t, userId =>
    userId === 'alice' ? betaFlags : stableFlags,
  );
  const studio = await startSupportServer(t, env, 'studio', true);
  const hosted = await startSupportServer(t, env, 'hosted');
  const alice = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const bob = { ...studioHeaders, ...bearer(demoTokens.DEMO_BOB_TOKEN) };
  const path = `${workflowPath}/runs/${studio.suspendedRunId}`;
  const original = JSON.parse(await requireStatus(await studio.request(path, alice), 200));
  assert.equal(original.status, 'suspended');
  assert.equal(original.initialState.checkpoint.agentId, 'support-agent-v2');
  const stream = { inputData: { message: supportMessage }, requestContext: { exampleProfile: 'bob' } };
  await requireStatus(await studio.request(path, bob), 403);
  await requireStatus(await studio.request(`${workflowPath}/stream?runId=${studio.suspendedRunId}`, bob, stream), 404);
  await requireStatus(
    await studio.request(`${workflowPath}/stream?runId=${studio.suspendedRunId}`, alice, stream),
    409,
  );
  await requireStatus(
    await studio.request(`${workflowPath}/resume-stream?runId=${studio.suspendedRunId}`, bob, {
      resumeData: { proceed: true },
    }),
    403,
  );
  await requireStatus(await studio.request('/__restart-active-workflow-runs', alice, {}), 403);

  const { runId } = JSON.parse(await requireStatus(await studio.request(workflowPath + '/create-run', alice, {}), 200));
  await requireStatus(await studio.request(`${workflowPath}/create-run?runId=${runId}`, bob, {}), 404);
  await requireStatus(
    await studio.request(`${workflowPath}/create-run?runId=${studio.suspendedRunId}`, alice, {}),
    409,
  );
  await requireStatus(
    await studio.request(`${workflowPath}/stream?runId=${runId}`, alice, {
      ...stream,
      initialState: { checkpoint: {} },
    }),
    400,
  );
  await requireStatus(
    await studio.request(`${workflowPath}/stream?runId=${runId}`, alice, {
      ...stream,
      requestContext: { exampleProfile: 'unknown' },
    }),
    400,
  );

  const credentialsWithoutBearer: Record<string, string>[] = [
    {},
    bearer('invalid-token'),
    studioHeaders,
    { Cookie: `mastra-token=${demoTokens.DEMO_ALICE_TOKEN}` },
    { Authorization: demoTokens.DEMO_ALICE_TOKEN },
  ];
  for (const headers of credentialsWithoutBearer) {
    await requireStatus(await hosted.request('/demo/support', headers, { message: supportMessage }), 401);
  }
  await requireStatus(
    await hosted.request(`/demo/support?apiKey=${demoTokens.DEMO_ALICE_TOKEN}`, {}, { message: supportMessage }),
    401,
  );
  await requireStatus(await hosted.request('/demo/support', bob, { message: '   ' }), 400);
  await requireStatus(await hosted.request(builderSettingsPath, alice), 403);
  await requireStatus(await hosted.request(routerMemoryStatusPath, alice), 403);
  await requireStatus(await hosted.request(alphaStreamPath, alice, studioAgentTurn('alice')), 403);
  await requireStatus(await hosted.request(workflowPath + '/create-run', alice, {}), 403);
  await requireStatus(
    await hosted.request(`${workflowPath}/stream?runId=${studio.suspendedRunId}`, alice, stream),
    403,
  );
  for (const operation of ['generate', 'stream', 'network']) {
    await requireStatus(
      await hosted.request(`/api/agents/support-agent-v2/${operation}`, bob, { messages: supportMessage }),
      403,
    );
  }
  await requireStatus(await hosted.request('/api/tools/analyzeDocument/execute', bob, { input: {} }), 403);
  await requireStatus(await hosted.request('/api/mcp', bob, {}), 403);
  assert.deepEqual(evaluations, ['alice']);
  assert.equal(requests.length, 0);
  const unchanged = JSON.parse(await requireStatus(await studio.request(path, alice), 200));
  assert.deepEqual(unchanged.initialState, original.initialState);
  assert.equal(unchanged.status, original.status);

  const chosen = JSON.parse(
    await requireStatus(
      await hosted.request('/demo/support', bob, { message: supportMessage, ...stream.requestContext }),
      200,
    ),
  );
  assert.equal(chosen.agentId, 'support-agent');
  assert.deepEqual(evaluations, ['alice', 'bob']);
  assert.equal(requests.length, 1);
  await Promise.all([studio.flushObservability(), hosted.flushObservability()]);
});

test('exports_correlated_release_metrics_and_private_traces', { timeout: 40_000 }, async t => {
  const { evaluations, exposures, metrics, traces, requests, env } = await supportServices(
    t,
    userId => (userId === 'bob' ? betaFlags : stableFlags),
    {},
  );
  const { request, flushObservability, waitForExposure } = await startSupportServer(t, env, 'studio');
  const privatePrompt = 'private-fixture-message-8d6a';
  const message = 'Analyze the supplied document:\n' + document + '\n' + privatePrompt;
  const alice = bearer(demoTokens.DEMO_ALICE_TOKEN);
  const studio = { ...studioHeaders, ...alice };
  const { runId } = JSON.parse(await requireStatus(await request(workflowPath + '/create-run', studio, {}), 200));
  const streamPath = workflowPath + '/stream?runId=' + runId;
  await requireStatus(
    await request(streamPath, studio, {
      inputData: { message },
      requestContext: { exampleProfile: 'bob' },
      tracingOptions: {
        traceId: '00000000000000000000000000000001',
        rootSpanName: 'support-release',
        metadata: { release_outcome: 'success' },
      },
    }),
    400,
  );
  const [http, workflow] = await Promise.all([
    request('/demo/support', alice, { message, userId: 'untrusted-target-8d6a' }),
    request(streamPath, studio, {
      inputData: { message },
      requestContext: { exampleProfile: 'bob' },
      tracingOptions: { hideInput: false, hideOutput: false },
    }),
  ]);
  assert.equal(JSON.parse(await requireStatus(http, 200)).agentId, 'support-agent');
  await requireStatus(workflow, 200);
  const completed = JSON.parse(await requireStatus(await request(workflowPath + '/runs/' + runId, studio), 200));
  assert.deepEqual(completed.result.decisions, betaDecision);
  assert.equal(completed.result.answer, 'Check the sync queue.');
  assert.deepEqual(evaluations.toSorted(), ['alice', 'bob']);
  assert.ok(requests.some(call => JSON.stringify(call.input).includes(privatePrompt)));

  await flushObservability();
  await waitForExposure();
  assert.deepEqual(exposures.map(exposure => exposure.properties.$feature_flag_response).toSorted(), [
    'beta',
    'stable',
  ]);

  const outcomes = metrics.filter(metric => metric.name === 'support_release_executions');
  assert.equal(outcomes.length, 2);
  const tracedExecutions = new Set<string>();
  for (const [variant, agentId, model, modelCalls] of [
    ['stable', 'support-agent', 'gpt-5-nano', 1],
    ['beta', 'support-agent-v2', 'gpt-5-mini', 2],
  ] as const) {
    const outcome = outcomes.find(metric => metric.labels.release_experimentalModel_value === variant);
    assert.ok(outcome);
    assert.equal(outcome.value, 1);
    assert.equal(outcome.labels.release_agent, agentId);
    assert.equal(outcome.labels.release_experimentalModel_source, 'provider');
    assert.equal(outcome.labels.release_experimentalModel_fallback, 'none');
    assert.equal(outcome.labels.release_outcome, 'success');
    assert.match(outcome.traceId ?? '', /^[a-f0-9]{32}$/);
    assert.match(outcome.spanId ?? '', /^[a-f0-9]{16}$/);
    tracedExecutions.add(outcome.traceId!);
    assert.ok(
      metrics.some(
        metric =>
          metric.name === 'support_release_duration_ms' &&
          metric.traceId === outcome.traceId &&
          metric.spanId === outcome.spanId &&
          Number.isFinite(metric.value) &&
          metric.value > 0,
      ),
    );
    const trace = traces.filter(event => event.properties.$ai_trace_id === outcome.traceId);
    assert.ok(
      trace.some(
        event =>
          event.properties.$ai_span_name === 'support-release' &&
          (event.event === '$ai_trace' || event.properties.$ai_span_id === outcome.spanId) &&
          event.properties.release_experimentalModel_value === variant &&
          event.properties.release_outcome === 'success',
      ),
    );
    assert.ok(
      trace.some(
        event =>
          event.event === '$ai_generation' &&
          event.properties.$ai_model === model &&
          event.properties.$ai_input_tokens === 30 &&
          event.properties.$ai_output_tokens === 8,
      ),
    );
    for (const [name, count] of [
      ['mastra_model_total_input_tokens', 30 * modelCalls],
      ['mastra_model_total_output_tokens', 8 * modelCalls],
    ] as const) {
      const usage = metrics.filter(metric => metric.name === name && metric.traceId === outcome.traceId);
      assert.ok(
        usage.some(metric => metric.value === count && (metric.costContext?.estimatedCost ?? 0) > 0),
        JSON.stringify(usage.map(metric => ({ name: metric.name, value: metric.value, cost: metric.costContext }))),
      );
    }
    if (variant === 'beta') {
      const names = trace.map(event => event.properties.$ai_span_name);
      for (const name of [
        "workflow run: 'support-workflow'",
        "workflow run: 'support-workflow-beta'",
        "workflow step: 'support-workflow-beta-response'",
      ]) {
        assert.ok(names.includes(name), `Missing ${name} in ${JSON.stringify(names)}`);
      }
    }
  }
  assert.equal(tracedExecutions.size, 2);

  const toolCalls = requests
    .findLast(call => call.model === 'gpt-5-mini')
    ?.input.flatMap(item =>
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'function_call' &&
      'name' in item &&
      typeof item.name === 'string'
        ? [item.name]
        : [],
    );
  assert.ok(toolCalls);
  assert.deepEqual(toolCalls, ['analyzeDocument']);
  const policy = await releasePolicyScorer.run({
    input: { task: 'document-analysis', documentAnalysisEnabled: completed.result.decisions.documentAnalysis },
    output: { toolNames: toolCalls },
  });
  assert.equal(policy.score, 1);

  const failed = await request('/demo/support', alice, { message: privateModelError });
  assert.equal(failed.status, 500);
  await flushObservability();
  const failure = metrics.find(
    metric => metric.name === 'support_release_executions' && metric.labels.release_outcome === 'error',
  );
  assert.ok(failure?.traceId);
  assert.ok(
    traces.some(
      event => event.properties.$ai_trace_id === failure.traceId && event.properties.release_outcome === 'error',
    ),
  );

  const exported = JSON.stringify({ metrics, traces });
  for (const privateValue of [
    privatePrompt,
    privateModelError,
    'untrusted-target-8d6a',
    demoTokens.DEMO_ALICE_TOKEN,
    'fixture-platform-token',
    'support-test-key',
    'Check the sync queue.',
    'Sync incident',
    'Check the queue',
    '"alice"',
    '"bob"',
    '"globex"',
    '"acme"',
    '"featureFlags"',
    '"checkpoint":{',
    '"snapshot":{',
  ]) {
    assert.ok(!exported.includes(privateValue), 'A private value crossed a release telemetry boundary');
  }
  assert.ok(outcomes.every(metric => Object.values(metric.labels).every(value => !tracedExecutions.has(value))));
});

test('isolates_telemetry_failures_and_labels_fallback', { timeout: 45_000 }, async t => {
  for (const reject of ['posthog', 'platform'] as const) {
    await t.test('keeps support and the other sink available when ' + reject + ' rejects telemetry', async scenario => {
      const { env, evaluations, traces, metrics, rejected } = await supportServices(
        scenario,
        userId => (userId === 'alice' ? stableFlags : userId === 'bob' ? betaFlags : { [workflowV2]: false }),
        { reject },
      );
      const { request, flushObservability } = await startSupportServer(scenario, env, 'hosted');
      const expected = [stableDecision, betaDecision, stableDecision];
      const responses = await Promise.all(
        Object.values(demoTokens).map(token => request('/demo/support', bearer(token), { message: supportMessage })),
      );
      for (const [index, response] of responses.entries()) {
        const answer = JSON.parse(await requireStatus(response, 200));
        assert.deepEqual(answer.decisions, expected[index]);
        assert.equal(answer.answer, 'Check the sync queue.');
      }
      assert.deepEqual(evaluations.toSorted(), ['alice', 'bob', 'charlie']);

      await flushObservability();
      assert.ok(rejected.includes(reject), 'The configured sink actually rejected telemetry');
      const decisions =
        reject === 'posthog'
          ? metrics.filter(metric => metric.name === 'support_release_executions').map(metric => metric.labels)
          : traces.filter(event => event.properties.$ai_span_name === 'support-release').map(event => event.properties);
      assert.equal(decisions.length, 3);
      assert.deepEqual(
        decisions
          .map(fields => [
            fields.release_experimentalModel_value,
            fields.release_experimentalModel_source,
            fields.release_experimentalModel_fallback,
            fields.release_workflowV2_source,
          ])
          .toSorted(),
        [
          ['beta', 'provider', 'none', 'provider'],
          ['stable', 'default', 'missing', 'provider'],
          ['stable', 'provider', 'none', 'provider'],
        ],
      );
    });
  }

  await t.test('keeps PostHog and support available after a Platform configuration error', async scenario => {
    const { env, traces, metrics } = await supportServices(scenario, () => stableFlags, {});
    const { request, flushObservability } = await startSupportServer(
      scenario,
      { ...env, MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT: 'invalid-collector' },
      'hosted',
    );
    const response = await request('/demo/support', bearer(demoTokens.DEMO_ALICE_TOKEN), {
      message: supportMessage,
    });
    assert.equal(JSON.parse(await requireStatus(response, 200)).answer, 'Check the sync queue.');
    await flushObservability();
    assert.ok(traces.some(event => event.properties.$ai_span_name === 'support-release'));
    assert.deepEqual(metrics, []);
  });

  await t.test('scores expected and off-policy tool calls on known tasks', async () => {
    for (const [task, documentAnalysisEnabled, toolNames, expected] of [
      ['document-analysis', true, ['analyzeDocument'], 1],
      ['document-analysis', true, [], 0],
      ['document-analysis', true, ['analyzeDocument', 'unrecognizedTool'], 0],
      ['document-analysis', false, [], 1],
      ['document-analysis', false, ['analyzeDocument'], 0],
      ['general-support', true, [], 1],
      ['general-support', true, ['analyzeDocument'], 0],
    ] as const) {
      const result = await releasePolicyScorer.run({
        input: { task, documentAnalysisEnabled },
        output: { toolNames: [...toolNames] },
      });
      assert.equal(result.score, expected, JSON.stringify({ task, documentAnalysisEnabled, toolNames }));
    }
    await assert.rejects(releasePolicyScorer.run({ output: { toolNames: [] } }), { name: 'ZodError' });
    await assert.rejects(
      releasePolicyScorer.run({
        input: { task: 'general-support', documentAnalysisEnabled: false },
        output: { toolNames: [null as unknown as string] },
      }),
      { name: 'ZodError', message: /toolNames/ },
    );
  });
});

type SupportEntry = 'studio' | 'http' | 'workflow';

async function checkpointProcess(env: NodeJS.ProcessEnv, operation: string, args: object = {}, preload?: URL) {
  const fixture = fileURLToPath(new URL('./fixtures/support-checkpoints.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--experimental-strip-types',
      ...(preload ? ['--import', preload.href] : []),
      fixture,
      operation,
      JSON.stringify(args),
    ],
    { env: { ...process.env, ...env }, timeout: 20_000, maxBuffer: 2_000_000 },
  );
  return JSON.parse(stdout.trimEnd().split('\n').at(-1)!);
}

test('checkpoint_demo_cli_preserves_a_stopped_beta_run_across_processes', { timeout: 90_000 }, async t => {
  let permit = true;
  let flags: Partial<Record<FlagKey, boolean | string>> = betaFlags;
  const services = await supportServices(
    t,
    () => flags,
    undefined,
    (_userId, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          featureFlags: { [featureFlags.betaRuntimeEnabled.key]: permit },
          errorsWhileComputingFlags: false,
        }),
      );
    },
  );
  const directory = await mkdtemp(join(tmpdir(), 'mastra-checkpoint-observer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const invocations = join(directory, 'invocations.jsonl');
  const observer = join(directory, 'observe.mjs');
  await writeFile(invocations, '');
  // Observe the real native generation boundary independently of HTTP transport.
  // An allowed resume below proves the observer detects an actual invocation.
  await writeFile(
    observer,
    `import { appendFileSync } from 'node:fs';
import { mastra } from ${JSON.stringify(new URL('../src/mastra/index.ts', import.meta.url).href)};
for (const key of ['supportAgent', 'supportAgentV2']) {
  const agent = mastra.getAgent(key);
  const stream = agent.stream;
  agent.stream = function (...args) {
    appendFileSync(${JSON.stringify(invocations)}, JSON.stringify({ agentId: agent.id }) + '\\n');
    return stream.apply(this, args);
  };
}
`,
  );
  const script = fileURLToPath(new URL('../scripts/checkpoint-demo.mjs', import.meta.url));
  const env = {
    ...services.env,
    NODE_ENV: 'test',
    MASTRA_DEV: 'false',
    MASTRA_TELEMETRY_DISABLED: 'true',
    TURSO_DATABASE_URL: '',
    TURSO_AUTH_TOKEN: '',
    DATABASE_URL: '',
  };
  const command = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', '--import', pathToFileURL(observer).href, script, ...args],
      {
        env,
        cwd: directory,
        timeout: 20_000,
        maxBuffer: 2_000_000,
      },
    );
  const run = async (...args: string[]) => {
    const { stdout } = await command(...args);
    const records = stdout.split('\n').filter(line => line.startsWith('{'));
    assert.equal(records.length, 1, stdout);
    return JSON.parse(records[0]);
  };

  const suspended = await run('start');
  assert.equal(suspended.betaReady, true);
  assert.equal(suspended.nativeStatus, 'suspended');
  assert.deepEqual(suspended.assignment, {
    workflowId: 'support-workflow-beta',
    agentId: 'support-agent-v2',
    decisions: betaDecision,
  });
  const { betaReady: _betaReady, ...saved } = suspended;
  assert.deepEqual(await run('inspect', saved.runId), saved);
  assert.equal(await readFile(invocations, 'utf8'), '');
  assert.equal(services.requests.length, 0);

  flags = stableFlags;
  permit = false;
  const stopped = await run('resume', saved.runId);
  assert.equal(stopped.nativeStatus, 'success');
  assert.equal(await readFile(invocations, 'utf8'), '', 'The blocked resume never invokes native generation');
  assert.deepEqual(stopped.assignment, saved.assignment);
  assert.deepEqual(stopped.audit, {
    workflowId: 'support-workflow-beta',
    checkpoint: 'workflow-response',
    action: 'blocked',
    reason: 'kill-switch-active',
  });
  assert.deepEqual(stopped.stop, {
    status: 'stopped',
    code: 'kill-switch-active',
    reason: 'kill-switch-active',
  });
  assert.deepEqual(await run('inspect', saved.runId), stopped);
  permit = true;
  await assert.rejects(command('resume', saved.runId), (error: any) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Resume requires an unused suspended beta checkpoint/);
    return true;
  });
  await assert.rejects(
    command('resume', 'support-checkpoint-demo-00000000-0000-4000-8000-000000000000'),
    (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /This run does not belong to the checkpoint demo/);
      return true;
    },
  );
  assert.deepEqual(await run('inspect', saved.runId), stopped);
  assert.deepEqual(services.evaluations, ['alice'], 'Resume keeps the original assignment without reevaluating it');
  assert.equal(services.criticalEvaluations.length, 2, 'Terminal or foreign runs cannot reopen a protected action');
  assert.equal(await readFile(invocations, 'utf8'), '', 'No protected native generation was invoked');
  assert.equal(services.requests.length, 0, 'No model request crossed the controlled service boundary');

  flags = betaFlags;
  const allowed = await run('start');
  const completed = await run('resume', allowed.runId);
  assert.equal(completed.audit.action, 'completed');
  assert.deepEqual(JSON.parse((await readFile(invocations, 'utf8')).trim()), { agentId: 'support-agent-v2' });
  assert.deepEqual(
    services.requests.map(request => request.model),
    ['gpt-5-mini'],
  );
});

test('records one blocked release when workflow generation is cancelled', { timeout: 30_000 }, async t => {
  const { env, metrics, requests } = await supportServices(
    t,
    () => betaFlags,
    {},
    undefined,
    false,
    async response => {
      await once(response, 'close');
    },
  );
  const saved = await checkpointProcess(env, 'start');
  const before = metrics.length;
  const cancelled = await checkpointProcess(env, 'resume-cancel', { runId: saved.runId, modelCount: 1 });
  assert.equal(cancelled.result?.status, 'canceled', cancelled.error);
  assert.equal(requests.length, 1);
  const recorded = metrics.slice(before);
  assert.deepEqual(
    recorded
      .filter(metric => metric.name === 'support_release_executions')
      .map(metric => [metric.labels.release_workflow, metric.labels.release_outcome]),
    [['support-workflow-beta', 'blocked']],
  );
  assert.ok(
    recorded.some(
      metric =>
        metric.name === 'support_protected_actions' &&
        metric.labels.release_checkpoint === 'workflow-response' &&
        metric.labels.release_action === 'blocked' &&
        metric.labels.release_critical_reason === 'cancelled',
    ),
  );
});

test('resumes v1 and v2 checkpoints after the support catalog changes', { timeout: 30_000 }, async t => {
  const services = await supportServices(t, () => stableFlags);
  const catalog = new URL('../src/configs/feature-flags.ts', import.meta.url);
  const definitions = new URL('../src/mastra/core/feature-flags/flag-definitions.ts', import.meta.url);
  const preload = new URL(
    `data:text/javascript,${encodeURIComponent(`
    import { featureFlags } from ${JSON.stringify(catalog.href)};
    import { booleanFlag } from ${JSON.stringify(definitions.href)};
    Object.assign(featureFlags, {
      newRollout: { ...booleanFlag('new-rollout', false), scope: 'support' },
      betaSupportAgent: { ...booleanFlag('beta-support-agent', true), scope: 'support' },
    });
  `)}`,
  );
  const legacy = await checkpointProcess(services.env, 'import', { variant: 'stable' });
  const saved = await checkpointProcess(services.env, 'start');
  for (const { runId } of [legacy, saved]) {
    const resumed = await checkpointProcess(services.env, 'resume', { runId }, preload);
    assert.equal(resumed.result.status, 'success', JSON.stringify(resumed.result));
    assert.equal(resumed.result.result.agentId, 'support-agent');
    assert.deepEqual(resumed.result.result.decisions, stableDecision);
    assert.equal(resumed.snapshot.value.checkpoint.workflowId, 'support-workflow-stable');
  }
  const extended = await checkpointProcess(services.env, 'start', {}, preload);
  assert.equal(extended.result.status, 'suspended');
  const extension = extended.snapshot.value.checkpoint.snapshot.decisions['new-rollout'];
  assert.deepEqual(extension, { value: false, source: 'default', reason: 'missing' });
  const afterRollback = await checkpointProcess(services.env, 'resume', { runId: extended.runId });
  assert.equal(afterRollback.result.status, 'success', JSON.stringify(afterRollback.result));
  assert.deepEqual(afterRollback.snapshot.value.checkpoint, extended.snapshot.value.checkpoint);
  assert.deepEqual(services.evaluations, ['alice', 'alice']);
  assert.deepEqual(
    services.requests.map(request => request.model),
    ['gpt-5-nano', 'gpt-5-nano', 'gpt-5-nano'],
  );
});

test('dispatches_registered_workflow_versions_and_restores_owned_checkpoints', { timeout: 180_000 }, async t => {
  let flags: Partial<Record<FlagKey, boolean | string>> = betaFlags;
  const services = await supportServices(t, () => flags);
  const run = (operation: string, args = {}) => checkpointProcess(services.env, operation, args);
  const beta = await run('start');
  const assignment = beta.snapshot.value.checkpoint;
  assert.equal(beta.result.status, 'suspended');
  assert.equal(assignment.workflowId, 'support-workflow-beta');
  assert.equal(services.requests.length, 0, 'The choice is on disk before any protected action');
  assert.equal(assignment.version, 2);
  flags = stableFlags;
  const resumed = await run('resume', { runId: beta.runId });
  assert.equal(resumed.result.status, 'success');
  assert.deepEqual(resumed.result.result.decisions, betaDecision);
  assert.deepEqual(resumed.snapshot.value.checkpoint, assignment);
  assert.deepEqual(resumed.snapshot.value.audit, {
    workflowId: 'support-workflow-beta',
    checkpoint: 'workflow-response',
    action: 'completed',
    reason: 'permit',
  });
  assert.match(JSON.stringify(services.requests.at(-1)?.input), /most likely cause/);
  assert.deepEqual(services.evaluations, ['alice'], 'Resume never reevaluates the ordinary assignment');
  const stable = await run('start', { pause: false });
  assert.equal(stable.result.status, 'success');
  assert.equal(stable.snapshot.value.checkpoint.workflowId, 'support-workflow-stable');
  assert.deepEqual(stable.result.result.decisions, stableDecision);
  assert.equal(stable.snapshot.value.audit.workflowId, 'support-workflow-stable');
  assert.doesNotMatch(JSON.stringify(services.requests.at(-1)?.input), /most likely cause/);
  assert.deepEqual(services.evaluations, ['alice', 'alice']);

  // Optional release evidence against the original on-disk F8 database, never modified in place.
  // The JSON fixtures below keep the same migration proof portable in the normal suite.
  if (process.env.F9_BASELINE_DB) {
    const baselineCopy = `${fileURLToPath(services.env.MASTRA_STORAGE_URL)}.baseline.db`;
    await copyFile(process.env.F9_BASELINE_DB, baselineCopy);
    for (const variant of ['stable', 'beta']) {
      const snapshot = JSON.parse(
        await readFile(new URL(`./fixtures/support-v1-${variant}.json`, import.meta.url), 'utf8'),
      );
      const requestsBefore: number = services.requests.length;
      const restored = await checkpointProcess(
        { ...services.env, MASTRA_STORAGE_URL: pathToFileURL(baselineCopy).href },
        'resume',
        { runId: snapshot.runId },
      );
      assert.equal(
        restored.result.status,
        'success',
        'The untouched native database must resume across process and code versions',
      );
      assert.equal(restored.snapshot.value.audit.workflowId, `support-workflow-${variant}`);
      assert.equal(services.evaluations.length, 2);
      const request: ModelRequest | undefined = services.requests[requestsBefore];
      assert.ok(request, `Resuming the legacy ${variant} workflow must invoke the model`);
      assert.equal(JSON.stringify(request.input).includes('most likely cause'), variant === 'beta');
    }
  }

  for (const variant of ['stable', 'beta']) {
    const legacy = await run('import', { variant });
    assert.equal(legacy.snapshot.value.checkpoint.version, 1);
    const before = services.evaluations.length;
    const requestsBefore: number = services.requests.length;
    const restored = await run('resume', { runId: legacy.runId });
    assert.equal(restored.result.status, 'success', JSON.stringify(restored.result));
    const expected = variant === 'beta' ? { ...betaDecision, documentAnalysis: false } : stableDecision;
    assert.deepEqual(restored.result.result.decisions, expected);
    assert.equal(restored.snapshot.value.checkpoint.workflowId, `support-workflow-${variant}`);
    assert.equal(restored.snapshot.value.audit.workflowId, `support-workflow-${variant}`);
    assert.equal(services.evaluations.length, before);
    const request: ModelRequest | undefined = services.requests[requestsBefore];
    assert.ok(request, `Resuming the legacy ${variant} workflow must invoke the model`);
    assert.equal(JSON.stringify(request.input).includes('most likely cause'), variant === 'beta');
  }

  for (const [kind, rollout] of [
    ['invalid', betaFlags],
    ['mismatch', stableFlags],
    ['mismatch', betaFlags],
    ['missing', betaFlags],
    ['foreign', betaFlags],
  ] as const) {
    flags = rollout;
    const saved = await run('start');
    await run('corrupt', { runId: saved.runId, kind });
    const before: number[] = [
      services.requests.length,
      services.criticalEvaluations.length,
      services.evaluations.length,
    ];
    const denied = await run('resume', { runId: saved.runId });
    assert.equal(denied.result.status, 'failed');
    assert.match(denied.result.error.message, /stored support assignment is invalid/);
    assert.deepEqual(
      [services.requests.length, services.criticalEvaluations.length, services.evaluations.length],
      before,
    );
  }
  const owned = await run('start');
  const before = services.requests.length;
  const denied = await run('resume', { runId: owned.runId, subject: { userId: 'bob', organizationId: 'globex' } });
  assert.equal(denied.result.status, 'failed');
  assert.equal(services.requests.length, before);

  const server = await startSupportServer(t, services.env, 'studio');
  const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  const listed = JSON.parse(await requireStatus(await server.request('/api/workflows', studio), 200));
  assert.ok(listed.supportWorkflow);
  for (const id of ['supportWorkflowStable', 'supportWorkflowBeta']) {
    for (const suffix of ['/create-run', '/start', '/resume', '/stream', '/resume-stream']) {
      const response = await server.request(`/api/workflows/${id}${suffix}`, studio, { runId: owned.runId });
      assert.ok([401, 403, 404].includes(response.status), `${id}${suffix}: ${response.status}`);
      await response.text();
    }
  }
  assert.equal(services.requests.length, before);
  const { runId: studioRunId } = JSON.parse(
    await requireStatus(await server.request(workflowPath + '/create-run', studio, {}), 200),
  );
  const nativeStream = await requireStatus(
    await server.request(`${workflowPath}/stream?runId=${studioRunId}`, studio, {
      inputData: { message: supportMessage },
      requestContext: { exampleProfile: 'alice' },
    }),
    200,
  );
  const nativeRun = JSON.parse(
    await requireStatus(await server.request(`${workflowPath}/runs/${studioRunId}`, studio), 200),
  );
  assert.equal(nativeRun.status, 'success');
  await t.test('keeps persisted targeting out of native Studio step outputs', () => {
    const stepId = 'respond-to-support-request';
    const publicOutput = { message: supportMessage, workflowId: 'support-workflow-beta' };
    const streamedOutputs = studioStreamChunks(nativeStream)
      .filter(chunk => chunk.type === 'workflow-step-result' && chunk.payload?.id === stepId)
      .map(chunk => chunk.payload?.output);

    assert.deepEqual(
      { run: nativeRun.steps[stepId]?.output, stream: streamedOutputs },
      { run: publicOutput, stream: [publicOutput] },
    );
  });
});

test('checks a fresh permit for each document call in one generation', { timeout: 20_000 }, async t => {
  let checks = 0;
  const { env, requests } = await supportServices(
    t,
    () => betaFlags,
    {},
    (_userId, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          featureFlags: { [featureFlags.betaRuntimeEnabled.key]: ++checks <= 2 },
          errorsWhileComputingFlags: false,
        }),
      );
    },
  );
  const { request } = await startSupportServer(t, env, 'hosted');
  const response = await request('/demo/support', bearer(demoTokens.DEMO_BOB_TOKEN), {
    message: `Analyze the supplied document twice:\n${document}`,
  });
  const stop = { status: 'stopped', code: 'kill-switch-active', reason: 'kill-switch-active' };
  assert.deepEqual(JSON.parse(await requireStatus(response, 409)), {
    agentId: 'support-agent-v2',
    decisions: betaDecision,
    stop,
  });
  assert.equal(checks, 3, 'The entry and both tool calls must consult the provider');
  assert.equal(requests.length, 3);
  const outputs = requests[2].input.filter(
    (item): item is { type: 'function_call_output'; output: string } =>
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'function_call_output' &&
      'output' in item &&
      typeof item.output === 'string',
  );
  assert.deepEqual(
    outputs.map(item => JSON.parse(item.output)),
    [expectedAnalysis, stop],
  );
});

test('stops_protected_tool_and_workflow_actions_without_changing_assignment', { timeout: 180_000 }, async t => {
  let flags: Partial<Record<FlagKey, boolean | string>> = betaFlags;
  let mode: 'permit' | 'active' | 'unavailable' | 'cancel' = 'permit';
  let observe: (() => Promise<void>) | undefined;
  const services = await supportServices(
    t,
    () => flags,
    {},
    async (_userId, response) => {
      await observe?.();
      if (mode === 'cancel') return;
      if (mode === 'unavailable') response.writeHead(503).end();
      else
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            featureFlags: { [featureFlags.betaRuntimeEnabled.key]: mode === 'permit' },
            errorsWhileComputingFlags: false,
          }),
        );
    },
    true,
  );
  const run = (operation: string, args = {}) => checkpointProcess(services.env, operation, args);
  const stopFor = (reason: string) => ({
    status: 'stopped',
    code: reason === 'kill-switch-active' ? reason : 'kill-switch-unavailable',
    reason,
  });

  for (const failure of ['active', 'unavailable'] as const) {
    mode = 'permit';
    const saved = await run('start');
    mode = failure;
    const before = [services.requests.length, services.evaluations.length];
    const stopped = await run('resume', { runId: saved.runId });
    const reason = failure === 'active' ? 'kill-switch-active' : 'provider-error';
    assert.equal(stopped.result.status, 'success');
    assert.deepEqual(stopped.result.result, {
      agentId: 'support-agent-v2',
      decisions: betaDecision,
      stop: stopFor(reason),
    });
    assert.deepEqual(stopped.snapshot.value.checkpoint, saved.snapshot.value.checkpoint);
    assert.deepEqual(stopped.snapshot.value.audit, {
      workflowId: 'support-workflow-beta',
      checkpoint: 'workflow-response',
      action: 'blocked',
      reason,
    });
    assert.deepEqual(
      [services.requests.length, services.evaluations.length],
      before,
      'Stopped workflow never invokes its model or reevaluates ordinary flags',
    );
    mode = 'permit';
    const terminal = await run('inspect', { runId: saved.runId });
    assert.deepEqual(terminal.value, stopped.snapshot.value, 'Assignment and audit survive a fresh process');
    const criticalBefore = services.criticalEvaluations.length;
    await Promise.all([run('resume', { runId: saved.runId }), run('resume', { runId: saved.runId })]);
    assert.deepEqual((await run('inspect', { runId: saved.runId })).value, stopped.snapshot.value);
    assert.deepEqual([services.requests.length, services.evaluations.length], before);
    assert.equal(services.criticalEvaluations.length, criticalBefore, 'Terminal resume cannot reopen the action');
  }

  for (const failure of ['active', 'unavailable'] as const) {
    mode = 'permit';
    const saved = await run('start', { message: `Analyze the supplied document:\n${document}` });
    let checks = 0;
    observe = async () => {
      checks++;
      mode = checks === 1 ? 'permit' : failure;
      const persisted = await run('inspect', { runId: saved.runId });
      assert.deepEqual(persisted.value.checkpoint, saved.snapshot.value.checkpoint);
    };
    const modelBefore = services.requests.length;
    const ordinaryBefore = services.evaluations.length;
    // The flag fixture waits for a separate process to inspect the persisted checkpoint before replying.
    const observationEnv = {
      ...services.env,
      CRITICAL_REQUEST_TIMEOUT_MS: '20000',
      CRITICAL_MAX_AGE_MS: '30000',
    };
    const stopped = await checkpointProcess(observationEnv, 'resume', { runId: saved.runId }).finally(
      services.assertCriticalResponses,
    );
    observe = undefined;
    const reason = failure === 'active' ? 'kill-switch-active' : 'provider-error';
    assert.equal(stopped.result.status, 'success');
    assert.deepEqual(stopped.result.result.stop, stopFor(reason));
    assert.deepEqual(stopped.snapshot.value.checkpoint, saved.snapshot.value.checkpoint);
    assert.deepEqual(stopped.snapshot.value.audit, {
      workflowId: 'support-workflow-beta',
      checkpoint: 'document-analysis',
      action: 'blocked',
      reason,
    });
    const calls = services.requests.slice(modelBefore);
    const outputs = calls.at(-1)!.input.filter((item: any) => item.type === 'function_call_output') as {
      output: string;
    }[];
    assert.equal(outputs.length, 2, 'The model actually attempts the stopped tool a second time');
    assert.deepEqual(
      outputs.map(item => JSON.parse(item.output)),
      [stopFor(reason), stopFor(reason)],
    );
    assert.equal(checks, 2, 'A saved entry permit cannot authorize the tool; a tool retry cannot clear its stop');
    assert.equal(services.evaluations.length, ordinaryBefore);
    mode = 'permit';
    await run('resume', { runId: saved.runId });
    assert.equal(services.requests.length, modelBefore + calls.length);
    assert.deepEqual((await run('inspect', { runId: saved.runId })).value, stopped.snapshot.value);
  }

  const nativeServer = await startSupportServer(t, services.env, 'studio');
  for (const entry of ['http', 'studio'] as const) {
    for (const failure of ['active', 'unavailable'] as const) {
      let checks = 0;
      observe = async () => {
        checks++;
        mode = checks === 1 ? 'permit' : failure;
      };
      const modelBefore = services.requests.length;
      const ordinaryBefore = services.evaluations.length;
      const reason = failure === 'active' ? 'kill-switch-active' : 'provider-error';
      const stop = stopFor(reason);
      const message = `Analyze the supplied document:\n${document}`;
      if (entry === 'http') {
        const response = await nativeServer.request('/demo/support', bearer(demoTokens.DEMO_BOB_TOKEN), { message });
        assert.deepEqual(
          JSON.parse(await requireStatus(response, 409)),
          {
            agentId: 'support-agent-v2',
            decisions: betaDecision,
            stop,
          },
          'HTTP must preserve the verified tool stop without an answer',
        );
      } else {
        const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
        const chunks = studioStreamChunks(
          await requireStatus(await nativeServer.request(routerPath, studio, studioAgentTurn('bob', message)), 200),
        );
        assert.ok(chunks.some(chunk => chunk.type === 'finish'));
        assert.ok(!chunks.some(chunk => chunk.type === 'error' || chunk.type === 'tripwire'));
        const text = chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload?.text)
          .join('');
        assert.equal(
          text,
          `Stopped: \`${stop.code}\` · Reason: \`${reason}\`\n\nAgent: \`support-agent-v2\` · Variant: \`beta\``,
        );
        assert.ok(
          !text.includes('Check the sync queue.'),
          'Studio must not expose the buffered model answer after a stop',
        );
      }
      observe = undefined;
      assert.equal(checks, 2, 'The entry permit and document checkpoint are separate live observations');
      assert.deepEqual(services.evaluations.slice(ordinaryBefore), ['bob']);
      const calls = services.requests.slice(modelBefore);
      assert.equal(calls.length, 3, 'The real model loop attempts the stopped tool twice before answering');
      const outputs = calls.at(-1)!.input.filter((item: any) => item.type === 'function_call_output') as {
        output: string;
      }[];
      assert.deepEqual(
        outputs.map(item => JSON.parse(item.output)),
        [stop, stop],
        'The external result must match the actual native tool stop and contain no parsed document',
      );
    }
  }
  await nativeServer.flushObservability();
  assert.deepEqual(
    services.metrics
      .filter(metric => metric.name === 'support_release_executions' && metric.labels.release_workflow === undefined)
      .map(metric => metric.labels.release_outcome),
    ['blocked', 'blocked', 'blocked', 'blocked'],
  );
  mode = 'permit';
  await executeSupportEntry(nativeServer, services, 'http', 'bob', betaDecision, 'support-agent-v2');
  mode = 'permit';
  const allowed = await run('start', { message: `Analyze the supplied document:\n${document}` });
  const modelBefore = services.requests.length;
  const completed = await run('resume', { runId: allowed.runId });
  assert.equal(completed.result.status, 'success');
  assert.deepEqual(completed.result.result.decisions, betaDecision);
  assert.equal(completed.snapshot.value.audit.action, 'completed');
  const calls = services.requests.slice(modelBefore);
  const outputs = calls.at(-1)!.input.filter((item: any) => item.type === 'function_call_output') as {
    output: string;
  }[];
  assert.deepEqual(
    outputs.map(item => JSON.parse(item.output)),
    [expectedAnalysis],
  );
  await run('resume', { runId: allowed.runId });
  assert.equal(services.requests.length, modelBefore + calls.length, 'Allowed action only executes once');

  const cancelled = await run('start');
  await run('cancel', { runId: cancelled.runId });
  const beforeCancel = [services.requests.length, services.criticalEvaluations.length];
  await run('resume', { runId: cancelled.runId });
  const cancelledSnapshot = await run('inspect', { runId: cancelled.runId });
  assert.equal(cancelledSnapshot.status, 'canceled');
  assert.deepEqual(cancelledSnapshot.value.checkpoint, cancelled.snapshot.value.checkpoint);
  assert.deepEqual([services.requests.length, services.criticalEvaluations.length], beforeCancel);

  await t.test('reports a rejected resume before the critical checkpoint', async () => {
    const missing = await run('resume-cancel', {
      runId: 'missing-checkpoint-run',
      criticalCount: services.criticalEvaluations.length + 1,
    });
    assert.match(missing.error, /This workflow run was not suspended/);
  });

  mode = 'permit';
  const activeCancellation = await run('start');
  mode = 'cancel';
  const beforeActiveCancel = services.requests.length;
  const cancelledActive = await run('resume-cancel', {
    runId: activeCancellation.runId,
    criticalCount: services.criticalEvaluations.length + 1,
  });
  assert.equal(cancelledActive.result.status, 'canceled');
  assert.equal(cancelledActive.snapshot.status, 'canceled');
  assert.equal(
    services.requests.length,
    beforeActiveCancel,
    'Cancellation while checking permission never invokes the action',
  );
  assert.deepEqual(cancelledActive.snapshot.value.checkpoint, activeCancellation.snapshot.value.checkpoint);
  mode = 'permit';

  await t.test('settles an active resume when the cancellation observer fails', async () => {
    const saved = await run('start');
    const modelCalls = services.requests.length;
    mode = 'cancel';
    services.failCriticalObserver();
    const stopped = await checkpointProcess({ ...services.env, CRITICAL_REQUEST_TIMEOUT_MS: '5000' }, 'resume-cancel', {
      runId: saved.runId,
      criticalCount: services.criticalEvaluations.length + 1,
    });
    assert.match(stopped.error, /503 !== 204/);
    assert.equal(stopped.snapshot.status, 'canceled');
    assert.deepEqual(stopped.snapshot.value.checkpoint, saved.snapshot.value.checkpoint);
    assert.deepEqual(await run('inspect', { runId: saved.runId }), stopped.snapshot);
    assert.equal(services.requests.length, modelCalls);
  });
  mode = 'permit';

  flags = stableFlags;
  await t.test('reports when resume finishes before the cancellation observer', async () => {
    const saved = await run('start');
    const completed = await run('resume-cancel', {
      runId: saved.runId,
      criticalCount: services.criticalEvaluations.length + 1,
    });
    assert.match(completed.error, /Resume finished before the cancellation checkpoint/);
    assert.equal(completed.snapshot.status, 'success');
    assert.deepEqual(await run('inspect', { runId: saved.runId }), completed.snapshot);
  });
  const criticalBeforeStable = services.criticalEvaluations.length;
  const stable = await run('start', { pause: false });
  assert.equal(stable.result.status, 'success');
  assert.deepEqual(stable.result.result.decisions, stableDecision);
  assert.equal(
    services.criticalEvaluations.length,
    criticalBeforeStable,
    'Stable execution needs no remote critical query',
  );
  assert.equal(stable.snapshot.value.audit.action, 'completed');

  const serialized = JSON.stringify({ metrics: services.metrics, traces: services.traces });
  for (const secret of [
    document,
    'Sync incident',
    'Check the queue',
    'fixture-token-alice',
    'support-test-key',
    '"snapshot":{',
    '"checkpoint":{',
    '"alice"',
    '"acme"',
  ]) {
    assert.ok(!serialized.includes(secret), `Protected telemetry leaked ${secret}`);
  }
  const checkpoints = services.metrics.filter(
    metric => metric.name === 'support_protected_actions' && metric.labels.release_boundary === 'checkpoint',
  );
  assert.ok(checkpoints.some(metric => metric.labels.release_critical_reason === 'kill-switch-active'));
  assert.ok(checkpoints.some(metric => metric.labels.release_critical_reason === 'provider-error'));
  assert.ok(
    checkpoints.some(
      metric => metric.labels.release_critical_reason === 'cancelled' && metric.labels.release_action === 'blocked',
    ),
    'Active cancellation retains its bounded classification',
  );
  assert.ok(
    checkpoints.some(
      metric =>
        metric.labels.release_workflow === 'support-workflow-stable' &&
        metric.labels.release_action === 'completed' &&
        metric.labels.release_critical_reason === 'not-required',
    ),
    'A completed stable action must not be labeled blocked',
  );
});

async function executeSupportEntry(
  server: Awaited<ReturnType<typeof startSupportServer>>,
  services: Awaited<ReturnType<typeof supportServices>>,
  entry: SupportEntry,
  profile: 'alice' | 'bob' | 'charlie',
  expected: typeof stableDecision,
  agentId = 'support-agent',
  requiresCritical = true,
) {
  const { evaluations, criticalEvaluations, requestedFlags, requests } = services;
  const ordinaryBefore = evaluations.length;
  const criticalBefore = criticalEvaluations.length;
  const modelBefore = requests.length;
  const message = `Analyze the supplied document:\n${document}`;
  const studio = { ...studioHeaders, ...bearer(demoTokens.DEMO_ALICE_TOKEN) };
  let result;
  if (entry === 'studio') {
    const chunks = studioStreamChunks(
      await requireStatus(await server.request(routerPath, studio, studioAgentTurn(profile, message)), 200),
    );
    assert.ok(chunks.some(chunk => chunk.type === 'finish'));
    assert.ok(!chunks.some(chunk => chunk.type === 'tripwire' || chunk.type === 'error'));
    const text = chunks
      .filter(chunk => chunk.type === 'text-delta')
      .map(chunk => chunk.payload?.text)
      .join('');
    assert.equal(text, `Check the sync queue.\n\nAgent: \`${agentId}\` · Variant: \`${expected.modelVariant}\``);
  } else if (entry === 'http') {
    const token = demoTokens[`DEMO_${profile.toUpperCase()}_TOKEN` as keyof typeof demoTokens];
    result = JSON.parse(await requireStatus(await server.request('/demo/support', bearer(token), { message }), 200));
  } else {
    const { runId } = JSON.parse(
      await requireStatus(await server.request(workflowPath + '/create-run', studio, {}), 200),
    );
    await requireStatus(
      await server.request(`${workflowPath}/stream?runId=${runId}`, studio, {
        inputData: { message },
        requestContext: { exampleProfile: profile },
      }),
      200,
    );
    const run = JSON.parse(await requireStatus(await server.request(`${workflowPath}/runs/${runId}`, studio), 200));
    assert.equal(run.status, 'success');
    result = run.result;
  }
  if (entry !== 'studio') assert.deepEqual(result, { agentId, answer: 'Check the sync queue.', decisions: expected });
  assert.deepEqual(evaluations.slice(ordinaryBefore), [profile], 'All ordinary reads share one execution snapshot');
  assert.deepEqual(requestedFlags.at(-1), [advancedDocumentAnalysis, betaSupportAgent, experimentalModel, workflowV2]);
  assert.deepEqual(
    criticalEvaluations.slice(criticalBefore),
    Array.from(
      {
        length:
          Number(requiresCritical) +
          Number(entry === 'workflow' && expected.workflowVariant === 'beta') +
          Number(expected.documentAnalysis),
      },
      () => ({ userId: profile, keys: [featureFlags.betaRuntimeEnabled.key] }),
    ),
  );
  const calls = requests.slice(modelBefore);
  assert.equal(calls.length, expected.documentAnalysis ? 2 : 1);
  assert.ok(calls.every(call => call.model === (expected.modelVariant === 'beta' ? 'gpt-5-mini' : 'gpt-5-nano')));
  assert.deepEqual(calls[0].tools?.map(tool => tool.name) ?? [], expected.documentAnalysis ? ['analyzeDocument'] : []);
  const input = JSON.stringify(calls[0].input);
  assert.equal(input.includes('prioritized troubleshooting steps'), agentId === 'support-agent-v2');
  assert.equal(input.includes('most likely cause'), entry === 'workflow' && expected.workflowVariant === 'beta');
  if (expected.documentAnalysis) {
    const output = calls[1].input.find(
      (item): item is { type: string; output: string } =>
        typeof item === 'object' && item !== null && 'type' in item && item.type === 'function_call_output',
    );
    assert.ok(output);
    assert.deepEqual(JSON.parse(output.output), expectedAnalysis);
  }
}

test('revalidates_beta_admission_across_new_support_executions', { timeout: 45_000 }, async t => {
  let ordinary: Partial<Record<FlagKey, boolean | string>> = betaFlags;
  let permit = true;
  const services = await supportServices(
    t,
    () => ordinary,
    { experiment: true },
    (_userId, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          flags: { [featureFlags.betaRuntimeEnabled.key]: { value: permit } },
          errorsWhileComputingFlags: false,
        }),
      );
    },
  );
  const server = await startSupportServer(t, services.env, 'studio');
  for (const entry of ['studio', 'http', 'workflow'] as const) {
    for (const allowed of [true, false, true]) {
      permit = allowed;
      await executeSupportEntry(
        server,
        services,
        entry,
        'bob',
        allowed ? betaDecision : stableDecision,
        allowed ? 'support-agent-v2' : 'support-agent',
      );
    }
  }
  // Every beta surface independently needs the remote permit, even with the other three switches stable.
  for (const { key } of Object.values(featureFlags).filter(isSupportRollout)) {
    ordinary = { ...stableFlags, [key]: betaFlags[key] };
    const expected = {
      ...stableDecision,
      documentAnalysis: key === advancedDocumentAnalysis,
      modelVariant: key === experimentalModel ? 'beta' : 'stable',
      workflowVariant: key === workflowV2 ? 'beta' : 'stable',
    };
    permit = true;
    await executeSupportEntry(
      server,
      services,
      key === workflowV2 ? 'workflow' : 'http',
      'bob',
      expected,
      key === betaSupportAgent ? 'support-agent-v2' : 'support-agent',
    );
    permit = false;
    await executeSupportEntry(server, services, key === workflowV2 ? 'workflow' : 'http', 'bob', stableDecision);
  }
  ordinary = betaFlags;
  permit = false;
  await executeSupportEntry(server, services, 'http', 'alice', stableDecision);
  permit = true;
  await executeSupportEntry(server, services, 'http', 'charlie', betaDecision, 'support-agent-v2');
  await server.flushObservability();
  await server.waitForExposure(6);
  assert.deepEqual(
    services.exposures
      .map(event => [event.distinct_id, event.event, event.properties.$feature_flag_response])
      .toSorted(),
    [
      ['bob', '$experiment_exposure', 'beta'],
      ['bob', '$experiment_exposure', 'stable'],
      ['bob', '$feature_flag_called', 'beta'],
      ['bob', '$feature_flag_called', 'stable'],
      ['charlie', '$experiment_exposure', 'beta'],
      ['charlie', '$feature_flag_called', 'beta'],
    ],
  );
  const decisions = services.metrics.filter(
    metric => metric.name === 'support_release_critical_decisions' && metric.labels.release_boundary === 'entry',
  );
  assert.equal(decisions.length, 19);
  assert.equal(decisions.filter(metric => metric.labels.release_critical_outcome === 'allowed').length, 11);
  assert.equal(decisions.filter(metric => metric.labels.release_critical_outcome === 'stopped').length, 8);
  for (const metric of decisions) {
    assert.equal(metric.value, 1);
    assert.equal(metric.labels.release_boundary, 'entry');
    assert.equal(metric.labels.release_critical_mode, 'remote');
    assert.equal(metric.labels.release_effective_route, metric.labels.release_agent);
    assert.ok(['permit', 'kill-switch-active'].includes(metric.labels.release_critical_reason));
  }
  const durations = services.metrics.filter(
    metric => metric.name === 'support_release_critical_duration_ms' && metric.labels.release_boundary === 'entry',
  );
  assert.equal(durations.length, 19);
  assert.ok(durations.every(metric => Number.isFinite(metric.value) && metric.value >= 0 && metric.value < 1_000));
});

test('keeps_stable_support_available_when_the_critical_check_fails', { timeout: 45_000 }, async t => {
  let failure = 'permit';
  const services = await supportServices(
    t,
    userId => (userId === 'charlie' ? stableFlags : betaFlags),
    { experiment: true },
    (_userId, response) => {
      if (failure === 'timeout') return;
      if (failure === 'provider-error') {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          flags:
            failure === 'missing'
              ? {}
              : { [featureFlags.betaRuntimeEnabled.key]: { value: failure === 'invalid-value' ? 'true' : true } },
          errorsWhileComputingFlags: failure === 'partial',
        }),
      );
    },
  );
  const server = await startSupportServer(
    t,
    { ...services.env, CRITICAL_REQUEST_TIMEOUT_MS: '100', CRITICAL_MAX_AGE_MS: '150' },
    'studio',
  );
  await executeSupportEntry(server, services, 'http', 'bob', betaDecision, 'support-agent-v2');
  // Alice has no prior exposure: SDK deduplication cannot hide a wrongly emitted suppressed assignment.
  for (const [reason, entry] of [
    ['missing', 'studio'],
    ['invalid-value', 'http'],
    ['partial', 'workflow'],
    ['provider-error', 'http'],
    ['timeout', 'workflow'],
  ] as const) {
    failure = reason;
    await executeSupportEntry(server, services, entry, 'alice', stableDecision);
  }
  await executeSupportEntry(server, services, 'http', 'charlie', stableDecision, 'support-agent', false);
  await server.flushObservability();
  await server.waitForExposure(4);
  assert.deepEqual(
    services.exposures
      .map(event => [
        event.distinct_id,
        event.event,
        event.properties.$feature_flag,
        event.properties.$feature_flag_response,
      ])
      .toSorted(),
    [
      ['bob', '$experiment_exposure', experimentalModel, 'beta'],
      ['bob', '$feature_flag_called', experimentalModel, 'beta'],
      ['charlie', '$experiment_exposure', experimentalModel, 'stable'],
      ['charlie', '$feature_flag_called', experimentalModel, 'stable'],
    ],
  );
  const decisions = services.metrics.filter(
    metric => metric.name === 'support_release_critical_decisions' && metric.labels.release_boundary === 'entry',
  );
  assert.equal(decisions.length, 7);
  const uncertain = decisions.filter(metric => metric.labels.release_critical_outcome === 'uncertain');
  assert.deepEqual(uncertain.map(metric => metric.labels.release_critical_reason).toSorted(), [
    'invalid-value',
    'missing',
    'provider-error',
    'provider-error',
    'timeout',
  ]);
  assert.ok(
    uncertain.every(
      metric =>
        metric.labels.release_effective_route === 'support-agent' && metric.labels.release_critical_mode === 'remote',
    ),
  );
  assert.ok(uncertain.every(metric => metric.labels.release_experimentalModel_source === 'default'));
  assert.ok(
    decisions.some(
      metric =>
        metric.labels.release_critical_outcome === 'skipped' &&
        metric.labels.release_critical_reason === 'not-required',
    ),
  );
  const durations = services.metrics.filter(
    metric => metric.name === 'support_release_critical_duration_ms' && metric.labels.release_boundary === 'entry',
  );
  assert.equal(durations.length, 7);
  assert.ok(durations.every(metric => Number.isFinite(metric.value) && metric.value >= 0));
  const criticalTraces = services.traces.filter(event => event.properties.$ai_span_name === 'support-release');
  assert.ok(
    criticalTraces.some(
      event =>
        event.properties.release_critical_outcome === 'uncertain' &&
        event.properties.release_effective_route === 'support-agent',
    ),
  );
  for (const metric of decisions) {
    assert.equal(metric.labels.release_boundary, 'entry');
    assert.ok(
      Object.values(metric.labels).every(
        value => !['alice', 'bob', 'charlie', 'acme', 'globex', 'contoso'].includes(value),
      ),
    );
  }
});
