import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { CONCURRENCY, FAILURE_SCAN, FLEET_AGENTS, FLEET_THREAD_PAGES, FLEET_THREADS, POLL_MS } from './fleet.js';

const keys = {
  escape: '\x1b',
  tab: '\t',
  down: '\x1b[B',
  left: '\x1b[D',
  right: '\x1b[C',
  ctrlA: '\x01',
  ctrlK: '\x0b',
  ctrlR: '\x12',
  up: '\x1b[A',
};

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

/** What the pane on the right shows, without the navigation beside it. */
const pane = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(row => row.slice(row.indexOf('│') + 1));

/** The row of the Agents table for `name`. */
const agentLine = (app: TestApp, name: string) => {
  const rows = pane(app);
  return (
    rows.slice(rows.findIndex(row => /Agent\s+Status\s+Model/.test(row)) + 1).find(row => row.includes(` ${name} `)) ??
    ''
  );
};

/** The rows of a Fleet section, from its title to the blank line under it. */
const section = (app: TestApp, title: 'Blocked' | 'Threads') => {
  const rows = pane(app);
  const start = rows.findIndex(row => row.startsWith(` ${title} · `));
  const end = rows.findIndex((row, index) => index > start && !row.trim());
  return rows.slice(start + 1, end);
};

/** The row the cursor is on. */
const selectedRow = (app: TestApp) => pane(app).find(row => row.trimStart().startsWith('▸ ')) ?? '';

/** Each pattern matches a row, in this order. */
const inOrder = (rows: string[], patterns: RegExp[]) => {
  const at = patterns.map(pattern => rows.findIndex(row => pattern.test(row)));
  expect(
    at.every(index => index >= 0),
    `${String(at)}\n${rows.join('\n')}`,
  ).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
};

/** Moves the cursor to the Agents table, onto its first agent. */
async function toAgents(app: TestApp) {
  app.stdin.write(keys.tab);
  await press(app, keys.tab, /▸ Support /);
}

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

/**
 * On top of the fleet: Support asked Publisher whether an order shipped and waits on its answer,
 * and Publisher has a publish run waiting on the person's approval.
 */
async function seedTalk() {
  await server!.seedThread({
    agentId: 'support',
    threadId: 'support-2',
    at: minutesAgo(8),
    messages: [
      { role: 'signal', text: 'Check order 1182', metadata: { signal: { type: 'user' } } },
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'result', toolName: 'agent_signal_send', result: { requestId: 'req-11' } },
          },
          { type: 'text', text: 'Asked Publisher whether 1182 shipped.' },
        ],
      },
    ],
  });
  await server!.seedThread({
    agentId: 'publisher',
    threadId: 'publisher-3',
    at: minutesAgo(7),
    messages: [
      {
        role: 'signal',
        text: 'Did order 1182 ship?',
        metadata: {
          signal: {
            type: 'user-message',
            attributes: { fromAgentId: 'support', fromThreadId: 'support-2', requestId: 'req-11' },
          },
        },
      },
      { role: 'assistant', text: 'Checking the shipping log.' },
    ],
  });
  const publisher = await server!.platform.getProject(projectId).getAgent('publisher');
  await publisher.conversation.sendMessage({
    resourceId,
    threadId: 'publish-now',
    message: { contents: 'Publish the document' },
  });
}

async function openFleet(options: { columns?: number } = {}) {
  const app = renderApp({ platform: server!.platform, resourceId }, { columns: options.columns ?? 140, rows: 40 });
  apps.push(app);
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, keys.ctrlK, 'Go to');
  await press(app, 'Fleet', 'Fleet');
  await press(app, '\r', /\d+ agents?\b/);
  return app;
}

