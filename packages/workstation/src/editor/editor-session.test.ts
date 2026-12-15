import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localExec } from '../coding/run-bridge.js';
import { EditorSession } from './editor-session.js';
import { loadPty } from './terminal-pane.js';

const hasNvim = spawnSync('nvim', ['--version']).status === 0;

const sessions: EditorSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

/** A sandbox stand-in: a home directory, with commands and the login both running this machine's `sh`. */
async function open() {
  const home = mkdtempSync(join(tmpdir(), 'editor-session-'));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  const session = await EditorSession.open({
    spawn: await loadPty(),
    sandboxId: 'sbx-local',
    cwd: home,
    exec: localExec(env),
    connect: async ({ command }) => ({ file: 'sh', args: ['-c', command], cwd: home, env: { HOME: home }, close() {} }),
    cols: 100,
    rows: 30,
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

describe.skipIf(!hasNvim)('EditorSession', () => {
  it('runs Neovim in the pane and answers expressions over its socket', async () => {
    const { session } = await open();
    expect(await session.remote('40 + 2')).toBe('42');
    expect(session.pane.render(100, 30).join('\n')).toMatch(/NVIM v\d/);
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
      message: `${home} isn't a git repository, so there's no base to diff against.`,
    });
    expect(await session.diff(join(home, 'gone'))).toEqual({
      status: 'unavailable',
      message: `${join(home, 'gone')} no longer exists in the sandbox.`,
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
