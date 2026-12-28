import { execFileSync } from 'node:child_process';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { promptSurface } from './mastracode/surface.js';
import { surfaceShade } from './mastracode/theme.js';
import { projectId, resourceId, startTestPlatform } from './test-server.js';
import { renderApp } from './test-terminal.js';
import type { TestApp } from './test-terminal.js';
import { themes } from './theme.js';

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
});

async function openSupport(seed?: (platform: NonNullable<typeof server>) => Promise<void>) {
  server = await startTestPlatform();
  await seed?.(server);
  const app = renderApp({ platform: server.platform, resourceId });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await vi.waitFor(() => expect(app.lastFrame()).toContain("doesn't say how to start Mastra Code"));
  app.stdin.write('\x01');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Support'));
  app.stdin.write('Support');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('1 of 2'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Ready'));
  return app;
}

async function send(app: TestApp, text: string, expected: string) {
  app.stdin.write(text);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(text));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(expected));
}

/** Clicks the thread's button named `label`. */
function press(app: TestApp, label: string) {
  const lines = app.lastFrame().split('\n');
  // The button row is the one with Files and Trace side by side.
  const button = new RegExp(` ${label}(?= |$)`);
  const row = lines.findIndex(line => line.includes('Files   Trace') && button.test(line));
  if (row < 0) throw new Error(`No ${label} button on screen.`);
  const col = lines[row]!.search(button) + 1;
  app.stdin.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);
}

/** The parts of the transcript that must look the same live and after restoring history. */
function transcript(app: TestApp) {
  // Keep only the chat pane, right of the rail and threads columns.
  const chat = app
    .lastFrame()
    .split('\n')
    .map(line => line.split('│').at(-1) ?? '')
    .join('\n');
  return chat.slice(chat.indexOf('▐lookup▌topic="refunds"▌'), chat.indexOf('→'));
}

it('renders tool runs, failures and markdown replies like Mastra Code, live and after restoring', async () => {
  const app = await openSupport();
  await send(app, 'Please look up refunds', 'five days');

  // The sent message sits on the prompt's shaded panel; the assistant reply is plain text.
  expect(app.backgroundOf('Please look up refunds')).toBe(promptSurface().toLowerCase());
  expect(app.backgroundOf('Refunds take')).toBeUndefined();
  // Markdown is rendered, not shown as source.
  expect(app.lastFrame()).not.toContain('**five days**');
  expect(app.isBold('five days')).toBe(true);

  // A finished tool is Mastra Code's compact row: name pill, argument badge, the first two output lines on a rail.
  expect(app.lastFrame()).toContain('▐lookup▌topic="refunds"▌');
  expect(app.lastFrame()).toContain('│ Article: refunds');
  expect(app.lastFrame()).toContain('│ line 1');
  expect(app.lastFrame()).toContain('╰──');
  expect(app.lastFrame()).not.toContain('line 2');
  expect(app.backgroundOf('topic="refunds"')).toBe(surfaceShade(1).toLowerCase());

  // A failing tool is marked and its error rendered as an error card, not raw JSON.
  await send(app, 'Now look up the broken one', 'article index is unavailable');
  expect(app.lastFrame()).toContain('▐lookup▌topic="broken"▌ ✗');
  expect(app.lastFrame()).toContain('│ TypeError: article index is unavailable');
  expect(app.lastFrame()).not.toContain('[object Object]');
  const live = transcript(app);

  // Reopening the thread loads it from storage into a fresh view; it renders the same transcript.
  app.stdin.write('\x0e'); // Ctrl+N
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('Refunds take'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('▸ + New thread'));
  app.stdin.write('\x1b[B');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('▸ + New thread'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(transcript(app)).toBe(live));
});

