import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeSecrets } from '../test-knowledge.js';
import { resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { BrowseScreen } from './browse.js';

const keys = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', ctrlR: '\x12' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
const defaultPoll = BrowseScreen.pollInterval;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
  BrowseScreen.pollInterval = defaultPoll;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
/** The content pane without layout; the rail is dropped so wrapped lines stay contiguous. */
const flat = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.slice(line.indexOf('│') + 1))
    .join('')
    .replace(/[\s│]+/g, '');
const since = (app: TestApp, from: number) => app.frames.slice(from).map(stripVTControlCharacters).join('\n');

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

/** Moves the list cursor onto the row whose name matches `name` (a regex fragment). */
async function select(app: TestApp, name: string) {
  // Anchored to the list's edge, so the map's legend naming the same page never matches.
  const row = new RegExp(`│ (▸| )● [\\s▾▸·│├└]*${name}`);
  await see(app, () => expect(frame(app)).toMatch(row));
  const lines = frame(app).split('\n');
  const target = lines.findIndex(line => row.test(line));
  const cursor = lines.findIndex(line => /▸●/.test(line));
  const step = target > cursor ? keys.down : keys.up;
  for (let i = 0; i < Math.abs(target - cursor); i++) app.stdin.write(step);
  await see(app, () => expect(frame(app)).toMatch(new RegExp(`▸● [\\s▾▸·│├└]*${name}`)));
}

async function openKnowledge() {
  server = await startTestPlatform();
  const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await see(app, () => expect(frame(app)).toContain('Support'));
  await press(app, keys.escape, '↑↓ move');
  await press(app, '4', 'Knowledge instances are project-wide.');
  await press(app, '\r', 'kn-docs');
  return { app, knowledge: server.knowledge };
}

