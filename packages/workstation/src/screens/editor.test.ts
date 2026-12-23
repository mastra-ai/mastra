import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorConnect, NvimRelease } from '../editor/editor-session.js';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const hasNvim = spawnSync('nvim', ['--version']).status === 0;
if (!hasNvim) console.warn('editor tests skipped: no local `nvim` to stand in for the sandbox');

const keys = {
  escape: '\x1b',
  enter: '\r',
  ctrlA: '\x01',
  ctrlE: '\x05',
  ctrlO: '\x0f',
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

/** Neovim's welcome screen from the Workstation's profile. */
const WELCOME = /␣ f\s+Open a file/;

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
  options: { connect?: (connect: EditorConnect) => EditorConnect; nvim?: NvimRelease; mastraCode?: boolean } = {},
) {
  server = await startTestPlatform();
  const mastraCode = options.mastraCode ? fixtureMastraCode() : undefined;
  const fixture = server.sandboxes;
  const logins: string[] = [];
  const login: EditorConnect = async ({ sandboxId, command }) => {
    logins.push(command);
    // These tests drive Neovim with Vim keys, as someone who turned Vim mode on would.
    const state = join(fixture.home(sandboxId)!, '.local/state/nvim');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'mastra-workstation-vim-mode'), 'on\n');
    return { ...fixture.login(sandboxId, command), close() {} };
  };
  const app = renderApp(
    {
      platform: server.platform,
      resourceId,
      editor: { connect: options.connect?.(login) ?? login, ...(options.nvim ? { nvim: options.nvim } : {}) },
      ...(mastraCode ? { mastraCode: mastraCode.options } : {}),
    },
    { columns: 120, rows: 40 },
  );
  apps.push(app);
  await press(app, '', mastraCode ? 'Fixture Mastra Code' : "doesn't say how to start Mastra Code");
  return { app, fixture, logins, sent: () => mastraCode?.sent() ?? [] };
}

it('refuses a malformed Neovim pin before creating a sandbox', async () => {
  const { app, fixture } = await openWorkstation({ nvim: { version: 'v0.13.0', sha256: { x86_64: '', arm64: '' } } });

  await press(app, keys.ctrlE, "editor.nvim.sha256.x86_64 isn't a SHA-256 hex digest.");
  expect(fixture.state.creates).toEqual([]);
});

