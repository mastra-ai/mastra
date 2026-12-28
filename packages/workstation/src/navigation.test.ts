import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirtyRegistry } from './navigation.js';
import { projectId, reply, resourceId, secondProjectId, startTestPlatform } from './test-server.js';
import { renderApp, switchProject } from './test-terminal.js';
import type { TestApp } from './test-terminal.js';
import type { WorkstationAuth, WorkstationUser } from './index.js';

const keys = {
  escape: '\x1b',
  tab: '\t',
  down: '\x1b[B',
  right: '\x1b[C',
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
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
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

// SGR mouse reports, as a terminal sends them: `\x1b[<code;col;rowM` presses, `m` releases.
const sgr = (code: number, col: number, row: number, release = false) =>
  `\x1b[<${code};${col};${row}${release ? 'm' : 'M'}`;
const click = (app: App, row: number, col: number) => app.stdin.write(sgr(0, col, row) + sgr(0, col, row, true));
const wheelDown = (app: App, row: number, col: number) => app.stdin.write(sgr(65, col, row));
/** 1-based terminal row of the first line containing `text`, optionally only within the rail's columns. */
const rowOf = (app: App, text: string, railOnly = false) =>
  frame(app)
    .split('\n')
    .findIndex(line => (railOnly ? line.slice(0, 22) : line).includes(text)) + 1;

/** The environment chip row with `chip` current, then the status line containing `status`. */
const scoped = (chip: string, status: string) =>
  new RegExp(`\\[${chip}\\][^\\n]*\\n.*${status.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

describe('Project workspace navigation', () => {
  it('reaches every section from the rail without opening an agent and labels the environment scope', async () => {
    const { app } = await openProject();
    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    await vi.waitFor(() => expect(frame(app)).toContain('agent run: Support'));
    expect(frame(app)).toMatch(scoped('All', 'us region'));
    await press(app, '3', '│ Infrastructure');
    await vi.waitFor(() => expect(frame(app)).toContain('Project-wide · 2 environments'));
    await press(app, '4', '│ Knowledge');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Knowledge · \d+ instances/));
    expect(frame(app)).toContain('Knowledge instances are project-wide.');
    await press(app, '5', '│ Memory');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Memory · \d+ instances/));
    expect(frame(app)).toContain('Memory instances are listed project-wide with their environment.');
    await press(app, '6', '│ Connect');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Connect · 4 scopes/));
    expect(frame(app)).toContain('Project, personal and agent-owned; environments do not filter them.');
    await press(app, '7', '│ Datasets');
    await vi.waitFor(() => expect(frame(app)).toMatch(/Datasets · \d+ datasets/));
    expect(frame(app)).toContain('Datasets and experiments are project-wide.');
    await press(app, '2', 'All project traces, logs and scores, including managed agents.');
    // The rail cursor browses without opening; Enter opens the entry, Deploys landing on its category.
    await press(app, keys.escape, '↑↓ move');
    for (const _ of ['Logs', 'Datasets', 'Scores', 'Deploys']) app.stdin.write(keys.down);
    await press(app, '\r', 'Project resources only.');
    expect(frame(app)).toContain('Project-wide');

    await jump(app, 'staging', 'Environment: staging');
    expect(frame(app)).toContain('Environment resources from staging; project resources are always shown.');
    await jump(app, 'Traces', 'Traces, logs and scores filtered to staging.');
    await jump(app, 'Agents', 'Managed agents are project-wide; staging does not filter them.');
    expect(frame(app)).toContain('Environment: staging');
    await jump(app, 'Project-wide', 'Managed agents are project-wide.');
    expect(frame(app)).not.toContain('Environment: staging');
    expect(frame(app)).not.toContain('Threads');
  });

  it('opens infrastructure categories from their own sidebar entries and highlights the one on screen', async () => {
    const { app } = await openProject();
    // The rail groups sections like the Platform sidebar, without numbering them.
    for (const heading of ['Observability', 'Evaluation', 'Infrastructure']) {
      expect(frame(app)).toContain(heading);
    }
    expect(frame(app)).not.toContain('1 Agents');
    await press(app, keys.escape, '↑↓ move');
    // Down the rail to Databases, past Logs and Scores, which open Traces on their own list.
    for (let step = 0; step < 12; step++) app.stdin.write(keys.down);
    await press(app, '\r', /3 databases/);
    // The category arrows inside the section move the rail highlight with them.
    await press(app, keys.right, /2 environments/);
    await press(app, keys.escape, '↑↓ move');
    expect(frame(app)).toContain('▸ Environments');
    expect(frame(app)).not.toContain('▸ Databases');
  });

  it('keeps shortcuts out of the draft and preserves it across sections until leaving is confirmed', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'half-written', 'half-written');

    await press(app, keys.ctrlK, 'Go to');
    await press(app, keys.escape, 'Tab threads · Ctrl+N new thread');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    expect(frame(app)).not.toContain('half-written');
    await press(app, '1', 'half-written');
    // Keys pressed while the rail has focus never reach the composer.
    await press(app, '\r', 'Tab threads · Ctrl+N new thread');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlA, '1 unsent message in Local project will be discarded. Ctrl+A again');
    expect(frame(app)).toContain('half-written');
    app.stdin.write(keys.escape);
    await gone(app, 'will be discarded');
    // The thread's hints are back; at 100 columns the later ones give way to Go to and Quit.
    expect(frame(app)).toContain('Tab threads · Ctrl+N new thread · Ctrl+O sandbox · Ctrl+T schedules');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlQ, 'Ctrl+Q again to quit');
    app.stdin.write(keys.escape);
    await gone(app, 'again to quit');
    // Switching projects keeps this one as it is, so Ctrl+P needs no confirmation.
    await press(app, keys.ctrlP, 'Search projects');
    expect(frame(app)).not.toContain('will be discarded');
    await press(app, keys.escape, 'Tab threads · Ctrl+N new thread');
    expect(frame(app)).toContain('Local project');
    expect(frame(app)).toMatch(/half-written\s/);

    await press(app, keys.ctrlA, 'Ctrl+A again');
    app.stdin.write(keys.ctrlA);
    await gone(app, 'half-written');
    expect(frame(app)).not.toContain('Threads');
    expect(frame(app)).toContain('Support');
    // The list is kept between agents but opens afresh: the earlier filter is gone.
    expect(frame(app)).toContain('type to filter');
    expect(frame(app)).not.toContain('of 2');
  });

  it('switches threads with a click on the thread list', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'Hello', 'Hello');
    await press(app, '\r', reply);
    await press(app, keys.ctrlN, '● Ready');
    await gone(app, reply);

    // The first thread sits under "+ New thread"; one click opens it, without Tab first.
    const newRow = rowOf(app, '+ New thread');
    await vi.waitFor(() => expect(frame(app).split('\n')[newRow]!.slice(0, 30).trim()).not.toBe(''));
    click(app, newRow + 1, 26);
    await vi.waitFor(() => expect(frame(app)).toContain(reply));
    // The conversation keeps the keys after the click, so typing goes to the draft.
    await press(app, 'typed', 'typed');

    // A click on "+ New thread" starts a fresh conversation.
    click(app, rowOf(app, '+ New thread'), 26);
    await gone(app, reply);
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
    await press(app, keys.down, /▸ (?!\+ New thread)/);
    expect(frame(app)).not.toContain('zz');
    await press(app, keys.tab, '↑↓ move');
    await press(app, keys.tab, 'Tab threads · Ctrl+N new thread');
    await press(app, 'q1', 'q1');
    app.stdin.write(keys.backspace);
    await gone(app, 'q1');
    app.stdin.write(keys.backspace);
    await gone(app, '› q');

    await press(app, '/help', '/help');
    await press(app, '\r', '/instructions Text');
    await press(app, keys.escape, 'Send a message to start the thread');
    expect(frame(app)).toContain('Tab threads · Ctrl+N new thread');
    await press(app, keys.escape, '↑↓ move');
  });

  it('ignores a delayed environment response from the project it left', async () => {
    const { app, resume } = await openProject({ hold: projectId });
    await press(app, keys.ctrlK, 'Loading environments…');
    await press(app, keys.escape, 'Managed agents');
    await switchProject(app, 'Second project');
    await press(app, keys.ctrlK, 'Environment: preview-two');
    resume!();
    // Give the released response time to arrive; it must not reach the new project.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(frame(app)).not.toContain('Environment: production');
    expect(frame(app)).not.toContain('Environment: staging');
    await press(app, keys.escape, 'Second project');
    expect(frame(app)).not.toContain('Support');
  });

  it('switches straight from one open agent to another, to Fleet and back to the list', async () => {
    const { app } = await openProject();
    await openSupport(app);
    // The open agent sits under a tab row naming every agent, so another is one click away.
    const stripRow = () => rowOf(app, 'Fleet │');
    const strip = () => frame(app).split('\n')[stripRow() - 1]!;
    const threadsAgent = () => frame(app).split('\n')[rowOf(app, ' Threads')]!;
    await vi.waitFor(() => expect(strip()).toMatch(/Agents\s+Fleet │ .*Support.*Publisher/));
    await vi.waitFor(() => expect(threadsAgent()).toContain('Support'));
    await press(app, 'half-written', 'half-written');
    // Leaving would drop the draft, so the click only asks; Ctrl+A confirms that same switch.
    click(app, stripRow(), strip().indexOf('Publisher') + 2);
    await press(app, '', 'will be discarded. Ctrl+A again to open Publisher');
    expect(frame(app)).toContain('half-written');
    app.stdin.write(keys.ctrlA);
    await vi.waitFor(() => expect(threadsAgent()).toContain('Publisher'));
    expect(frame(app)).not.toContain('half-written');

    // The Fleet tab closes the agent and opens Fleet.
    click(app, stripRow(), strip().indexOf('Fleet') + 2);
    await press(app, '', 'Tab blocked/threads/agents');
    expect(frame(app)).not.toContain('Fleet │');

    // Back on the list tab, the strip's Agents tab works the same way from another open agent.
    await press(app, keys.ctrlA, 'Tab blocked/threads/agents');
    app.stdin.write('\x1b[D');
    await press(app, '', 'Managed agents');
    await openSupport(app);
    await vi.waitFor(() => expect(strip()).toContain('Support'));
    click(app, stripRow(), strip().indexOf('Agents') + 2);
    await press(app, '', 'Managed agents');
    expect(frame(app)).not.toContain('Fleet │');
  });

  it('navigates with the mouse: wheel and clicks over lists, rail entries, tabs and projects', async () => {
    const { app } = await openProject();
    // The wheel moves the agent selection; a click on the selected row opens it.
    wheelDown(app, 10, 40);
    await vi.waitFor(() => expect(frame(app)).toContain('▸ Publisher'));
    click(app, rowOf(app, '▸ Publisher'), 30);
    await vi.waitFor(() => expect(frame(app)).toContain('Tab threads · Ctrl+N new thread'));

    // A click on a rail entry opens its section, straight from the conversation.
    click(app, rowOf(app, 'Traces', true), 4);
    await vi.waitFor(() => expect(frame(app)).toContain('workflow run: nightly-sync'));
    // A first click selects a trace; a second click on it opens the trace.
    click(app, rowOf(app, 'workflow run: nightly-sync'), 40);
    await vi.waitFor(() => expect(app.isBold('workflow run: nightly-sync')).toBe(true));
    expect(frame(app)).not.toContain('step: write-batch');
    click(app, rowOf(app, 'workflow run: nightly-sync'), 40);
    await vi.waitFor(() => expect(frame(app)).toContain('step: write-batch'));
    // A click on a span in the tree selects it.
    click(app, rowOf(app, 'step: write-batch'), 26);
    await vi.waitFor(() => expect(app.isBold('step: write-batch')).toBe(true));

    // Infrastructure categories open from their rail entries; a click on a tab label opens that category.
    click(app, rowOf(app, 'Databases', true), 4);
    await vi.waitFor(() => expect(frame(app)).toContain('3 databases'));
    const tabs = frame(app).split('\n')[rowOf(app, 'File systems  Sandboxes') - 1]!;
    click(app, rowOf(app, 'File systems  Sandboxes'), tabs.indexOf('Environments') + 2);
    await vi.waitFor(() => expect(frame(app)).toContain('2 environments'));
    // At the 70-column minimum the compact tab line pages categories: its left edge goes back.
    app.resize(70, 40);
    await vi.waitFor(() => expect(frame(app)).toContain('‹ Environments 6/6 ›'));
    click(app, rowOf(app, '‹'), frame(app).split('\n')[rowOf(app, '‹') - 1]!.indexOf('‹') + 1);
    await vi.waitFor(() => expect(frame(app)).toContain('‹ Databases 5/6 ›'));
    app.resize(100, 40);

    // A click on the rail's project searches the others.
    click(app, rowOf(app, '▸ Local project', true), 4);
    await vi.waitFor(() => expect(frame(app)).toContain('Search projects'));
    await press(app, 'Second', '▸ Project: Second project');
    await press(app, '\r', '▸ Second project');
  });

  it('shows only the open project in the rail, finds others by search, and each as it was left', async () => {
    const { app } = await openProject();
    // The rail names the open project above the sections; the others are a search away.
    expect(rowOf(app, '▸ Local project', true)).toBeLessThan(rowOf(app, '▸ Agents', true));
    expect(rowOf(app, 'Second project', true)).toBe(0);
    await press(app, keys.ctrlP, 'Search projects');
    expect(frame(app)).toContain('Project: Local project');
    expect(frame(app)).toContain('Project: Second project');
    expect(frame(app)).toContain('New project…');
    // The search filters as you type; a name that matches nothing says so.
    await press(app, 'zzz', 'Nothing matches.');
    await press(app, keys.escape, 'Managed agents');
    await openSupport(app);
    await press(app, 'keep me', 'keep me');

    await switchProject(app, 'Second project');
    expect(frame(app)).not.toContain('keep me');
    // The other project's unsent draft still counts when quitting, and says where it is.
    await press(app, keys.ctrlQ, '1 unsent message in Local project will be discarded');
    app.stdin.write(keys.escape);
    await gone(app, 'will be discarded');

    // Back to the first project: the same agent, conversation and draft, with focus where it was.
    await switchProject(app, 'Local project');
    expect(frame(app)).toContain('keep me');
    expect(frame(app)).toContain('Tab threads · Ctrl+N new thread');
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
    await switchProject(app, 'Second project');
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
    await press(app, '\x12', '▸ Local project');
    await gone(app, 'Failed');
    server.failProjects(403);
    app.stdin.write('\x12');
    // The rail marks the list as refused but keeps the open project, and search keeps both.
    await vi.waitFor(() => expect(frame(app)).toContain('Access denied'));
    expect(frame(app)).toContain('▸ Local project');
    await press(app, keys.ctrlP, 'Project: Second project');
    expect(frame(app)).toContain('Project: Local project');
  });

  it('keeps Go to and Quit in the Mastra Code rail footer at 70 and 80 columns', async () => {
    server = await startTestPlatform();
    const app = track(renderApp({ platform: server.platform, resourceId }));
    await press(app, '', "doesn't say how to start Mastra Code");
    // Escape moves to the rail, whose footer has the most hints of the section.
    await press(app, keys.escape, '↑↓ move');
    for (const columns of [70, 80]) {
      resize(app, columns, 30);
      await vi.waitFor(() => {
        const footer = frame(app).split('\n').at(-1)!;
        expect(footer).toContain('Ctrl+K go to · Ctrl+Q quit');
        expect(footer.trimEnd().length).toBeLessThanOrEqual(columns);
      });
    }
    // With room, every hint shows again.
    resize(app, 160, 30);
    await vi.waitFor(() => expect(frame(app).split('\n').at(-1)).toContain('Ctrl+P projects · Ctrl+E editor'));
  });

  it('collapses the rail when narrow and keeps the chat and draft through a too-small terminal', async () => {
    const { app } = await openProject();
    resize(app, 120, 40);
    await openSupport(app);
    await press(app, 'keep me', 'keep me');
    expect(frame(app)).toContain('▸ Agents');
    expect(frame(app)).toContain('Observability');
    resize(app, 90, 30);
    await vi.waitFor(() => expect(frame(app)).toMatch(/Ag\s/));
    expect(frame(app)).not.toContain('▸ Agents');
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
    await press(app, keys.escape, '↑↓ move');
    await press(app, '6', '│ Connect');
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

  it('opens Go to on the jump last made from the section, so Enter repeats it', async () => {
    const { app } = await openProject();
    await jump(app, 'Traces', /▸ Traces/);
    await jump(app, 'Datasets', /Datasets · 2 datasets/);
    await jump(app, 'Traces', /▸ Traces/);

    // From Traces the last jump was to Datasets: Go to opens on it, and Enter makes it again.
    await press(app, keys.ctrlK, /▸ Datasets\s+evaluation/);
    await press(app, '\r', /Datasets · 2 datasets/);
    // From Datasets it was Traces; from Agents, where the first jump was made, Traces too.
    await press(app, keys.ctrlK, /▸ Traces\s+observability/);
    await press(app, keys.escape, /▸ Datasets/);
    await gone(app, 'Go to');
    await press(app, keys.ctrlA, 'Managed agents');
    await press(app, keys.ctrlK, /▸ Traces\s+observability/);
    // Typing filters afresh from the top.
    await press(app, 'Datas', /▸ Datasets/);
  });

  it('lists each managed agent in Go to and opens its thread from there', async () => {
    const { app } = await openProject();
    await press(app, keys.ctrlK, 'Go to');
    await press(app, 'agent: ', /Agent: Support\s+agents[\s\S]*Agent: Publisher\s+agents/);
    // Hints share a column, so a shorter label doesn't run into its hint.
    const hintColumn = (label: string) => {
      const line =
        frame(app)
          .split('\n')
          .find(row => row.includes(label)) ?? '';
      return line.indexOf('agents', line.indexOf(label));
    };
    expect(hintColumn('Agent: Support')).toBe(hintColumn('Agent: Publisher'));
    await press(app, 'Pub', /▸ Agent: Publisher/);
    await press(app, '\r', '● Ready');
    expect(frame(app)).toContain('Publisher');
    await press(app, keys.ctrlK, /Agent: Publisher\s+agents · open/);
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

describe('Organizations and project creation', () => {
  // The dialog sits centered in the 120-column frame, so this column is always inside its box.
  const inDialog = 45;

  it('switches organizations from the rail: the projects reload and the choice is persisted', async () => {
    server = await startTestPlatform();
    const changes: string[] = [];
    const app = track(
      renderApp({ platform: server.platform, resourceId, onOrganizationChange: id => void changes.push(id) }),
    );
    await press(app, '', "doesn't say how to start Mastra Code");
    // The rail names the organization once the list arrives.
    await vi.waitFor(() => expect(frame(app)).toContain('⌂ Local org'));

    click(app, rowOf(app, '⌂ Local org', true), 4);
    await vi.waitFor(() => expect(frame(app)).toContain('Switch organization'));
    await vi.waitFor(() => expect(frame(app)).toContain('Acme EU'));
    // The organization in effect is marked in the list.
    expect(frame(app)).toContain('▸ Local org');

    click(app, rowOf(app, 'Acme EU'), inDialog);
    await vi.waitFor(() => expect(frame(app)).toContain('EU rollout'));
    expect(frame(app)).toContain('⌂ Acme EU');
    // Nothing of the old organization leaks into the new one's rail.
    expect(frame(app)).not.toContain('Local project');
    expect(changes).toEqual(['second-org']);
  });

  it('asks before a switch discards a draft; backing out keeps the draft and the organization', async () => {
    const { app } = await openProject();
    await openSupport(app);
    await press(app, 'half a thought', 'half a thought');

    await jump(app, 'Switch organization', 'Switch organization');
    await vi.waitFor(() => expect(frame(app)).toContain('Acme EU'));
    click(app, rowOf(app, 'Acme EU'), inDialog);
    await vi.waitFor(() => expect(frame(app)).toContain('will be discarded'));

    // Escape backs out of the confirmation: same organization, draft intact.
    app.stdin.write(keys.escape);
    await gone(app, 'will be discarded');
    expect(frame(app)).toContain('⌂ Local org');
    expect(frame(app)).toContain('half a thought');

    await jump(app, 'Switch organization', 'Switch organization');
    await vi.waitFor(() => expect(frame(app)).toContain('Acme EU'));
    click(app, rowOf(app, 'Acme EU'), inDialog);
    await vi.waitFor(() => expect(frame(app)).toContain('will be discarded'));
    // Enter on the focused Switch button goes through with the discard.
    await press(app, '\r', 'EU rollout');
    expect(frame(app)).not.toContain('half a thought');
  });

  it('creates a project from a dialog and opens it; cancel and failure create nothing', async () => {
    server = await startTestPlatform();
    const app = track(renderApp({ platform: server.platform, resourceId }));
    await press(app, '', "doesn't say how to start Mastra Code");

    await press(app, keys.ctrlP, 'Search projects');
    await press(app, 'New project', '▸ New project…');
    await press(app, '\r', '[ Create ]');
    // Escape cancels: nothing was created.
    app.stdin.write(keys.escape);
    await gone(app, '[ Create ]');
    expect(server.projectCreates).toHaveLength(0);

    await jump(app, 'New project', '[ Create ]');
    // A blank name is refused before any request.
    await press(app, '\r', 'Name is required.');
    expect(server.projectCreates).toHaveLength(0);

    await press(app, 'growth-eu', 'growth-eu');
    app.stdin.write(keys.tab);
    await press(app, 'eu-west', 'eu-west');
    // The first attempt fails; what was typed stays for the retry.
    server.failNextProjectCreate(403);
    await press(app, '\r', 'Project limit reached');
    expect(frame(app)).toContain('growth-eu');

    // A second Enter mid-flight cannot create a second project.
    const resume = server.holdProjectCreates();
    app.stdin.write('\r');
    await vi.waitFor(() => expect(frame(app)).toContain('Working…'));
    app.stdin.write('\r');
    resume();
    await vi.waitFor(() => expect(frame(app)).toContain('⌂ Local org'));
    await vi.waitFor(() => expect(rowOf(app, '▸ growth-eu', true)).toBeGreaterThan(0));
    expect(server.projectCreates).toEqual([
      { organizationId: 'local-org', body: { name: 'growth-eu', region: 'eu-west' } },
    ]);
  });

  it('creates a managed agent from a dialog and opens a thread with it; cancel and failure create nothing', async () => {
    const { app } = await openProject();
    await press(app, keys.ctrlN, 'New managed agent');
    // Under the dialog, the footer names the dialog's keys, not the agent list's.
    expect(frame(app).split('\n').at(-1)).toContain('Tab next · Shift+Tab back · Enter on a button · Esc cancel');
    expect(frame(app)).not.toContain('Ctrl+R refresh');
    // Escape cancels: nothing was created.
    app.stdin.write(keys.escape);
    await gone(app, 'New managed agent');
    expect(server!.agentCreates).toHaveLength(0);

    // The palette opens the same dialog.
    await jump(app, 'New managed', 'New managed agent');
    await press(app, '\r', 'Name is required.');
    await press(app, 'release-notes', 'release-notes');
    app.stdin.write(keys.tab);
    // Instructions are required too.
    await press(app, '\r', 'Instructions is required.');
    expect(server!.agentCreates).toHaveLength(0);
    await press(app, 'Draft release notes from merged PRs.', 'merged PRs.');
    app.stdin.write(keys.tab);
    await press(app, 'openai/gpt-5-mini', 'gpt-5-mini');

    server!.failNextAgentCreate(403);
    await press(app, '\r', 'Agent limit reached');
    expect(frame(app)).toContain('release-notes');

    // A second Enter mid-flight cannot create a second agent.
    const resume = server!.holdAgentCreates();
    app.stdin.write('\r');
    await vi.waitFor(() => expect(frame(app)).toContain('Working…'));
    app.stdin.write('\r');
    resume();
    await gone(app, 'New managed agent');
    // The new agent's conversation is open.
    await vi.waitFor(() => expect(frame(app)).toMatch(/release-notes[\s\S]*● Ready/));
    expect(server!.agentCreates).toEqual([
      { name: 'release-notes', instructions: 'Draft release notes from merged PRs.', model: 'openai/gpt-5-mini' },
    ]);

    // Back in the list, it sits beside the others.
    await press(app, keys.ctrlA, 'Managed agents');
    await vi.waitFor(() => expect(frame(app)).toContain('release-notes'));
    expect(frame(app)).toContain('Support');
  });

  it('closes the dialog instead of offering a retry when the agent was created but can’t be read back', async () => {
    const { app } = await openProject();
    await press(app, keys.ctrlN, 'New managed agent');
    await press(app, 'triage', 'triage');
    app.stdin.write(keys.tab);
    await press(app, 'Label new issues.', 'Label new issues.');
    server!.failNextAgentReadBack();
    app.stdin.write('\r');
    await gone(app, 'New managed agent');
    // Retrying would make a second agent, so the list explains what happened and shows the first.
    await vi.waitFor(() => expect(frame(app)).toContain('Created agent agent-1, but reading it back failed'));
    await vi.waitFor(() => expect(frame(app)).toContain('triage'));
    expect(frame(app)).toContain('Managed agents');
    expect(server!.agentCreates).toHaveLength(1);
  });
});

/**
 * A launcher's sign-in, played by the test: it records each start and its abort signal, and the
 * test decides when the browser finishes. The callback address is the one pasting accepts.
 */
function browserSignIn() {
  const starts: AbortSignal[] = [];
  let finish: (user: WorkstationUser) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const callback = 'http://127.0.0.1:4555/callback?state=s&token=t';
  const auth: WorkstationAuth = {
    async signIn(signal) {
      starts.push(signal);
      const done = new Promise<WorkstationUser>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        signal.addEventListener('abort', () => reject(signal.reason));
      });
      return {
        url: 'https://platform.test/v1/auth/login?state=s',
        paste: address => {
          if (address !== callback) return false;
          finish({ id: resourceId, name: 'Ada' });
          return true;
        },
        done,
      };
    },
  };
  return {
    auth,
    starts,
    callback,
    finish: (user: WorkstationUser) => finish(user),
    fail: (error: Error) => fail(error),
  };
}

describe('Signing in again', () => {
  async function expiredSession() {
    server = await startTestPlatform();
    const login = browserSignIn();
    const app = track(
      renderApp({ platform: server.platform, resourceId, auth: login.auth }, { columns: 120, rows: 40 }),
    );
    await press(app, '', "doesn't say how to start Mastra Code");
    await vi.waitFor(() => expect(frame(app)).toContain('⌂ Local org'));
    await press(app, keys.ctrlA, 'Managed agents · 2');
    await openSupport(app);
    await press(app, 'half a thought', 'half a thought');
    server.expireSession(true);
    await press(app, '\x12', 'Signed out');
    return { app, login, server };
  }

  it('signs in from Go to without losing drafts, and reads what was refused again', async () => {
    const { app, login, server } = await expiredSession();
    await jump(app, 'Sign in', 'Finish in your browser');
    // The address is there for a browser that didn't open.
    expect(frame(app)).toContain('platform.test');
    expect(login.starts).toHaveLength(1);

    server.expireSession(false);
    login.finish({ id: resourceId, name: 'Ada' });
    await vi.waitFor(() => expect(frame(app)).toContain('Signed in as Ada'));
    await vi.waitFor(() => expect(frame(app)).toContain('● Ready'));
    expect(frame(app)).not.toContain('Signed out');
    expect(frame(app)).not.toContain('Finish in your browser');
    // Same person, same workspace: the draft is where it was left.
    expect(frame(app)).toContain('half a thought');
  });

  it('keeps Go to and Quit beside a long sign-in notice at 70 columns', async () => {
    const { app, login, server } = await expiredSession();
    await jump(app, 'Sign in', 'Finish in your browser');
    server.expireSession(false);
    login.finish({ id: resourceId, name: 'Alexandria Montgomery-Fitzgerald' });
    await vi.waitFor(() => expect(frame(app)).toContain('Signed in as Alexandria'));
    resize(app, 70, 30);
    await vi.waitFor(() => {
      const footer = frame(app).split('\n').at(-1)!;
      expect(footer).toContain('Signed in as');
      expect(footer).toContain('Ctrl+K go to · Ctrl+Q quit');
      expect(footer.trimEnd().length).toBeLessThanOrEqual(70);
    });
    // With room, the whole notice shows again.
    resize(app, 160, 40);
    await vi.waitFor(() =>
      expect(frame(app).split('\n').at(-1)).toContain('Signed in as Alexandria Montgomery-Fitzgerald'),
    );
  });

  it('stops the sign-in on Escape, and finishes it from an address pasted from another machine', async () => {
    const { app, login, server } = await expiredSession();
    await jump(app, 'Sign in', 'Finish in your browser');
    app.stdin.write(keys.escape);
    await gone(app, 'Finish in your browser');
    // Backing out ends the launcher's sign-in, which closes its callback server.
    expect(login.starts[0]!.aborted).toBe(true);

    await jump(app, 'Sign in', 'Finish in your browser');
    await press(app, 'http://example.com/elsewhere', 'example.com');
    await press(app, '\r', 'That isn’t this sign-in’s address');
    expect(frame(app)).toContain('Finish in your browser');

    app.stdin.write(keys.backspace.repeat('http://example.com/elsewhere'.length));
    await gone(app, 'example.com');
    server.expireSession(false);
    app.stdin.write(login.callback);
    await press(app, '\r', 'Signed in as Ada');
    await vi.waitFor(() => expect(frame(app)).toContain('Support'));
    expect(login.starts).toHaveLength(2);
  });

  it('says why a sign-in failed and tries again from there', async () => {
    const { app, login } = await expiredSession();
    await jump(app, 'Sign in', 'Finish in your browser');
    login.fail(new Error('Sign-in failed: email_domain_not_allowed.'));
    await vi.waitFor(() => expect(frame(app)).toContain('email_domain_not_allowed'));
    expect(frame(app)).toContain('[ Try again ]');
    await press(app, '\r', 'Finish in your browser');
    expect(login.starts).toHaveLength(2);
  });

  it('starts over in their organization when someone else signs in', async () => {
    const { app, login, server } = await expiredSession();
    await jump(app, 'Sign in', 'Finish in your browser');
    server.expireSession(false);
    login.finish({ id: 'another-user', name: 'Bo', organizationId: 'second-org' });
    await vi.waitFor(() => expect(frame(app)).toContain('EU rollout'));
    await vi.waitFor(() => expect(frame(app)).toContain('⌂ Acme EU'));
    // Threads and drafts were the other person's, so none of them carry over.
    expect(frame(app)).not.toContain('Local project');
    expect(frame(app)).not.toContain('half a thought');
  });

  it('explains how to sign in again when the launcher gave a fixed token', async () => {
    server = await startTestPlatform();
    const app = track(renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 }));
    await press(app, '', "doesn't say how to start Mastra Code");
    await jump(app, 'Sign in', 'access token given at launch');
    await press(app, '\r', "doesn't say how to start Mastra Code");
    expect(frame(app)).not.toContain('access token given at launch');
  });
});
