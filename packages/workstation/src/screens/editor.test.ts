import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorConnect, NvimRelease } from '../editor/editor-session.js';
import { resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const hasNvim = spawnSync('nvim', ['--version']).status === 0;
if (!hasNvim) console.warn('editor tests skipped: no local `nvim` to stand in for the sandbox');

const keys = {
  escape: '\x1b',
  enter: '\r',
  ctrlE: '\x05',
  ctrlD: '\x04',
  ctrlK: '\x0b',
  ctrlR: '\x12',
  ctrlBackslash: '\x1c',
  ctrlQ: '\x11',
};

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');

async function see(app: TestApp, check: () => void, timeout = 15_000) {
  try {
    await vi.waitFor(check, { timeout });
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp, timeout?: number) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected), timeout);
}

/** Types into Neovim one key at a time, as a person would, so Escape never fuses with what follows. */
async function type(app: TestApp, ...inputs: string[]) {
  for (const input of inputs) {
    app.stdin.write(input);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

/**
 * The Workstation with the editor's SSH replaced by a login to the fixture sandbox: the same command
 * runs under the pane's PTY, in the sandbox's home with its PATH, through `sh` instead of `ssh`.
 */
async function openWorkstation(
  options: { connect?: (connect: EditorConnect) => EditorConnect; nvim?: NvimRelease } = {},
) {
  server = await startTestPlatform();
  const fixture = server.sandboxes;
  const logins: string[] = [];
  const login: EditorConnect = async ({ sandboxId, command }) => {
    logins.push(command);
    return { ...fixture.login(sandboxId, command), close() {} };
  };
  const app = renderApp(
    {
      platform: server.platform,
      resourceId,
      assistant: {
        ...server.assistantGateway,
        coding: {
          pollMs: 50,
          editor: { connect: options.connect?.(login) ?? login, ...(options.nvim ? { nvim: options.nvim } : {}) },
        },
      },
    },
    { columns: 120, rows: 40 },
  );
  apps.push(app);
  await press(app, '', 'Ask in plain language');
  return { app, fixture, logins };
}

it('refuses a malformed Neovim pin before creating a coding sandbox', async () => {
  const { app, fixture } = await openWorkstation({ nvim: { version: 'v0.13.0', sha256: { x86_64: '', arm64: '' } } });

  await press(app, keys.ctrlE, "editor.nvim.sha256.x86_64 isn't a SHA-256 hex digest.");
  expect(fixture.state.creates).toEqual([]);
});

describe.skipIf(!hasNvim)('editor view', { timeout: 60_000 }, () => {
  it('opens Neovim in the coding sandbox, and toggles with the thread keeping both as they were', async () => {
    const { app, fixture, logins } = await openWorkstation();
    await type(app, ...'half a question');
    await press(app, '', 'half a question');
    expect(frame(app)).toContain('Ctrl+E editor');

    await press(app, keys.ctrlE, /NVIM v\d/);
    // The sandbox's directory, its start cut short when the temp path is too long for the row.
    expect(frame(app)).toMatch(/Neovim · sbx-1 · (?:…\S*|\/\S*)\/sbx-1$/m);
    expect(frame(app)).toContain('Ctrl+\\ back to thread');
    expect(fixture.ids()).toEqual(['sbx-1']);

    await type(app, ':', ...'e notes.txt', keys.enter, 'i', ...'written in the editor', keys.escape);
    await press(app, '', 'written in the editor');
    await type(app, ':', 'w', keys.enter);
    const notes = join(fixture.home('sbx-1')!, 'notes.txt');
    await see(app, () => expect(existsSync(notes) && readFileSync(notes, 'utf8')).toBe('written in the editor\n'));

    await press(app, keys.ctrlBackslash, 'half a question');
    expect(frame(app)).not.toContain('written in the editor');
    expect(frame(app)).toContain('Ctrl+E editor');

    // Back in the editor, the same Neovim still has the buffer: nothing reconnected.
    await press(app, keys.ctrlE, 'written in the editor');
    expect(logins).toHaveLength(1);
    expect(fixture.ids()).toEqual(['sbx-1']);
  });

  it('sends Neovim the keys the Workstation would otherwise act on, and keeps only the toggle', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    await type(app, 'i', ...'one two', keys.escape);
    await press(app, '', 'one two');

    // Ctrl+K would open the palette, Escape would move to the rail, Ctrl+R would refresh: here they
    // are Neovim's (Ctrl+K a digraph in insert mode, Escape back to normal mode, Ctrl+R redo).
    await type(app, 'u');
    await see(app, () => expect(frame(app)).not.toContain('one two'));
    await press(app, keys.ctrlR, 'one two');
    await type(app, 'A', keys.ctrlK, 'a', ':', keys.escape);
    await press(app, '', 'one twoä');
    expect(frame(app)).not.toContain('Go to');
    expect(frame(app)).toContain('Ctrl+\\ back to thread');

    // The toggle key itself never reaches Neovim.
    await press(app, keys.ctrlBackslash, 'Ctrl+E editor');
    await press(app, keys.ctrlE, 'one twoä');
    await type(app, ':', ...'echo getline(1)', keys.enter);
    await see(app, () => expect(frame(app).match(/^.*one twoä$/gm)?.length).toBe(2));
  });

  it('toggles from a click on the footer label, and keeps Ctrl+E for agent configuration elsewhere', async () => {
    const { app } = await openWorkstation();
    const click = (label: string) => {
      const rows = frame(app).split('\n');
      const row = rows.findIndex(line => line.includes(label));
      const col = rows[row]!.indexOf(label) + 2;
      app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
    };
    click('Ctrl+E editor');
    await press(app, '', /NVIM v\d/);
    click('Ctrl+\\ back to thread');
    await press(app, '', 'Ask in plain language');

    await press(app, '\x01', 'Managed agents');
    await see(app, () => expect(frame(app)).toContain('Support'));
    app.stdin.write('Sup');
    await press(app, keys.ctrlE, 'Support · configuration · saved');
  });

  it('gives Neovim the pane size, and the new one on resize', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    await type(app, ':', ...'echo "size " . &columns . "x" . &lines', keys.enter);
    await see(app, () => expect(frame(app)).toMatch(/size \d+x\d+/));
    const before = /size (\d+)x(\d+)/.exec(frame(app))!;

    app.resize(140, 46);
    await type(app, ':', ...'echo "after " . &columns . "x" . &lines', keys.enter);
    await see(app, () => expect(frame(app)).toMatch(/after \d+x\d+/));
    const after = /after (\d+)x(\d+)/.exec(frame(app))!;
    expect(Number(after[1]) - Number(before[1])).toBe(20);
    expect(Number(after[2]) - Number(before[2])).toBe(6);
  });

  it('moves the cursor where the pane is clicked', async () => {
    const { app, fixture } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    writeFileSync(
      join(fixture.home('sbx-1')!, 'lines.txt'),
      Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n'),
    );
    await type(app, ':', ...'e lines.txt', keys.enter);
    await press(app, '', 'line 20');
    const rows = frame(app).split('\n');
    const row = rows.findIndex(line => /line 7$/.test(line));
    const col = rows[row]!.indexOf('line 7');
    app.stdin.write(`\x1b[<0;${col + 3};${row + 1}M`);
    app.stdin.write(`\x1b[<0;${col + 3};${row + 1}m`);
    await type(app, ':', ...'echo "at " . line(".")', keys.enter);
    await press(app, '', /at 7$/m);
  });

  /** A release archive whose `nvim` runs this machine's, laid out like the real one, served as `version`. */
  function fakeRelease(fixture: Awaited<ReturnType<typeof openWorkstation>>['fixture'], version: string) {
    const release = mkdtempSync(join(tmpdir(), 'nvim-release-'));
    const local = execFileSync('sh', ['-c', 'command -v nvim'], { encoding: 'utf8' }).trim();
    mkdirSync(join(release, 'nvim-linux-x86_64', 'bin'), { recursive: true });
    writeFileSync(join(release, 'nvim-linux-x86_64', 'bin', 'nvim'), `#!/bin/sh\nexec '${local}' "$@"\n`, {
      mode: 0o755,
    });
    const archive = join(release, 'nvim.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', release, 'nvim-linux-x86_64']);
    for (const arch of ['x86_64', 'arm64'])
      fixture.state.downloads[
        `https://github.com/neovim/neovim/releases/download/${version}/nvim-linux-${arch}.tar.gz`
      ] = archive;
    return createHash('sha256').update(readFileSync(archive)).digest('hex');
  }

  it('installs Neovim in a sandbox without one, once, when the download matches its pinned digest', async () => {
    let digest = '';
    const { app, fixture } = await openWorkstation({
      nvim: {
        version: 'v0.0.0-fixture',
        get sha256() {
          return { x86_64: digest, arm64: digest };
        },
      },
    });
    fixture.state.noNvim = true;
    digest = fakeRelease(fixture, 'v0.0.0-fixture');

    await press(app, keys.ctrlE, /NVIM v\d/);
    const home = fixture.home('sbx-1')!;
    expect(existsSync(join(home, '.mastra-workstation/nvim-v0.0.0-fixture/bin/nvim'))).toBe(true);
    expect(readFileSync(join(home, '.fixture-curl.log'), 'utf8').trim().split('\n')).toHaveLength(1);

    await type(app, ':', 'q', keys.enter);
    await press(app, '', 'Neovim exited. Enter starts it again.');
    await press(app, keys.enter, /NVIM v\d/);
    expect(readFileSync(join(home, '.fixture-curl.log'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it("installs nothing from a download that doesn't match its pinned digest", async () => {
    const pinned = 'f'.repeat(64);
    const { app, fixture } = await openWorkstation({
      nvim: { version: 'v0.0.0-fixture', sha256: { x86_64: pinned, arm64: pinned } },
    });
    fixture.state.noNvim = true;
    const actual = fakeRelease(fixture, 'v0.0.0-fixture');

    await press(app, keys.ctrlE, 'not the pinned');
    expect(frame(app)).toContain(`SHA-256 ${actual}`);
    expect(frame(app)).toContain(pinned);
    const home = fixture.home('sbx-1')!;
    expect(existsSync(join(home, '.mastra-workstation/nvim-v0.0.0-fixture'))).toBe(false);
    expect(existsSync(join(home, '.mastra-workstation/nvim-v0.0.0-fixture.partial'))).toBe(false);
    expect(existsSync(join(home, '.mastra-workstation/nvim-v0.0.0-fixture.partial.tar.gz'))).toBe(false);
  });

  it('says why the connection ended, and reconnects on Enter', async () => {
    let refuse = true;
    const { app, logins } = await openWorkstation({
      connect: login => async request => {
        const launch = await login(request);
        return refuse
          ? { ...launch, file: 'sh', args: ['-c', 'exit 255'], failure: 'The SSH lease was refused (403).' }
          : launch;
      },
    });
    await press(app, keys.ctrlE, 'The SSH lease was refused (403). Enter reconnects.');
    refuse = false;
    await press(app, keys.enter, /NVIM v\d/);
    expect(logins).toHaveLength(2);
  });

  it('asks before quitting over an unsaved Neovim buffer, and quits once it is written', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    await type(app, ':', ...'e draft.txt', keys.enter, 'i', ...'not yet saved', keys.escape);
    // Quit straight after typing, before the editor has asked Neovim on its own.
    await press(app, keys.ctrlQ, 'an unsaved Neovim buffer in Local project will be discarded. Ctrl+Q again to quit');
    expect(frame(app)).toContain('not yet saved');
    expect(frame(app)).toContain('Neovim · sbx-1 · 1 unsaved');

    // Escape withdraws the question and goes back to Neovim, which still has the text.
    await type(app, keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('will be discarded'));
    await type(app, ':', 'w', keys.enter);
    await press(app, '', '"draft.txt" [New]');
    await see(app, () => expect(frame(app)).not.toContain('1 unsaved'));
    app.stdin.write(keys.ctrlQ);
    await app.done;
  });

  it('waits for a fresh unsaved check when keys beat a slow one, and takes one Ctrl+Q for the question', async () => {
    const { app, fixture } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    // Hold the next unsaved check's answer: it has asked Neovim, but the answer is slow to come back.
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>(resolve => (held = resolve));
    fixture.state.holdAnswer = (_command, env) => {
      if (!env.EXPRESSION?.includes('bufmodified')) return undefined;
      fixture.state.holdAnswer = undefined;
      held();
      return new Promise<void>(resolve => (release = resolve));
    };
    await type(app, ':', ...'echo "clean"', keys.enter);
    await holding;

    // The held check saw a clean buffer; these keys change that, and quit comes before its answer.
    await type(app, 'i', ...'typed after', keys.escape);
    await see(app, () => expect(frame(app)).toContain('typed after'));
    await press(app, keys.ctrlQ, 'Checking Neovim for unsaved buffers…');
    // A second press, and keys meant for Neovim, wait while it checks.
    app.stdin.write(keys.ctrlQ);
    app.stdin.write('x');
    release();
    await press(app, '', 'an unsaved Neovim buffer in Local project will be discarded. Ctrl+Q again to quit');
    let quit = false;
    void app.done.then(() => (quit = true));
    await type(app, keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('will be discarded'));
    expect(quit).toBe(false);
    expect(frame(app)).toContain('typed after');
  });

  it('calls a quit off with Escape while it waits on Neovim', async () => {
    const { app, fixture } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    let release!: () => void;
    fixture.state.holdAnswer = (_command, env) => {
      if (!env.EXPRESSION?.includes('bufmodified')) return undefined;
      fixture.state.holdAnswer = undefined;
      return new Promise<void>(resolve => (release = resolve));
    };
    await type(app, 'i', ...'pending', keys.escape);
    await press(app, keys.ctrlQ, 'Checking Neovim for unsaved buffers…');
    await type(app, keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('Checking Neovim'));
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    // The answer arrives after the quit was called off: no question, and Neovim takes keys again.
    await type(app, 'A', ...' still here', keys.escape);
    await see(app, () => expect(frame(app)).toContain('pending still here'));
    expect(frame(app)).not.toContain('will be discarded');
  });

  it('ends Neovim when the Workstation closes', async () => {
    const { app, logins } = await openWorkstation();
    await press(app, keys.ctrlE, /NVIM v\d/);
    const socket = /--listen '([^']+)'/.exec(logins[0]!)![1]!;
    expect(existsSync(socket)).toBe(true);
    app.unmount();
    apps.splice(apps.indexOf(app), 1);
    await vi.waitFor(() => expect(existsSync(socket)).toBe(false), { timeout: 10_000 });
  });

  it('shows what a coding run changed, diffed against HEAD, with Ctrl+D', async () => {
    const { app, fixture } = await openWorkstation();
    fixture.state.scenario = 'approval';
    fixture.createRepo('demo', { 'src/sum.ts': 'export const sum = (a, b) => a - b;\n' });
    const prompt = `code: write the fix repo ${process.env.MASTRA_WORKSPACE_PROXY_URL}/git/demo`;
    await type(app, ...prompt);
    await press(app, keys.enter, 'Allow?');
    await press(app, 'y', 'Mastra Code wants to run write_file', 20_000);
    await press(app, 'y', /Run \w{8} finished\./, 20_000);

    await press(app, keys.ctrlD, 'Diffing 1 changed file, one tab each.', 20_000);
    await press(app, '', 'fixed');
    expect(frame(app)).toMatch(/fix\.txt/);
    await type(app, ':', ...'echo tabpagenr("$") . " " . &diff', keys.enter);
    await press(app, '', /^.*2 1\s*$/m);
  });

  describe('following a coding run', () => {
    async function run(app: TestApp) {
      await type(app, ...`code: write the fix repo ${process.env.MASTRA_WORKSPACE_PROXY_URL}/git/demo`);
      await press(app, keys.enter, 'Allow?');
      await press(app, 'y', 'Mastra Code wants to run write_file', 20_000);
      await press(app, 'y', /Run \w{8} finished\./, 20_000);
    }

    async function openWithRepo() {
      const opened = await openWorkstation();
      opened.fixture.state.scenario = 'approval';
      opened.fixture.createRepo('demo', { 'src/sum.ts': 'export const sum = (a, b) => a - b;\n' });
      await press(opened.app, keys.ctrlE, /NVIM v\d/);
      expect(frame(opened.app)).toMatch(/^.*Follow on · Neovim/m);
      return opened;
    }

    it('opens each file the run edits, and stops once Follow is switched off', async () => {
      const { app } = await openWithRepo();
      await press(app, keys.ctrlBackslash, 'Ask in plain language');
      await run(app);

      await press(app, keys.ctrlE, 'Mastra Code edited workspace/demo/fix.txt.');
      expect(frame(app)).toMatch(/^.*│ fixed\s*$/m);
      expect(frame(app)).toMatch(/fix\.txt/);
      // The label marks that the run moved the editor, until your next keystroke in it.
      expect(frame(app)).toContain('Follow on ↳ · Neovim');
      await press(app, keys.escape, 'Follow on · Neovim');

      // A click on the label switches it off; the next run's edit leaves the editor where it is.
      const rows = frame(app).split('\n');
      const row = rows.findIndex(line => line.includes('Follow on · Neovim'));
      const col = rows[row]!.indexOf('Follow on') + 2;
      app.stdin.write(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
      await press(app, '', 'Follow off · Neovim · sbx-1');
      expect(frame(app)).toContain("Not following Mastra Code's edits.");
      await type(app, ':', ...'e elsewhere.txt', keys.enter);
      await press(app, '', 'elsewhere.txt');

      await press(app, keys.ctrlBackslash, 'Ask Operator…');
      await run(app);
      await press(app, keys.ctrlE, 'Mastra Code edited workspace/demo/fix.txt; Follow is off.');
      await type(app, ':', ...'echo "on " . expand("%:t")', keys.enter);
      await press(app, '', /^.*on elsewhere\.txt\s*$/m);
      expect(frame(app)).not.toMatch(/^.*│ fixed\s*$/m);
    });

    it('leaves a buffer with unsaved changes alone and says what the run edited', async () => {
      const { app } = await openWithRepo();
      await type(app, 'i', ...'my unsaved work', keys.escape);
      await press(app, '', 'my unsaved work');
      await press(app, keys.ctrlBackslash, 'Ask in plain language');
      await run(app);

      await press(app, keys.ctrlE, 'Mastra Code edited workspace/demo/fix.txt; your unsaved buffer stays open.');
      expect(frame(app)).toContain('my unsaved work');
      expect(frame(app)).not.toMatch(/^.*│ fixed\s*$/m);
    });
  });

  it('says there is nothing to diff before a coding run', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlD, 'No coding run yet; a diff shows what a run changed.');
  });
});