it('shows a working row with elapsed time and the interrupt hint only while a run is active', async () => {
  const app = await openSupport();
  expect(app.lastFrame()).not.toContain('working');
  await send(app, 'wait-for-release', 'working');
  expect(app.lastFrame()).toContain('/stop to interrupt');
  expect(app.lastFrame()).toContain('● Running');
  server!.release();
  await vi.waitFor(() => expect(app.lastFrame()).toContain('● Ready'));
  expect(app.lastFrame()).not.toContain('to interrupt');
});

it('sends a multi-line message: Shift+Enter starts a line, Enter sends it whole', async () => {
  const app = await openSupport();
  app.stdin.write('Please look up refunds');
  app.stdin.write('\x1b[13;2u');
  app.stdin.write('for the EU store');
  // The prompt grows a row, aligned under the first.
  await vi.waitFor(() =>
    expect(app.lastFrame()).toMatch(/→ Please look up refunds[^\n]*\n[^\n]*│ {4}for the EU store/),
  );
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('five days'));
  // One message, both lines, stored as typed.
  const agent = await server!.platform.getProject(projectId).getAgent('support');
  const { threads } = await agent.listThreads({ resourceId });
  const history = await agent.listMessages(threads[0]!.id, { resourceId });
  expect(JSON.stringify(history)).toContain(JSON.stringify('Please look up refunds\nfor the EU store').slice(1, -1));
});

it('follows what the agent changes on its sandbox’s disk on Ctrl+F, each file diffed against the last commit', async () => {
  const app = await openSupport();
  app.stdin.write('\x06'); // Ctrl+F
  await vi.waitFor(() => expect(app.lastFrame()).toContain("○ Support hasn't run a command in this thread"));
  app.stdin.write('\x1b');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Message or /help'));

  // Support's workspace is a git repository whose last commit has add.ts as it starts.
  const dir = server!.workspaceDir;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'Start');
  await send(app, 'Please fix the add bug', 'five days');
  // The thread's sandbox is the directory Support's file tools wrote to, as on the Platform.
  const agent = await server!.platform.getProject(projectId).getAgent('support');
  const [thread] = (await agent.listThreads({ resourceId })).threads;
  server!.sandboxes.startForThread('support', resourceId, thread!.id, { home: dir });

  app.stdin.write('\x06');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('◉ LIVE'), { timeout: 10_000 });
  let frame = app.lastFrame();
  expect(frame).toMatch(/following Support[\s\S]*?1 file changed · \+2 −1/);
  expect(frame).toMatch(/▪ changed add\.ts\s+\+2 −1 · written/);
  expect(frame).toMatch(/1 │ export function add\(a: number, b: number\) \{/);
  expect(frame).toMatch(/2 − {3}return a - b;/);
  expect(frame).toMatch(/2 \+ {3}\/\/ Adds, as the name says\./);
  expect(frame).toMatch(/3 \+ {3}return a \+ b;/);
  // The line after the change moved down one.
  expect(frame).toMatch(/6 │ export const answer = add\(40, 2\);/);
  expect(app.backgroundOf('return a + b;')).toBe(themes.dark.added.toLowerCase());
  expect(app.backgroundOf('return a - b;')).toBe(themes.dark.removed.toLowerCase());
  // Platform's code colors: keywords red, the defined function blue.
  expect(app.colorOf('export const answer')).toBe(themes.dark.syntax.keyword.toLowerCase());

  // A file written some other way than a file tool, say by a shell command, shows up on its own, and
  // live moves to it as the newest.
  const notes = join(dir, 'notes.md');
  writeFileSync(notes, 'Fixed add.\n');
  const later = new Date(Date.now() + 60_000);
  utimesSync(notes, later, later);
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/■ new notes\.md\s+\+1 −0/), { timeout: 10_000 });
  frame = app.lastFrame();
  expect(frame).toContain('◉ LIVE');
  expect(frame).toMatch(/2 files changed · \+3 −1/);
  expect(frame).toMatch(/1 \+ Fixed add\./);

  // ← steps to the older file, out of live; End goes live again.
  app.stdin.write('\x1b[D');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('2 of 2'));
  expect(app.lastFrame()).toMatch(/▪ changed add\.ts/);
  app.stdin.write('\x1b[F');
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/◉ LIVE[^\n]*\n[\s\S]*■ new notes\.md/));

  // Once committed, nothing differs from the last commit.
  git('add', '-A');
  git('commit', '-qm', 'Fix add');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(`○ No changes in ${dir.slice(0, 20)}`), {
    timeout: 10_000,
  });
  expect(app.lastFrame()).toContain('since the last commit.');
  app.stdin.write('\x1b');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Message or /help'));
  expect(app.lastFrame()).not.toContain('following Support');
  // Two of the waits are for the view's own poll of the disk.
}, 30_000);

