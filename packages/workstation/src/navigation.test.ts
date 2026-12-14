import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirtyRegistry } from './navigation.js';
import { projectId, reply, resourceId, secondProjectId, startTestPlatform } from './test-server.js';
import { renderApp } from './test-terminal.js';
import type { TestApp } from './test-terminal.js';

const keys = {
  escape: '\x1b',
  tab: '\t',
  down: '\x1b[B',
  backspace: '\x7f',
  ctrlA: '\x01',
  ctrlK: '\x0b',
  ctrlN: '\x0e',
  ctrlP: '\x10',
  ctrlQ: '\x11',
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

async function press(app: App, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await vi.waitFor(() => expect(frame(app)).toMatch(expected));
}

async function gone(app: App, text: string) {
  await vi.waitFor(() => expect(frame(app)).not.toContain(text));
}

async function openProject(options: { hold?: string } = {}) {
  server = await startTestPlatform();
  const resume = options.hold ? server.holdEnvironments(options.hold) : undefined;
  const app = track(renderApp({ platform: server.platform, resourceId }));
  // Opens straight into the first project, with every project in the rail.
  await press(app, '', 'Managed agents');
  await vi.waitFor(() => expect(frame(app)).toContain('Support'));
  return { app, resume };
}

async function openSupport(app: App) {
  await press(app, 'Support', '1 of 2');
  await press(app, '\r', '● Ready');
}

async function jump(app: App, query: string, expected: string | RegExp) {
  await press(app, keys.ctrlK, 'Go to');
  await press(app, query, query);
  await press(app, '\r', expected);
}

function resize(app: App, columns: number, rows: number) {
  app.resize(columns, rows);
}

describe('Project workspace navigation', () => {
  it('reaches every section from the rail without opening an agent and labels the environment scope', async () => {
    const { app } = await openProject();
    await press(app, keys.escape, '↑↓/1-7 section');
    await press(app, '2', '│ Traces');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
    expect(frame(app)).toContain('us region · all environments');
    await press(app, '3', '│ Infrastructure');
    await vi.waitFor(() => expect(frame(app)).toContain('project-wide · 2 environments'));
    await press(app, '4', '│ Knowledge');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Knowledge · \d+ instances/));
    expect(frame(app)).toContain('Knowledge instances are project-wide.');
    await press(app, '5', '│ Memory');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Memory · \d+ instances/));
    expect(frame(app)).toContain('Memory instances are listed project-wide with their environment.');
    await press(app, '6', '│ Connections');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Connections · 4 scopes/));
    expect(frame(app)).toContain('Project, personal and agent-owned; environments do not filter them.');
    await press(app, '7', '│ Development');
    await vi.waitFor(() => expect(frame(app)).toMatch(/datasets · \d+ datasets/));
    expect(frame(app)).toContain('Datasets and experiments are project-wide.');
    await press(app, '2', 'All project traces, including managed agents.');
    await press(app, keys.down, 'Project resources; choose an environment for environment resources.');
    expect(frame(app)).toContain('Project-wide');

    await jump(app, 'staging', 'Environment: staging');
    expect(frame(app)).toContain('Environment resources from staging; project resources are always shown.');
    await jump(app, 'Traces', 'Traces filtered to staging.');
    await jump(app, 'Agents', 'Managed agents are project-wide; staging does not filter them.');
    expect(frame(app)).toContain('Environment: staging');
    await jump(app, 'Project-wide', 'Managed agents are project-wide.');
    expect(frame(app)).not.toContain('Environment: staging');
    expect(frame(app)).not.toContain('Threads');
  });

  it('keeps shortcuts out of the draft and preserves it across sections until leaving is confirmed', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'half-written', 'half-written');

    await press(app, keys.ctrlK, 'Go to');
    await press(app, keys.escape, 'Enter send');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.escape, '↑↓/1-7 section');
    await press(app, '2', '│ Traces');
    expect(frame(app)).not.toContain('half-written');
    await press(app, '1', 'half-written');
    // Keys pressed while the rail has focus never reach the composer.
    await press(app, '\r', 'Enter send');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlA, '1 unsent message in Local project will be discarded. Press Ctrl+A again');
    expect(frame(app)).toContain('half-written');
    app.stdin.write(keys.escape);
    await gone(app, 'will be discarded');
    expect(frame(app)).toContain('Enter send');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlQ, 'Press Ctrl+Q again to quit');
    app.stdin.write(keys.escape);
    await gone(app, 'again to quit');
    // Switching projects keeps this one as it is, so Ctrl+P needs no confirmation.
    await press(app, keys.ctrlP, 'Enter switch project');
    expect(frame(app)).not.toContain('will be discarded');
    await press(app, keys.escape, '↑↓/1-7 section');
    await press(app, '\r', 'Enter send');
    expect(frame(app)).toContain('Local project');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlA, 'Press Ctrl+A again');
    app.stdin.write(keys.ctrlA);
    await gone(app, 'half-written');
    expect(frame(app)).not.toContain('Threads');
    expect(frame(app)).toContain('Support');
    // The list is kept between agents but opens afresh: the earlier filter is gone.
    expect(frame(app)).toContain('Filter, or /help');
  });

  it('cycles chat → threads → rail with Tab and backtracks with Escape in order', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'Hello', 'Hello');
    await press(app, '\r', reply);
    await press(app, keys.ctrlN, '● Ready');
    await gone(app, reply);

    app.stdin.write(keys.tab);
    await new Promise(resolve => setTimeout(resolve, 50));
    app.stdin.write('zz');
    await press(app, keys.down, /▸ (?!\+ New conversation)/);
    expect(frame(app)).not.toContain('zz');
    await press(app, keys.tab, '↑↓/1-7 section');
    await press(app, keys.tab, 'Enter send');
    await press(app, 'q1', 'q1');
    app.stdin.write(keys.backspace);
    await gone(app, 'q1');
    app.stdin.write(keys.backspace);
    await gone(app, '› q');

    await press(app, '/help', '/help');
    await press(app, '\r', '/approve toolCallId');
    await press(app, keys.escape, 'Start a conversation');
    expect(frame(app)).toContain('Enter send');
    await press(app, keys.escape, '↑↓/1-7 section');
  });

  it('ignores a delayed environment response from the project it left', async () => {
    const { app, resume } = await openProject({ hold: projectId });
    await press(app, keys.ctrlK, 'Loading environments…');
    await press(app, keys.escape, 'Managed agents');
    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write(keys.down);
    await press(app, '\r', 'Managed agents are not set up (none)');
    expect(frame(app)).toContain('▸ Second project');
    await press(app, keys.ctrlK, 'Environment: preview-two');
    resume!();
    // Give the released response time to arrive; it must not reach the new project.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(frame(app)).not.toContain('Environment: production');
    expect(frame(app)).not.toContain('Environment: staging');
    await press(app, keys.escape, 'Second project');
    expect(frame(app)).not.toContain('Support');
  });

  it('lists every project in the rail and finds each project as it was left', async () => {
    const { app } = await openProject();
    const lines = frame(app).split('\n');
    // Both projects are listed above the sections without opening a picker.
    expect(lines.findIndex(line => line.includes('▸ Local project'))).toBeLessThan(
      lines.findIndex(line => line.includes('Second project')),
    );
    expect(lines.findIndex(line => line.includes('Second project'))).toBeLessThan(
      lines.findIndex(line => line.includes('1 Agents')),
    );
    await openSupport(app);
    await press(app, 'keep me', 'keep me');

    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write(keys.down);
    await press(app, '\r', 'Managed agents are not set up (none)');
    expect(frame(app)).toContain('▸ Second project');
    expect(frame(app)).not.toContain('keep me');
    // The other project's unsent draft still counts when quitting, and says where it is.
    await press(app, keys.ctrlQ, '1 unsent message in Local project will be discarded');
    app.stdin.write(keys.escape);
    await gone(app, 'will be discarded');

    // Back to the first project: the same agent, conversation and draft, with focus where it was.
    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write('\x1b[A');
    await press(app, '\r', 'keep me');
    expect(frame(app)).toContain('▸ Local project');
    expect(frame(app)).toContain('Enter send');
    await press(app, '!', 'keep me!');
  });

  it('keeps unsaved-input marks apart per project, even for agents with the same ID', () => {
    const registry = new DirtyRegistry();
    const first = registry.scope('project-a', () => 'Alpha');
    const second = registry.scope('project-b', () => 'Beta');
    first.set('drafts:support', '1 unsent message');
    second.set('drafts:support', '2 unsent messages');
    second.set('drafts:support', undefined);
    expect(registry.describe()).toBe('1 unsent message in Alpha');
  });

  it('refreshes and reads environments only for the shown project', async () => {
    const { app } = await openProject();
    await vi.waitFor(() => expect(server!.environmentReads(projectId)).toBe(1));
    await press(app, keys.ctrlP, 'Enter switch project');
    app.stdin.write(keys.down);
    await press(app, '\r', 'Managed agents are not set up (none)');
    await vi.waitFor(() => expect(server!.environmentReads(secondProjectId)).toBe(1));

    app.stdin.write('\x12');
    await vi.waitFor(() => expect(server!.environmentReads(secondProjectId)).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(server!.environmentReads(projectId)).toBe(1);
  });

  it('shows a failed project list instead of an empty one, and keeps the last good list', async () => {
    server = await startTestPlatform();
    server.failProjects(503);
    const app = track(renderApp({ platform: server.platform, resourceId }));
    await vi.waitFor(() => expect(frame(app)).toContain('Failed'));
    expect(frame(app)).toContain('Projects unavailable');
    expect(frame(app)).not.toContain('No projects');

    server.failProjects(undefined);
    await press(app, '\x12', 'Managed agents');
    expect(frame(app)).toContain('Second project');
    server.failProjects(403);
    app.stdin.write('\x12');
    // The rail marks the list as refused but keeps both projects and the open one.
    await vi.waitFor(() => expect(frame(app)).toContain('Access denied'));
    expect(frame(app)).toContain('▸ Local project');
    expect(frame(app)).toContain('Second project');
  });

  it('collapses the rail when narrow and keeps the chat and draft through a too-small terminal', async () => {
    const { app } = await openProject();
    resize(app, 120, 40);
    await openSupport(app);
    await press(app, 'keep me', 'keep me');
    expect(frame(app)).toContain('1 Agents');
    resize(app, 90, 30);
    await vi.waitFor(() => expect(frame(app)).toMatch(/1A\s/));
    expect(frame(app)).not.toContain('1 Agents');
    resize(app, 60, 16);
    await vi.waitFor(() => expect(frame(app)).toContain('Resize to at least 70×18 (now 60×16)'));
    expect(frame(app)).not.toContain('keep me');
    app.stdin.write('x');
    resize(app, 120, 40);
    await vi.waitFor(() => expect(frame(app)).toContain('keep me'));
    expect(frame(app)).not.toContain('keep mex');
    expect(frame(app)).toContain('Support');
  });

  it('keeps a background run alive while browsing other sections and shows the reply on return', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'wait-for-release', 'wait-for-release');
    await press(app, '\r', '● Running');
    await press(app, keys.escape, '↑↓/1-7 section');
    await press(app, '6', '│ Connections');
    server!.release();
    const agent = await server!.platform.getProject(projectId).getAgent('support');
    await vi.waitFor(async () => {
      const { threads } = await agent.listThreads({ resourceId });
      expect(JSON.stringify(await agent.listMessages(threads[0]!.id, { resourceId }))).toContain(reply);
    });
    expect(frame(app)).not.toContain(reply);
    await press(app, '1', reply);
    expect(frame(app)).toContain('● Ready');
  });

  it('switches between the dark and light palettes', async () => {
    const { app } = await openProject();
    // The brand mark is drawn in the theme accent: Mastra Code mint in dark mode, brand green in light.
    const accent = () => app.colorOf('mastra');
    const dark = accent();
    expect(dark).toBeDefined();
    await jump(app, 'light theme', 'Managed agents');
    await vi.waitFor(() => expect(accent()).not.toBe(dark));
    await press(app, keys.ctrlK, 'Switch to dark theme');
    await press(app, keys.escape, 'Managed agents');
  });
});
