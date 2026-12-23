import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { CONCURRENCY, FAILURE_SCAN, FLEET_AGENTS, FLEET_THREAD_PAGES, FLEET_THREADS, POLL_MS } from './fleet.js';

const keys = { escape: '\x1b', tab: '\t', down: '\x1b[B', ctrlK: '\x0b', ctrlR: '\x12' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');

async function press(app: TestApp, input: string, expected: string | RegExp, timeout = 5_000) {
  app.stdin.write(input);
  await vi.waitFor(() => expect(frame(app)).toMatch(expected), { timeout });
}

/** The line of the frame that contains `text`. */
const line = (app: TestApp, text: string) =>
  frame(app)
    .split('\n')
    .find(row => row.includes(text)) ?? '';

/** The activity row the cursor is on. */
const selectedEvent = (app: TestApp) =>
  frame(app)
    .split('\n')
    .find(row => /▸ [\dms ]+ago/.test(row)) ?? '';

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/**
 * Support owes a planner an answer; Publisher got a release-notes task from the person and asked
 * Support for a reply. Publisher is on a schedule. One signal is malformed.
 */
async function seedFleet() {
  server = await startTestPlatform();
  await server.seedThread({
    agentId: 'support',
    threadId: 'support-1',
    at: minutesAgo(30),
    messages: [
      {
        role: 'signal',
        text: 'Which refunds are stuck?',
        metadata: {
          signal: {
            type: 'user-message',
            attributes: { fromAgentId: 'planner', fromThreadId: 'plan-1', requestId: 'req-7' },
          },
        },
      },
      { role: 'assistant', text: 'Looking into the stuck refunds now.' },
      // Malformed: attributes of the wrong type count as nothing, not as a request.
      { role: 'signal', text: 'noise', metadata: { signal: { type: 'notification', attributes: { requestId: 7 } } } },
    ],
  });
  await server.seedThread({
    agentId: 'publisher',
    threadId: 'publisher-1',
    at: minutesAgo(2),
    messages: [
      { role: 'signal', text: 'Draft the release notes for 1.4.', metadata: { signal: { type: 'user' } } },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'result', toolName: 'agent_signal_send', result: { requestId: 'req-9' } },
          },
          { type: 'text', text: 'Asked Support for the refund changes.' },
        ],
      },
    ],
  });
  await server.platform
    .getProject(projectId)
    .schedules.create({ agentId: 'publisher', cron: '0 9 * * 1', prompt: 'Weekly release notes.' });
  return server;
}

async function openFleet(options: { columns?: number } = {}) {
  const app = renderApp({ platform: server!.platform, resourceId }, { columns: options.columns ?? 140, rows: 40 });
  apps.push(app);
  await press(app, '', 'Ask in plain language');
  await press(app, keys.ctrlK, 'Go to');
  await press(app, 'Fleet', 'Fleet');
  await press(app, '\r', /\d+ agents?\b/);
  return app;
}

