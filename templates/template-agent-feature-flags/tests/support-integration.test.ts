import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { RequestContext } from '@mastra/core/request-context';
import { supportFlags } from '../src/configs/feature-flags.ts';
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
const demoTokens = {
  DEMO_ALICE_TOKEN: 'fixture-token-alice',
  DEMO_BOB_TOKEN: 'fixture-token-bob',
  DEMO_CHARLIE_TOKEN: 'fixture-token-charlie',
};

async function supportServices(t: TestContext, flags: (userId: string) => Partial<Record<FlagKey, boolean | string>>) {
  const evaluations: string[] = [];
  const targeting: { userId: string; organizationId: string }[] = [];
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
      const { distinct_id, groups } = JSON.parse(Buffer.concat(chunks).toString());
      evaluations.push(distinct_id);
      targeting.push({ userId: distinct_id, organizationId: groups?.organization });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ featureFlags: flags(distinct_id), errorsWhileComputingFlags: false }));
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
    ...demoTokens,
    DATABASE_PROVIDER: 'local',
    MASTRA_STORAGE_URL: pathToFileURL(join(directory, 'support.db')).href,
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: 'support-test-key',
    POSTHOG_HOST: url,
    POSTHOG_PROJECT_API_KEY: 'phc_support_test',
  };
  return { evaluations, targeting, requests, exposures, env };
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

const studioHeaders = { 'x-mastra-client-type': 'studio' };
const workflowPath = '/api/workflows/supportWorkflow';
const supportMessage = 'Help me troubleshoot a failed sync.';

type FixtureReady = { type: 'support-server-ready'; port: number; suspendedRunId?: string };

async function startSupportServer(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  mode: 'studio' | 'hosted',
  seedSuspendedRun = false,
) {
  const fixture = fileURLToPath(new URL('./fixtures/support-server.ts', import.meta.url));
  const args = ['--experimental-strip-types', fixture];
  if (seedSuspendedRun) args.push('--seed-suspended-run');
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      ...env,
      MASTRA_DEV: mode === 'studio' ? 'true' : 'false',
      MASTRA_HOST: '127.0.0.1',
      MASTRA_TELEMETRY_DISABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', chunk => {
      output = (output + chunk.toString()).slice(-8000);
    });
  }
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    child.kill();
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
  const request = (path: string, headers: Record<string, string>, body?: unknown) =>
    fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
  return { request, suspendedRunId: ready.suspendedRunId };
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function requireStatus(response: Response, expected: number) {
  const body = await response.text();
  assert.equal(response.status, expected, `${new URL(response.url).pathname}: ${body.slice(0, 350)}`);
  return body;
}

test('requires_unique_demo_credentials_and_a_loopback_development_launch', async () => {
  const { createDemoAccess, permitsLocalStudio } = await import('../src/mastra/server/access.ts');
  assert.throws(() => createDemoAccess({ ...demoTokens, DEMO_BOB_TOKEN: '   ' }), /Configure DEMO_BOB_TOKEN/);
  assert.throws(
    () => createDemoAccess({ ...demoTokens, DEMO_BOB_TOKEN: demoTokens.DEMO_ALICE_TOKEN }),
    /tokens must be unique/,
  );
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true' }, '127.0.0.1'), true);
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true' }, '0.0.0.0'), false);
  assert.equal(permitsLocalStudio({ MASTRA_DEV: 'true', MASTRA_ENVIRONMENT_ID: 'managed' }, '127.0.0.1'), false);
  assert.equal(permitsLocalStudio({}, '127.0.0.1'), false);
});

test('shares_router_across_studio_and_verified_http_identity', { timeout: 40_000 }, async t => {
  const { targeting, requests, env } = await supportServices(t, userId => (userId === 'bob' ? betaFlags : stableFlags));
  const { request } = await startSupportServer(t, env, 'studio');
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
});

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
});
