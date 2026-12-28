import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSession, parseAsk } from './editor-session.js';
import type { EditorAsk } from './editor-session.js';
import { localExec } from './exec.js';
import { loadPty } from './terminal-pane.js';

const hasNvim = spawnSync('nvim', ['--version']).status === 0;

const sessions: EditorSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

/** A sandbox stand-in: a home directory, with commands and the login both running this machine's `sh`. */
async function open(options: { theme?: 'dark' | 'light'; home?: string; config?: string } = {}) {
  const { home = mkdtempSync(join(tmpdir(), 'editor-session-')), ...rest } = options;
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  const session = await EditorSession.open({
    spawn: await loadPty(),
    sandboxId: 'sbx-local',
    cwd: home,
    exec: localExec(env),
    connect: async ({ command }) => ({ file: 'sh', args: ['-c', command], cwd: home, env: { HOME: home }, close() {} }),
    cols: 100,
    rows: 30,
    ...rest,
  });
  sessions.push(session);
  return { home, session };
}

function repository(dir: string, files: Record<string, string>) {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.com',
      },
    });
  mkdirSync(dir, { recursive: true });
  git('init', '--quiet');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
}

const screen = (session: EditorSession) =>
  session.pane
    .render(100, 30)
    .map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))
    .join('\n');

/** Keys as a terminal sends them. */
const keys = {
  ctrlHome: '\x1b[1;5H',
  ctrlEnd: '\x1b[1;5F',
  down: '\x1b[B',
  shiftRight: '\x1b[1;2C',
  shiftDown: '\x1b[1;2B',
  shiftEnd: '\x1b[1;2F',
  ctrlC: '\x03',
  ctrlL: '\x0c',
  ctrlS: '\x13',
  ctrlV: '\x16',
  ctrlW: '\x17',
  ctrlY: '\x19',
  ctrlZ: '\x1a',
  f1: '\x1bOP',
};

/** Longer than the editor waits before a pause in typing ends an undo step. */
const pause = () => new Promise(resolve => setTimeout(resolve, 1300));

async function waitFor(test: () => boolean | Promise<boolean>, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe('parseAsk', () => {
  it('reads an ask message and refuses anything else', () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
    const ask = { path: '/w/a.ts', cwd: '/w', startLine: 1, endLine: 2, filetype: 'typescript', text: 'x' };
    expect(parseAsk(`ask;${encode(ask)}`)).toEqual(ask);
    expect(parseAsk(`ask;${encode({ ...ask, startLine: 0 })}`)).toBeUndefined();
    expect(parseAsk(`ask;${encode({ ...ask, text: 3 })}`)).toBeUndefined();
    expect(parseAsk('ask;not base64 json')).toBeUndefined();
    expect(parseAsk(`other;${encode(ask)}`)).toBeUndefined();
  });
});