/** Opens the agent's first stored thread from the list. */
async function openFirstThread(app: TestApp, title: string) {
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(title));
  app.stdin.write('\x1b[B');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(`▸ ${title}`));
  app.stdin.write('\r');
}

it('stays Ready on a thread whose PubSub replays runs that ended or lost their owner, and fills in their tool results', async () => {
  const app = await openSupport(async platform => {
    await platform.seedThread({
      agentId: 'support',
      threadId: 'zombie-1',
      title: 'Refund check',
      at: new Date(Date.now() - 60_000),
      messages: [
        { role: 'user', text: 'Check refunds' },
        {
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Looking it up.' },
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'call', toolCallId: 'call-z', toolName: 'lookup', args: { topic: 'refunds' } },
            },
          ],
        },
      ],
    });
    platform.replayOnSubscribe('zombie-1', [
      // Outcomes of runs long finished, the last one a failure.
      { type: 'thread-run-status', runId: 'run-old', from: 'AGENT', payload: { status: 'success' } },
      { type: 'thread-run-status', runId: 'run-failed', from: 'AGENT', payload: { status: 'failed' } },
      // A run whose process stopped before it said how it ended: no owner, no outcome.
      { type: 'start', runId: 'run-zombie', from: 'AGENT', payload: {} },
      { type: 'text-delta', runId: 'run-zombie', from: 'AGENT', payload: { id: 't1', text: 'Looking it up.' } },
      {
        type: 'tool-result',
        runId: 'run-zombie',
        from: 'AGENT',
        payload: { toolCallId: 'call-z', toolName: 'lookup', result: 'Article: refunds', isError: false },
      },
    ]);
  });
  await openFirstThread(app, 'Refund check');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('│ Article: refunds'));
  // Give a wrongly started working row time to show.
  await new Promise(resolve => setTimeout(resolve, 400));
  const frame = app.lastFrame();
  expect(frame).toContain('● Ready');
  expect(frame).not.toContain('working');
  expect(frame).not.toContain('Run failed');
  // The replayed text was already stored: it shows once.
  expect(frame.split('Looking it up.').length - 1).toBe(1);

  // A new run still shows as working, and Ready again when it ends.
  await send(app, 'wait-for-release', 'working');
  expect(app.lastFrame()).toContain('● Running');
  server!.release();
  await vi.waitFor(() => expect(app.lastFrame()).toContain('● Ready'));
  expect(app.lastFrame()).not.toContain('to interrupt');
});

it('shows a call left running by a run that ended as stopped, not as still going', async () => {
  const app = await openSupport(async platform => {
    await platform.seedThread({
      agentId: 'support',
      threadId: 'stopped-1',
      title: 'Half done',
      at: new Date(Date.now() - 60_000),
      messages: [
        { role: 'user', text: 'Check refunds' },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'call', toolCallId: 'call-s', toolName: 'lookup', args: { topic: 'payouts' } },
            },
          ],
        },
      ],
    });
  });
  await openFirstThread(app, 'Half done');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('▐lookup▌topic="payouts"▌ · no result'));
  expect(app.lastFrame()).toContain('● Ready');
});

