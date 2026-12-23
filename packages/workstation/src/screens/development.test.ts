import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { Development } from './development.js';

const keys = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
const defaultPoll = Development.pollInterval;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
  Development.pollInterval = defaultPoll;
  vi.restoreAllMocks();
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
const since = (app: TestApp, from: number) => app.frames.slice(from).map(stripVTControlCharacters).join('\n');
/** The right-hand pane, joined without whitespace so wrapped values still match. */
const detail = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split('│').slice(2).join(''))
    .join('')
    .replace(/\s+/g, '');

async function see(app: TestApp, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

/** Moves the list cursor to the row containing `text`. */
async function select(app: TestApp, text: string) {
  const rows = frame(app).split('\n');
  const from = rows.findIndex(row => row.includes('│ ▸'));
  const to = rows.findIndex(row => /│ [▸ ]●/.test(row) && row.includes(text));
  expect(to).toBeGreaterThan(0);
  const step = to > from ? keys.down : keys.up;
  for (let moves = Math.abs(to - from); moves > 0; moves--) app.stdin.write(step);
  await see(app, () =>
    expect(
      frame(app)
        .split('\n')
        .find(row => row.includes('│ ▸')),
    ).toContain(text),
  );
}

/** Opens the project, then Development, with focus in the section. */
async function openDevelopment(
  prepare?: (started: Awaited<ReturnType<typeof startTestPlatform>>) => Promise<void> | void,
  loaded: string | RegExp = /Datasets · \d+ datasets/,
) {
  server = await startTestPlatform();
  await prepare?.(server);
  const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await see(app, () => expect(frame(app)).toContain('Support'));
  await press(app, keys.escape, '↑↓ move');
  await press(app, '7', loaded);
  await press(app, '\r', 'Esc navigation');
  return { app, server, datasets: server.platform.getProject(projectId).datasets };
}

const datasetRequests = (started: Awaited<ReturnType<typeof startTestPlatform>>) =>
  started.infrastructure.requests().filter(request => request.includes('/datasets'));

describe('Development', () => {
  it('charts pass rates across experiments and how long results took, with each run against the one before', async () => {
    const { app } = await openDevelopment(async started => {
      // A second, cleaner run of the fixture's dataset, so there is a change to show.
      const datasets = started.platform.getProject(projectId).datasets;
      const { datasets: listed } = await datasets.list();
      const dataset = await datasets.get({ id: listed.find(item => item.name === 'Refund questions')!.id });
      const listedItems = await dataset.listItems();
      const items = Array.isArray(listedItems) ? listedItems : listedItems.items;
      const { experimentId } = await dataset.createExperiment({ name: 'candidate' });
      for (const item of items) {
        const startedAt = new Date('2026-12-13T10:00:00.000Z');
        await dataset.submitExperimentResult({
          experimentId,
          itemId: item.id,
          output: 'fine',
          startedAt,
          completedAt: new Date(startedAt.getTime() + 1500),
        });
      }
      await dataset.finalizeExperiment({ experimentId });
    });
    await select(app, 'Refund questions');
    await press(app, '\r', '── pass rate');
    // Oldest first: the baseline then the candidate, as columns up to 100%, best and latest beside them.
    expect(frame(app)).toMatch(/100% ┤.*best\s+100%\s+candidate/);
    expect(frame(app)).toMatch(/latest\s+100%\s+candidate\s+▲ 33 pts vs the run before/);
    expect(frame(app)).toMatch(/overall .* 5 of 6 items passed/);
    // Each experiment's items as a bar in the list.
    expect(frame(app)).toMatch(/baseline\s+completed\s+2✓ 1✗\s+█+/);

    await select(app, 'candidate');
    expect(frame(app)).toMatch(/█+\s+100% passed/);
    expect(frame(app)).toContain('✓ 3  ✕ 0  of 3');
    expect(frame(app)).toContain('▲ 33 pts vs baseline (67%)');
    expect(frame(app)).toContain('✦ clean sweep — every item passed');
    // The candidate's detail names the baseline too, so the row is picked by its status column.
    await select(app, 'baseline         completed');
    expect(frame(app)).toMatch(/█+▋?─+  67% passed/);
    expect(frame(app)).not.toContain('clean sweep');

    await press(app, '\r', '── results');
    expect(frame(app)).toMatch(/outcome\s+█+\s+✓ 2\s+✕ 1/);
    expect(frame(app)).toMatch(/took\s+p50 \S+ · p95 \S+ · max \S+/);
    expect(frame(app)).toContain('✕ 1 failed on this page');
    await select(app, 'error');
    expect(frame(app)).toContain('✕ failed');

    await press(app, 'g', 'g graphs');
    expect(frame(app)).not.toContain('── results');
    await press(app, 'g', '── results');
  });

  it('drills from datasets to experiments to results, and shows result data only when asked', async () => {
    const { app, server: started } = await openDevelopment();
    const opened = datasetRequests(started).length;
    const start = app.frames.length;
    expect(frame(app)).toContain('Datasets and experiments are project-wide.');
    expect(frame(app)).toContain(
      'Read-only. Experiments run a dataset version; results hold each item and its scores.',
    );

    await select(app, 'Empty dataset');
    await press(app, '\r', 'This dataset has no experiments.');
    expect(frame(app)).not.toContain('● Failed');
    await press(app, keys.escape, 'Enter experiments');

    await select(app, 'Refund questions');
    expect(detail(app)).toContain('DescriptionQuestionscustomersaskaboutrefunds');
    await press(app, '\r', 'Datasets › Refund questions · 2 experiments');
    await select(app, 'baseline');
    expect(frame(app)).toMatch(/baseline\s+completed\s+2✓ 1✗/);
    expect(detail(app)).toContain('Items3total·2succeeded·1failed·0skipped');
    expect(detail(app)).toContain('TargetSubmittedbythecaller');

    await press(app, '\r', 'Datasets › Refund questions › baseline · 3 results');
    expect(frame(app).match(/│ [▸ ]● ok /g)).toHaveLength(2);
    await select(app, 'error');
    expect(detail(app)).toContain('ErrorToollookupfailed:indexunavailable');
    expect(detail(app)).not.toContain('Applicationdata');

    // Results are application data: hidden until asked for, redacted when shown.
    // Find the result for the card question among the successful rows.
    const okRows = () =>
      frame(app)
        .split('\n')
        .filter(row => /│ [▸ ]● ok /.test(row));
    for (const row of okRows()) {
      await select(app, row.slice(row.indexOf('ok '), row.indexOf('ok ') + 20));
      await press(app, '\r', 'Application data');
      if (detail(app).includes('Yes,anycardworks.')) break;
      await press(app, '\r', 'Enter input/output');
    }
    expect(detail(app)).toContain('InputCanIrefundtoadifferentcard?');
    expect(detail(app)).toContain('OutputYes,anycardworks.token=[redacted]');
    expect(detail(app)).toContain('GroundtruthNo,onlytheoriginalcard.');
    await press(app, keys.escape, 'Enter input/output');
    expect(detail(app)).not.toContain('Applicationdata');

    await press(app, keys.escape, '2 experiments');
    await press(app, keys.escape, /Datasets · 2 datasets/);
    await press(app, keys.escape, '↑↓ move');

    for (const secret of ['sk-live-should-never-render', 'pwned']) expect(since(app, start)).not.toContain(secret);
    expect(
      datasetRequests(started)
        .slice(opened)
        .every(request => request.startsWith('GET ')),
    ).toBe(true);
  });

  it('pages datasets without reading every page and keeps the selection by ID across a refresh', async () => {
    const { app, datasets } = await openDevelopment(async started => {
      const { datasets } = started.platform.getProject(projectId);
      for (let i = 0; i < 23; i++) await datasets.create({ name: `Bulk ${String(i).padStart(2, '0')}` });
    });
    expect(frame(app)).toContain('25 datasets · page 1, more');
    expect(frame(app).match(/│ [▸ ]●/g)).toHaveLength(20);
    const before = datasetRequests(server!).filter(request => request.startsWith('GET ')).length;
    await press(app, 'n', '· page 2 ·');
    expect(frame(app).match(/│ [▸ ]●/g)).toHaveLength(5);
    expect(frame(app)).toContain('Refund questions');
    expect(datasetRequests(server!).filter(request => request.startsWith('GET ')).length).toBe(before + 1);
    await press(app, 'p', 'page 1, more');

    await select(app, 'Bulk 19');
    await datasets.create({ name: 'Newest' });
    await press(app, 'r', '26 datasets');
    expect(frame(app)).toContain('Newest');
    expect(
      frame(app)
        .split('\n')
        .find(row => row.includes('│ ▸')),
    ).toContain('Bulk 19');
  });

  it('tells a failed read from an empty one and keeps rows marked stale when a refresh fails', async () => {
    const { app, server: started } = await openDevelopment(started => {
      started.infrastructure.fail(projectId, 'datasets', 503);
    }, '● Failed');
    expect(frame(app)).toContain('Resource service unavailable');
    expect(frame(app)).not.toContain('No datasets');

    started.infrastructure.fail(projectId, 'datasets', undefined);
    await press(app, 'r', '2 datasets');
    started.infrastructure.fail(projectId, 'datasets', 403);
    await press(app, 'r', 'Stale: refresh failed');
    expect(frame(app)).toContain('Refund questions');
  });

  it.each(['older rows', 'a failure'] as const)('ignores a superseded read that answers late with %s', async late => {
    const { app, server: started, datasets } = await openDevelopment();
    const reads = () => datasetRequests(started).filter(request => request.startsWith('GET ')).length;

    const releaseFirst = started.infrastructure.hold('datasets');
    const before = reads();
    await press(app, 'r', 'datasets');
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    const releaseSecond = started.infrastructure.hold('datasets');
    await press(app, 'r', 'datasets');
    await vi.waitFor(() => expect(reads()).toBe(before + 2));

    const added = await datasets.create({ name: 'Arrived later' });
    releaseSecond();
    await see(app, () => expect(frame(app)).toContain('3 datasets'));
    const answered = app.frames.length;
    if (late === 'a failure') started.infrastructure.fail(projectId, 'datasets', 503);
    else await datasets.delete({ id: added.id });
    releaseFirst();
    // Reads retry failures with backoff; wait until the superseded read has stopped retrying.
    let count = -1;
    while (count !== reads()) {
      count = reads();
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    expect(since(app, answered)).not.toContain('Stale');
    expect(since(app, answered)).not.toContain('2 datasets');
    expect(frame(app)).toContain('Arrived later');
  });

  it('re-reads an unfinished experiment while visible and stops polling after leaving', async () => {
    Development.pollInterval = 40;
    const setTimer = vi.spyOn(globalThis, 'setInterval');
    const clearTimer = vi.spyOn(globalThis, 'clearInterval');
    const { app, server: started } = await openDevelopment();
    const reads = () => datasetRequests(started).filter(request => /\/experiments$/.test(request)).length;

    await select(app, 'Refund questions');
    await press(app, '\r', '2 experiments');
    expect(frame(app)).toMatch(/draft prompt\s+running/);
    await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));

    await press(app, keys.escape, '2 datasets');
    await new Promise(resolve => setTimeout(resolve, 100));
    const left = reads();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(reads()).toBe(left);

    const timers = setTimer.mock.calls.flatMap((call, index) =>
      call[1] === Development.pollInterval ? [setTimer.mock.results[index]!.value] : [],
    );
    expect(timers.length).toBeGreaterThan(0);
    const cleared = new Set(clearTimer.mock.calls.map(call => call[0]));
    expect(timers.filter(timer => !cleared.has(timer))).toEqual([]);
  });
});
