import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, secondProjectId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp, switchProject } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = {
  escape: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  ctrlK: '\x0b',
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
  await press(app, '', "doesn't say how to start Mastra Code");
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

/** The environment chip row with `chip` current, then the status line containing `status`. */
const scoped = (chip: string, status: string) =>
  new RegExp(`\\[${chip}\\][^\\n]*\\n.*${status.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

/** A left click at a 0-based frame row and column. */
const click = (app: App, row: number, col: number) =>
  app.stdin.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);

describe('Traces', () => {
  it('opens a trace, walks its span tree and shows a span’s payload only when asked', async () => {
    const app = await openProject();
    await openTraces(app);
    expect(frame(app)).toMatch(scoped('All', 'us region · no filters · page 1 of 2 · 33 traces'));
    expect(frame(app)).toContain('Environment [All] production  staging');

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
    // No failures is good news, and reads that way.
    await vi.waitFor(() => expect(frame(app)).toContain('✦ No failed traces match these filters. Nothing is on fire.'));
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
    expect(frame(app)).toMatch(scoped('staging', 'us region'));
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

    await switchProject(app, 'Second project');
    const switched = app.frames.length;
    resume();
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', 'EU concierge');
    expect(frame(app)).toMatch(scoped('All', 'eu region · no filters'));
    expect(frame(app)).toContain('preview-two');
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
    await see(app, () => expect(flat(app)).toContain('Ctrl+K›Signin'));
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
    await switchProject(app, 'Second project');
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
    await press(app, '\r', 'No trace is indexed for this thread’s latest run yet');
    expect(frame(app)).toContain('this thread · all environments');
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
    expect(frame(app)).toContain('this thread · all environments');
    await press(app, keys.escape, scoped('staging', 'us region'));
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Publisher'));
  });

  it('charts the loaded traces over the list, and g hides the charts for more rows', async () => {
    const app = await openProject();
    await openTraces(app);
    await vi.waitFor(() => expect(frame(app)).toContain('── pulse'));
    expect(frame(app)).toContain('25 traces on this page');
    expect(lineOf(app, 'outcome')).toMatch(/● \d+ ok/);
    expect(lineOf(app, 'latency')).toMatch(/p50 \S+ · p95 \S+/);
    expect(frame(app)).toMatch(/ agents\s+\S+\s+● health-check 22/);
    // A click still lands on the trace drawn under it, below the charts.
    const row = frame(app)
      .split('\n')
      .findIndex(line => line.includes('agent run: Support'));
    click(app, row, lineOf(app, 'agent run: Support').indexOf('agent run'));
    click(app, row, lineOf(app, 'agent run: Support').indexOf('agent run'));
    await vi.waitFor(() => expect(frame(app)).toContain('trace trace-support · 3 spans'));
    await press(app, keys.escape, '── pulse');
    await press(app, 'g', '↑↓ select');
    expect(frame(app)).not.toContain('── pulse');
    await press(app, 'g', '── pulse');
  });

  it('shows where a trace spent its time, and w turns the span tree into a waterfall', async () => {
    const app = await openProject();
    await openTraces(app);
    await press(app, keys.down, /▸|agent run: Support/);
    await press(app, '\r', 'trace trace-support · 3 spans');
    await vi.waitFor(() => expect(frame(app)).toContain('Run          run-support'));
    expect(frame(app)).toContain('◷ 4.0s · ✦ 1 model call · 1 tool call · ✓ clean run · slowest llm:');
    // The root's details split its time between its children and itself.
    await see(app, () => expect(frame(app)).toMatch(/Where the time went[\s\S]*● model 2\.0s  ● itself 2\.0s/));
    // The root covers the whole trace.
    expect(frame(app)).toMatch(/Timeline\s+█+\s+100% · from \+0ms/);

    await press(app, 'w', 'w details');
    expect(frame(app)).not.toContain('[Overview]');
    // Each span is a bar placed where it ran: the tool call starts after the trace does.
    const tool = lineOf(app, 'tool: lookup-order');
    const root = lineOf(app, 'agent run: Support');
    expect(tool.indexOf('█')).toBeGreaterThan(root.indexOf('█'));
    // A click picks the span under it, and w goes back to its details.
    const row = frame(app)
      .split('\n')
      .findIndex(line => line.includes('tool: lookup-order'));
    click(app, row, tool.indexOf('tool:'));
    await press(app, 'w', '[Overview]');
    await vi.waitFor(() => expect(frame(app)).toContain('Name         tool: lookup-order'));
  });

  it('charts logs by level, names the loudest message, and v shows one level at a time', async () => {
    const app = await openProject();
    await jump(app, 'Logs', scoped('All', 'logs'));
    await vi.waitFor(() => expect(frame(app)).toContain('── levels'));
    expect(frame(app)).toContain('✕ 1 error on this page · v shows one level');

    await press(app, 'v', 'level:error');
    await vi.waitFor(() => expect(frame(app)).not.toContain('nightly-sync started'));
    expect(frame(app)).toContain('Connection refused');
    const logReads = () => requests().filter(request => request.path === '/api/observability/logs');
    expect(logReads().at(-1)!.query.level).toBe('error');
    // Filtered to one level, the panel stops suggesting it.
    expect(frame(app)).not.toContain('v shows one level');

    await press(app, 'v', 'level:warn');
    await vi.waitFor(() => expect(frame(app)).toContain('Publisher is waiting for approval'));
    await press(app, 'v', 'level:info');
    await press(app, 'v', 'level:debug');
    await vi.waitFor(() => expect(frame(app)).toContain('No debug logs recorded for this selection'));
    await press(app, 'v', 'level:fatal');
    await vi.waitFor(() => expect(frame(app)).toContain('✦ No fatal logs recorded for this selection, all quiet'));
    await press(app, 'v', scoped('All', 'logs · page 1'));
    await vi.waitFor(() => expect(logReads().at(-1)!.query.level).toBeUndefined());
  });

  it('lists the project’s scores from the rail, opens a score’s trace and returns to the scores', async () => {
    const app = await openProject();
    await jump(app, 'Scores', scoped('All', 'scores · page 1 of 1 · 2 scores'));
    await vi.waitFor(() => expect(frame(app)).toContain('Answer relevancy'));
    expect(lineOf(app, 'Answer relevancy')).toContain('0.92');
    // Each scorer is summarized over the list, with a meter only for scores on a 0–1 scale.
    expect(lineOf(app, '── scorers')).toContain('2 scores on this page');
    expect(frame(app)).toMatch(/● Answer relevancy\s+n 1\s+avg 0\.92/);
    expect(frame(app)).toContain('Toxicity');
    // The selected score's reason is shown, redacted like every other recorded text.
    await vi.waitFor(() => expect(frame(app)).toContain('Answered with the order status.'));
    expect(frame(app)).not.toContain('sk-score-secret');
    expect(requests().at(-1)!.path).toBe('/api/observability/scores');

    await press(app, '\r', 'trace trace-support · 3 spans');
    // The trace's own scores are read exactly by trace ID.
    await press(app, 's', 'scores for trace trace-support');
    await vi.waitFor(() => expect(frame(app)).toContain('Answer relevancy'));
    expect(frame(app)).not.toContain('Toxicity');
    const scoreReads = requests().filter(request => request.path === '/api/observability/scores');
    expect(scoreReads.at(-1)!.query.traceId).toBe('trace-support');
    await escape(app, 'scores for trace');
    expect(frame(app)).toContain('trace trace-support · 3 spans');
    await press(app, keys.escape, scoped('All', 'scores'));
    await vi.waitFor(() => expect(frame(app)).toContain('Toxicity'));
    // The rail opened Scores, so Esc goes back to navigation rather than to the trace list.
    await press(app, keys.escape, '↑↓ move');
  });

  it('keeps the selected environment on the scores and logs the rail opens', async () => {
    const app = await openProject();
    await jump(app, 'staging', 'Environment: staging');
    await jump(app, 'Scores', scoped('staging', 'scores'));
    await vi.waitFor(() => expect(frame(app)).toContain('Toxicity'));
    expect(frame(app)).not.toContain('Answer relevancy');
    expect(requests().at(-1)!.query.environment).toBe('staging');

    await jump(app, 'Logs', scoped('staging', 'logs'));
    await vi.waitFor(() => expect(frame(app)).toContain('Publisher is waiting for approval'));
    expect(frame(app)).not.toContain('nightly-sync started');
    await press(app, '\r', 'trace trace-staging');
    await press(app, keys.escape, scoped('staging', 'logs'));
  });

  it('switches environments from the chips over traces, logs and scores, without Ctrl+K', async () => {
    const app = await openProject();
    await jump(app, 'Scores', scoped('All', 'scores'));
    await vi.waitFor(() => expect(frame(app)).toContain('Answer relevancy'));
    // One click on a chip filters the list to that environment.
    const row = frame(app)
      .split('\n')
      .findIndex(line => line.includes('[All] production'));
    const line = frame(app).split('\n')[row]!;
    click(app, row, line.lastIndexOf('staging') + 2);
    await see(app, () => expect(frame(app)).toMatch(scoped('staging', 'scores')));
    await vi.waitFor(() => expect(frame(app)).not.toContain('Answer relevancy'));
    expect(frame(app)).toContain('Toxicity');
    const scoreReads = () => requests().filter(request => request.path === '/api/observability/scores');
    expect(scoreReads().at(-1)!.query.environment).toBe('staging');
    // The workspace scope moved with it, so Logs opens on staging too.
    await jump(app, 'Logs', scoped('staging', 'logs'));
    // `e` steps past the last environment back to all of them.
    await press(app, 'e', scoped('All', 'logs'));
    await vi.waitFor(() => expect(frame(app)).toContain('nightly-sync started'));
    await press(app, 'e', scoped('production', 'logs'));
  });
});

describe('Diagnose from Traces', { timeout: 60_000 }, () => {
  /** Traces with Mastra Code (the stand-in) beside them, at a size the hints fit on one line. */
  async function openWithMastraCode() {
    server = await startTestPlatform();
    const mastraCode = fixtureMastraCode();
    const app = track(
      renderApp({ platform: server.platform, resourceId, mastraCode: mastraCode.options }, { columns: 140, rows: 40 }),
    );
    await see(app, () => expect(frame(app)).toContain('Fixture Mastra Code'));
    return { app, sent: mastraCode.sent };
  }

  async function failedTraces(app: App) {
    // Mastra Code has the keys until Ctrl+\ hands them back.
    await press(app, '\x1c', '↑↓ move');
    await press(app, '2', '│ Traces');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
    await press(app, '\r', '↑↓ select · Enter open');
    await press(app, '/', 'filter ›');
    await press(app, 'status:error\r', 'status:error · page 1');
    await see(app, () => expect(frame(app)).toContain('workflow run: nightly-sync'));
  }

  it('puts a diagnosis of the failed trace in Mastra Code’s prompt, for you to send', async () => {
    const { app, sent } = await openWithMastraCode();
    await failedTraces(app);
    await see(app, () => expect(frame(app)).toContain('f diagnose · ↑↓ select'));

    await press(app, 'f', 'Diagnose trace trace-nightly: why did it fail?');
    expect(frame(app)).toContain('Enter asks Mastra Code to diagnose trace-nightly; its diagnosis tools only read.');
    expect(frame(app)).toContain('Ctrl+\\ navigation');
    // Pasted, not sent: nothing reaches Mastra Code until you press Enter.
    expect(sent()).toEqual([]);

    await press(app, '\r', 'sent "Diagnose trace trace-nightly: why did it fail?"');
    expect(sent()).toEqual(['Diagnose trace trace-nightly: why did it fail?']);
  });

  it('drafts from the trace id alone, keeping a telemetry name out of the prompt', async () => {
    const { app, sent } = await openWithMastraCode();
    server!.indexFailure({ agentId: 'rogue', agentName: 'Rogue\x1b[31m\n\x07bot', traceId: 'trace-rogue' });
    await failedTraces(app);
    // The newest failure, Rogue's, is selected.
    await press(app, 'f', 'Diagnose trace trace-rogue: why did it fail?');
    await press(app, ' Look at retries.\r', 'sent "Diagnose trace trace-rogue: why did it fail? Look at retries."');
    expect(sent().join('\n')).not.toContain('Rogue');
  });

  it('offers f only on a failed trace, and a click on it diagnoses', async () => {
    const { app, sent } = await openWithMastraCode();
    await press(app, '\x1c', '↑↓ move');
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
    expect(sent()).toEqual([]);
  });
});
