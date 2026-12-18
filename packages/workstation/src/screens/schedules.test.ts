import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { formatUntil } from './schedules.js';

const keys = {
  escape: '\x1b',
  tab: '\t',
  down: '\x1b[B',
  up: '\x1b[A',
  backspace: '\x7f',
  ctrlA: '\x01',
  ctrlN: '\x0e',
  ctrlT: '\x14',
};

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await vi.waitFor(() => expect(frame(app)).toMatch(expected));
}

async function gone(app: TestApp, text: string) {
  await vi.waitFor(() => expect(frame(app)).not.toContain(text));
}

/** Support's schedules, opened from its conversation with Ctrl+T. */
async function openSchedules() {
  server = await startTestPlatform();
  const app = renderApp({ platform: server.platform, resourceId }, { columns: 140, rows: 40 });
  apps.push(app);
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, keys.ctrlA, 'Managed agents');
  await press(app, 'Support', '1 of 2');
  await press(app, '\r', '● Ready');
  await press(app, keys.ctrlT, 'Schedules · Support');
  return app;
}

const schedules = () => server!.platform.getProject(projectId).schedules.list({ agentId: 'support' });

describe('agent schedules', () => {
  it('schedules an agent from a dialog; a rejected time zone keeps what was typed', async () => {
    const app = await openSchedules();
    await vi.waitFor(() => expect(frame(app)).toContain('No schedules. Ctrl+N gives this agent recurring work'));
    expect(frame(app)).toContain('Each run starts a new thread of yours, or posts');

    await press(app, keys.ctrlN, 'Schedule Support');
    await press(app, 'nightly-triage', 'nightly-triage');
    app.stdin.write(keys.tab);
    await press(app, '0 6 * * 1-5', '0 6 * * 1-5');
    app.stdin.write(keys.tab);
    await press(app, 'Triage the refunds opened today', 'opened today');
    app.stdin.write(keys.tab);
    await press(app, 'Mars/Base', 'Mars/Base');
    // The server checks the zone; the dialog keeps every field for a fix.
    await press(app, '\r', 'Invalid timezone');
    expect(frame(app)).toContain('Failed · schedules.create');
    expect(frame(app)).toContain('nightly-triage');
    expect(await schedules()).toEqual([]);
    for (const _ of 'Mars/Base') app.stdin.write(keys.backspace);
    await press(app, 'Europe/Berlin', 'Europe/Berlin');
    await press(app, '\r', /Scheduled nightly-triage; next fire in \d/);
    await gone(app, 'Schedule Support');

    // The notice lands before the list re-read does.
    await vi.waitFor(() => expect(frame(app)).toMatch(/nightly-triage\s+active\s+0 6 \* \* 1-5\s+in \d/));
    const [created] = await schedules();
    expect(created).toMatchObject({
      name: 'nightly-triage',
      cron: '0 6 * * 1-5',
      timezone: 'Europe/Berlin',
      prompt: 'Triage the refunds opened today',
      status: 'active',
    });
    // Each run starts a new thread, as on the Platform, which refuses a pinned thread or resource.
    expect(created).not.toHaveProperty('threadId');
    expect(created).not.toHaveProperty('resourceId');
    expect(frame(app)).not.toContain('fire now');
    // The Platform's default end, 30 days out, is shown rather than implied away.
    const days = ((created as { endAt: number }).endAt - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    expect(frame(app)).toMatch(/Ends\s+\S+.*UTC/);
  });

  it('refuses a six-field cron and an out-of-range lifetime, keeping the form; a lifetime sets the end', async () => {
    const app = await openSchedules();
    await press(app, keys.ctrlN, 'Runs for (days, optional)');
    expect(frame(app)).toMatch(/stops repeating after 30 days unless Runs\s*│?\s*│?\s*for says otherwise/);
    await press(app, 'quarterly', 'quarterly');
    app.stdin.write(keys.tab);
    await press(app, '0 0 6 * * 1', '0 0 6 * * 1');
    app.stdin.write(keys.tab);
    await press(app, 'Review the quarter', 'Review the quarter');
    app.stdin.write(keys.tab);
    app.stdin.write(keys.tab);
    await press(app, '120', '120');
    await press(app, '\r', 'Runs for takes a whole number of days');
    for (const _ of '120') app.stdin.write(keys.backspace);
    await press(app, '60', /› 60\s/);
    await press(app, '\r', 'Use a five-field cron');
    expect(frame(app)).toContain('Review the quarter');
    expect(await schedules()).toEqual([]);

    // Up from the lifetime field, back to the cadence.
    for (let field = 0; field < 3; field++) app.stdin.write(keys.up);
    for (const _ of '0 0 6 * * 1') app.stdin.write(keys.backspace);
    await press(app, '0 6 * * 1', '0 6 * * 1');
    await press(app, '\r', 'Scheduled quarterly');
    const [created] = await schedules();
    const days = ((created as { endAt: number }).endAt - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(59.9);
    expect(days).toBeLessThanOrEqual(60);
  });

  it('pauses and resumes after asking, and Escape asks nothing of the server', async () => {
    const app = await openSchedules();
    await press(app, keys.ctrlN, 'Schedule Support');
    await press(app, 'weekly-report', 'weekly-report');
    app.stdin.write(keys.tab);
    await press(app, '0 9 * * 1', '0 9 * * 1');
    app.stdin.write(keys.tab);
    await press(app, 'Summarize last week’s refunds', 'last week');
    await press(app, '\r', /weekly-report\s+active/);

    await press(app, ' ', 'Pause weekly-report?');
    app.stdin.write(keys.escape);
    await gone(app, 'Pause weekly-report?');
    expect((await schedules())[0]!.status).toBe('active');

    await press(app, ' ', 'The scheduler skips it until resumed');
    await press(app, '\r', 'Paused weekly-report.');
    await vi.waitFor(() => expect(frame(app)).toMatch(/weekly-report\s+paused\s+0 9 \* \* 1\s+—/));
    expect((await schedules())[0]!.status).toBe('paused');

    await press(app, ' ', 'Resume weekly-report?');
    await press(app, '\r', 'Resumed weekly-report.');
    await vi.waitFor(() => expect(frame(app)).toMatch(/weekly-report\s+active/));
    expect((await schedules())[0]!.status).toBe('active');
  });

  it('opens the conversation a schedule the agent pinned runs in, with t', async () => {
    const app = await openSchedules();
    await server!.seedThread({
      agentId: 'support',
      threadId: 'triage-1',
      title: 'Refund triage',
      at: new Date(Date.now() - 60_000),
      messages: [{ role: 'user', text: 'Keep an eye on refunds every morning.' }],
    });
    await server!.seedAgentSchedule({
      agentId: 'support',
      name: 'morning-refunds',
      cron: '0 7 * * *',
      prompt: 'Check refunds',
      threadId: 'triage-1',
    });
    // The agent also pinned one to a teammate's conversation, which isn't yours to open.
    await server!.seedAgentSchedule({
      agentId: 'support',
      name: 'teammate-payouts',
      cron: '0 8 * * *',
      prompt: 'Check payouts',
      threadId: 'teammate-1',
      resourceId: 'teammate',
    });
    await press(app, '\x12', /▸● morning-refunds\s+active/);
    expect(frame(app)).toContain('t thread');
    // No end, as on a core server or a schedule older than the Platform's limit: it repeats until deleted.
    expect(frame(app)).toMatch(/Ends\s+never/);
    await press(app, keys.down, /▸● teammate-payouts/);
    expect(frame(app)).not.toContain('t thread');
    await press(app, keys.up, /▸● morning-refunds/);
    expect(frame(app)).toMatch(/Thread\s+triage-1/);
    await press(app, 't', '● Ready');
    await gone(app, 'Schedules · Support');
    await vi.waitFor(() => expect(frame(app)).toContain('Keep an eye on refunds every morning.'));
  });

  it('shows a one-off schedule as running once, with no end of its own', async () => {
    const app = await openSchedules();
    await server!.seedAgentSchedule({
      agentId: 'support',
      name: 'quarter-close',
      prompt: 'Close the quarter.',
      runAt: Date.now() + 86_400_000,
    });
    await press(app, '\x12', /quarter-close\s+active\s+once /);
    expect(frame(app)).toMatch(/Ends\s+—/);
    expect(frame(app)).not.toMatch(/Ends\s+never/);
  });

  it('deletes after asking; a schedule gone from the server shows the failure in the dialog', async () => {
    const app = await openSchedules();
    const project = server!.platform.getProject(projectId);
    for (const name of ['first', 'second']) {
      await press(app, keys.ctrlN, 'Schedule Support');
      await press(app, name, name);
      app.stdin.write(keys.tab);
      await press(app, '0 1 * * *', '0 1 * * *');
      app.stdin.write(keys.tab);
      await press(app, 'Tidy up', 'Tidy up');
      await press(app, '\r', `Scheduled ${name}`);
    }
    await vi.waitFor(() => expect(frame(app)).toContain('2 schedules'));

    // Someone else deletes the selected one; pausing it now fails, and says why.
    const selected = (await schedules()).find(row =>
      new RegExp(`▸● ${(row as { name: string }).name}\\b`).test(frame(app)),
    );
    expect(selected).toBeDefined();
    await project.schedules.delete(selected!.id);
    await press(app, ' ', /Pause \w+\?/);
    await press(app, '\r', /not found/i);
    app.stdin.write(keys.escape);
    await gone(app, 'not found');

    // Ctrl+R reads the list again; the survivor is deleted after asking.
    await press(app, '\x12', '1 schedule');
    await press(app, 'x', 'removed for everyone in the project;');
    await press(app, '\r', /Deleted \w+\./);
    await vi.waitFor(() => expect(frame(app)).toContain('No schedules.'));
    expect(await schedules()).toEqual([]);

    // Escape returns to the conversation.
    app.stdin.write(keys.escape);
    await gone(app, 'Schedules · Support');
    expect(frame(app)).toContain('● Ready');
  });
});

describe('formatUntil', () => {
  it('reads as time to go, or due once passed', () => {
    const now = Date.UTC(2026, 11, 15, 12);
    expect(formatUntil(now + 3 * 3600_000 + 20 * 60_000, now)).toBe('in 3h 20m');
    expect(formatUntil(now + 30_000, now)).toBe('in <1m');
    expect(formatUntil(now - 1, now)).toBe('due');
    expect(formatUntil(null, now)).toBe('—');
  });
});