describe('Knowledge', () => {
  it('walks the page tree a page at a time and reads a page with its notes and who wrote them', async () => {
    const { app, knowledge } = await openKnowledge();
    const start = app.frames.length;
    await select(app, 'kn-failed');
    expect(flat(app)).toContain('Readableoncetheinstanceisready.');
    await press(app, '\r', /▸● kn-failed/);
    await select(app, 'kn-docs');
    await press(app, '\r', 'Knowledge › kn-docs');
    await press(app, '\r', 'kn-docs › pages');
    // Scopes start open, so the pages under them show straight away, as in Platform, drawn as a
    // file explorer draws folders: ▸ closed, ▾ open, · a page with none, joined by guides.
    await see(app, () => expect(frame(app)).toMatch(/▸● ▾ Acme\s+5/));
    expect(frame(app)).toMatch(/● ├ · Refund policy /);
    expect(frame(app)).toMatch(/● └ ▸ Handbook\s+30/);
    expect(frame(app)).not.toContain('Section 01');
    // A map over the tree sizes each source, says when its pages were written, and by whom.
    expect(frame(app)).toMatch(/── map ─+ 6 pages shown/);
    expect(frame(app)).toMatch(/sources █+ {2}● Handbook 31 {2}● Refund policy 1/);
    expect(frame(app)).toContain('all within a minute, just now');
    expect(frame(app)).toMatch(/by {6}█+ {2}● host 5 {2}● agents 1/);
    // Pages with children carry a bar sized against the biggest.
    expect(frame(app)).toMatch(/▸ Handbook\s+30\s+█{8}/);

    // Beside the tree, the selected page previews as a file would: where it sits, then its text.
    await select(app, 'Handbook');
    await see(app, () => expect(frame(app)).toContain('│ ◆ Handbook'));
    expect(frame(app)).toContain('│ Acme › Handbook');
    expect(frame(app)).toContain('│ page · 30 pages below · v1');
    await see(app, () => expect(frame(app)).toContain('│ The support handbook.'));

    // Enter opens a closed page in place, as deep as the source nests; on a leaf it reads.
    await press(app, '\r', /▸● └ ▾ Handbook/);
    await select(app, 'Section 01');
    expect(frame(app)).toMatch(/▸● {3}├ ▸ Section 01\s+1/);
    await press(app, '\r', /▸● {3}├ ▾ Section 01\s+1/);
    await select(app, 'Escalations');
    await press(app, '\r', /▸● {3}│ └ ▾ Escalations\s+1/);
    await see(app, () => expect(frame(app)).toMatch(/● {3}│ {3}└ · Chargebacks/));
    await select(app, 'Chargebacks');
    await see(app, () => expect(frame(app)).toMatch(/│ Acme › Handbook › Section 01 ›\s/));
    expect(frame(app)).toMatch(/│ Escalations › Chargebacks\s/);
    await see(app, () => expect(frame(app)).toContain('│ A chargeback always goes to a person.'));
    await press(app, '\r', 'Chargebacks · updated');
    expect(frame(app)).toContain('Path         Acme › Handbook › Section 01 › Escalations › Chargebacks');
    // Back in the tree, the open pages stay open. ← on a page moves up to the one it's under,
    // and ← on an open page closes it.
    await press(app, keys.escape, /▸● {3}│ {3}└ · Chargebacks/);
    await press(app, keys.left, /▸● {3}│ └ ▾ Escalations/);
    await press(app, keys.left, /▸● {3}│ └ ▸ Escalations/);
    expect(frame(app)).not.toContain('Chargebacks');
    await press(app, keys.left, /▸● {3}├ ▾ Section 01/);
    await press(app, keys.left, /▸● {3}├ ▸ Section 01/);
    await press(app, keys.left, /▸● └ ▾ Handbook/);
    await press(app, keys.left, /▸● └ ▸ Handbook/);
    expect(frame(app)).not.toContain('Section 01');
    expect(frame(app)).toContain('pages · 6 pages');

    // → opens a page's children under it; past the first ones, a row lists the rest.
    await press(app, keys.right, /▸● └ ▾ Handbook/);
    // Past the 25 sections listed under it, the last row lists the rest.
    app.stdin.write(keys.down.repeat(26));
    await see(app, () => expect(frame(app)).toMatch(/▸. {3}└ … 5 more/));
    await press(app, '\r', 'pages › Handbook · 25+ pages · page 1, more');
    expect(frame(app)).toContain('── map');
    // g hides the map for more rows.
    await press(app, 'g', 'Section 25');
    expect(frame(app)).not.toContain('── map');
    expect(frame(app)).not.toContain('Section 26');
    await press(app, 'n', /page 2/);
    await see(app, () => expect(frame(app)).toContain('Section 30'));
    expect(frame(app)).not.toContain('Section 25');
    await press(app, 'p', 'page 1, more');
    await press(app, keys.escape, 'kn-docs › pages ·');
    await see(app, () => expect(frame(app)).toMatch(/▸. {3}└ … 5 more/));
    await press(app, keys.left, /▸● └ ▾ Handbook/);
    await press(app, keys.left, /▸● └ ▸ Handbook/);

    await select(app, 'Refund policy');
    expect(flat(app)).toContain('agent:support·threadthread-refunds');
    await press(app, '\r', 'Refund policy · updated');
    expect(frame(app)).toContain('Path         Acme › Refund policy');
    // A small graph shows where the page sits and what it touches.
    expect(frame(app)).toMatch(/◇ Acme\s*│?\n.*└─ ◆ Refund policy/);
    expect(frame(app)).toMatch(/└── notes ─+ █+ 1 · 1 by agents/);
    expect(frame(app)).toContain('Refunds go back to the original card within five days.');
    expect(frame(app)).toContain('token=[redacted]');
    expect(frame(app)).toContain('• Refunds to a closed card take ten days.');
    expect(frame(app)).toMatch(/agent:support · thread thread-refunds · .* · visible in 1 scope/);

    const everything = since(app, start);
    for (const secret of knowledgeSecrets) expect(everything).not.toContain(secret);
    const requests = knowledge.requests();
    expect(requests.filter(request => !request.startsWith('GET '))).toEqual([]);
    expect(requests.some(request => request.includes('kn-other') || request.includes('kn-failed'))).toBe(false);
  });

  it('searches by words and shows where each hit came from, then opens its page', async () => {
    const { app } = await openKnowledge();
    await press(app, '\r', 'Knowledge › kn-docs');
    await press(app, '/', 'search ›');
    await press(app, 'refund', 'refund');
    await press(app, '\r', 'search “refund” · ');
    await see(app, () => expect(frame(app)).toMatch(/▸● Refund policy\s+(page|note)/));
    expect(frame(app)).toContain('Word search, best matches first; up to 25 results.');
    expect(flat(app)).toContain('Writtenbyagent:support·threadthread-refunds');
    await press(app, '\r', 'Refund policy · updated');
    await press(app, keys.escape, /search “refund” · \d+ results/);
    await press(app, '/', 'search ›');
    await press(app, 'zebra', 'zebra');
    await press(app, '\r', 'No pages or notes match those words.');
  });

  it('follows an importer to its runs, a run’s changes page by page, and a kept diff; settings never show', async () => {
    const { app, knowledge } = await openKnowledge();
    const start = app.frames.length;
    await press(app, '\r', 'Knowledge › kn-docs');
    await select(app, 'Importers');
    await press(app, '\r', 'kn-docs › Importers · 2 importers');
    await see(app, () => expect(frame(app)).toMatch(/▸● linear\s+built-in\s+failed/));
    expect(flat(app)).toContain('Linearanswered429forhttps://api.linear.app?token=[redacted]');
    expect(flat(app)).toContain('Settingsnotshown;settingsandcredentialscanholdsecrets');
    await select(app, 'Notion');
    expect(frame(app)).toMatch(/Paused\s+yes/);
    expect(flat(app)).toContain('production(env-production)');

    await select(app, 'linear');
    await press(app, 'i', 'linear pages · 25+ pages · page 1, more');
    await press(app, keys.escape, 'Importers · 2 importers');
    await press(app, '\r', 'Importers › linear · 3 runs');
    // The runs at a glance: outcomes oldest first, how often they succeed, and what they changed.
    await see(app, () => expect(frame(app)).toContain('── runs'));
    expect(frame(app)).toMatch(/outcomes ● ◌ ✕\s+50% succeeded/);
    expect(frame(app)).toMatch(/pages\s+█+\s+\+25 created  ~5 updated  −1 removed/);
    expect(frame(app)).toMatch(/took\s+typically 1m · longest 1m/);
    await select(app, 'run-1');
    expect(flat(app)).toContain('24created·5updated·1removed');
    await press(app, '\r', 'linear › run-1 · 25+ changes · page 1, more');
    expect(frame(app)).toContain('SUP-25');
    await press(app, 'n', 'page 2');
    await see(app, () => expect(frame(app)).toMatch(/removed\s+SUP-30/));
    await press(app, 'p', 'page 1, more');
    await select(app, 'created\\s+SUP-1 ');
    await press(app, '\r', '+ Customer asked for a refund');
    await press(app, keys.escape, 'run-1 · 25+ changes · page 1');
    await select(app, 'created\\s+SUP-3 ');
    expect(frame(app)).toMatch(/Diff\s+not kept/);
    expect(frame(app)).not.toContain('Enter diff');

    for (const secret of knowledgeSecrets) expect(since(app, start)).not.toContain(secret);
    expect(knowledge.requests().filter(request => !request.startsWith('GET '))).toEqual([]);
  });

  it('re-reads a running import while visible and stops after leaving it', async () => {
    BrowseScreen.pollInterval = 40;
    const { app, knowledge } = await openKnowledge();
    await press(app, '\r', 'Knowledge › kn-docs');
    await select(app, 'Importers');
    await press(app, '\r', '2 importers');
    await press(app, '\r', '3 runs');
    await select(app, 'run-2');
    const started = vi.spyOn(globalThis, 'setInterval');
    const stopped = vi.spyOn(globalThis, 'clearInterval');
    const polls = () =>
      started.mock.calls.flatMap((call, index) =>
        call[1] === BrowseScreen.pollInterval ? [started.mock.results[index]!.value] : [],
      );
    const cleared = (timers: unknown[]) => {
      const stops = stopped.mock.calls.map(call => call[0]);
      for (const timer of timers) expect(stops).toContain(timer);
    };
    await press(app, '\r', 'This run is still importing');
    const reads = () => knowledge.requests().filter(request => request.includes('/runs/run-2/changes')).length;
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(2));
    const changesTimers = polls();
    expect(changesTimers.length).toBeGreaterThan(0);
    await press(app, keys.escape, '3 runs');
    await select(app, 'run-1');
    const after = reads();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(reads()).toBe(after);
    cleared(changesTimers);

    // The runs list polls too while a run is going; leaving Knowledge stops every poll.
    app.stdin.write('\x0b');
    await press(app, 'Datasets', 'Datasets');
    await press(app, '\r', 'Datasets and experiments are project-wide.');
    cleared(polls());
    started.mockRestore();
    stopped.mockRestore();
  });

  it('shows no failure when a re-read replaces one still in flight', async () => {
    BrowseScreen.pollInterval = 40;
    const { app, knowledge } = await openKnowledge();
    await press(app, '\r', 'Knowledge › kn-docs');
    await select(app, 'Importers');
    await press(app, '\r', '2 importers');
    await press(app, '\r', '3 runs');
    await select(app, 'run-2');
    const reads = () => knowledge.requests().filter(request => request.includes('/runs/run-2/changes')).length;
    await press(app, '\r', 'This run is still importing');
    const start = app.frames.length;
    const resume = knowledge.hold('importers');
    const before = reads();
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(before + 2));
    resume();
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(before + 4));
    const drawn = since(app, start);
    expect(drawn).not.toMatch(/Stale|failed|abort/i);
    expect(frame(app)).toContain('SUP-');
  });

  it('reads with a Platform API key entered in place, since Knowledge refuses the sign-in, and keeps it', async () => {
    server = await startTestPlatform();
    const saved = new Map<string, string | undefined>();
    const apiKeyStore = {
      load: async (organizationId: string) => saved.get(organizationId),
      save: async (organizationId: string, key: string | undefined) => void saved.set(organizationId, key),
    };
    const open = async () => {
      const app = renderApp({ platform: server!.platform, resourceId, apiKeyStore }, { columns: 140, rows: 40 });
      apps.push(app);
      await press(app, '', "doesn't say how to start Mastra Code");
      await press(app, '\x01', 'Managed agents');
      await press(app, keys.escape, '↑↓ move');
      await press(app, '4', 'Knowledge instances are project-wide.');
      await press(app, '\r', 'kn-docs');
      await press(app, '\r', 'Knowledge › kn-docs');
      return app;
    };
    const { knowledge } = server;
    knowledge.requireApiKey('sk_org_knowledge_key');
    const app = await open();
    // Not "Signed out": signing in again can't help, a key can.
    await press(app, '\r', 'Setup required');
    expect(flat(app)).toContain('KnowledgereadsneedaPlatformAPIkey');
    expect(frame(app)).not.toContain('Signed out');

    await press(app, 'k', 'API key ›');
    app.stdin.write('sk_org_wrong');
    await see(app, () => expect(frame(app)).toContain('••••••••••••'));
    expect(frame(app)).not.toContain('sk_org_wrong');
    await press(app, '\r', 'The Platform API key was refused; k replaces it.');

    await press(app, 'k', 'API key ›');
    app.stdin.write('sk_org_knowledge_key');
    await press(app, '\r', /▸● ▾ Acme/);
    expect(knowledge.credentials().at(-1)).toBe('sk_org_knowledge_key');
    expect(frame(app)).not.toContain('sk_org_knowledge_key');
    expect([...saved.values()]).toEqual(['sk_org_knowledge_key']);

    // A later start reads with the kept key, without asking.
    app.unmount();
    const again = await open();
    await press(again, '\r', /▸● ▾ Acme/);
  });

  it('tells denied, failed and stale reads apart, and retries', async () => {
    const { app, knowledge } = await openKnowledge();
    await press(app, '\r', 'Knowledge › kn-docs');
    knowledge.fail('tree', 403);
    await press(app, '\r', 'Access denied');
    expect(frame(app)).toContain('You do not have access to this instance');
    knowledge.fail('tree', undefined);
    await press(app, 'r', /▸● ▾ Acme/);
    knowledge.fail('tree', 503);
    await press(app, 'r', 'Stale: refresh failed');
    expect(frame(app)).toContain('Acme');
    knowledge.fail('tree', undefined);
    await press(app, keys.ctrlR, /updated (just now|[0-9].* ago)/);
    await see(app, () => expect(frame(app)).not.toContain('Stale'));
  });

  it('never shows a read that answers after the user moved on', async () => {
    const { app, knowledge } = await openKnowledge();
    await press(app, '\r', 'Knowledge › kn-docs');
    const resume = knowledge.hold('tree');
    await press(app, '\r', 'Loading pages');
    await press(app, keys.escape, 'Knowledge › kn-docs ·');
    await select(app, 'Importers');
    await press(app, '\r', '2 importers');
    const moved = app.frames.length;
    resume();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(since(app, moved)).not.toContain('Acme');
    expect(frame(app)).toContain('importers');
  });
});