it('shows what the agent was given as quiet context lines, and notes from other agents as cards', async () => {
  const signal = (type: string, tagName: string, extra: Record<string, unknown> = {}) => ({
    signal: { id: `${tagName}-1`, type, tagName, createdAt: new Date().toISOString(), ...extra },
  });
  const app = await openSupport(async platform => {
    await platform.seedThread({
      agentId: 'support',
      threadId: 'signals-1',
      title: 'Signals',
      at: new Date(Date.now() - 60_000),
      messages: [
        { role: 'signal', text: 'Refunds take five days.', metadata: signal('state', 'pinned-knowledge') },
        { role: 'signal', text: 'Support, Billing', metadata: signal('state', 'agent-team') },
        {
          role: 'signal',
          text: 'Payouts are delayed today.',
          metadata: signal('notification', 'notification', {
            author: { id: 'billing', name: 'Billing' },
            attributes: { fromAgentId: 'billing' },
          }),
        },
        // The Platform names the sender by its id alone.
        {
          role: 'signal',
          text: 'Post is live.',
          metadata: {
            signal: {
              id: 'note-2',
              type: 'notification',
              tagName: 'notification',
              attributes: { fromAgentId: 'publisher' },
            },
          },
        },
        { role: 'user', text: 'Any news?' },
      ],
    });
  });
  await openFirstThread(app, 'Signals');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('notification from Billing'));
  const frame = app.lastFrame();
  expect(frame).toContain('◇ pinned knowledge Refunds take five days.');
  expect(frame).toContain('◇ agents in this conversation Support, Billing');
  // Context lines sit together.
  expect(frame).toMatch(/pinned knowledge[^\n]*\n[^\n]*agents in this conversation/);
  expect(frame).toContain('▎ Payouts are delayed today.');
  expect(frame).toContain('notification from Publisher');
  expect(app.isBold('Any news?')).toBe(false);
  expect(app.backgroundOf('Any news?')).toBe(promptSurface().toLowerCase());
});

it('keeps the thread list on the open thread when a reload puts a newer one above it', async () => {
  const app = await openSupport(async platform => {
    for (const [threadId, title, ago] of [
      ['newer-1', 'Newer thread', 60_000],
      ['older-1', 'Older thread', 600_000],
    ] as const)
      await platform.seedThread({
        agentId: 'support',
        threadId,
        title,
        at: new Date(Date.now() - ago),
        messages: [{ role: 'user', text: `Hello from ${title}` }],
      });
  });
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Older thread'));
  app.stdin.write('\x1b[B');
  app.stdin.write('\x1b[B');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('▸ Older thread'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Hello from Older thread'));
  // Another conversation starts elsewhere (a teammate, a delegation) while this one gets a reply.
  await server!.seedThread({
    agentId: 'support',
    threadId: 'newest-1',
    title: 'Newest thread',
    at: new Date(Date.now() - 5_000),
    messages: [{ role: 'user', text: 'Hello' }],
  });
  await send(app, 'Please look up refunds', 'five days');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Newest thread'));
  expect(app.lastFrame()).toContain('▸ Older thread');
  expect(app.lastFrame()).not.toContain('▸ Newer thread');
});

it('keeps the screen in place when a tool prints tab-separated columns wider than the pane', async () => {
  const row = (n: number) =>
    `${7600 + n}\tfix(deploy-wrappers): only give agents peer tools in orgs with Managed Agents\ttrue\t2026-12-18\thttps://github.com/mastra-ai/platform/pull/${7600 + n}`;
  const app = await openSupport(async platform => {
    await platform.seedThread({
      agentId: 'support',
      threadId: 'tabs-1',
      title: 'Open PRs',
      at: new Date(Date.now() - 60_000),
      messages: [
        { role: 'user', text: 'List my PRs' },
        {
          role: 'assistant',
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'call-gh',
                toolName: 'execute_command',
                args: { command: 'gh api search/issues' },
                result: [row(1), row(2)].join('\n'),
              },
            },
            // A reply that names a column in a tab-indented block, as models write.
            { type: 'text', text: `Done.\n\n\t${row(3)}` },
          ],
        },
      ],
    });
  });
  await openFirstThread(app, 'Open PRs');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('execute_command'));
  const frame = app.lastFrame().split('\n');
  // Nothing wrapped onto the next row and scrolled the screen: the header stays on top, the rail beside it.
  expect(frame[0]).toContain('mastra workstation');
  for (const label of ['Ctrl+P search', 'Traces', 'Logs', 'Datasets'])
    expect(frame.filter(line => line.includes(label))).toHaveLength(1);
  // Columns line up as the command printed them, at 8-column tab stops, and the row stays whole.
  expect(app.lastFrame()).toContain('│   true    2026-12-18      https://github.co');
  expect(app.lastFrame()).toContain('7603    fix(deploy-wrappers)');
  expect(app.lastFrame()).toContain('Done.');
});

