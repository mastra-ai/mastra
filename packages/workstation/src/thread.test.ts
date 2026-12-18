import { afterEach, expect, it, vi } from 'vitest';
import { promptSurface } from './mastracode/surface.js';
import { surfaceShade } from './mastracode/theme.js';
import { projectId, resourceId, startTestPlatform } from './test-server.js';
import { renderApp } from './test-terminal.js';
import type { TestApp } from './test-terminal.js';

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
});

async function openSupport() {
  server = await startTestPlatform();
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