describe('fleet overview', { timeout: 30_000 }, () => {
  it('shows each agent with what it owes, its schedules and model, over activity newest first', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', '2 agents · 1 owes a reply · 1 on a schedule');

    const support = line(app, '▸ Support');
    expect(support).toMatch(/owes 1/);
    expect(support).toMatch(/1 open, 1 due/);
    expect(support).toMatch(/mock-provider\/mock-model-id/);
    expect(support).toMatch(/29m \d+s ago/);
    const publisher = line(app, '  Publisher');
    expect(publisher).toMatch(/active/);
    expect(publisher).toMatch(/1 active$/);
    expect(publisher).not.toMatch(/open/);

    const feed = frame(app).slice(frame(app).indexOf('Activity')).split('\n');
    const order = [
      /Publisher\s+replied Asked Support for the refund changes\./,
      /Publisher\s+asked for a reply \(request req-9\)/,
      /Publisher\s+you → Draft the release notes for 1\.4\./,
      /Support\s+got a signal — noise/,
      /Support\s+replied Looking into the stuck refunds now\./,
      /Support\s+was asked for a reply from planner \(request req-7\) — Which refunds are stuck\?/,
    ].map(pattern => feed.findIndex(row => pattern.test(row)));
    expect(
      order.every(index => index >= 0),
      String(order),
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('opens the agent from its row, and an event’s thread from the feed, by key and by click', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');

    await press(app, '\r', '● Ready');
    expect(frame(app)).toContain('▸ Agents');
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', 'owes 1');

    // Tab moves to the activity; Enter opens the newest event's thread.
    await press(app, keys.tab, /▸ [\dms ]+ago\s+Publisher/);
    await press(app, '\r', 'Asked Support for the refund changes.');
    expect(frame(app)).toContain('▸ Agents');
    expect(frame(app)).toContain('Draft the release notes for 1.4.');

    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', 'owes 1');
    const rows = frame(app).split('\n');
    const row = rows.findIndex(text => text.includes('Which refunds are stuck?'));
    const col = rows[row]!.indexOf('Support') + 1;
    app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
    await vi.waitFor(() => expect(frame(app)).toContain('Looking into the stuck refunds now.'));
    expect(frame(app)).toContain('▸ Agents');
    expect(frame(app)).not.toContain('Draft the release notes for 1.4.');
  });

  it('delegates to the selected agent after the form is sent; cancelling sends nothing', async () => {
    const platform = await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    const sent = async () => {
      const agent = await platform.platform.getProject(projectId).getAgent('support');
      const { threads } = await agent.listThreads({ resourceId });
      return threads.filter(thread => thread.id.startsWith('delegation-'));
    };

    await press(app, 'd', 'Delegate to Support');
    expect(frame(app)).toContain('Sends the task as your message in a new thread with');
    await press(app, 'Close the stuck refunds', 'Close the stuck refunds');
    await press(app, keys.escape, 'owes 1');
    expect(await sent()).toEqual([]);

    await press(app, 'd', 'Delegate to Support');
    await press(app, 'Close the stuck refunds', 'Close the stuck refunds');
    await press(app, '\r', /Sent to Support in thread delegation-/);
    expect(await sent()).toHaveLength(1);
    // The next read shows the task and the agent's answer in the feed.
    await vi.waitFor(() => expect(frame(app)).toContain('you → Close the stuck refunds'), { timeout: 10_000 });
    await vi.waitFor(() => expect(frame(app)).toContain(`replied ${reply}`), { timeout: 10_000 });
  });

  it('shows a delegated task at once, even when a read of that agent from before the send is still out', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    // A refresh reads Support's threads before the task is sent, and its answer is held up past the send.
    let answer = () => {};
    const held = new Promise<void>(resolve => (answer = resolve));
    server!.afterNextThreadList('support', () => held);
    const reads = server!.threadListReads('support');
    app.stdin.write(keys.ctrlR);
    await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(reads + 1));

    await press(app, 'd', 'Delegate to Support');
    await press(app, 'Close the stuck refunds', 'Close the stuck refunds');
    await press(app, '\r', /Sent to Support in thread delegation-/);
    answer();
    // Well inside a poll: the read after the send asks Support again rather than waiting on the old one.
    await vi.waitFor(() => expect(frame(app)).toContain('you → Close the stuck refunds'), { timeout: POLL_MS / 3 });
  });

  it("marks an agent whose threads can't be read and keeps the rest of the fleet", async () => {
    const platform = await seedFleet();
    platform.failThreadLists('support', 503);
    const app = await openFleet();
    await press(app, '', /▸ Support\s+read failed/);
    expect(frame(app)).toContain('Support: Memory is unavailable (503)');
    expect(line(app, '  Publisher')).toMatch(/active/);
    expect(frame(app)).toContain('you → Draft the release notes for 1.4.');
    expect(frame(app)).not.toContain('Which refunds are stuck?');
  });

  it('still counts a request after a few newer threads with the agent', async () => {
    const platform = await seedFleet();
    for (const [n, minutes] of [
      [1, 20],
      [2, 10],
      [3, 5],
    ] as const)
      await platform.seedThread({
        agentId: 'support',
        threadId: `support-later-${n}`,
        at: minutesAgo(minutes),
        messages: [{ role: 'signal', text: `Follow-up ${n}`, metadata: { signal: { type: 'user' } } }],
      });
    const app = await openFleet();
    await press(app, '', /▸ Support\s+owes 1/);
    expect(frame(app)).toContain('you → Follow-up 3');
  });

  it(`reads at most ${FLEET_AGENTS} agents and says so`, async () => {
    server = await startTestPlatform();
    const project = server.platform.getProject(projectId);
    for (let n = 1; n <= FLEET_AGENTS; n++) await project.createAgent({ name: `worker-${n}`, instructions: 'Work.' });
    const app = await openFleet();
    await press(app, '', `${FLEET_AGENTS + 2} agents · reading the first ${FLEET_AGENTS}`, 10_000);
  });

  it("lists Operator's coding run while it runs and after, and its row opens the Workstation", async () => {
    server = await startTestPlatform();
    server.sandboxes.state.scenario = 'approval';
    server.sandboxes.createRepo('demo', { 'src/sum.ts': 'export const sum = (a, b) => a - b;\n' });
    const repo = `${process.env.MASTRA_WORKSPACE_PROXY_URL}/git/demo`;
    const app = renderApp(
      { platform: server.platform, resourceId, assistant: { ...server.assistantGateway, coding: { pollMs: 50 } } },
      { columns: 140, rows: 40 },
    );
    apps.push(app);
    await press(app, '', 'Ask in plain language');
    app.stdin.write(`code: write the fix repo ${repo}`);
    await vi.waitFor(() => expect(frame(app)).toContain('code: write the fix'));
    await press(app, '\r', 'Allow?');
    await press(app, 'y', 'Mastra Code wants to run write_file', 20_000);

    const toFleet = async (expected: RegExp) => {
      await press(app, keys.ctrlK, 'Go to');
      await press(app, 'Fleet', 'Fleet');
      await press(app, '\r', expected);
    };
    await toFleet(/Operator\s+running\s+Mastra Code/);
    expect(frame(app)).toMatch(/Operator\s+started a coding run: write the fix/);

    // Operator's row is the Workstation section, where the run is waiting on its approval.
    await press(app, keys.down + keys.down, /▸ Operator/);
    await press(app, '\r', 'Mastra Code wants to run write_file');
    await press(app, 'y', /Run \w{8} finished\./, 20_000);

    await toFleet(/Operator\s+idle\s+Mastra Code/);
    expect(frame(app)).toMatch(/Operator\s+coding run \w+ · \w+: write the fix/);
  });

  it('says the fleet is empty of activity rather than showing nothing', async () => {
    server = await startTestPlatform();
    const app = await openFleet();
    await press(app, '', 'Nothing yet in your threads with these agents.');
    expect(line(app, '▸ Support')).toMatch(/idle/);
  });

  it('shows the rest of the fleet while one agent hangs, keeps waiting on that agent, and asks it again after about a minute', async () => {
    await seedFleet();
    // Only the interval is faked: the reads themselves are real requests to the stand-in.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const release = server!.holdThreadLists('support');
      const before = server!.threadListReads('support');
      await server!.seedThread({
        agentId: 'publisher',
        threadId: 'publisher-2',
        at: new Date(),
        messages: [{ role: 'assistant', text: 'Release notes for 1.4 are drafted.' }],
      });
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 1));

      // The next tick stops waiting on Support: Publisher's news lands, Support keeps its last read.
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(frame(app)).toContain('Release notes for 1.4 are drafted.'));
      expect(line(app, '▸ Support')).toMatch(/slow.*1 open, 1 due/);
      expect(frame(app)).toContain('Support hasn’t answered yet · Showing its last read.');
      expect(frame(app)).toContain('Looking into the stuck refunds now.');

      // Later reads wait on the same Support read instead of asking again.
      vi.advanceTimersByTime(POLL_MS * 2);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(server!.threadListReads('support')).toBe(before + 1);

      // Stuck for about a minute: given up, Support is asked again, and the row says so. The
      // abandoned request is cancelled before its replacement goes out, so one list stays open.
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 2));
      await vi.waitFor(() => expect(server!.threadListsOpen().now).toBe(1));
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() =>
        expect(frame(app)).toContain(
          'Support took about a minute without an answer; asked again · Showing its last read.',
        ),
      );

      // Once Support answers, its row is current again and the next tick reads it afresh.
      release();
      await vi.waitFor(() => {
        vi.advanceTimersByTime(POLL_MS);
        expect(frame(app)).toMatch(/▸ Support\s+owes 1/);
      });
      expect(frame(app)).not.toContain('Showing its last read');
      const settled = server!.threadListReads('support');
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(settled + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a failure that lands while an agent hangs, beside its last read', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const release = server!.holdThreadLists('support');
      const before = server!.threadListReads('support');
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 1));
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(line(app, '▸ Support')).toMatch(/slow/));

      server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: 'trace-support-fail' });
      vi.advanceTimersByTime(POLL_MS);
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(line(app, '▸ Support')).toMatch(/1 failed.*1 open, 1 due/));
      expect(frame(app)).toContain('Support hasn’t answered yet · Showing its last read.');
      expect(server!.threadListReads('support')).toBe(before + 1);
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it(`keeps at most ${CONCURRENCY} requests open across polls while many agents hang`, async () => {
    await seedFleet();
    const project = server!.platform.getProject(projectId);
    for (let n = 1; n <= 6; n++) await project.createAgent({ name: `worker-${n}`, instructions: 'Work.' });
    const ids = Object.keys(await project.listAgents());
    expect(ids.length).toBe(8);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const before = Object.fromEntries(ids.map(id => [id, server!.threadListReads(id)]));
      // Two agents hang first; their reads are carried into polls that read the rest afresh.
      const releases = ids.slice(0, 2).map(id => server!.holdThreadLists(id));
      for (let tick = 0; tick < 2; tick++) {
        vi.advanceTimersByTime(POLL_MS);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      releases.push(...ids.slice(2).map(id => server!.holdThreadLists(id)));
      // Long enough for every read to be given up and asked again at least once.
      for (let tick = 0; tick < 12; tick++) {
        vi.advanceTimersByTime(POLL_MS);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(server!.threadListsOpen().now).toBeLessThanOrEqual(CONCURRENCY);
      }
      expect(server!.threadListsOpen().peak).toBeLessThanOrEqual(CONCURRENCY);
      // Every agent was reached, and the first ones asked again after being given up.
      for (const id of ids) expect(server!.threadListReads(id)).toBeGreaterThan(before[id]!);
      expect(ids.some(id => server!.threadListReads(id) >= before[id]! + 2)).toBe(true);
      for (const release of releases) release();
      await vi.waitFor(() => {
        vi.advanceTimersByTime(POLL_MS);
        expect(frame(app)).not.toContain('Showing its last read');
      });
      expect(server!.threadListsOpen().peak).toBeLessThanOrEqual(CONCURRENCY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a slow read that finished between polls instead of asking again', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      let release = server!.holdThreadLists('support');
      const before = server!.threadListReads('support');
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 1));
      // The next poll stops waiting: Support is shown with its last read.
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(frame(app)).toContain('Support hasn’t answered yet · Showing its last read.'));

      // Support answers between polls, then stays slow: any new request it gets would hang.
      await server!.seedThread({
        agentId: 'support',
        threadId: 'support-2',
        at: new Date(),
        messages: [{ role: 'assistant', text: 'Refunds are flowing again.' }],
      });
      const messages = server!.messageReads('support-2');
      release();
      release = server!.holdThreadLists('support');
      await vi.waitFor(() => expect(server!.messageReads('support-2')).toBeGreaterThan(messages));
      await new Promise(resolve => setTimeout(resolve, 200));

      // The next poll shows the answer it already has rather than asking again.
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(frame(app)).toContain('Refunds are flowing again.'));
      expect(frame(app)).not.toContain('Showing its last read');
      expect(server!.threadListReads('support')).toBe(before + 1);
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels held agent and schedule list requests when Fleet is left', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const releaseAgents = server!.holdAgentLists();
      const releaseSchedules = server!.holdScheduleLists();
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.listsOpen()).toEqual({ agents: 1, schedules: 1 }));

      await press(app, keys.ctrlK, 'Go to');
      await press(app, 'Traces', 'Traces');
      await press(app, '\r', /Traces/);
      await vi.waitFor(() => expect(server!.listsOpen()).toEqual({ agents: 0, schedules: 0 }));
      releaseAgents();
      releaseSchedules();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting on a hung agent when Fleet is left, and asks it afresh on return', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const release = server!.holdThreadLists('support');
      const before = server!.threadListReads('support');
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 1));

      await press(app, keys.ctrlK, 'Go to');
      await press(app, 'Traces', 'Traces');
      await press(app, '\r', /Traces/);
      await press(app, keys.ctrlK, 'Go to');
      await press(app, 'Fleet', 'Fleet');
      await press(app, '\r', /\d+ agents?\b/);
      // The read started before leaving was dropped; Support is listed again, not waited on.
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 2));

      // Both lists answer; only the new read goes on to read the thread's messages.
      const messages = server!.messageReads('support-1');
      release();
      await vi.waitFor(() => expect(server!.messageReads('support-1')).toBeGreaterThan(messages));
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(server!.messageReads('support-1')).toBe(messages + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a read stuck on the agent list finish, and gives it up after about a minute', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', /▸ Support\s+owes 1/);
      const release = server!.holdAgentLists();
      const before = server!.agentListReads();
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.agentListReads()).toBe(before + 1));
      // Ticks while that read waits leave it alone: no second read of the same list.
      vi.advanceTimersByTime(POLL_MS * 3);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(server!.agentListReads()).toBe(before + 1);

      // A read stuck for a minute is given up: the next tick starts over, and says so.
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.agentListReads()).toBe(before + 2));
      // The abandoned list request is cancelled, so only its replacement stays open.
      await vi.waitFor(() => expect(server!.listsOpen().agents).toBe(1));
      await vi.waitFor(() =>
        expect(frame(app)).toContain('The last read took about a minute without an answer · Reading again.'),
      );

      // Once a read lands, the stale note goes and the next tick reads again.
      release();
      await vi.waitFor(() => expect(frame(app)).not.toContain('took about a minute'));
      await vi.waitFor(() => {
        vi.advanceTimersByTime(POLL_MS);
        expect(server!.agentListReads()).toBe(before + 3);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the selection on the same event when newer activity arrives above it', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await press(app, keys.tab, /▸ [\dms ]+ago\s+Publisher/);
    // Down to Support's reply, three events below the newest.
    for (let step = 0; step < 4; step++) app.stdin.write(keys.down);
    await vi.waitFor(() => expect(selectedEvent(app)).toMatch(/Support\s+replied Looking into the stuck refunds/));

    await server!.seedThread({
      agentId: 'publisher',
      threadId: 'publisher-2',
      at: new Date(),
      messages: [{ role: 'assistant', text: 'Release notes for 1.4 are drafted.' }],
    });
    await press(app, keys.ctrlR, 'Release notes for 1.4 are drafted.');
    expect(selectedEvent(app)).toMatch(/Support\s+replied Looking into the stuck refunds/);
    await press(app, '\r', 'Looking into the stuck refunds now.');
    expect(frame(app)).toContain('Which refunds are stuck?');
  });

  it('does not act on a selected event that a refresh took away', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await press(app, keys.tab, /▸ [\dms ]+ago\s+Publisher/);
    for (let step = 0; step < 4; step++) app.stdin.write(keys.down);
    await vi.waitFor(() => expect(selectedEvent(app)).toMatch(/Support\s+replied Looking into the stuck refunds/));

    // Support's threads stop reading, so its events leave the feed.
    server!.failThreadLists('support', 503);
    await press(app, keys.ctrlR, /Support\s+read failed/);
    await vi.waitFor(() => expect(frame(app)).not.toContain('Looking into the stuck refunds'));
    await press(app, '\r', 'The event you had selected is gone after a refresh; the cursor moved.');
    expect(frame(app)).toContain('▸ Fleet');
    // The cursor now sits on a row that's there, and Enter acts on it.
    await press(app, '\r', '● Ready');
  });

  it('counts a conversation once when a new run shifts it onto the next page mid-read', async () => {
    server = await startTestPlatform();
    const runThread = (run: number, at: Date) =>
      server!.seedThread({
        agentId: 'support',
        threadId: `run-${run}`,
        scheduleId: 'agent_hourly',
        at,
        messages: [{ role: 'assistant', text: `Hourly check ${run}: queue is clear.` }],
      });
    for (let run = 1; run <= 3; run++) await runThread(run, minutesAgo(300 - run));
    await server.seedThread({
      agentId: 'support',
      threadId: 'support-1',
      at: minutesAgo(200),
      messages: [
        {
          role: 'signal',
          text: 'Which refunds are stuck?',
          metadata: {
            signal: {
              type: 'user-message',
              attributes: { fromAgentId: 'planner', fromThreadId: 'plan-1', requestId: 'req-7' },
            },
          },
        },
      ],
    });
    // The conversation is last on the first page, under the newer runs.
    for (let run = 4; run < FLEET_THREADS * 4 + 3; run++) await runThread(run, minutesAgo(200 - run));
    // Between the first page and the second, a new run lands on top and pushes it onto the second.
    server.afterNextThreadList('support', () => runThread(99, new Date()));
    const app = await openFleet();
    await press(app, '', /▸ Support\s+owes 1/);
    expect(server.threadListReads('support')).toBe(2);
    expect(frame(app)).toContain('1 open, 1 due');
    expect(frame(app).match(/was asked/g)).toHaveLength(1);
  });

  it(`stops after ${FLEET_THREAD_PAGES} pages, leaving a request behind more runs than that uncounted`, async () => {
    server = await startTestPlatform();
    await server.seedThread({
      agentId: 'support',
      threadId: 'support-1',
      at: minutesAgo(600),
      messages: [
        {
          role: 'signal',
          text: 'Which refunds are stuck?',
          metadata: {
            signal: {
              type: 'user-message',
              attributes: { fromAgentId: 'planner', fromThreadId: 'plan-1', requestId: 'req-7' },
            },
          },
        },
      ],
    });
    for (let run = 1; run <= FLEET_THREAD_PAGES * FLEET_THREADS * 4 + 1; run++)
      await server.seedThread({
        agentId: 'support',
        threadId: `run-${run}`,
        scheduleId: 'agent_hourly',
        at: minutesAgo(500 - run),
        messages: [],
      });
    const app = await openFleet();
    await press(app, '', /▸ Support\s+(active|idle)/);
    expect(server.threadListReads('support')).toBe(FLEET_THREAD_PAGES);
    expect(frame(app)).not.toContain('owes 1');
  });

  it('pages past a busy schedule to the request it hid, and shows a Platform fire as one', async () => {
    server = await startTestPlatform();
    await server.seedThread({
      agentId: 'support',
      threadId: 'support-1',
      at: minutesAgo(200),
      messages: [
        {
          role: 'signal',
          text: 'Which refunds are stuck?',
          metadata: {
            signal: {
              type: 'user-message',
              attributes: { fromAgentId: 'planner', fromThreadId: 'plan-1', requestId: 'req-7' },
            },
          },
        },
      ],
    });
    // More runs than one page of the thread list, all newer than the conversation.
    const runs = FLEET_THREADS * 4 + 3;
    for (let run = 1; run <= runs; run++)
      await server.seedThread({
        agentId: 'support',
        threadId: `run-${run}`,
        scheduleId: 'agent_hourly',
        at: minutesAgo(200 - run * 5),
        messages: [
          {
            role: 'signal',
            text: `Your schedule "hourly" is running (${run}).`,
            // How the Platform fires a schedule: a notification, not core's `schedule` tag.
            metadata: {
              signal: {
                type: 'notification',
                tagName: 'notification',
                attributes: { source: 'Schedule', kind: 'schedule.run', type: 'schedule.run' },
              },
            },
          },
          { role: 'assistant', text: `Hourly check ${run}: queue is clear.` },
        ],
      });
    const app = await openFleet();
    await press(app, '', /▸ Support\s+owes 1/);
    // Two pages: the second holds the conversation, and says it's the last.
    expect(server.threadListReads('support')).toBe(2);
    // The newest run is read; the older runs aren't, so they can't crowd out the conversation.
    expect(frame(app)).toContain(`Hourly check ${runs}: queue is clear.`);
    expect(frame(app)).toContain(`schedule fired — Your schedule "hourly" is running (${runs}).`);
    expect(frame(app)).not.toContain(`Hourly check ${runs - 1}:`);
  });

  it.each([
    { scheduled: true, listFails: false, pages: 2 },
    { scheduled: false, listFails: false, pages: 1 },
    // Without the schedule list, any agent may have runs, so it pages for one.
    { scheduled: true, listFails: true, pages: 2 },
  ])(
    'pages past newer conversations to a scheduled run only when the agent may have a schedule (scheduled: $scheduled, list fails: $listFails)',
    async ({ scheduled, listFails, pages }) => {
      server = await startTestPlatform();
      if (scheduled)
        await server.seedAgentSchedule({
          agentId: 'support',
          name: 'hourly',
          prompt: 'Check the queue.',
          cron: '0 * * * *',
        });
      await server.seedThread({
        agentId: 'support',
        threadId: 'run-1',
        scheduleId: 'agent_hourly',
        at: minutesAgo(300),
        messages: [{ role: 'assistant', text: 'Hourly check 1: queue is clear.' }],
      });
      // A full page of conversations, all newer than the run.
      for (let chat = 1; chat <= FLEET_THREADS * 4 + 1; chat++)
        await server.seedThread({
          agentId: 'support',
          threadId: `chat-${chat}`,
          at: minutesAgo(200 - chat),
          messages: [{ role: 'assistant', text: `Answer ${chat}.` }],
        });
      server.failScheduleLists(listFails);
      const app = await openFleet();
      await press(app, '', `Answer ${FLEET_THREADS * 4 + 1}.`);
      expect(server.threadListReads('support')).toBe(pages);
      if (scheduled) expect(frame(app)).toContain('Hourly check 1: queue is clear.');
      else expect(frame(app)).not.toContain('Hourly check 1:');
    },
  );

  it('shows a delegation notice once, then gives the line back', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await press(app, 'd', 'Delegate to Support');
    await press(app, 'Close out invoice 88.', 'invoice 88');
    await press(app, '\r', /Sent to Support in thread delegation-/);
    await press(app, keys.down, 'Requests and activity from your');
    expect(frame(app)).not.toContain('Sent to Support');
  });
});

