import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localExec } from '../coding/run-bridge.js';
import type { CodingEvent } from '../coding/run-bridge.js';
import { EditorSession } from './editor-session.js';
import { EditedFiles, followEdit } from './follow.js';
import { loadPty } from './terminal-pane.js';

const start = (toolCallId: string, toolName: string, path?: unknown): CodingEvent => ({
  type: 'tool_start',
  toolCallId,
  toolName,
  args: path === undefined ? {} : { path },
});
const end = (toolCallId: string, outcome: { isError?: boolean; denied?: boolean } = {}): CodingEvent => ({
  type: 'tool_end',
  toolCallId,
  result: 'ok',
  isError: outcome.isError ?? false,
  denied: outcome.denied ?? false,
});

describe('EditedFiles', () => {
  it('names each file an edit tool finished writing, resolved against the run directory', () => {
    const files = new EditedFiles('/home/user/workspace/demo');
    const seen = [
      start('1', 'write_file', 'fix.txt'),
      start('2', 'string_replace_lsp', 'src/../src/sum.ts'),
      start('3', 'ast_smart_edit', '/etc/hosts'),
      end('2'),
      end('1'),
      end('3'),
    ].map(event => files.next(event));
    expect(seen.filter(Boolean)).toEqual([
      '/home/user/workspace/demo/src/sum.ts',
      '/home/user/workspace/demo/fix.txt',
      '/etc/hosts',
    ]);
  });

  it('ignores declined, failed and read-only tools, and edits that never say which file', () => {
    const files = new EditedFiles('/w');
    const events = [
      start('declined', 'write_file', 'a.txt'),
      end('declined', { denied: true }),
      start('failed', 'string_replace_lsp', 'b.txt'),
      end('failed', { isError: true }),
      start('read', 'view', 'c.txt'),
      end('read'),
      start('command', 'execute_command'),
      end('command'),
      start('no-path', 'write_file'),
      end('no-path'),
      start('odd-path', 'write_file', 42),
      end('odd-path'),
      end('never-started'),
    ];
    expect(events.map(event => files.next(event)).filter(Boolean)).toEqual([]);
  });
});

const hasNvim = spawnSync('nvim', ['--version']).status === 0;

describe.skipIf(!hasNvim)('followEdit', () => {
  const sessions: EditorSession[] = [];
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
  });

  async function open() {
    const home = mkdtempSync(join(tmpdir(), 'follow-'));
    const session = await EditorSession.open({
      spawn: await loadPty(),
      sandboxId: 'sbx-local',
      cwd: home,
      exec: localExec({ ...process.env, HOME: home }),
      connect: async ({ command }) => ({
        file: 'sh',
        args: ['-c', command],
        cwd: home,
        env: { HOME: home },
        close() {},
      }),
      cols: 100,
      rows: 30,
    });
    sessions.push(session);
    const remote = (expression: string) => session.remote(expression);
    return { home, session, remote };
  }

  it('opens the edited file, and re-reads it when it is already open', async () => {
    const { home, remote } = await open();
    const file = join(home, 'it.txt');
    writeFileSync(file, 'first\n');
    expect(await followEdit(remote, file)).toBe('opened');
    expect(await remote("bufname('%') . '|' . getline(1)")).toBe(`${file}|first`);

    writeFileSync(file, 'second\n');
    expect(await followEdit(remote, file)).toBe('opened');
    expect(await remote('getline(1)')).toBe('second');
  });

  it('opens a path with spaces and quotes as one file', async () => {
    const { home, remote } = await open();
    const file = join(home, "it's a file.txt");
    writeFileSync(file, 'quoted\n');
    expect(await followEdit(remote, file)).toBe('opened');
    expect(await remote("bufname('%') . '|' . getline(1)")).toBe(`${file}|quoted`);
  });

  it('leaves a buffer with unsaved changes where it is', async () => {
    const { home, remote } = await open();
    const mine = join(home, 'mine.txt');
    writeFileSync(mine, 'mine\n');
    writeFileSync(join(home, 'theirs.txt'), 'theirs\n');
    await followEdit(remote, mine);
    await remote("[setline(1, 'unsaved'), 0][1]");

    expect(await followEdit(remote, join(home, 'theirs.txt'))).toBe('modified');
    expect(await remote("bufname('%') . '|' . getline(1) . '|' . &modified")).toBe(`${mine}|unsaved|1`);
  });

  it('waits for the user to leave insert mode rather than move them while they type', async () => {
    const { home, session, remote } = await open();
    writeFileSync(join(home, 'theirs.txt'), 'theirs\n');
    session.pane.write('i');
    await vi.waitFor(async () => expect(await remote('mode()')).toBe('i'));

    expect(await followEdit(remote, join(home, 'theirs.txt'))).toBe('busy');
    expect(await remote("bufname('%')")).toBe('');
  });
});