describe.skipIf(!hasNvim)('EditorSession', () => {
  it('runs Neovim in the pane with the Workstation profile, and answers expressions over its socket', async () => {
    const { home, session } = await open();
    expect(await session.remote('40 + 2')).toBe('42');
    // The profile is written beside the install, once per version, and paints the Platform's colors.
    expect(readdirSync(join(home, '.mastra-workstation'))).toEqual([
      expect.stringMatching(/^nvim-profile-[0-9a-f]{12}\.lua$/),
    ]);
    expect(await session.remote('g:colors_name')).toBe('mastra');
    expect(await session.remote("synIDattr(hlID('String'), 'fg#')")).toBe('#89d298');
    expect(await session.remote("synIDattr(hlID('Keyword'), 'fg#')")).toBe('#fa6865');
    // A welcome screen in place of Neovim's intro.
    // A welcome screen in place of Neovim's intro, beside the explorer, with VS Code's keys.
    await waitFor(() => screen(session).includes('█▀▄▀█ ▄▀▀▄ ▄▀▀▀ ▀█▀ █▀▀▄ ▄▀▀▄'));
    expect(screen(session)).toMatch(/^ EXPLORER/);
    expect(screen(session)).toMatch(/Ctrl\+P\s+Open a file/);
    expect(screen(session)).toContain('Prefer Vim? Turn Vim mode on from All commands');
  });

  it('paints the light palette for a light Workstation', async () => {
    const { session } = await open({ theme: 'light' });
    expect(await session.remote('&background')).toBe('light');
    expect(await session.remote("synIDattr(hlID('String'), 'fg#')")).toBe('#016e30');
  });

  it('marks lines changed since HEAD, and asks the agent about a selection', async () => {
    const { home, session } = await open();
    const repo = join(home, 'repo');
    repository(repo, { 'app.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
    const asks: EditorAsk[] = [];
    session.onAsk(ask => asks.push(ask));
    await session.remote(`execute('cd ${repo} | edit app.ts')`);
    const hunks = () =>
      session.remote("luaeval('vim.inspect(MastraWorkstation.git.hunks[vim.api.nvim_get_current_buf()])')");
    await waitFor(async () => (await hunks()) === '{}');

    // A file opens ready to type in: line 2 selected and typed over.
    await waitFor(async () => (await session.remote('mode()')) === 'i');
    session.pane.write(keys.ctrlHome + keys.down + keys.shiftEnd + 'const b = 20;');
    await waitFor(async () => (await hunks()).includes('kind = "change"'));
    expect(
      await session.remote("luaeval('MastraWorkstation.git.hunks[vim.api.nvim_get_current_buf()][1].first')"),
    ).toBe('2');

    // Shift+Down selects lines 2 and 3; Ctrl+L sends them, with their file, to the host.
    session.pane.write(keys.ctrlHome + keys.down + keys.shiftDown + keys.ctrlL);
    await waitFor(() => asks.length === 1);
    expect(asks[0]).toEqual({
      path: join(realpathSync(repo), 'app.ts'),
      cwd: realpathSync(repo),
      startLine: 2,
      endLine: 3,
      filetype: 'typescript',
      text: 'const b = 20;\nconst c = 3;',
    });
    await waitFor(() => screen(session).includes('Asking the agent about lines 2–3 of app.ts'));

    // With nothing selected, Ctrl+L asks about the change under the cursor.
    session.pane.write(keys.ctrlHome + keys.down + keys.ctrlL);
    await waitFor(() => asks.length === 2);
    expect(asks[1]).toMatchObject({ startLine: 2, endLine: 2, text: 'const b = 20;' });
  });

  it(
    'edits as VS Code does: Shift+arrows select, Ctrl+Z steps back by pauses, Ctrl+V pastes what was copied',
    { timeout: 20_000 },
    async () => {
      const { home, session } = await open();
      const file = join(home, 'app.ts');
      writeFileSync(file, 'const a = 1;\n');
      await session.remote(`execute('edit ${file}')`);
      await waitFor(async () => (await session.remote('mode()')) === 'i');
      const lines = () => session.remote("join(getline(1, '$'), '|')");

      session.pane.write(keys.ctrlEnd + '\rlet');
      await waitFor(async () => (await lines()) === 'const a = 1;|let');
      await pause();
      session.pane.write(' b');
      await waitFor(async () => (await lines()) === 'const a = 1;|let b');
      session.pane.write(keys.ctrlZ);
      await waitFor(async () => (await lines()) === 'const a = 1;|let');
      session.pane.write(keys.ctrlZ);
      await waitFor(async () => (await lines()) === 'const a = 1;');
      session.pane.write(keys.ctrlY);
      await waitFor(async () => (await lines()) === 'const a = 1;|let');

      // Ctrl+C with nothing selected copies the line. Two Shift+Rights select two characters, and typing
      // over them leaves the copied line for Ctrl+V.
      session.pane.write(keys.ctrlHome + keys.ctrlC + keys.shiftRight + keys.shiftRight + 'K');
      await waitFor(async () => (await lines()) === 'Knst a = 1;|let');
      session.pane.write(keys.ctrlV);
      await waitFor(async () => (await lines()) === 'const a = 1;|Knst a = 1;|let');
      expect(await session.remote('mode()')).toBe('i');

      session.pane.write(keys.ctrlS);
      await waitFor(() => readFileSync(file, 'utf8') === 'const a = 1;\nKnst a = 1;\nlet\n');
    },
  );

  it('asks before Ctrl+W closes a file with unsaved changes, and goes back to the welcome screen', async () => {
    const { home, session } = await open();
    const file = join(home, 'notes.txt');
    writeFileSync(file, 'kept\n');
    await session.remote(`execute('edit ${file}')`);
    await waitFor(async () => (await session.remote('mode()')) === 'i');
    session.pane.write('changed ');
    await waitFor(async () => (await session.remote('&modified')) === '1');

    session.pane.write(keys.ctrlW);
    await waitFor(() => screen(session).includes('Save the changes to notes.txt?'));
    session.pane.write('d');
    await waitFor(() => screen(session).includes('Prefer Vim?'));
    expect(await session.remote(`bufexists('${file}')`)).toBe('0');
    expect(readFileSync(file, 'utf8')).toBe('kept\n');
  });

  it('starts in Vim mode for someone with their own Neovim config, and keeps a choice made from All commands', async () => {
    const home = mkdtempSync(join(tmpdir(), 'editor-session-'));
    mkdirSync(join(home, '.config/nvim'), { recursive: true });
    writeFileSync(join(home, '.config/nvim/init.lua'), 'vim.g.from_user_config = 1\n');
    writeFileSync(join(home, 'app.ts'), 'const a = 1;\n');
    const first = await open({ home });
    expect(await first.session.remote('g:from_user_config')).toBe('1');
    await first.session.remote(`execute('edit ${join(home, 'app.ts')}')`);
    await waitFor(() => screen(first.session).includes('NORMAL'));
    expect(await first.session.remote('mode()')).toBe('n');

    first.session.pane.write(keys.f1);
    await waitFor(() => screen(first.session).includes('All commands'));
    first.session.pane.write('vim mode');
    await waitFor(() => screen(first.session).includes('Turn Vim mode off'));
    first.session.pane.write('\r');
    await waitFor(async () => (await first.session.remote('mode()')) === 'i');
    first.session.dispose();

    // The choice outlasts the user's config.
    const second = await open({ home });
    await second.session.remote(`execute('edit ${join(home, 'app.ts')}')`);
    await waitFor(async () => (await second.session.remote('mode()')) === 'i');
    expect(await second.session.remote("luaeval('MastraWorkstation.vim')")).toBe('false');
  });

  it("runs a config from this machine in place of the Workstation's, copied in again only when it changes, and still asks the agent", async () => {
    const config = mkdtempSync(join(tmpdir(), 'nvim-config-'));
    mkdirSync(join(config, 'lua'));
    mkdirSync(join(config, '.git'));
    writeFileSync(join(config, 'init.lua'), "vim.g.mapleader = ','\nvim.o.statusline = 'MINE %t'\nrequire('mine')\n");
    writeFileSync(join(config, 'lua/mine.lua'), "vim.g.mine = 'loaded'\n");
    writeFileSync(join(config, '.git/HEAD'), 'ref: refs/heads/main\n');
    const home = mkdtempSync(join(tmpdir(), 'editor-session-'));
    // A config already in the sandbox isn't the one that runs.
    mkdirSync(join(home, '.config/nvim'), { recursive: true });
    writeFileSync(join(home, '.config/nvim/init.lua'), 'vim.g.sandbox_config = 1\n');
    writeFileSync(join(home, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
    const copied = join(home, '.config/mastra-workstation-nvim');

    const first = await open({ home, config });
    expect(await first.session.remote('g:mine')).toBe('loaded');
    expect(await first.session.remote("exists('g:sandbox_config')")).toBe('0');
    expect(await first.session.remote("luaeval('type(MastraWorkstation)')")).toBe('nil');
    expect(await first.session.remote("stdpath('config')")).toBe(copied);
    expect(existsSync(join(copied, '.git'))).toBe(false);
    await first.session.remote(`execute('edit ${join(home, 'app.ts')}')`);
    await waitFor(() => screen(first.session).includes('MINE app.ts'));

    // Its own leader, then a, asks about the line; :Ask about a range.
    const asks: EditorAsk[] = [];
    first.session.onAsk(ask => asks.push(ask));
    first.session.pane.write('2G,a');
    await waitFor(() => asks.length === 1);
    expect(asks[0]).toEqual({
      path: join(realpathSync(home), 'app.ts'),
      cwd: realpathSync(home),
      startLine: 2,
      endLine: 2,
      filetype: 'typescript',
      text: 'const b = 2;',
    });
    first.session.pane.write(':1,2Ask\r');
    await waitFor(() => asks.length === 2);
    expect(asks[1]).toMatchObject({ startLine: 1, endLine: 2, text: 'const a = 1;\nconst b = 2;' });
    first.session.dispose();

    // Unchanged, it isn't copied again; changed, it is.
    const copy = statSync(copied).ino;
    const second = await open({ home, config });
    expect(await second.session.remote('g:mine')).toBe('loaded');
    expect(statSync(copied).ino).toBe(copy);
    second.session.dispose();
    writeFileSync(join(config, 'lua/mine.lua'), "vim.g.mine = 'changed'\n");
    const third = await open({ home, config });
    expect(await third.session.remote('g:mine')).toBe('changed');
    expect(statSync(copied).ino).not.toBe(copy);
  });

  it("says when the config to bring in isn't there", async () => {
    await expect(open({ config: join(tmpdir(), 'no-such-nvim-config') })).rejects.toThrow(
      `Your Neovim config ${join(tmpdir(), 'no-such-nvim-config')} isn't a directory on this machine.`,
    );
  });

  it('opens a tab per changed file, each diffed against HEAD', async () => {
    const { home, session } = await open();
    const repo = join(home, 'workspace', 'demo');
    repository(repo, { 'changed.ts': 'export const a = 1;\n', 'same.ts': 'unchanged\n', 'café.ts': 'old\n' });
    writeFileSync(join(repo, 'changed.ts'), 'export const a = 2;\n');
    writeFileSync(join(repo, 'new file.ts'), 'brand new\n');
    writeFileSync(join(repo, 'café.ts'), 'new\n');

    expect(await session.diff(repo)).toEqual({ status: 'opened', files: 3, shown: 3 });
    expect(await session.remote("tabpagenr('$')")).toBe('4');
    const tab = (number: number) =>
      session.remote(
        `join(map(gettabinfo(${number})[0].windows, {i, w -> fnamemodify(bufname(winbufnr(w)), ':t') . '=' . join(getbufline(winbufnr(w), 1, '$'), '|') . '=' . getbufvar(winbufnr(w), '&modifiable') . '=' . gettabwinvar(${number}, i + 1, '&diff')}), ' ')`,
      );
    // Each tab holds HEAD's copy (read-only, left) beside the working copy (editable), both in diff mode.
    // Git quotes a non-ASCII name unless told not to; it still gets HEAD's copy.
    expect(await tab(2)).toBe('café.ts=old=0=1 café.ts=new=1=1');
    expect(await tab(3)).toBe('changed.ts=export const a = 1;=0=1 changed.ts=export const a = 2;=1=1');
    expect(await tab(4)).toBe('new file.ts==0=1 new file.ts=brand new=1=1');
  });

  it('reports a clean tree, a directory outside git, and diffs at most 20 files', async () => {
    const { home, session } = await open();
    const repo = join(home, 'repo');
    repository(repo, { 'a.txt': 'a\n' });
    expect(await session.diff(repo)).toEqual({ status: 'clean' });
    expect(await session.diff(home)).toEqual({
      status: 'unavailable',
      message: `No base to diff against: ${home} isn't a git repository.`,
    });
    expect(await session.diff(join(home, 'gone'))).toEqual({
      status: 'unavailable',
      message: `Nothing to diff: ${join(home, 'gone')} no longer exists in the sandbox.`,
    });
    for (let index = 0; index < 25; index++) writeFileSync(join(repo, `new-${index}.txt`), `${index}\n`);
    expect(await session.diff(repo)).toEqual({ status: 'opened', files: 25, shown: 20 });
    expect(await session.remote("tabpagenr('$')")).toBe('21');
  });

  it('closes Neovim and its socket on dispose', async () => {
    const { session } = await open();
    await session.remote('1');
    session.dispose();
    const exit = await session.pane.exited;
    expect(exit).toBeDefined();
    await expect(session.remote('1')).rejects.toThrow(/exited|connect/i);
  });
});