describe('fleet overview', { timeout: 30_000 }, () => {
  it('shows what waits on you, then on another agent, and which threads talk to each other', async () => {
    await seedFleet();
    await seedTalk();
    const app = await openFleet();
    await press(app, '', 'waiting on you');
    expect(frame(app)).toContain(
      '2 agents · 1 thread waiting on you · 2 threads waiting on an agent · 1 thread owing a reply · 1 on a schedule',
    );

    // The person's turn first, then the longest wait.
    inOrder(section(app, 'Blocked'), [
      /waiting on you\s+Publisher\s+Publish the document · approve publish/,
      /7m ago\s+waiting on Publisher\s+Support\s+Check order 1182 · request req-11/,
      /waiting on a reply\s+Publisher\s+Draft the release notes for 1\.4\. · request req-9/,
      /30m ago\s+owes planner a reply\s+Support\s+Which refunds are stuck\? · request req-7/,
    ]);
    // Publisher's answer hangs under the Support thread that asked for it, owing the reply.
    expect(frame(app)).toContain('Threads · 3 between agents, then the rest');
    const conversations = section(app, 'Threads');
    inOrder(conversations, [
      /waiting on a reply\s+you → Publisher · Draft the release notes for 1\.4\./,
      /└ asked another agent \(request req-9, no reply yet\)/,
      /waiting on Publisher\s+you → Support · Check order 1182 — Asked Publisher whether 1182 shipped\./,
      /owes Support a reply\s+└ asked Publisher \(request req-11, no reply yet\) · Did order 1182/,
      /owes planner a reply\s+planner → Support · Which refunds are stuck\?/,
      /waiting on you\s+you → Publisher · Publish the document/,
    ]);

    const support = agentLine(app, 'Support');
    expect(support).toMatch(/owes 1/);
    expect(support).toMatch(/1 open, 1 due/);
    expect(support).toMatch(/mock-provider\/mock-model-id/);
    expect(agentLine(app, 'Publisher')).toMatch(/needs you.*1 active$/);
  });

  it('takes a thread out of Blocked once the agent it asked replies, and keeps the two linked', async () => {
    await seedFleet();
    await seedTalk();
    const app = await openFleet();
    await press(app, '', /waiting on Publisher\s+Support\s+Check order 1182/);

    // Publisher answers Support's request from its own thread.
    await server!.seedThread({
      agentId: 'publisher',
      threadId: 'publisher-3',
      at: minutesAgo(7),
      messages: [
        {
          role: 'signal',
          text: 'Did order 1182 ship?',
          metadata: {
            signal: {
              type: 'user-message',
              attributes: { fromAgentId: 'support', fromThreadId: 'support-2', requestId: 'req-11' },
            },
          },
        },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'result', toolName: 'agent_signal_send', result: { inReplyTo: 'req-11' } },
            },
            { type: 'text', text: 'Order 1182 shipped Monday.' },
          ],
        },
      ],
    });
    await press(app, keys.ctrlR, 'request req-11, answered');
    expect(section(app, 'Blocked').join('\n')).not.toContain('Check order 1182');
    expect(frame(app)).toContain('1 thread waiting on an agent');
    inOrder(section(app, 'Threads'), [
      /you → Support · Check order 1182/,
      /└ asked Publisher \(request req-11, answered\)/,
    ]);
  });

  it('opens a blocked thread, an agent and a conversation, by key and by click', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes planner a reply');

    // Fleet opens on what's blocked; Enter opens the thread waiting longest on another agent.
    expect(selectedRow(app)).toMatch(/waiting on a reply\s+Publisher/);
    await press(app, '\r', 'Asked Support for the refund changes.');
    await vi.waitFor(() => expect(frame(app)).not.toContain('Blocked · '));
    expect(frame(app)).toContain('Draft the release notes for 1.4.');

    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', 'owes planner a reply');
    await toAgents(app);
    await press(app, '\r', '● Ready');

    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    await press(app, '\r', 'owes planner a reply');
    const rows = frame(app).split('\n');
    const row = rows.findIndex(text => text.includes('planner → Support'));
    const col = rows[row]!.indexOf('planner') + 1;
    app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
    await vi.waitFor(() => expect(frame(app)).toContain('Looking into the stuck refunds now.'));
    expect(frame(app)).not.toContain('Draft the release notes for 1.4.');
  });

  it('delegates to the selected agent after the form is sent; cancelling sends nothing', async () => {
    const platform = await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await toAgents(app);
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
    // The next read shows the task, then the agent's answer, as a conversation.
    await vi.waitFor(() => expect(frame(app)).toContain('you → Support · Close the stuck refunds'), {
      timeout: 10_000,
    });
    await vi.waitFor(() => expect(frame(app)).toContain(`Close the stuck refunds — ${reply}`), { timeout: 10_000 });
  });

  it('shows a delegated task at once, even when a read of that agent from before the send is still out', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await toAgents(app);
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
    await vi.waitFor(() => expect(frame(app)).toContain('you → Support · Close the stuck refunds'), {
      timeout: POLL_MS / 3,
    });
  });

  it("marks an agent whose threads can't be read and keeps the rest of the fleet", async () => {
    const platform = await seedFleet();
    platform.failThreadLists('support', 503);
    const app = await openFleet();
    await press(app, '', / Support\s+read failed/);
    expect(frame(app)).toContain('Support: Memory is unavailable (503)');
    expect(agentLine(app, 'Publisher')).toMatch(/active/);
    expect(frame(app)).toContain('you → Publisher · Draft the release notes for 1.4.');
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
    await press(app, '', / Support\s+owes 1/);
    expect(frame(app)).toContain('you → Support · Follow-up 3');
  });

  it(`reads at most ${FLEET_AGENTS} agents and says so`, async () => {
    server = await startTestPlatform();
    const project = server.platform.getProject(projectId);
    for (let n = 1; n <= FLEET_AGENTS; n++) await project.createAgent({ name: `worker-${n}`, instructions: 'Work.' });
    const app = await openFleet();
    await press(app, '', `${FLEET_AGENTS + 2} agents · reading the first ${FLEET_AGENTS}`, 10_000);
  });

  it('ages its times on every read, with nothing new to show', async () => {
    await seedFleet();
    // The clock is faked so the minutes can pass; reads are real requests to the stand-in.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', / Support\s+owes 1.*29m ago/);
      // Three minutes on; seconds past the minute may round it up by one.
      vi.setSystemTime(Date.now() + 3 * 60_000);
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(agentLine(app, 'Support')).toMatch(/3[23]m ago/));
      expect(frame(app)).not.toContain('29m ago');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the fleet is empty of activity rather than showing nothing', async () => {
    server = await startTestPlatform();
    const app = await openFleet();
    await press(app, '', 'Nothing yet in your threads with these agents.');
    expect(frame(app)).toContain('Nothing is blocked: no thread waits on you or on another agent.');
    expect(agentLine(app, 'Support')).toMatch(/idle/);
  });

  it('shows the rest of the fleet while one agent hangs, keeps waiting on that agent, and asks it again after about a minute', async () => {
    await seedFleet();
    // Only the interval is faked: the reads themselves are real requests to the stand-in.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', / Support\s+owes 1/);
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
      expect(agentLine(app, 'Support')).toMatch(/slow.*1 open, 1 due/);
      expect(frame(app)).toContain('Support hasn’t answered yet · Showing its last read.');
      expect(frame(app)).toContain('planner → Support · Which refunds are stuck?');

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
        expect(frame(app)).toMatch(/ Support\s+owes 1/);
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
      await press(app, '', / Support\s+owes 1/);
      const release = server!.holdThreadLists('support');
      const before = server!.threadListReads('support');
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(server!.threadListReads('support')).toBe(before + 1));
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(agentLine(app, 'Support')).toMatch(/slow/));

      server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: 'trace-support-fail' });
      vi.advanceTimersByTime(POLL_MS);
      vi.advanceTimersByTime(POLL_MS);
      await vi.waitFor(() => expect(agentLine(app, 'Support')).toMatch(/1 failed.*1 open, 1 due/));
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
      await press(app, '', / Support\s+owes 1/);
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
      await press(app, '', / Support\s+owes 1/);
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
      await press(app, '', / Support\s+owes 1/);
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
      await press(app, '', / Support\s+owes 1/);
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
      await press(app, '', / Support\s+owes 1/);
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

  it('keeps the selection on the same conversation when newer activity lands above it', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await press(app, keys.tab, /▸ .*you → Publisher/);
    app.stdin.write(keys.down);
    await press(app, keys.down, /▸ .*planner → Support/);

    // Another agent asks Support something: a newer conversation between agents, listed first.
    await server!.seedThread({
      agentId: 'support',
      threadId: 'support-3',
      at: new Date(),
      messages: [
        {
          role: 'signal',
          text: 'Any refunds over $500?',
          metadata: {
            signal: {
              type: 'user-message',
              attributes: { fromAgentId: 'auditor', fromThreadId: 'audit-1', requestId: 'req-12' },
            },
          },
        },
      ],
    });
    await press(app, keys.ctrlR, 'auditor → Support');
    inOrder(section(app, 'Threads'), [/auditor → Support/, /planner → Support/]);
    expect(selectedRow(app)).toMatch(/planner → Support/);
    await press(app, '\r', 'Looking into the stuck refunds now.');
    expect(frame(app)).toContain('Which refunds are stuck?');
  });

  it('does not act on a selected conversation that a refresh took away', async () => {
    await seedFleet();
    const app = await openFleet();
    await press(app, '', 'owes 1');
    await press(app, keys.tab, /▸ .*you → Publisher/);
    app.stdin.write(keys.down);
    await press(app, keys.down, /▸ .*planner → Support/);

    // Support's threads stop reading, so its conversation leaves Fleet.
    server!.failThreadLists('support', 503);
    await press(app, keys.ctrlR, / Support\s+read failed/);
    await vi.waitFor(() => expect(frame(app)).not.toContain('planner → Support'));
    await press(app, '\r', 'The thread you had selected is gone after a refresh; the cursor moved.');
    // The cursor now sits on a row that's there, and Enter acts on it.
    expect(selectedRow(app)).toMatch(/asked another agent/);
    await press(app, '\r', 'Asked Support for the refund changes.');
    await vi.waitFor(() => expect(frame(app)).not.toContain('Threads · '));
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
    await press(app, '', / Support\s+owes 1/);
    expect(server.threadListReads('support')).toBe(2);
    expect(frame(app)).toContain('1 open, 1 due');
    expect(frame(app).match(/planner → Support/g)).toHaveLength(1);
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
    await press(app, '', / Support\s+(active|idle) /);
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
    // Wide enough for a run's first and newest lines on its row.
    const app = await openFleet({ columns: 220 });
    await press(app, '', / Support\s+owes 1/);
    // Two pages: the second holds the conversation, and says it's the last.
    expect(server.threadListReads('support')).toBe(2);
    // The newest run is read; the older runs aren't, so they can't crowd out the conversation.
    expect(frame(app)).toContain(`Hourly check ${runs}: queue is clear.`);
    expect(frame(app)).toContain(
      `schedule → Support · Your schedule "hourly" is running (${runs}). — Hourly check ${runs}: queue is clear.`,
    );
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
    await toAgents(app);
    await press(app, 'd', 'Delegate to Support');
    await press(app, 'Close out invoice 88.', 'invoice 88');
    await press(app, '\r', /Sent to Support in thread delegation-/);
    await press(app, keys.down, `From your ${FLEET_THREADS} latest threads`);
    expect(frame(app)).not.toContain('Sent to Support');
  });
});

