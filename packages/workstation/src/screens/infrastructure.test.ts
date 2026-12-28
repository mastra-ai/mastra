import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorConnect } from '../editor/editor-session.js';
import { environmentsByProject, projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp, switchProject } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { Infrastructure } from './infrastructure.js';
import { SandboxView } from './sandbox.js';

const hasNvim = spawnSync('nvim', ['--version']).status === 0;

const keys = {
  escape: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  ctrlK: '\x0b',
  ctrlR: '\x12',
};

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
const defaultPoll = Infrastructure.pollInterval;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
  Infrastructure.pollInterval = defaultPoll;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
/** The frame with layout removed, so text wrapped across lines and panes can be matched. */
/** The content pane with layout removed; the rail is dropped so wrapped lines stay contiguous. */
const flat = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.slice(line.indexOf('│') + 1))
    .join('\n')
    .replace(/[\s│]+/g, '');
/** The detail pane (right of the list) with layout removed. */
const detail = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split('│').slice(2).join(''))
    .join('')
    .replace(/\s+/g, '');
/** Every frame drawn since `from`, as plain text. */
const since = (app: TestApp, from: number) => app.frames.slice(from).map(stripVTControlCharacters).join('\n');

async function see(app: TestApp, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

/** A left click at a 0-based frame row and column. */
const click = (app: TestApp, row: number, col: number) =>
  app.stdin.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

async function jump(app: TestApp, query: string, expected: string | RegExp) {
  await press(app, keys.ctrlK, 'Go to');
  await press(app, query, query);
  await press(app, '\r', expected);
}

/** Opens the project, then Infrastructure, with focus in the section. */
async function openInfrastructure(
  size?: { columns: number; rows: number },
  options: Partial<Parameters<typeof renderApp>[0]> = {},
) {
  server ??= await startTestPlatform();
  const app = renderApp({ platform: server.platform, resourceId, ...options }, size ?? { columns: 120, rows: 40 });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await see(app, () => expect(frame(app)).toContain('Support'));
  await press(app, keys.escape, '↑↓ move');
  await press(app, '3', 'Project-wide · 2 environments');
  await press(app, '\r', 'Variables');
  return { app, infrastructure: server.infrastructure };
}

// The tabs in rail order; the section opens on Environments.
const order = ['Deploys', 'File systems', 'Sandboxes', 'Browsers', 'Databases', 'Environments'];
const positions = new WeakMap<TestApp, number>();

/** Moves through the category tabs with ←→ to `label`, then waits for `expected`. */
async function category(app: TestApp, label: string, expected: string | RegExp) {
  const from = positions.get(app) ?? order.indexOf('Environments');
  const to = order.indexOf(label);
  for (let step = from; step !== to; step += to > from ? 1 : -1) app.stdin.write(to > from ? keys.right : keys.left);
  positions.set(app, to);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

const secrets = ['sk-live-should-never-render', 's3cret', 'hunter2', 'token=abc123', 'libsql://secret', 'pwned'];

describe('Infrastructure', () => {
  it('shows project and environment resources with useful details, never values, credentials or escapes', async () => {
    const { app, infrastructure } = await openInfrastructure();
    const start = app.frames.length;
    // Variable names show as chips; their values never do.
    expect(frame(app)).toMatch(/◇ not in use\s+Enter switches to it/);
    expect(frame(app)).toMatch(/LOG_LEVEL\s+OPENAI_API_KEY/);
    expect(frame(app)).toContain('2 set, values hidden');
    expect(frame(app)).not.toMatch(/health\s+█/);

    await category(app, 'Deploys', 'Choose the environment to show deploys for');
    expect(infrastructure.requests().some(request => request.includes('/deploys'))).toBe(false);

    await press(app, '\r', /\[production\]\s+staging\s+· 3 deploys/);
    await press(app, keys.down, /ID\s+dep-2/);
    expect(frame(app)).toContain('Build failed: missing OPENAI_API_KEY');
    await press(app, '\r', 'Deploy logs');
    await see(app, () => expect(frame(app)).toContain('Error: missing OPENAI_API_KEY'));
    expect(flat(app)).toContain('postgres://[redacted]@db.internal:5432/app?sslmode=require&token=[redacted]');
    await press(app, keys.escape, /Esc navigation/);
    expect(frame(app)).not.toContain('Deploy logs');

    await category(app, 'Databases', '3 databases');
    await press(app, keys.down, /ID\s+db-cache/);
    expect(frame(app)).toMatch(/Scope\s+environment production/);
    expect(flat(app)).toContain('redis://[redacted]@cache.internal:6379?token=[redacted]');
    expect(frame(app)).toContain('Not requested here; credentials are');

    await category(app, 'File systems', '2 file systems');
    await press(app, keys.down, /ID\s+fs-broken/);
    expect(frame(app)).toContain('Bucket quota exceeded');
    expect(frame(app)).toContain('Browsable once the file system is ready.');

    await category(app, 'Browsers', '2 browser sessions');
    await press(app, '\r', 'Recordings');
    await see(app, () => expect(frame(app)).toContain('rec-live · rrweb · recording'));

    const everything = since(app, start);
    for (const secret of secrets) expect(everything).not.toContain(secret);
    const requests = infrastructure.requests();
    expect(requests.filter(request => !request.startsWith('GET '))).toEqual([]);
    expect(requests.some(request => request.includes('/connection'))).toBe(false);
  });

  it('sums up each listing’s health and history, draws a deploy’s stages, and g hides the summary', async () => {
    const { app } = await openInfrastructure();
    await category(app, 'Deploys', 'Choose the environment to show deploys for');
    await press(app, '\r', /\[production\]\s+staging\s+· 3 deploys/);
    // Three deploys: one running, one failed, one stopped, with the newest running.
    expect(frame(app)).toMatch(/health\s+█+\s+● 1 running\s+✕ 1 failed\s+○ 1 stopped/);
    expect(frame(app)).toMatch(/history ○─+✕─+●  12-10 → 12-12  last failure/);
    // The running deploy has passed every stage; the failed one ends on its failure.
    expect(frame(app)).toMatch(/●─●─●─●─●  running · stage 5 of 5/);
    await press(app, keys.down, /ID\s+dep-2/);
    expect(frame(app)).toMatch(/●─●─●─●─✕  failed/);
    // Rows tell their status apart without color too.
    expect(frame(app)).toMatch(/▸✕ failed/);
    // A click still lands on the row under it, below the summary.
    const rows = frame(app).split('\n');
    const row = rows.findIndex(line => line.includes('stopped') && line.includes('dep-1'));
    click(app, row, rows[row]!.indexOf('dep-1'));
    await see(app, () => expect(frame(app)).toMatch(/ID\s+dep-1/));
    expect(detail(app)).toMatch(/^○stoppedIDdep-1/);

    await press(app, 'g', /Esc navigation/);
    expect(frame(app)).not.toContain('history ');
    await press(app, 'g', 'history ');
  });

  it('picks an environment with a click, a key or Enter, never needing Ctrl+K', async () => {
    const { app, infrastructure } = await openInfrastructure();
    // Environment categories list the environments to choose from until one is chosen.
    await category(app, 'Deploys', 'Choose the environment to show deploys for');
    expect(frame(app)).toMatch(/› production\s+production · iad/);
    await press(app, keys.down, /› staging\s+preview · ams/);
    const row = (text: string) =>
      frame(app)
        .split('\n')
        .findIndex(line => line.includes(text));
    const column = (text: string) => frame(app).split('\n')[row(text)]!.indexOf(text);
    // A click on a row selects it, and a second click chooses it.
    click(app, row('production  production'), column('production  production') + 1);
    await see(app, () => expect(frame(app)).toMatch(/› production\s+production · iad/));
    click(app, row('› production'), column('production  production') + 1);
    await see(app, () => expect(frame(app)).toMatch(/Environment\s+\[production\]\s+staging\s+· 3 deploys/));

    // The chips on the status line switch environments with one click.
    const chips = row('Environment [production]');
    click(app, chips, frame(app).split('\n')[chips]!.lastIndexOf('staging') + 1);
    await see(app, () => expect(frame(app)).toContain('No deploys in this environment.'));
    // `e` moves to the next environment, wrapping around.
    await press(app, 'e', '3 deploys');
    expect(infrastructure.requests().filter(request => request.includes('/deploys'))).toHaveLength(2);

    // In Environments, Enter uses the selected one.
    await category(app, 'Environments', 'Project-wide · 2 environments · using production');
    await press(app, keys.down, /ID\s+env-staging/);
    expect(frame(app)).toContain('Enter use environment');
    await press(app, '\r', 'using staging');
    await category(app, 'Deploys', 'No deploys in this environment.');
  });

  it('says a project with no environments has none to choose from', async () => {
    const saved = environmentsByProject[projectId];
    environmentsByProject[projectId] = [];
    try {
      server = await startTestPlatform();
      const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
      apps.push(app);
      await press(app, '', "doesn't say how to start Mastra Code");
      await press(app, '\x01', 'Managed agents');
      await press(app, keys.escape, '↑↓ move');
      await press(app, '3', 'No environments in this project.');
      await press(app, '\r', 'No environments in this project.');
      positions.set(app, order.indexOf('Environments'));
      await category(app, 'Deploys', 'This project has no environments yet, so it has no deploys.');
      expect(frame(app)).not.toContain('Choose the environment');
    } finally {
      environmentsByProject[projectId] = saved!;
    }
  });

  it('pages sandboxes without fetching every page and keeps the selection by ID across a refresh', async () => {
    const { app, infrastructure } = await openInfrastructure();
    await jump(app, 'production', 'Environment: production');
    await category(app, 'Sandboxes', '7 sandboxes · page 1, more');
    expect(frame(app)).toContain('sbx-3');
    expect(frame(app)).not.toContain('sbx-2');
    expect(infrastructure.requests().filter(request => request.includes('/sandboxes'))).toHaveLength(1);

    await press(app, keys.down, /ID\s+sbx-6/);
    await press(app, keys.ctrlR, /ID\s+sbx-6/);
    await press(app, 'n', /page 2/);
    await see(app, () => expect(frame(app)).toContain('sbx-1'));
    expect(frame(app)).toContain('Template build failed: exit code 1');
    expect(frame(app)).not.toContain('sbx-7');
    await press(app, 'p', 'page 1, more');
    await see(app, () => expect(frame(app)).toMatch(/ID\s+sbx-6/));
  });

  it('isolates a failing category and keeps rows marked stale when a refresh fails', async () => {
    const { app, infrastructure } = await openInfrastructure();
    await jump(app, 'production', 'Environment: production');
    infrastructure.fail(projectId, 'databases', 503);
    infrastructure.fail(projectId, 'deploys', 403);
    await category(app, 'Databases', 'Resource service unavailable');
    await category(app, 'Deploys', 'Access denied');
    await category(app, 'Sandboxes', '7 sandboxes');
    expect(frame(app)).toContain('sbx-3');

    await category(app, 'Deploys', 'Access denied');
    infrastructure.fail(projectId, 'deploys', undefined);
    await press(app, 'r', '3 deploys');

    infrastructure.fail(projectId, 'deploys', 503);
    await press(app, 'r', 'Stale: refresh failed');
    expect(flat(app)).toContain('(503):Resourceserviceunavailable');
    expect(frame(app)).toContain('dep-2');
  });

  it('never shows the previous environment after switching while its read is still pending', async () => {
    const { app, infrastructure } = await openInfrastructure();
    await jump(app, 'production', 'Environment: production');
    const resume = infrastructure.hold('deploys');
    await category(app, 'Deploys', 'Loading deploys');
    await jump(app, 'staging', 'Environment: staging');
    const switched = app.frames.length;
    resume();
    await see(app, () => expect(frame(app)).toContain('No deploys in this environment.'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(since(app, switched)).not.toContain('dep-3');
  });

  it.each(['older rows', 'a failure'] as const)('ignores a superseded read that answers late with %s', async late => {
    const { app, infrastructure } = await openInfrastructure();
    await category(app, 'Databases', '3 databases');
    const reads = () => infrastructure.requests().filter(request => request.endsWith('/databases')).length;

    const releaseFirst = infrastructure.hold('databases');
    const before = reads();
    await press(app, 'r', 'databases');
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    const releaseSecond = infrastructure.hold('databases');
    await press(app, 'r', 'databases');
    await vi.waitFor(() => expect(reads()).toBe(before + 2));

    const databases = infrastructure.resources[projectId]!.databases;
    databases.push({ ...databases[0]!, id: 'db-late', name: 'late-db' });
    releaseSecond();
    await see(app, () => expect(frame(app)).toContain('4 databases'));
    const answered = app.frames.length;
    if (late === 'a failure') infrastructure.fail(projectId, 'databases', 503);
    else databases.pop();
    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(since(app, answered)).not.toContain('Stale');
    expect(since(app, answered)).not.toContain('3 databases');
    expect(frame(app)).toContain('late-db');
  });

  it('re-reads a provisioning resource while visible and stops polling after leaving', async () => {
    Infrastructure.pollInterval = 40;
    const timers = new Set<unknown>();
    const setTimer = vi.spyOn(globalThis, 'setInterval');
    const clearTimer = vi.spyOn(globalThis, 'clearInterval');
    const { app, infrastructure } = await openInfrastructure();
    const reads = () => infrastructure.requests().filter(request => request.endsWith('/databases')).length;
    await category(app, 'Databases', '3 databases');
    await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));

    await press(app, keys.escape, '↑↓ move');
    await press(app, '2', '│ Traces');
    const left = reads();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(reads()).toBe(left);

    for (const [index, call] of setTimer.mock.calls.entries()) {
      if (call[1] === Infrastructure.pollInterval) timers.add(setTimer.mock.results[index]!.value);
    }
    expect(timers.size).toBeGreaterThan(0);
    const cleared = new Set(clearTimer.mock.calls.map(call => call[0]));
    expect([...timers].filter(timer => !cleared.has(timer as never))).toEqual([]);
  });

  it('stops polling a project while another project is shown and resumes on return', async () => {
    Infrastructure.pollInterval = 40;
    const { app, infrastructure } = await openInfrastructure();
    const reads = () => infrastructure.requests().filter(request => request.endsWith(`/${projectId}/databases`)).length;
    await category(app, 'Databases', '3 databases');
    await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));

    await switchProject(app, 'Second project');
    await new Promise(resolve => setTimeout(resolve, 100));
    const hidden = reads();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(reads()).toBe(hidden);

    await switchProject(app, 'Local project');
    expect(frame(app)).toContain('3 databases');
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(hidden + 1));
  });

  it('reads file systems and browser sessions with a Platform API key entered in place, shared with Knowledge', async () => {
    const saved = new Map<string, string | undefined>();
    const apiKeyStore = {
      load: async (organizationId: string) => saved.get(organizationId),
      save: async (organizationId: string, key: string | undefined) => void saved.set(organizationId, key),
    };
    server = await startTestPlatform();
    // The workspace proxy and Knowledge refuse the CLI sign-in, as the real services do.
    server.infrastructure.requireApiKey('sk_org_key');
    server.knowledge.requireApiKey('sk_org_key');
    const { app, infrastructure } = await openInfrastructure(undefined, { apiKeyStore });
    await jump(app, 'production', 'Environment: production');
    await category(app, 'File systems', '2 file systems');
    expect(frame(app)).toContain('k API key');
    await press(app, '\r', 'File systems need a Platform API key');
    expect(frame(app)).not.toContain('Signed out');

    await press(app, 'k', 'API key ›');
    await press(app, 'sk_wrong', '••••••••');
    expect(frame(app)).not.toContain('sk_wrong');
    await press(app, '\r', 'was refused; k replaces it.');
    await press(app, 'k', 'API key ›');
    await press(app, 'sk_org_key', '••••••••••');
    await press(app, '\r', 'files · assets · / · page 1 · 7 entries');
    expect(infrastructure.proxyCredentials().at(-1)).toBe('sk_org_key');

    await press(app, keys.escape, '2 file systems');
    await category(app, 'Browsers', '2 browser sessions');
    expect(saved.get([...saved.keys()][0]!)).toBe('sk_org_key');

    // The same key reads Knowledge, without asking again.
    await press(app, keys.escape, '↑↓ move');
    await press(app, '4', 'Knowledge instances are project-wide;');
    await press(app, '\r', 'kn-docs');
    await press(app, '\r', 'Knowledge › kn-docs');
    await press(app, '\r', /▸● ▾ Acme/);
    expect(server.knowledge.credentials().at(-1)).toBe('sk_org_key');
  });

  it('browses a file system page by page and previews files within a byte limit', async () => {
    const { app, infrastructure } = await openInfrastructure();
    await jump(app, 'production', 'Environment: production');
    await category(app, 'File systems', '2 file systems');
    const start = app.frames.length;
    await press(app, '\r', 'files · assets · / · page 1 · 7 entries');
    // The page sums up what it holds before the list.
    expect(frame(app)).toMatch(/3 folders · 4 files · 290\.7 KiB\s+█+ ● log ● md ● png\s+biggest big\.log/);

    await press(app, keys.down, /▸ ▪ many\//);
    await press(app, '\r', /\/many\/ · page 1 · more · 50 entries/);
    await press(app, 'n', /page 2 · 10 entries/);
    expect(frame(app)).toContain('file-59.txt');
    await press(app, 'p', /page 1 · more · 50 entries/);
    await press(app, keys.left, 'files · assets · / ·');

    const open = async (name: string, expected: string) => {
      const rows = frame(app).split('\n');
      const from = rows.findIndex(row => row.includes('│ ▸ '));
      const to = rows.findIndex(row => row.includes(`▪ ${name} `) || row.includes(`· ${name} `));
      expect(to).toBeGreaterThan(0);
      const step = to > from ? keys.down : keys.up;
      for (let moves = Math.abs(to - from); moves > 0; moves--) app.stdin.write(step);
      await see(app, () =>
        expect(frame(app)).toMatch(new RegExp(`▸ [▪·] ${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)),
      );
      app.stdin.write('\r');
      const wanted = expected.replace(/\s/g, '');
      // A directory changes the location line; a file fills the preview pane.
      await see(app, () => expect(`${frame(app).replace(/\s+/g, '')}\n${detail(app)}`).toContain(wanted));
    };
    await open('big.log', 'First 64.0 KiB of 290.6 KiB; the rest was not downloaded');
    expect(infrastructure.bytesSent().get('big.log')).toBeLessThanOrEqual(64 * 1024 + 1);
    await open('logo.png', 'Binary file (image/png, 16 B) — not shown');
    await open('empty.txt', 'Empty file');
    await open('README.md', 'Images and guides served by the support agent.');

    await open('notes/', 'files · assets · /notes/');
    await see(app, () => expect(frame(app)).toContain('▸ · evil.txt'));
    app.stdin.write('\r');
    await see(app, () => expect(detail(app)).toContain('DATABASE_URL=postgres://[redacted]@db.internal/prod'));
    expect(frame(app)).toContain('before');

    await press(app, keys.left, 'files · assets · / ·');
    await open('docs/', '/docs/');
    await see(app, () => expect(frame(app)).toContain('naïve 文.md'));

    await press(app, keys.escape, '2 file systems');
    for (const secret of secrets) expect(since(app, start)).not.toContain(secret);
    expect(infrastructure.requests().every(request => request.startsWith('GET '))).toBe(true);
  });

  it('shows only the latest deploy log, directory and preview when an earlier read answers late', async () => {
    const { app, infrastructure } = await openInfrastructure();
    await jump(app, 'production', 'Environment: production');
    await category(app, 'Deploys', '3 deploys');
    const late = async (
      category: 'deploys' | 'files',
      first: () => Promise<void>,
      second: () => Promise<void>,
      shown: string,
      stale: string,
    ) => {
      // Each hold only catches reads that reach the server while it is the latest, so wait for arrival.
      const arrived = async (action: () => Promise<void>) => {
        const before = infrastructure.requests().length;
        await action();
        await vi.waitFor(() => expect(infrastructure.requests().length).toBeGreaterThan(before));
      };
      const started = app.frames.length;
      const releaseFirst = infrastructure.hold(category);
      await arrived(first);
      const releaseSecond = infrastructure.hold(category);
      await arrived(second);
      releaseSecond();
      await see(app, () => expect(flat(app)).toContain(shown));
      const answered = app.frames.length;
      releaseFirst();
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(since(app, answered).replace(/[\s│]/g, '')).not.toContain(stale);
      expect(flat(app)).toContain(shown);
      // Replacing a read cancels it; that cancellation must never surface as a failure.
      expect(since(app, started)).not.toContain('● Failed');
    };

    // dep-3's log is requested, abandoned, then dep-2's log is opened.
    await late(
      'deploys',
      () => press(app, '\r', 'Loading deploy logs'),
      async () => {
        await press(app, keys.escape, 'Enter logs');
        await press(app, keys.down, /ID\s+dep-2/);
        await press(app, '\r', 'Loading deploy logs');
      },
      'Error:missingOPENAI_API_KEY',
      'Listeningon:4111',
    );
    await press(app, keys.escape, 'Enter logs');

    await category(app, 'File systems', '2 file systems');
    await press(app, '\r', 'files · assets · / · page 1 · 7 entries');
    const select = async (name: string) => {
      const rows = frame(app).split('\n');
      const from = rows.findIndex(row => row.includes('│ ▸ '));
      const to = rows.findIndex(row => row.includes(`▪ ${name} `) || row.includes(`· ${name} `));
      expect(to).toBeGreaterThan(0);
      const step = to > from ? keys.down : keys.up;
      for (let moves = Math.abs(to - from); moves > 0; moves--) app.stdin.write(step);
      await see(app, () =>
        expect(frame(app)).toMatch(new RegExp(`▸ [▪·] ${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)),
      );
    };
    // big.log's preview is requested, then README.md is opened before it answers.
    await late(
      'files',
      async () => {
        await select('big.log');
        await press(app, '\r', 'Reading /big.log');
      },
      async () => {
        await select('README.md');
        await press(app, '\r', 'Reading /README.md');
      },
      'Imagesandguidesservedbythesupportagent.',
      '290.6KiB',
    );
    // /many/ is listed, then the user goes back to / before it answers.
    await late(
      'files',
      async () => {
        await select('many/');
        await press(app, '\r', 'Listing /many/');
      },
      () => press(app, keys.left, 'Listing /…'),
      'files·assets·/·page1·7entries',
      'file-00.txt',
    );
  });

  it('stays usable on a small terminal', async () => {
    const { app } = await openInfrastructure({ columns: 80, rows: 24 });
    // Six tabs fit 80 columns whole, in rail order.
    expect(frame(app)).toContain('Deploys  File systems  Sandboxes  Browsers  Databases  Environments');
    await press(app, keys.left, '3 databases');
    await press(app, keys.left, 'Choose the environment to show browser sessions for');
    // At the 70-column minimum the strip doesn't fit, so it shows the open tab with its place.
    app.resize(70, 24);
    await see(app, () => expect(frame(app)).toContain('‹ Browsers 4/6 ›'));
    expect(frame(app)).toMatch(/› production\s+production · iad/);
  });
});

describe('Sandbox page', () => {
  const defaultSandboxPoll = SandboxView.pollInterval;
  afterEach(() => {
    SandboxView.pollInterval = defaultSandboxPoll;
  });

  /** Infrastructure on production's sandboxes, with SSH replaced by a login to the fixture sandbox. */
  async function openSandboxes() {
    SandboxView.pollInterval = 150;
    server = await startTestPlatform();
    const fixture = server.sandboxes;
    const logins: string[] = [];
    const login: EditorConnect = async ({ sandboxId, command }) => {
      logins.push(command);
      return { ...fixture.login(sandboxId, command), close() {} };
    };
    const { app } = await openInfrastructure(undefined, { editor: { connect: login } });
    await jump(app, 'production', 'Environment: production');
    await category(app, 'Sandboxes', '7 sandboxes · page 1, more');
    return { app, fixture, logins };
  }

  it('opens a ready sandbox on Enter with live stats read from inside it, and Esc goes back to the list', async () => {
    const { app, fixture } = await openSandboxes();
    // The listing's newest sandbox is the one the fixture runs commands in.
    fixture.start('sbx-7');
    await see(app, () => expect(frame(app)).toMatch(/ID\s+sbx-7/));
    expect(frame(app)).toContain('Enter stats, Neovim and terminal');

    await press(app, '\r', "Reading the sandbox's stats…");
    await see(app, () => expect(frame(app)).toMatch(/sbx-7 · ● ready · e2b · up \d+[dhms]( \d+[hm])? · [/…]/));
    // CPU needs two readings where it comes from /proc/stat; the poll brings the second.
    await see(app, () => expect(frame(app)).toMatch(/CPU\s+\d+%\s+\d+ cores? · load \d+\.\d\d/));
    expect(frame(app)).toMatch(/Memory\s+\d+%\s+[\d.]+ \S+ of [\d.]+ \S+/);
    expect(frame(app)).toMatch(/Disk\s+\S+ \d+%\s+[\d.]+ \S+ of [\d.]+ \S+ on \//);
    expect(frame(app)).toMatch(/Processes\s+\d+/);
    expect(frame(app)).toContain('Ctrl+O Neovim · Ctrl+T terminal · r read now · Esc sandboxes');
    // It keeps reading while it's open.
    const reads = () => fixture.state.execs.filter(exec => exec.command.includes('cpu_ticks')).length;
    const before = reads();
    await see(app, () => expect(reads()).toBeGreaterThan(before + 1));

    await press(app, keys.escape, /ID\s+sbx-7/);
    expect(frame(app)).toContain('7 sandboxes');
    // Closed, it stops reading.
    const closed = reads();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(reads()).toBeLessThanOrEqual(closed + 1);
  });

  it('marks the stats stale when a read fails and keeps the last ones', async () => {
    const { app, fixture } = await openSandboxes();
    fixture.start('sbx-7');
    await press(app, '\r', /Processes\s+\d+/);
    fixture.destroy('sbx-7');
    await press(app, 'r', /Stale: the last read failed: .*410/);
    expect(frame(app)).toMatch(/Processes\s+\d+/);
  });

  it("offers nothing on a sandbox that isn't ready", async () => {
    const { app } = await openSandboxes();
    await press(app, 'n', /page 2/);
    await see(app, () => expect(frame(app)).toMatch(/ID\s+sbx-2/));
    expect(detail(app)).toContain('Stats,Neovimandaterminaloncethesandboxisready.');
    expect(frame(app)).not.toContain('Enter stats, Neovim and terminal');
    await press(app, '\r', /ID\s+sbx-2/);
    expect(frame(app)).not.toContain("Reading the sandbox's stats");
  });

  it('opens a shell in the sandbox on Ctrl+T, and Ctrl+\\ goes back to the stats leaving it running', async () => {
    const { app, fixture, logins } = await openSandboxes();
    fixture.start('sbx-7');
    await press(app, '\r', /Processes\s+\d+/);

    await press(app, '\x14', /Terminal · sbx-7 · \S*\/sbx-7$/m);
    expect(frame(app)).toContain('Ctrl+\\ back to the sandbox');
    // Keys the Workstation would act on go to the shell.
    app.stdin.write('echo "shell says $((6 * 7))" > from-shell.txt; cat from-shell.txt\r');
    await see(app, () => expect(frame(app)).toContain('shell says 42'));
    expect(readFileSync(join(fixture.home('sbx-7')!, 'from-shell.txt'), 'utf8')).toBe('shell says 42\n');

    await press(app, '\x1c', 'Ctrl+T terminal (running)');
    expect(frame(app)).toMatch(/Processes\s+\d+/);
    // Back in, it's the same shell: its output is still there and nothing reconnected.
    await press(app, '\x14', 'shell says 42');
    expect(logins).toHaveLength(1);

    app.stdin.write('exit\r');
    await press(app, '', 'The shell exited. Enter starts another.');
    await press(app, '\r', /Terminal · sbx-7 · \S*\/sbx-7$/m);
    expect(logins).toHaveLength(2);
  });

  it.skipIf(!hasNvim)('opens Neovim in the sandbox on Ctrl+O', { timeout: 60_000 }, async () => {
    const { app, fixture } = await openSandboxes();
    fixture.start('sbx-7');
    await press(app, '\r', /Processes\s+\d+/);
    await press(app, '\x0f', /Neovim · sandbox · sbx-7/);
    expect(frame(app)).toContain('Ctrl+\\ back to the sandbox');
    await press(app, '\x1c', 'Ctrl+O Neovim (running)');
  });
});