describe.skipIf(!hasNvim)('editor view', { timeout: 60_000 }, () => {
  it('opens Neovim in a sandbox, and toggles with Mastra Code keeping Neovim as it was', async () => {
    const { app, fixture, logins } = await openWorkstation();
    expect(frame(app)).toContain('Ctrl+E editor');

    await press(app, keys.ctrlE, WELCOME);
    // The sandbox's directory, its start cut short when the temp path is too long for the row.
    expect(frame(app)).toMatch(/Neovim · sbx-1 · (?:…\S*|\/\S*)\/sbx-1$/m);
    expect(frame(app)).toContain('Ctrl+\\ back to Mastra Code');
    expect(fixture.ids()).toEqual(['sbx-1']);

    await type(app, ':', ...'e notes.txt', keys.enter, 'i', ...'written in the editor', keys.escape);
    await press(app, '', 'written in the editor');
    await type(app, ':', 'w', keys.enter);
    const notes = join(fixture.home('sbx-1')!, 'notes.txt');
    await see(app, () => expect(existsSync(notes) && readFileSync(notes, 'utf8')).toBe('written in the editor\n'));

    await press(app, keys.ctrlBackslash, "doesn't say how to start Mastra Code");
    expect(frame(app)).not.toContain('written in the editor');
    expect(frame(app)).toContain('Ctrl+E editor');

    // Back in the editor, the same Neovim still has the buffer: nothing reconnected.
    await press(app, keys.ctrlE, 'written in the editor');
    expect(logins).toHaveLength(1);
    expect(fixture.ids()).toEqual(['sbx-1']);
  });

  it('sends Neovim the keys the Workstation would otherwise act on, and keeps only the toggle', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, WELCOME);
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
    expect(frame(app)).toContain('Ctrl+\\ back to Mastra Code');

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
    await press(app, '', WELCOME);
    click('Ctrl+\\ back to Mastra Code');
    await press(app, '', "doesn't say how to start Mastra Code");

    await press(app, '\x01', 'Managed agents');
    await see(app, () => expect(frame(app)).toContain('Support'));
    app.stdin.write('Sup');
    await press(app, keys.ctrlE, 'Support · configuration · saved');
  });

  it('gives Neovim the pane size, and the new one on resize', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, WELCOME);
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
    await press(app, keys.ctrlE, WELCOME);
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

    await press(app, keys.ctrlE, WELCOME);
    const home = fixture.home('sbx-1')!;
    expect(existsSync(join(home, '.mastra-workstation/nvim-v0.0.0-fixture/bin/nvim'))).toBe(true);
    expect(readFileSync(join(home, '.fixture-curl.log'), 'utf8').trim().split('\n')).toHaveLength(1);

    await type(app, ':', 'q', keys.enter);
    await press(app, '', 'Neovim exited. Enter starts it again.');
    await press(app, keys.enter, WELCOME);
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
    await press(app, keys.enter, WELCOME);
    expect(logins).toHaveLength(2);
  });

  it('asks before quitting over an unsaved Neovim buffer, and quits once it is written', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlE, WELCOME);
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
    await press(app, keys.ctrlE, WELCOME);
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
    await press(app, keys.ctrlE, WELCOME);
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

  it('asks the agent about lines picked in the editor: the code lands in Mastra Code for a question', async () => {
    const { app, fixture, sent } = await openWorkstation({ mastraCode: true });
    await press(app, keys.ctrlBackslash, 'Ctrl+E editor');
    await press(app, keys.ctrlE, WELCOME);
    writeFileSync(join(fixture.home('sbx-1')!, 'app.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    await type(app, ':', ...'e app.ts', keys.enter);
    await press(app, '', 'const c = 3;');

    await type(app, '2G', 'V', 'j', ' ', 'a');
    await press(app, '', '✦ lines 2-3 of app.ts are in the prompt; add your question');
    await type(app, ...'why two lines?', keys.enter);
    await see(app, () => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toBe(
      [
        `About app.ts, lines 2-3, in the project's sandbox (${join(realpathSync(fixture.home('sbx-1')!), 'app.ts')}):`,
        '',
        '```typescript',
        'const b = 2;',
        'const c = 3;',
        '```',
        '',
        'why two lines?',
      ].join('\n'),
    );

    // Back in the editor, where the selection was made.
    await press(app, keys.ctrlBackslash, 'Ctrl+E editor');
    await press(app, keys.ctrlE, 'const c = 3;');
  });

  it('opens Neovim in the sandbox an agent works in for a thread, and asks that agent about picked lines', async () => {
    const { app, fixture } = await openWorkstation();
    await press(app, keys.ctrlA, 'Support');
    await type(app, ...'Support');
    await press(app, '', '1 of 2');
    await press(app, keys.enter, 'Ready');
    expect(frame(app)).toContain('Ctrl+O sandbox');

    // A thread the agent has run nothing in has no sandbox, and asking for it starts none.
    await press(app, keys.ctrlO, "Support hasn't run a command in this thread yet");
    expect(frame(app)).toContain('Ctrl+\\ back to the thread');
    await press(app, keys.ctrlBackslash, 'Message or /help');
    await type(app, ...'Please look up refunds', keys.enter);
    await press(app, '', 'five days');
    expect(fixture.state.creates).toEqual([]);

    const agent = await server!.platform.getProject(projectId).getAgent('support');
    const [thread] = (await agent.listThreads({ resourceId })).threads;
    const sandboxId = fixture.startForThread('support', resourceId, thread!.id);
    writeFileSync(join(fixture.home(sandboxId)!, 'app.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');

    // Once it has one, the same key opens Neovim there instead of making a sandbox of its own.
    await press(app, keys.ctrlO, WELCOME);
    expect(frame(app)).toMatch(new RegExp(`Neovim · Support's sandbox · ${sandboxId}`));
    expect(fixture.state.creates).toEqual([]);
    await type(app, ':', ...'e app.ts', keys.enter);
    await press(app, '', 'const c = 3;');

    // The picked lines go to the agent whose sandbox it is, in its thread's prompt.
    await type(app, '2G', 'V', 'j', ' ', 'a');
    await press(app, '', '✦ lines 2-3 of app.ts are in the prompt; add your question');
    expect(frame(app)).toMatch(/→ .*\/app\.ts\):/);
    expect(frame(app)).not.toContain("Neovim · Support's sandbox");
    await type(app, ...'why two lines?', keys.enter);
    await see(app, async () => {
      const { messages } = await agent.listMessages(thread!.id, { resourceId });
      expect(JSON.stringify(messages)).toContain(
        JSON.stringify(
          [
            `About app.ts, lines 2-3, in your sandbox (${join(realpathSync(fixture.home(sandboxId)!), 'app.ts')}):`,
            '',
            '```typescript',
            'const b = 2;',
            'const c = 3;',
            '```',
            '',
            'why two lines?',
          ].join('\n'),
        ).slice(1, -1),
      );
    });

    // Back in the editor, Neovim kept the file open.
    await press(app, keys.ctrlO, 'const c = 3;');
  });

  it('ends Neovim when the Workstation closes', async () => {
    const { app, logins } = await openWorkstation();
    await press(app, keys.ctrlE, WELCOME);
    const socket = /--listen '([^']+)'/.exec(logins[0]!)![1]!;
    expect(existsSync(socket)).toBe(true);
    app.unmount();
    apps.splice(apps.indexOf(app), 1);
    await vi.waitFor(() => expect(existsSync(socket)).toBe(false), { timeout: 10_000 });
  });

  it("shows what changed in Neovim's directory, diffed against HEAD, with Ctrl+D", async () => {
    const { app, fixture } = await openWorkstation();
    await press(app, keys.ctrlE, WELCOME);
    const repo = join(fixture.home('sbx-1')!, 'demo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q');
    writeFileSync(join(repo, 'fix.txt'), 'broken\n');
    git('add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
    writeFileSync(join(repo, 'fix.txt'), 'fixed\n');
    await type(app, ':', ...'silent cd demo', keys.enter);

    await press(app, keys.ctrlBackslash, 'Ctrl+D diff');
    await press(app, keys.ctrlD, 'Diffing 1 changed file, one tab each.', 20_000);
    await press(app, '', 'fixed');
    expect(frame(app)).toMatch(/fix\.txt/);
    await type(app, ':', ...'echo tabpagenr("$") . " " . &diff', keys.enter);
    await press(app, '', /^.*2 1\s*$/m);
  });

  it('says there is no base to diff against outside a git repository', async () => {
    const { app } = await openWorkstation();
    await press(app, keys.ctrlD, 'No base to diff against: ');
  });
});