describe('Fleet as a tab of Agents', { timeout: 30_000 }, () => {
  const FLEET_NOTE = 'activity come from your threads with them';

  it('switches between the agent list and Fleet with ←→, unless a filter is being typed', async () => {
    await seedFleet();
    const app = renderApp({ platform: server!.platform, resourceId }, { columns: 140, rows: 40 });
    apps.push(app);
    await press(app, '', "doesn't say how to start Mastra Code");
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Agents', 'Agents');
    await press(app, '\r', 'Managed agents · 2');
    expect(frame(app)).toMatch(/│ {2}Agents {2}Fleet/);

    await press(app, keys.right, FLEET_NOTE);
    await press(app, '', 'owes 1');
    expect(frame(app)).not.toContain('Managed agents · 2');
    await press(app, keys.left, 'Managed agents · 2');
    expect(frame(app)).not.toContain(FLEET_NOTE);

    // With a filter typed, ←→ move in the filter and the tab stays.
    await press(app, 'Pub', '1 of 2');
    app.stdin.write(keys.right);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(frame(app)).toContain('1 of 2');
    expect(frame(app)).not.toContain(FLEET_NOTE);

    // A click on the tab opens it.
    const rows = frame(app).split('\n');
    const row = rows.findIndex(text => /│ {2}Agents {2}Fleet/.test(text));
    const col = rows[row]!.lastIndexOf('Fleet') + 1;
    app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
    await press(app, '', FLEET_NOTE);
  });

  it('stops reading while an agent it opened is shown, and Ctrl+A comes back to Fleet', async () => {
    await seedFleet();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const app = await openFleet();
      await press(app, '', / Support\s+owes 1/);
      await toAgents(app);
      await press(app, '\r', '● Ready');
      const before = server!.threadListReads('publisher');
      vi.advanceTimersByTime(POLL_MS * 3);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(server!.threadListReads('publisher')).toBe(before);

      await press(app, keys.ctrlA, FLEET_NOTE);
      await vi.waitFor(() => expect(server!.threadListReads('publisher')).toBeGreaterThan(before));
      await press(app, '', / Support\s+owes 1/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('diagnosing a failing agent from the fleet', { timeout: 60_000 }, () => {
  /** Fleet with Mastra Code (the stand-in) beside it. */
  async function openWithMastraCode() {
    const mastraCode = fixtureMastraCode();
    const app = renderApp(
      { platform: server!.platform, resourceId, mastraCode: mastraCode.options },
      { columns: 140, rows: 40 },
    );
    apps.push(app);
    await press(app, '', 'Fixture Mastra Code', 15_000);
    // Mastra Code has the keys until Ctrl+\ hands them back.
    await press(app, '\x1c', '↑↓ move');
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'Fleet', 'Fleet');
    return { app, sent: mastraCode.sent };
  }

  it('says a count is incomplete rather than claiming no failures when more failed than it read', async () => {
    await seedFleet();
    // Publisher's failure is older than the newest FAILURE_SCAN, all Support's.
    server!.indexFailure({ agentId: 'publisher', agentName: 'Publisher', traceId: 'trace-publisher-fail' });
    await new Promise(resolve => setTimeout(resolve, 5));
    for (let n = 0; n < FAILURE_SCAN; n++) {
      server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: `trace-support-fail-${n}` });
    }
    const { app, sent } = await openWithMastraCode();
    await press(app, '\r', '1 with failed runs in 24h');
    expect(agentLine(app, 'Support')).toContain(`${FAILURE_SCAN}+ failed`);

    // Fleet's scan stopped short of Publisher's failure; Mastra Code reads Publisher's own runs.
    await toAgents(app);
    await press(app, keys.down, '▸ Publisher');
    await press(app, 'f', `Publisher has none of the project's ${FAILURE_SCAN} newest failed runs`);
    await press(app, '', 'Diagnose agent publisher: why have its runs failed in the last 24 hours?', 15_000);
    expect(sent()).toEqual([]);
    await press(app, '\r', 'sent "Diagnose agent publisher', 15_000);
    expect(sent()).toEqual(['Diagnose agent publisher: why have its runs failed in the last 24 hours?']);
  });

  it('marks an agent whose runs failed and hands it to Mastra Code to diagnose', async () => {
    await seedFleet();
    server!.indexFailure({ agentId: 'support', agentName: 'Support', traceId: 'trace-support-fail' });
    // A failed workflow run that shares Publisher's id is not Publisher's failure.
    server!.indexFailure({
      agentId: 'publisher',
      agentName: 'publisher',
      traceId: 'trace-workflow-fail',
      entityType: 'workflow_run',
    });
    const { app, sent } = await openWithMastraCode();
    await press(app, '\r', /2 agents · .* · 1 with failed runs in 24h/);
    expect(agentLine(app, 'Support')).toContain('1 failed');
    expect(agentLine(app, 'Publisher')).not.toContain('failed');
    // The failure outranks the reply Support owes; the owed request still shows in its column.
    expect(agentLine(app, 'Support')).toContain('1 open, 1 due');

    // Publisher has nothing to diagnose.
    await toAgents(app);
    await press(app, keys.down, '▸ Publisher');
    await press(app, 'f', 'Publisher has no failed runs in the last 24 hours.');

    app.stdin.write(keys.up);
    await press(app, 'f', 'Enter asks Mastra Code to diagnose Support; its diagnosis tools only read.');
    await press(app, '', 'Diagnose agent support: why have its runs failed in the last 24 hours?', 15_000);
    await press(app, '\r', 'sent "Diagnose agent support', 15_000);
    expect(sent()).toEqual(['Diagnose agent support: why have its runs failed in the last 24 hours?']);
  });

  it('says why failures are not counted when traces cannot be read, and keeps the rest of the fleet', async () => {
    await seedFleet();
    server!.failObservability(projectId, 403);
    const app = await openFleet();
    await press(app, '', '2 agents · 1 thread waiting on an agent · 1 thread owing a reply');
    expect(frame(app)).not.toContain('failed runs in 24h');
    await press(app, 'f', "Failed runs couldn't be read: ");
    expect(frame(app)).toContain('Project access denied');
  });
});
