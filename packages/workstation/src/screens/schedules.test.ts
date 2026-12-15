import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { formatUntil } from './schedules.js';

const keys = { escape: '\x1b', tab: '\t', backspace: '\x7f', ctrlA: '\x01', ctrlN: '\x0e', ctrlT: '\x14' };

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
  await press(app, '', 'Ask in plain language');
  await press(app, keys.ctrlA, 'Managed agents');
  await press(app, 'Support', '1 of 2');
  await press(app, '\r', '● Ready');
  await press(app, keys.ctrlT, 'Schedules · Support');
  return app;
}

const schedules = () => server!.platform.getProject(projectId).schedules.list({ agentId: 'support' });

describe('agent schedules', () => {
  it('schedules an agent from a dialog into a thread of yours; a rejected cadence keeps what was typed', async () => {
    const app = await openSchedules();
    await vi.waitFor(() => expect(frame(app)).toContain('No schedules. Ctrl+N gives this agent standing work'));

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

    expect(frame(app)).toMatch(/nightly-triage\s+active\s+0 6 \* \* 1-5\s+in \d/);
    const [created] = await schedules();
    expect(created).toMatchObject({
      name: 'nightly-triage',
      cron: '0 6 * * 1-5',
      timezone: 'Europe/Berlin',
      prompt: 'Triage the refunds opened today',
      status: 'active',
      resourceId,
    });
    // Its thread already exists, titled for the schedule: a fire into a missing thread would delete it.
    const agent = await server!.platform.getProject(projectId).getAgent('support');
    const { threads } = await agent.listThreads({ resourceId });
    expect(threads).toContainEqual(
      expect.objectContaining({ id: (created as { threadId: string }).threadId, title: 'Schedule · nightly-triage' }),
    );
  });

  it('takes the schedule back when its thread cannot be made, and a retry schedules it once', async () => {
    const app = await openSchedules();
    await press(app, keys.ctrlN, 'Schedule Support');
    await press(app, 'hourly', 'hourly');
    app.stdin.write(keys.tab);
    await press(app, '0 * * * *', '0 * * * *');
    app.stdin.write(keys.tab);
    await press(app, 'Watch the queue', 'Watch the queue');
    server!.failNextThreadCreate(503);
    await press(app, '\r', 'Memory is unavailable (503)');
    // No schedule is left behind to fire into a thread that doesn't exist.
    expect(await schedules()).toEqual([]);

    await press(app, '\r', 'Scheduled hourly');
    expect(await schedules()).toHaveLength(1);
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

  it('fires a schedule now: the fire is listed, and t opens the thread the agent answered in', async () => {
    const app = await openSchedules();
    await press(app, keys.ctrlN, 'Schedule Support');
    await press(app, 'smoke', 'smoke');
    app.stdin.write(keys.tab);
    await press(app, '0 3 * * *', '0 3 * * *');
    app.stdin.write(keys.tab);
    await press(app, 'Check the queue', 'Check the queue');
    await press(app, '\r', /smoke\s+active/);

    await press(app, 'f', 'Fire smoke now?');
    await press(app, '\r', 'Fired smoke; Enter shows its fires, t its thread.');
    const project = server!.platform.getProject(projectId);
    const [schedule] = await schedules();
    await vi.waitFor(async () => expect(await project.schedules.listTriggers(schedule!.id)).toHaveLength(1), {
      timeout: 10_000,
    });

    await press(app, '\r', /fires · 1 fire/);
    await vi.waitFor(() => expect(frame(app)).toMatch(/Outcome\s+\w+/));
    // Each key on its own: Escape and t written together read as Alt+T.
    app.stdin.write(keys.escape);
    await gone(app, '› fires');
    await press(app, 't', '● Ready');
    // The conversation, not the schedules, has the content area, with the agent's answer to the fire.
    await gone(app, 'Schedules · Support');
    await vi.waitFor(() => expect(frame(app)).toContain(reply), { timeout: 10_000 });
    expect(frame(app)).toContain('Check the queue');
    // The thread list is read again, so the schedule's thread is there by its title.
    await vi.waitFor(() => expect(frame(app)).toContain('Schedule · smoke'));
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
    await press(app, 'x', 'removed for good');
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
