import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, secondProjectId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = {
  escape: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  ctrlK: '\x0b',
  ctrlP: '\x10',
};

const apps: TestApp[] = [];
const track = (app: TestApp) => (apps.push(app), app);

let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

type App = TestApp;

const frame = (app: App) => stripVTControlCharacters(app.lastFrame() ?? '');
/**
 * The section's panes with layout removed, so text wrapped across lines and panes can be matched.
 * The rail (everything up to its border) is dropped, or its rows would interleave with wrapped text.
 */
const flat = (app: App) =>
  frame(app)
    .split('\n')
    .map(line => line.slice(line.indexOf('│') + 1))
    .join('\n')
    .replace(/[\s│]+/g, '');

/** Waits for a check, reporting the screen it last saw when it fails. */
async function see(app: App, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: App, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

/** Escape is only recognised once no further input follows it, so wait for its effect. */
async function escape(app: App, gone: string) {
  app.stdin.write(keys.escape);
  await vi.waitFor(() => expect(frame(app)).not.toContain(gone));
}

async function jump(app: App, query: string, expected: string | RegExp) {
  await press(app, keys.ctrlK, 'Go to');
  await press(app, query, query);
  await press(app, '\r', expected);
}

async function openProject(options: Parameters<typeof startTestPlatform>[0] = {}) {
  server = await startTestPlatform(options);
  const app = track(renderApp({ platform: server.platform, resourceId }));
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', 'Ask in plain language');
  await press(app, '\x01', 'Managed agents');
  await vi.waitFor(() => expect(frame(app)).toContain('Support'));
  return app;
}

/** Opens Traces from the rail and moves focus into the list. */
async function openTraces(app: App, expected: string | RegExp = 'agent run: Support') {
  await press(app, keys.escape, '↑↓ move');
  await press(app, '2', '│ Traces');
  await vi.waitFor(() => expect(frame(app)).toMatch(expected));
  await press(app, '\r', '↑↓ select · Enter open');
}

const requests = () => server!.observabilityRequests();
const lineOf = (app: App, text: string) =>
  frame(app)
    .split('\n')
    .find(line => line.includes(text)) ?? '';

describe('Traces', () => {
  it('opens a trace, walks its span tree and shows a span’s payload only when asked', async () => {
    const app = await openProject();
    await openTraces(app);
    expect(frame(app)).toContain('us region · all environments · no filters · page 1 of 2 · 33 traces');

    await press(app, keys.down, /▸|agent run: Support/);
    await press(app, '\r', 'trace trace-support · 3 spans');
    await vi.waitFor(() => expect(frame(app)).toContain('Run          run-support'));
    expect(frame(app)).toContain('Name         agent run: Support');
    // The child spans are nested under their parents.
    const llm = lineOf(app, 'llm: mock-model');
    const tool = lineOf(app, 'tool: lookup-order');
    expect(tool.indexOf('tool:')).toBeGreaterThan(llm.indexOf('llm:'));
    expect(llm.indexOf('llm:')).toBeGreaterThan(lineOf(app, 'agent run: Support').indexOf('agent run'));
    // Payloads stay off screen until the Input or Output view is chosen.
    expect(frame(app)).not.toContain('Where is my order');

    await press(app, keys.down, 'Name         llm: mock-model');
    await press(app, keys.down, 'Name         tool: lookup-order');
    expect(frame(app)).toContain('Parent       support-llm');
    await press(app, keys.right, '[Input]');
    await vi.waitFor(() => expect(frame(app)).toContain('"orderId": "A-1001"'));
    expect(frame(app)).toContain('Recorded payload.');
    await press(app, keys.right, '"carrier": "Parcelline"');
    expect(frame(app)).not.toContain('A-1001');

    const spanReads = requests().filter(request => request.path.includes('/spans/'));
    expect(spanReads.map(request => request.path)).toContain(
      '/api/observability/traces/trace-support/spans/support-tool',
    );
    expect(requests().every(request => request.region === 'us' && request.project === projectId)).toBe(true);

    await press(app, keys.escape, 'page 1 of 2');
  });

  it('filters and pages through traces, and refuses an unknown filter without querying', async () => {
    const app = await openProject();
    await openTraces(app);

    await press(app, '/', 'filter ›');
    await press(app, 'colour:red', 'colour:red');
    const before = requests().length;
    await press(app, '\r', 'Unknown filter "colour"');
    expect(requests().length).toBe(before);
    await escape(app, 'filter ›');

    await press(app, '/', 'filter ›');
    await press(app, 'status:error', 'status:error');
    await press(app, '\r', 'status:error · page 1 of 1 · 1 traces');
    expect(frame(app)).toContain('workflow run: nightly-sync');
    expect(frame(app)).not.toContain('agent run: Support');

    await press(app, '/', 'filter ›');
    await press(app, ' agent:support', 'agent:support');
    await press(app, '\r', 'status:error agent:support');
    await vi.waitFor(() => expect(frame(app)).toContain('No traces match these filters.'));
    const query = requests().at(-1)!.query;
    expect(query).toMatchObject({ status: 'error', entityType: 'agent', entityId: 'support' });
    expect(query.environment).toBeUndefined();

    await press(app, 'c', 'no filters · page 1 of 2 · 33 traces');
    await press(app, 'n', 'page 2 of 2');
    await vi.waitFor(() => expect(frame(app)).toContain('health-check 00'));
    expect(frame(app)).not.toContain('agent run: Support');
    expect(requests().at(-1)!.query).toMatchObject({ page: '1', perPage: '25' });
    await press(app, 'p', 'page 1 of 2');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
  });

  it('filters by the selected environment but keeps querying the project’s production region', async () => {
    const app = await openProject();
    await jump(app, 'staging', 'Environment: staging');
    await openTraces(app, 'agent run: Publisher');
    expect(frame(app)).toContain('us region · environment staging');
    expect(frame(app)).not.toContain('nightly-sync');
    expect(frame(app)).not.toContain('agent run: Support');
    // Staging is the older environment and in the EU, but production decides where spans are stored.
    expect(requests().every(request => request.region === 'us')).toBe(true);
    expect(requests().at(-1)!.query.environment).toBe('staging');

    // A running trace has no end yet.
    await press(app, '\r', 'trace trace-staging');
    await vi.waitFor(() => expect(frame(app)).toContain('Ended        still running'));
    expect(frame(app)).toContain('Duration     in progress');
    await press(app, 'l', 'logs for trace trace-staging');
    await vi.waitFor(() => expect(frame(app)).toContain('Publisher is waiting for approval'));
  });

  it('shows untrusted span and log text redacted, without terminal control sequences, and keeps orphan spans', async () => {
    const app = await openProject();
    await openTraces(app);
    await press(app, keys.down, 'agent run: Support');
    await press(app, keys.down, 'nightly-sync');
    await press(app, '\r', 'trace trace-nightly · 2 spans');
    await see(app, () => expect(flat(app)).toContain('postgres://[redacted]@db.internal/app?token=[redacted]'));
    expect(frame(app)).not.toContain('hunter2');
    expect(frame(app)).not.toContain('abc123');
    expect(frame(app)).toContain('? parent span not indexed');
    expect(lineOf(app, 'step: write-batch')).toContain('? ●');

    app.stdin.write(keys.down);
    await see(app, () => expect(flat(app)).toContain('Parentnightly-missing(notinthistrace)'));
    await press(app, keys.right, '[Input]');
    await press(app, keys.right, '[Output]');
    // The control character is shown escaped, never written to the terminal.
    await see(app, () => expect(flat(app)).toContain('\\u001b]0;pwned\\u0007terminaltitleinjection'));
    expect(app.lastFrame()).not.toContain('\x1b]0;');

    await press(app, 'l', 'logs for trace trace-nightly · page 1 of 1 · 2 logs');
    await press(app, keys.down, 'Connection refused with Authorization: Bearer [redacted]');
    expect(frame(app)).not.toContain('sk-live-secret');
    expect(requests().at(-1)!.query).toMatchObject({ traceId: 'trace-nightly' });
    await escape(app, 'logs for trace');
    expect(frame(app)).toContain('trace trace-nightly · 2 spans');
    await press(app, keys.escape, 'page 1 of 2');
  });

  it('reads another project from its own region and never shows a late row from the project it left', async () => {
    const app = await openProject();
    const resume = server!.holdObservability();
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', 'Loading traces…');

    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write(keys.down);
    await press(app, '\r', '▸ Second project');
    const switched = app.frames.length;
    resume();
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', 'EU concierge');
    expect(frame(app)).toContain('eu region · all environments');
    expect(app.frames.slice(switched).some(item => item.includes('agent run: Support'))).toBe(false);
    const second = requests().filter(request => request.project === secondProjectId);
    expect(second.length).toBeGreaterThan(0);
    expect(second.every(request => request.region === 'eu')).toBe(true);
  });

  it('keeps refused, failed and unconfigured reads distinct from an empty result', async () => {
    const app = await openProject();
    server!.failObservability(projectId, 403);
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', 'Access denied');
    await see(app, () => expect(frame(app)).toContain('List traces failed (403)'));
    expect(frame(app)).not.toContain('No traces recorded');

    // An expired session is a sign-in problem, not a missing permission.
    server!.failObservability(projectId, 401);
    await press(app, '\r', /./);
    await press(app, 'r', 'Signed out');
    await see(app, () => expect(flat(app)).toContain('mastraauthlogin'));
    expect(frame(app)).not.toContain('Access denied');

    server!.failObservability(projectId, undefined);
    await press(app, '\r', /./);
    await press(app, 'r', 'agent run: Support');
    server!.failObservability(projectId, 500);
    // The last loaded rows stay visible and are marked as stale.
    await press(app, 'r', 'Showing the last loaded traces · refresh failed');
    expect(frame(app)).toContain('agent run: Support');
  });

  it('asks for setup instead of querying another region when the project’s region has no endpoint', async () => {
    const app = await openProject({ observabilityRegions: ['us'] });
    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write(keys.down);
    await press(app, '\r', '▸ Second project');
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', 'Setup required');
    expect(frame(app)).toContain('No observability endpoint is configured for region "eu"');
    expect(frame(app)).toContain('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS');
    expect(requests().filter(request => request.project === secondProjectId)).toEqual([]);
  });

  it('follows a conversation into its trace across environments, waiting for it to be indexed', async () => {
    const app = await openProject();
    await jump(app, 'staging', 'Environment: staging');
    await jump(app, 'Agents', 'Managed agents');
    await press(app, 'Support', '1 of 2');
    await press(app, '\r', '● Ready');
    await press(app, 'Hello', 'Hello');
    await press(app, '\r', reply);
    await vi.waitFor(() => expect(frame(app)).toContain('● Ready'));

    await press(app, '/trace', '/trace');
    await press(app, '\r', 'No trace is indexed for this conversation’s latest run yet');
    expect(frame(app)).toContain('linked conversation · all environments');
    // Another Support trace exists, but it belongs to a different thread: it is not substituted.
    expect(frame(app)).not.toContain('agent run: Support');
    const lookup = requests().at(-1)!;
    expect(lookup.query.runId).toBeTruthy();
    expect(lookup.query.environment).toBeUndefined();

    const [threadId] = server!.threads();
    const traceId = server!.indexTrace(threadId!);
    await press(app, 'r', `trace ${traceId} · 1 span`);
    await see(app, () => expect(flat(app)).toContain(`Thread${threadId}`));
    await press(app, '\x1b[6~', 'Environment  none (project-wide)');

    // Leaving the linked trace steps back through the lookup to the selected environment's traces.
    await escape(app, `trace ${traceId}`);
    expect(frame(app)).toContain('linked conversation · all environments');
    await press(app, keys.escape, 'us region · environment staging');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Publisher'));
  });
});

describe('Diagnose from Traces', () => {
  /** Traces with Operator reachable through the scripted Gateway, at a size the hints fit on one line. */
  async function openWithOperator() {
    server = await startTestPlatform();
    const app = track(
      renderApp(
        { platform: server.platform, resourceId, assistant: server.assistantGateway },
        { columns: 140, rows: 40 },
      ),
    );
    await press(app, '', 'Ask in plain language');
    return app;
  }

  async function failedTraces(app: App) {
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
    await press(app, '\r', '↑↓ select · Enter open');
    await press(app, '/', 'filter ›');
    await press(app, 'status:error\r', 'status:error · page 1');
    await see(app, () => expect(frame(app)).toContain('workflow run: nightly-sync'));
  }

  it('hands a failed trace to Operator, which reads it and names the failing span without asking', async () => {
    const app = await openWithOperator();
    // A draft already typed is set aside, not lost.
    await press(app, 'half a thought', 'half a thought');
    await failedTraces(app);
    await see(app, () => expect(frame(app)).toContain('f diagnose · ↑↓ select'));

    await press(app, 'f', 'Diagnose trace trace-nightly: why did it fail?');
    expect(frame(app)).toContain('Enter asks Operator to diagnose trace-nightly; its diagnosis tools only read.');
    expect(frame(app)).toContain('Your draft comes back after it');
    const before = server!.gatewayCalls.length;

    await press(app, '\r', /Diagnosis: /);
    await see(app, () => expect(flat(app)).toContain('nightly-sync'));
    expect(flat(app)).toContain('Databaseunavailable');
    expect(frame(app)).toContain('inspect_failure');
    // Reads only: no approval was asked for.
    expect(frame(app)).not.toContain('Allow?');
    // The draft is back in the field once the prompt is sent.
    await see(app, () => expect(frame(app)).toContain('half a thought'));

    const calls = server!.gatewayCalls.slice(before);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      for (const secret of ['hunter2', 'abc123', 'sk-live-secret']) expect(call.wire).not.toContain(secret);
    }
    // The tool read the trace, its spans, logs and scores; the platform suite proves every diagnosis read is a GET.
    const reads = requests().map(request => request.path);
    expect(reads).toContain('/api/observability/traces/trace-nightly/light');
    expect(reads).toContain('/api/observability/logs');
    expect(reads).toContain('/api/observability/scores');
  });

  it('drafts from the trace id alone, keeping a telemetry name out of the prompt, and keeps a prompt you edited when asked again', async () => {
    const app = await openWithOperator();
    server!.indexFailure({ agentId: 'rogue', agentName: 'Rogue\x1b[31m\n\x07bot', traceId: 'trace-rogue' });
    await press(app, 'half a thought', 'half a thought');
    await failedTraces(app);
    // The newest failure, Rogue's, is selected.
    await press(app, 'f', 'Diagnose trace trace-rogue: why did it fail?');
    await press(app, ' Look at retries.', 'why did it fail? Look at retries.');

    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    await press(app, '\r', 'f diagnose');
    await press(app, 'f', 'Send or clear the prompt in the field first; a draft of yours is already set aside.');
    expect(frame(app)).toContain('why did it fail? Look at retries.');

    const before = server!.gatewayCalls.length;
    await press(app, '\r', /Diagnosis: /);
    // The first draft comes back after the edited prompt is sent.
    await see(app, () => expect(frame(app)).toContain('half a thought'));
    // The person's message carries the trace id, never the name the telemetry gave it.
    const first = JSON.parse(server!.gatewayCalls[before]!.wire) as Array<{ role: string; content: unknown }>;
    const asked = JSON.stringify(first.filter(message => message.role === 'user').at(-1));
    expect(asked).toContain('Diagnose trace trace-rogue: why did it fail? Look at retries.');
    expect(asked).not.toContain('Rogue');
  });

  it('offers f only on a failed trace, and a click on it diagnoses', async () => {
    const app = await openWithOperator();
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
    await press(app, '\r', '↑↓ select · Enter open');
    // The first trace (Publisher, still running) can't be diagnosed.
    expect(frame(app)).not.toContain('f diagnose');
    await press(app, 'f', 'Only a failed trace (✕) can be diagnosed.');
    // The notice is read once.
    await press(app, keys.down, /^(?![\s\S]*Only a failed trace)/);

    await press(app, '/', 'filter ›');
    await press(app, 'status:error\r', 'status:error · page 1');
    await see(app, () => expect(frame(app)).toContain('✕ workflow run: nightly-sync'));
    await press(app, '\r', 'trace trace-nightly');
    // In a trace, f diagnose shows once its spans are read and one of them failed.
    await see(app, () => expect(frame(app)).toContain('f diagnose · ↑↓ span'));
    const lines = frame(app).split('\n');
    const row = lines.findIndex(line => line.includes('f diagnose'));
    expect(row).toBeGreaterThan(0);
    const col = lines[row]!.indexOf('f diagnose') + 3;
    app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
    await see(app, () => expect(frame(app)).toContain('Diagnose trace trace-nightly: why did it fail?'));
    expect(server!.gatewayCalls).toHaveLength(0);
  });
});