describe('diagnosing a failing agent from the fleet', { timeout: 30_000 }, () => {
  it('says a count is incomplete rather than claiming no failures when more failed than it read', async () => {
    await seedFleet();
    // Publisher's failure is older than the newest FAILURE_SCAN, all Support's.
    server!.indexFailure({ agentId: 'publisher', agentName: 'Publisher', traceId: 'trace-publisher-fail' });
    await new Promise(resolve => setTimeout(resolve, 5));
    for (let n = 0; n < FAILURE_SCAN; n++) {
      server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: `trace-support-fail-${n}` });
    }
    const app = renderApp(
      { platform: server!.platform, resourceId, assistant: server!.assistantGateway },
      { columns: 140, rows: 40 },
    );
    apps.push(app);
    await press(app, '', 'Ask in plain language');
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', '1 with failed runs in 24h');
    expect(line(app, 'Support')).toContain(`${FAILURE_SCAN}+ failed`);

    // Fleet's scan stopped short of Publisher's failure; Operator reads Publisher's own runs and finds it.
    await press(app, keys.down, '▸ Publisher');
    await press(app, 'f', `Publisher has none of the project's ${FAILURE_SCAN} newest failed runs`);
    expect(frame(app)).toContain('Diagnose agent publisher: why have its runs failed in the last 24 hours?');
    expect(server!.gatewayCalls).toHaveLength(0);
    await press(app, '\r', /Diagnosis: .*Publisher failed at/);
    expect(server!.gatewayCalls).toHaveLength(3);
    expect(server!.gatewayCalls.at(-1)!.wire).toContain('trace-publisher-fail');
  });

  it('marks an agent whose runs failed and hands it to Operator, which finds and reads the failure', async () => {
    await seedFleet();
    server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: 'trace-support-fail' });
    // A failed workflow run that shares Publisher's id is not Publisher's failure.
    server!.indexFailure({
      agentId: 'publisher',
      agentName: 'publisher',
      traceId: 'trace-workflow-fail',
      entityType: 'workflow_run',
    });
    const app = renderApp(
      { platform: server!.platform, resourceId, assistant: server!.assistantGateway },
      { columns: 140, rows: 40 },
    );
    apps.push(app);
    await press(app, '', 'Ask in plain language');
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', '2 agents · 1 with failed runs in 24h');
    expect(line(app, 'Support')).toContain('1 failed');
    expect(line(app, 'Publisher')).not.toContain('failed');
    // The failure outranks the reply Support owes; the owed request still shows in its column.
    expect(line(app, 'Support')).toContain('1 open, 1 due');

    // Publisher has nothing to diagnose.
    await press(app, keys.down, '▸ Publisher');
    await press(app, 'f', 'Publisher has no failed runs in the last 24 hours.');
    expect(server!.gatewayCalls).toHaveLength(0);

    app.stdin.write('\x1b[A');
    await press(app, 'f', 'Diagnose agent support: why have its runs failed in the last 24 hours?');
    expect(frame(app)).toContain('Enter asks Operator to diagnose Support; its diagnosis tools only read.');
    await press(app, '\r', /Diagnosis: /, 10_000);
    const flat = frame(app).replace(/[\s│]+/g, '');
    expect(flat).toContain('tool:lookup-order');
    expect(flat).toContain('lookup-ordertimedoutafter30s');
    expect(frame(app)).toContain('list_failing_runs');
    expect(frame(app)).toContain('inspect_failure');
    expect(frame(app)).not.toContain('Allow?');
    expect(server!.gatewayCalls).toHaveLength(3);
    for (const call of server!.gatewayCalls) expect(call.wire).not.toContain('sk-fixture-secret');
    // Operator looks in the same 24 hours Fleet counted.
    expect(server!.gatewayCalls.some(call => call.wire.includes('withinHours'))).toBe(true);
  });

  it('says why failures are not counted when traces cannot be read, and keeps the rest of the fleet', async () => {
    await seedFleet();
    server!.failObservability(projectId, 403);
    const app = await openFleet();
    await press(app, '', '2 agents · 1 owes a reply');
    expect(frame(app)).not.toContain('failed runs in 24h');
    await press(app, 'f', "Failed runs couldn't be read: ");
    expect(frame(app)).toContain('Project access denied');
  });
});
