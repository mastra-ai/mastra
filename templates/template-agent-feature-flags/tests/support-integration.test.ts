import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { RequestContext } from '@mastra/core/request-context';
import { supportFlags } from '../src/mastra/feature-flags/feature-flags.ts';
import type { FlagKey } from '../src/mastra/feature-flags/resolver.ts';

const { advancedDocumentAnalysis, betaSupportAgent, experimentalModel, workflowV2 } = supportFlags;
const stableFlags = {
  [advancedDocumentAnalysis]: false,
  [betaSupportAgent]: false,
  [experimentalModel]: 'stable',
  [workflowV2]: false,
} as const satisfies Record<FlagKey, boolean | string>;
const betaFlags = {
  [advancedDocumentAnalysis]: true,
  [betaSupportAgent]: true,
  [experimentalModel]: 'beta',
  [workflowV2]: true,
} as const satisfies Record<FlagKey, boolean | string>;

type ModelRequest = {
  model: string;
  input: unknown[];
  tools?: { name: string }[];
};

type ExposureEvent = {
  uuid: string;
  event: string;
  properties: { $feature_flag: string; $feature_flag_response: string };
};

const document = '# Sync incident\n- [ ] Check the queue';
const expectedAnalysis = { wordCount: 5, headings: ['Sync incident'], actionItems: ['Check the queue'] };
const stableDecision = { documentAnalysis: false, modelVariant: 'stable', workflowVariant: 'stable' };
const betaDecision = { documentAnalysis: true, modelVariant: 'beta', workflowVariant: 'beta' };

async function supportServices(t: TestContext, flags: () => Partial<Record<FlagKey, boolean | string>>) {
  const evaluations: string[] = [];
  const requests: ModelRequest[] = [];
  const exposures: ExposureEvent[] = [];
  let confirmExposure: () => void;
  const exposureReceived = new Promise<void>(resolve => {
    confirmExposure = resolve;
  });

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);

    if (request.url?.startsWith('/flags/')) {
      const { distinct_id } = JSON.parse(Buffer.concat(chunks).toString());
      evaluations.push(distinct_id);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ featureFlags: flags(), errorsWhileComputingFlags: false }));
      return;
    }

    if (request.url === '/i/v1/analytics/events') {
      const buffer = Buffer.concat(chunks);
      const body = request.headers['content-encoding'] === 'gzip' ? gunzipSync(buffer) : buffer;
      const { batch }: { batch: ExposureEvent[] } = JSON.parse(body.toString());
      exposures.push(...batch.filter(event => event.event === '$feature_flag_called'));
      if (exposures.length > 0) confirmExposure();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results: Object.fromEntries(batch.map(event => [event.uuid, { result: 'ok' }])) }));
      return;
    }

    if (request.url === '/wait-for-exposure') {
      await exposureReceived;
      response.writeHead(204).end();
      return;
    }

    if (request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }

    const body: ModelRequest = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const content = JSON.stringify(body.input);
    const useTool =
      content.includes('Analyze the supplied document') &&
      body.tools?.some(tool => tool.name === 'analyzeDocument') &&
      !content.includes('function_call_output');
    const item = useTool
      ? {
          type: 'function_call',
          id: 'fc_support',
          name: 'analyzeDocument',
          call_id: 'call_support',
          arguments: JSON.stringify({ document }),
        }
      : {
          type: 'message',
          id: 'msg_support',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Check the sync queue.', annotations: [] }],
        };
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        id: 'resp_support',
        model: body.model,
        created_at: 0,
        status: 'completed',
        usage: { input_tokens: 30, output_tokens: 8 },
        output: [item],
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const directory = await mkdtemp(join(tmpdir(), 'mastra-support-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    DATABASE_PROVIDER: 'local',
    MASTRA_STORAGE_URL: pathToFileURL(join(directory, 'support.db')).href,
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: 'support-test-key',
    POSTHOG_HOST: url,
    POSTHOG_PROJECT_API_KEY: 'phc_support_test',
  };
  return { evaluations, requests, exposures, env };
}

test('routes_stable_and_beta_with_one_native_context', { timeout: 30_000 }, async t => {
  let flags = stableFlags as Partial<Record<FlagKey, boolean | string>>;
  const { evaluations, requests, env } = await supportServices(t, () => flags);
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const { mastra } = await import('../src/mastra/index.ts');
  const { routeSupport } = await import('../src/mastra/support-router.ts');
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
  const mixed = await routeSupport(mastra, 'Check the sync status.', subject);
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
});

test('resumes_persisted_assignment_and_rejects_invalid_state', { timeout: 30_000 }, async t => {
  let flags: Record<string, boolean | string> = betaFlags;
  const { evaluations, requests, exposures, env } = await supportServices(t, () => flags);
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
  assert.deepEqual(
    exposures.map(event => ({
      flag: event.properties.$feature_flag,
      variant: event.properties.$feature_flag_response,
    })),
    [{ flag: experimentalModel, variant: 'beta' }],
  );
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
});