it('scrolls the conversation with the wheel, and holds what is being read still while a reply arrives below', async () => {
  const app = await openSupport(async platform => {
    await platform.seedThread({
      agentId: 'support',
      threadId: 'long-1',
      title: 'Long thread',
      at: new Date(Date.now() - 600_000),
      messages: Array.from({ length: 40 }, (_, index) => ({
        role: index % 2 ? ('assistant' as const) : ('user' as const),
        text: index % 2 ? `Reply number ${index}` : `Question number ${index}`,
      })),
    });
  });
  await openFirstThread(app, 'Long thread');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Reply number 39'));
  const read = () => (app.lastFrame().match(/(Question|Reply) number \d+/g) ?? []).join(',');

  // A run starts; while it works, the wheel over the conversation scrolls back.
  await send(app, 'wait-for-release', 'working');
  const wheelUp = '\x1b[<64;70;20M';
  for (let notch = 0; notch < 4; notch++) app.stdin.write(wheelUp);
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/\d+ lines below/));
  expect(app.lastFrame()).not.toContain('wait-for-release\n');
  const before = read();
  expect(before).not.toContain('Reply number 39');

  // The reply lands below; the lines on screen don't move.
  server!.release();
  await vi.waitFor(() => expect(app.lastFrame()).toContain('● Ready'));
  expect(read()).toBe(before);

  // The wheel down, all the way, comes back to the newest.
  for (let notch = 0; notch < 30; notch++) app.stdin.write('\x1b[<65;70;20M');
  await vi.waitFor(() => expect(app.lastFrame()).not.toMatch(/\d+ lines below/));
  expect(app.lastFrame()).toContain('wait-for-release');
});

it("puts the thread's actions on buttons, which a click runs without losing a half-written message", async () => {
  const app = await openSupport();
  expect(app.lastFrame()).toMatch(/ {2}Files {3}Trace {3}Memory {3}Config {3}Info$/m);
  expect(app.backgroundOf(' Trace ')).toBe(surfaceShade(1).toLowerCase());
  expect(app.lastFrame()).not.toContain(' Stop ');

  app.stdin.write('half a thought');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('→ half a thought'));
  press(app, 'Info');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('"name": "Support"'));
  expect(app.lastFrame()).toContain('→ half a thought');
  app.stdin.write('\x1b');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('"name": "Support"'));

  // A run in progress puts Stop first; a click stops it.
  app.stdin.write('\x7f'.repeat('half a thought'.length));
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('half a thought'));
  await send(app, 'wait-for-release', 'working');
  expect(app.lastFrame()).toMatch(/ {2}Stop {3}Files {3}Trace/);
  press(app, 'Stop');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Stop requested.'));
  await vi.waitFor(() => expect(app.lastFrame()).not.toMatch(/ Stop {3}Files/));
  server!.release();

  press(app, 'Config');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Support · configuration'));
});
