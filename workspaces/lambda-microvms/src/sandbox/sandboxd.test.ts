/**
 * sandboxd (server/sandboxd.mjs) on its own, through its HTTP API: what it shares with the provider (port, protocol),
 * its grep, how long it keeps finished processes, and that a costly pattern never stalls its other calls.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commandForLog,
  copyNoReplace,
  evictFinished,
  excludedBy,
  grepFiles,
  LIMITS,
  parseGitignore,
  PORTS,
  PROTOCOL,
  sessionMembers,
} from '../../server/sandboxd.mjs';
import { freePort, hookUrl, launchSandboxd, stopSandboxd } from '../testing/fake-lambda-microvms';
import type { LocalSandboxd } from '../testing/fake-lambda-microvms';
import { shellQuote } from '../utils/shell-quote';
import { API_PORT } from './endpoint';
import { SANDBOXD_PROTOCOL } from './index';

interface GrepAnswer {
  results: { path: string; matches: { line: number; column: number; text: string }[] }[];
  truncated?: boolean;
}
const grep = grepFiles as (b: Record<string, unknown>, limits?: typeof LIMITS) => Promise<GrepAnswer>;

interface OutputAnswer {
  chunks: { s: string; d: string }[];
  next: number;
  running: boolean;
  exitCode?: number;
  timedOut?: boolean;
}

/** Running, and not a zombie: a container whose PID 1 never reaps leaves an ended orphan in /proc as Z. */
const alive = (pid: number) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch (e) {
    // Only a missing entry means the process is gone; any other failure proves nothing either way.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
};
/** sandboxd finds what a command started through /proc (Linux), and the tests check it ended there too. */
const procfs = fs.existsSync('/proc/self/stat');

describe('commandForLog', () => {
  it('keeps a command whole', () => {
    const cmd = `cd /workspace && npm run build -- --mode production -o dist/app.js 'src/My File.ts' 2>&1 | tail -5`;
    expect(commandForLog(cmd)).toBe(cmd);
  });

  it('redacts the credentials a command line may carry', () => {
    const cases: [string, string][] = [
      [
        `curl -H 'Authorization: Bearer eyJhbGciOi.abc' https://x`,
        `curl -H 'Authorization: Bearer [redacted]' https://x`,
      ],
      [`curl -H "authorization: Basic dXNlcjpwYXNz" x`, `curl -H "authorization: Basic [redacted]" x`],
      [`curl -H "Authorization: token ghp_abcdefghijklmnopqrst0123" x`, `curl -H "Authorization: token [redacted]" x`],
      [`curl -u me:hunter2 https://x`, `curl -u [redacted] https://x`],
      [`curl -u 'me:hunter 2' https://x`, `curl -u [redacted] https://x`],
      [`curl -u "me:hunter2" https://x`, `curl -u [redacted] https://x`],
      [`curl --user=me:hunter2 https://x`, `curl --user=[redacted] https://x`],
      [`curl -ume:hunter2 https://x`, `curl -u[redacted] https://x`],
      [`tool --password hunter2 --verbose`, `tool --password [redacted] --verbose`],
      [
        `aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG`,
        `aws configure set aws_secret_access_key [redacted]`,
      ],
      [`OPENAI=sk-proj-abcdefghijklmnopqrstuvwx node x`, `OPENAI=[redacted] node x`],
      [`echo ghp_abcdefghijklmnopqrstuvwxyz0123 | gh auth login`, `echo [redacted] | gh auth login`],
      [`git clone https://x-access-token:ghs_abc@github.com/o/r`, `git clone https://[redacted]@github.com/o/r`],
      [`git clone https://TOKEN123@github.com/o/r`, `git clone https://[redacted]@github.com/o/r`],
      [
        `curl 'https://maps.googleapis.com/x?key=AIzaSyAbc&q=1'`,
        `curl 'https://maps.googleapis.com/x?key=[redacted]&q=1'`,
      ],
      [`API_KEY=sk-live-123 node run.js`, `API_KEY=[redacted] node run.js`],
      [`export GITHUB_TOKEN="ghp_abc def"; git push`, `export GITHUB_TOKEN=[redacted]; git push`],
      [`mysql --password=hunter2 -u me`, `mysql --password=[redacted] -u me`],
      [`echo '{"client_secret": "s3cr3t"}' > c.json`, `echo '{"client_secret": [redacted]}' > c.json`],
      [`aws configure set aws_access_key_id AKIAABCDEFGHIJKLMNOP`, `aws configure set aws_access_key_id [redacted]`],
      [`git clone https://me:pat123@github.com/o/r`, `git clone https://[redacted]@github.com/o/r`],
      [
        `curl 'https://b.s3.amazonaws.com/k?X-Amz-Credential=AK%2F1&X-Amz-Signature=abcdef&x=1'`,
        `curl 'https://b.s3.amazonaws.com/k?X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&x=1'`,
      ],
    ];
    for (const [cmd, logged] of cases) expect(commandForLog(cmd)).toBe(logged);
  });

  it('leaves ordinary words alone', () => {
    for (const cmd of [
      `git commit -m "Add basic tests"`,
      `echo token count is 5`,
      `grep -rn password src/`,
      `cat secret_notes.txt`,
    ]) {
      expect(commandForLog(cmd)).toBe(cmd);
    }
  });

  it('takes milliseconds even for the longest command Linux runs', () => {
    for (const cmd of ['a-'.repeat(65_000), 'a_'.repeat(65_000), '-'.repeat(130_000), 'a-token'.repeat(18_000)]) {
      const t = performance.now();
      commandForLog(cmd);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });
});

describe('sessionMembers', () => {
  it('finds the processes of one session, counting fields from the last parenthesis', () => {
    const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-proc-'));
    const stat = (pid: number, comm: string, session: number) => {
      fs.mkdirSync(path.join(proc, String(pid)));
      fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (${comm}) S 1 ${pid} ${session} 0 -1 4194560\n`);
    };
    try {
      stat(100, 'bash', 100);
      stat(101, 'odd ) name (x', 100);
      stat(102, 'node', 7);
      fs.mkdirSync(path.join(proc, 'self'));
      expect(sessionMembers(100, proc).sort()).toEqual([100, 101]);
      expect(sessionMembers(100, path.join(proc, 'missing'))).toEqual([]);
    } finally {
      fs.rmSync(proc, { recursive: true, force: true });
    }
  });
});

describe('provider and sandboxd', () => {
  it('use the same API port and protocol', () => {
    expect(API_PORT).toBe((PORTS as { api: number }).api);
    expect(SANDBOXD_PROTOCOL).toBe(PROTOCOL);
  });
});

describe('sandboxd grep', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-grep-'));
    fs.mkdirSync(path.join(tmp, 'sub'));
    fs.mkdirSync(path.join(tmp, '.hidden'));
    fs.writeFileSync(path.join(tmp, 'sub', 'a.txt'), 'nothing\r\nxx find me\r\n');
    fs.writeFileSync(path.join(tmp, '.hidden', 'b.txt'), 'find me too\n');
    fs.writeFileSync(path.join(tmp, 'emoji.txt'), '😀 find\n');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('answers paths relative to the search root and 0-based UTF-16 columns, splitting lines as core does', async () => {
    const r = await grep({ pattern: 'find', path: tmp, caseSensitive: true, includeHidden: false });
    expect(r.results.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'emoji.txt', matches: [{ line: 1, column: 3, text: '😀 find' }] },
      { path: 'sub/a.txt', matches: [{ line: 2, column: 3, text: 'xx find me\r' }] },
    ]);
    const hidden = await grep({ pattern: 'find', path: tmp, caseSensitive: true, includeHidden: true });
    expect(hidden.results.map(x => x.path)).toContain('.hidden/b.txt');
  });

  it('applies a .gitignore rule to a name that starts with two dots', async () => {
    fs.writeFileSync(path.join(tmp, '.gitignore'), '..notes.txt\n');
    fs.writeFileSync(path.join(tmp, '..notes.txt'), 'find\n');
    const r = await grep({ pattern: 'find', path: tmp, caseSensitive: true, includeHidden: true, ignoreRoot: tmp });
    const paths = r.results.map(x => x.path);
    expect(paths).toContain('.hidden/b.txt');
    expect(paths).not.toContain('..notes.txt');
  });

  it('counts the answer limit in UTF-8 bytes, as the answer is sent', async () => {
    // 100 lines of 1,000 CJK characters: 1,000 UTF-16 units each, but 3,000 bytes.
    fs.writeFileSync(path.join(tmp, 'cjk.txt'), `${'字'.repeat(999)}x\n`.repeat(100));
    const r = await grep(
      { pattern: 'x$', path: path.join(tmp, 'cjk.txt'), caseSensitive: true },
      { ...LIMITS, grepAnswerBytes: 150_000 },
    );
    expect(r.truncated).toBe(true);
    // The limit, give or take the answer's own framing (the path, brackets).
    expect(Buffer.byteLength(JSON.stringify(r.results))).toBeLessThan(151_000);
  });

  it("counts each file's path and the answer's framing toward the limit", async () => {
    const deep = path.join(tmp, 'd'.repeat(200), 'e'.repeat(200));
    fs.mkdirSync(deep, { recursive: true });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(deep, `${'f'.repeat(200)}-${i}.txt`), 'x\n');
    const r = await grep({ pattern: '^x$', path: tmp, caseSensitive: true }, { ...LIMITS, grepAnswerBytes: 20_000 });
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(20_000);
  });

  it("answers a file root with the file's own name", async () => {
    const r = await grep({ pattern: 'find', path: path.join(tmp, 'sub', 'a.txt'), caseSensitive: true });
    expect(r.results).toEqual([{ path: 'a.txt', matches: [{ line: 2, column: 3, text: 'xx find me\r' }] }]);
  });

  it('caps the matches it returns', async () => {
    fs.writeFileSync(path.join(tmp, 'many.txt'), 'hit\n'.repeat(50));
    const r = await grep({ pattern: 'hit', path: tmp, caseSensitive: true }, { ...LIMITS, grepMatches: 10 });
    expect(r.results.flatMap(x => x.matches)).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });
});

describe('sandboxd .gitignore rules', () => {
  // The matcher core's grep tool filters with (the `ignore` package, a dependency of @mastra/core).
  const ignore = createRequire(path.resolve('node_modules/@mastra/core/package.json'))('ignore') as (
    options?: object,
  ) => {
    add(p: string): { test(p: string): { ignored: boolean } };
  };
  const parse = parseGitignore as (text: string) => { trusted: boolean; rules: RegExp[] };
  const excludes = excludedBy as (rules: RegExp[], rel: string, isDir: boolean) => boolean;
  const patterns = [
    'node_modules',
    'dist/',
    '*.log',
    '/build',
    'src/gen',
    'a/*/c',
    'foo/*',
    'foo/*/',
    '**/tmp',
    '**/x/y',
    'cache/**',
    '*',
    'x?z',
    'Readme.MD',
    '.env*',
    'a.b+c',
    'out/ ',
    '*.min.*',
    'docs/*.md',
    '/root.txt',
    'deep/a/b/',
    '(paren)',
  ];
  const paths: [string, boolean][] = [
    ['node_modules', true],
    ['a/node_modules/x.js', false],
    ['dist', true],
    ['dist', false],
    ['src/dist/a.js', false],
    ['x.log', false],
    ['logs/a.log', false],
    ['build', true],
    ['src/build', true],
    ['src/gen', true],
    ['src/gen/a.ts', false],
    ['x/src/gen', true],
    ['a/b/c', false],
    ['a/b/c/d.js', false],
    ['a/c', false],
    ['foo', true],
    ['foo/bar', false],
    ['foo/bar', true],
    ['foo/bar/baz', false],
    ['tmp', true],
    ['q/tmp/r.ts', false],
    ['x/y', false],
    ['p/x/y', true],
    ['cache', true],
    ['cache/a/b.js', false],
    ['xyz', false],
    ['xz', false],
    ['readme.md', false],
    ['.env.local', false],
    ['a.b+c', false],
    ['abbc', false],
    ['out', true],
    ['out/a', false],
    ['app.min.js', false],
    ['docs/a.md', false],
    ['docs/x/a.md', false],
    ['root.txt', false],
    ['sub/root.txt', false],
    ['deep/a/b', true],
    ['deep/a/b', false],
    ['(paren)', false],
    ['paren', false],
  ];

  it("excludes exactly what core's matcher excludes, for the syntax it parses", () => {
    for (const pattern of patterns) {
      const ours = parse(pattern);
      expect(ours.trusted, pattern).toBe(true);
      const theirs = ignore().add(pattern);
      for (const [p, isDir] of paths) {
        expect(excludes(ours.rules, p, isDir), `${pattern} on ${p}${isDir ? '/' : ''}`).toBe(
          theirs.test(isDir ? `${p}/` : p).ignored,
        );
      }
    }
  });

  it('treats a file with syntax it does not parse as deciding nothing', () => {
    for (const text of ['!keep.log', 'a\\ b', '[ab].js', 'a/**/b', '**', 'node_modules\n!node_modules/keep']) {
      expect(parse(text).trusted, text).toBe(false);
    }
    expect(parse('# comment\n\n  \n*.log\r\n')).toMatchObject({ trusted: true, rules: [expect.any(RegExp)] });
  });
});

describe('evictFinished', () => {
  it('forgets the oldest finished processes beyond the count and byte limits, never a running one', () => {
    const records = new Map<string, { id: string; closed: boolean; finishedAt: number; bytes: number }>();
    for (let i = 1; i <= 6; i++) records.set(String(i), { id: String(i), closed: i !== 1, finishedAt: i, bytes: 10 });
    evictFinished(records, { ...LIMITS, finishedProcesses: 3, finishedOutputBytes: 1_000 });
    expect([...records.keys()]).toEqual(['1', '4', '5', '6']);
    evictFinished(records, { ...LIMITS, finishedProcesses: 10, finishedOutputBytes: 15 });
    expect([...records.keys()]).toEqual(['1', '6']);
  });
});

describe('sandboxd over HTTP', () => {
  let d: LocalSandboxd;
  let tmp: string;
  const api = (p: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${d.api}${p}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init.headers },
    });
  const json = async <T>(p: string, init?: RequestInit) => (await (await api(p, init)).json()) as T;
  const spawn = (command: string, more: Record<string, unknown> = {}) =>
    json<{ id: string; pid: string }>('/v1/processes', {
      method: 'POST',
      body: JSON.stringify({ command, cwd: tmp, ...more }),
    });
  const outputOf = async (id: string) => {
    let out: OutputAnswer;
    let since = 0;
    let all = '';
    do {
      out = await json<OutputAnswer>(`/v1/processes/${id}/output?since=${since}&waitMs=5000&exited=1`);
      since = out.next;
      all += out.chunks.map(c => c.d).join('');
    } while (out.running);
    return { ...out, all };
  };

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-http-'));
    d = await launchSandboxd({ SANDBOXD_GREP_TIME_MS: '3000' });
  });
  afterEach(async () => {
    // What a failed test left running (some fixtures ignore SIGTERM and loop), a job whose command already finished
    // included: the fake's teardown finds them all, then stops sandboxd.
    try {
      await stopSandboxd(d);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to copy a directory onto an existing one without overwriting, and leaves it as it was', async () => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sub', 'f'), 'new');
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(path.join(dest, 'other'), { recursive: true });
    const r = await api('/v1/fs/op', {
      method: 'POST',
      body: JSON.stringify({ op: 'copy', src, dest, recursive: true }),
    });
    expect(r.status).toBe(409);
    expect(fs.readdirSync(dest)).toEqual(['other']);
  });

  it('never merges a copy into a destination directory that appeared after the existence check', async () => {
    // sandboxd checks the destination is free before it copies; one created between that check and the copy must still
    // be refused, not merged into (fs.cp merges on Node 24.13.0 and earlier). The helper is called with the destination
    // already there, as it would find one that appeared meanwhile. A regression guard: this Node's fs.cp refuses too.
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sub', 'f'), 'new');
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(path.join(dest, 'other'), { recursive: true });
    await expect(copyNoReplace(src, dest)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readdirSync(dest)).toEqual(['other']);
  });

  it('moves a symlink without overwriting as a symlink, not as the file it points to', async () => {
    fs.writeFileSync(path.join(tmp, 'data'), 'x');
    const link = path.join(tmp, 'link');
    fs.symlinkSync('data', link);
    const dest = path.join(tmp, 'moved-link');
    const r = await api('/v1/fs/op', { method: 'POST', body: JSON.stringify({ op: 'move', src: link, dest }) });
    expect(r.status).toBe(200);
    expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(dest)).toBe('data');
    expect(fs.existsSync(link)).toBe(false);
  });

  it('refuses to read a named pipe, rather than wait for a writer', async () => {
    const fifo = path.join(tmp, 'pipe-to-read');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const r = await api(`/v1/fs/file?path=${encodeURIComponent(fifo)}`, { signal: AbortSignal.timeout(5_000) });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: 'EINVAL' });
  });

  it('refuses to append to a named pipe, rather than wait for a reader', async () => {
    const fifo = path.join(tmp, 'pipe-to-append');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    const r = await api(`/v1/fs/file?path=${encodeURIComponent(fifo)}&mode=append`, {
      method: 'PUT',
      body: 'x',
      signal: AbortSignal.timeout(5_000),
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: 'EINVAL' });
  });

  it('refuses to copy or move a named pipe without overwriting, rather than wait for a writer', async () => {
    const fifo = path.join(tmp, 'pipe');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    for (const op of ['copy', 'move']) {
      const r = await api('/v1/fs/op', {
        method: 'POST',
        body: JSON.stringify({ op, src: fifo, dest: path.join(tmp, `${op}-of-pipe`) }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ code: 'EINVAL' });
    }
    expect(fs.existsSync(fifo)).toBe(true);
  });

  it('refuses a recursive rmdir of a file, and leaves the file in place', async () => {
    const f = path.join(tmp, 'report.txt');
    fs.writeFileSync(f, 'x');
    for (const force of [false, true]) {
      const r = await api('/v1/fs/op', {
        method: 'POST',
        body: JSON.stringify({ op: 'rmdir', path: f, recursive: true, force }),
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ code: 'ENOTDIR' });
    }
    expect(fs.existsSync(f)).toBe(true);
    // A missing path is still fine with force.
    const missing = await api('/v1/fs/op', {
      method: 'POST',
      body: JSON.stringify({ op: 'rmdir', path: path.join(tmp, 'gone'), recursive: true, force: true }),
    });
    expect(missing.status).toBe(200);
  });

  it('takes a missing directory with force, recursive or not, and still refuses one that is not empty', async () => {
    for (const recursive of [false, true]) {
      const r = await api('/v1/fs/op', {
        method: 'POST',
        body: JSON.stringify({ op: 'rmdir', path: path.join(tmp, 'gone'), recursive, force: true }),
      });
      expect(r.status).toBe(200);
    }
    const missing = await api('/v1/fs/op', {
      method: 'POST',
      body: JSON.stringify({ op: 'rmdir', path: path.join(tmp, 'gone'), recursive: false }),
    });
    expect(await missing.json()).toMatchObject({ code: 'ENOENT' });
    fs.mkdirSync(path.join(tmp, 'full'));
    fs.writeFileSync(path.join(tmp, 'full', 'f'), 'x');
    const full = await api('/v1/fs/op', {
      method: 'POST',
      body: JSON.stringify({ op: 'rmdir', path: path.join(tmp, 'full'), recursive: false, force: true }),
    });
    expect(await full.json()).toMatchObject({ code: 'ENOTEMPTY' });
  });

  it('keeps a relative symlink relative when it moves a directory without overwriting', async () => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'data'), 'x');
    fs.symlinkSync('data', path.join(src, 'link'));
    const dest = path.join(tmp, 'moved');
    const r = await api('/v1/fs/op', { method: 'POST', body: JSON.stringify({ op: 'move', src, dest }) });
    expect(r.status).toBe(200);
    expect(fs.readlinkSync(path.join(dest, 'link'))).toBe('data');
    expect(fs.readFileSync(path.join(dest, 'link'), 'utf8')).toBe('x');
  });

  it('answers a repeated request id from the first attempt, without running it again', async () => {
    const runs = path.join(tmp, 'runs');
    const send = () =>
      json<{ id: string; pid: string }>('/v1/processes', {
        method: 'POST',
        headers: { 'x-mastra-request-id': 'req-1' },
        body: JSON.stringify({ command: `echo x >> ${shellQuote(runs)}`, cwd: tmp }),
      });
    const first = await send();
    expect(await send()).toEqual(first);
    // Another id is another request.
    await json('/v1/processes', {
      method: 'POST',
      headers: { 'x-mastra-request-id': 'req-2' },
      body: JSON.stringify({ command: `echo y >> ${shellQuote(runs)}`, cwd: tmp }),
    });
    for (let i = 0; i < 100 && (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8') : '').length < 4; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    await new Promise(r => setTimeout(r, 200));
    expect(fs.readFileSync(runs, 'utf8').split('\n').filter(Boolean).sort()).toEqual(['x', 'y']);
  });

  it('answers a repeat whose answer it no longer keeps as of unknown outcome, rather than running it again', async () => {
    const op = (rid: string) =>
      api('/v1/fs/op', {
        method: 'POST',
        headers: { 'x-mastra-request-id': rid },
        body: JSON.stringify({ op: 'mkdir', path: path.join(tmp, rid), recursive: false }),
      });
    expect((await op('first')).status).toBe(200);
    // Enough later requests to push the first answer out of the cache (256 kept).
    for (let i = 0; i < 260; i++) expect((await op(`later-${i}`)).status).toBe(200);
    fs.rmdirSync(path.join(tmp, 'first'));
    const again = await op('first');
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'EUNKNOWN' });
    // Not run again: the directory the first attempt made (and the test removed) is not made a second time.
    expect(fs.existsSync(path.join(tmp, 'first'))).toBe(false);
  });

  it('answers a JSON body over its limit with 413 before closing the connection', async () => {
    const { id } = await spawn('cat >/dev/null', { stdin: 'pipe' });
    const r = await api(`/v1/processes/${id}/stdin`, {
      method: 'POST',
      body: JSON.stringify({ data: 'x'.repeat(LIMITS.jsonBodyBytes + 10) }),
    });
    expect(r.status).toBe(413);
  });

  it('moves a directory without replacing, onto a destination it claims first', async () => {
    fs.mkdirSync(path.join(tmp, 'a'));
    fs.writeFileSync(path.join(tmp, 'a', 'f.txt'), 'a');
    const move = (dest: string) =>
      api('/v1/fs/op', {
        method: 'POST',
        body: JSON.stringify({ op: 'move', src: path.join(tmp, 'a'), dest: path.join(tmp, dest), overwrite: false }),
      });
    fs.chmodSync(path.join(tmp, 'a'), 0o700);
    expect((await move('b')).status).toBe(200);
    expect(fs.readFileSync(path.join(tmp, 'b', 'f.txt'), 'utf8')).toBe('a');
    // The moved directory keeps its own mode, not the umask's.
    expect(fs.statSync(path.join(tmp, 'b')).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(tmp, 'a'))).toBe(false);
  });

  it('answers an upload it refuses with its code, rather than cutting the request', async () => {
    fs.mkdirSync(path.join(tmp, 'dir'));
    for (const mode of ['append', 'write']) {
      const r = await api(
        `/v1/fs/file?path=${encodeURIComponent(path.join(tmp, mode === 'append' ? 'dir' : 'missing/f'))}&mode=${mode}`,
        {
          method: 'PUT',
          body: 'x'.repeat(1 << 20),
        },
      );
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await r.json()).toMatchObject({ code: mode === 'append' ? 'EISDIR' : 'ENOENT' });
    }
  });

  const lanAddress = Object.values(os.networkInterfaces())
    .flat()
    .find(a => a && a.family === 'IPv4' && !a.internal)?.address;

  it.skipIf(!lanAddress)('listens on loopback only when run on a host for tests', async () => {
    for (const port of [d.api, d.hooks]) {
      expect((await fetch(`http://127.0.0.1:${port}/v1/status`)).status).toBeGreaterThan(0);
      await expect(
        fetch(`http://${lanAddress}:${port}/v1/status`, { signal: AbortSignal.timeout(2_000) }),
      ).rejects.toThrow();
    }
  });

  it('reports its protocol, wanting nothing but the request: the endpoint lets in only callers with a token', async () => {
    expect(await json('/v1/status')).toMatchObject({ ok: true, protocol: PROTOCOL });
    const run = await fetch(hookUrl(d.hooks, 'run'), { method: 'POST', body: JSON.stringify({ microvmId: 'mvm-1' }) });
    expect(run.status).toBe(200);
  });

  it('stays responsive while a grep pattern backtracks without end, and stops it at its time limit', async () => {
    fs.writeFileSync(path.join(tmp, 'evil.txt'), `${'a'.repeat(40)}!\n`);
    const started = Date.now();
    const slow = api('/v1/fs/grep', {
      method: 'POST',
      body: JSON.stringify({ pattern: '^(a+)+$', path: tmp, caseSensitive: true, includeHidden: false }),
    });
    await new Promise(r => setTimeout(r, 300));
    const t = Date.now();
    expect((await api('/v1/status')).status).toBe(200);
    expect(await json('/v1/fs/op', { method: 'POST', body: JSON.stringify({ op: 'exists', path: tmp }) })).toEqual({
      exists: true,
    });
    expect(Date.now() - t).toBeLessThan(1_000);
    const r = await slow;
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: 'ETIMEDOUT' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('answers EPATTERN for a pattern JavaScript cannot compile', async () => {
    const r = await api('/v1/fs/grep', { method: 'POST', body: JSON.stringify({ pattern: '(', path: tmp }) });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: 'EPATTERN' });
  });

  it('keeps a bounded number of finished processes, under ids of its own', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < LIMITS.finishedProcesses + 6; i++) ids.add((await spawn('true')).id);
    expect(ids.size).toBe(LIMITS.finishedProcesses + 6);
    for (let i = 0; i < 100; i++) {
      const list = await json<{ running: boolean }[]>('/v1/processes');
      if (list.every(p => !p.running)) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const list = await json<{ id: string }[]>('/v1/processes');
    expect(list.length).toBe(LIMITS.finishedProcesses);
    expect(list.map(p => p.id)).not.toContain('1');
  });

  it('forgets a process released while running once it ends', async () => {
    // Runs until its stdin closes, so it is still running when released, however late the release lands.
    const { id } = await spawn('cat >/dev/null', { stdin: 'pipe' });
    const ids = async () => (await json<{ id: string }[]>('/v1/processes')).map(p => p.id);
    expect((await api(`/v1/processes/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await ids()).toContain(id);
    await json(`/v1/processes/${id}/stdin/close`, { method: 'POST', body: '{}' });
    for (let i = 0; i < 100 && (await ids()).includes(id); i++) await new Promise(r => setTimeout(r, 20));
    expect(await ids()).not.toContain(id);
  });

  it('reports the exit of a command that leaves a child holding its output, and lets the child be killed', async () => {
    const { id } = await spawn('echo hi; sleep 30 &');
    const t = Date.now();
    let out: OutputAnswer;
    let since = 0;
    do {
      out = await json<OutputAnswer>(`/v1/processes/${id}/output?since=${since}&waitMs=5000`);
      since = out.next;
    } while (out.exitCode === undefined);
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(out).toMatchObject({ exitCode: 0, running: true });
    expect(await json(`/v1/processes/${id}/kill`, { method: 'POST', body: '{}' })).toEqual({ killed: true });
    const done = await json<OutputAnswer>(`/v1/processes/${id}/output?since=${since}&waitMs=5000&exited=1`);
    expect(done.running).toBe(false);
  });

  it.skipIf(!procfs)(
    'ends a command at its time limit with everything it started, a job in a group of its own included',
    async () => {
      // `set -m` puts the job in a process group of its own, as a shell with job control starts one; it stays in the session.
      const { id } = await spawn(`set -m; sleep 60 & echo $! > job.pid; trap '' TERM; while :; do sleep 0.1; done`, {
        timeoutMs: 800,
      });
      const t = Date.now();
      const out = await outputOf(id);
      expect(Date.now() - t).toBeLessThan(8_000);
      expect(out).toMatchObject({ exitCode: 124, timedOut: true, running: false });
      expect(out.all).toContain('Process timed out after 800ms');
      const job = Number(fs.readFileSync(path.join(tmp, 'job.pid'), 'utf8'));
      expect(alive(job)).toBe(false);
      expect((await json<{ id: string; timedOut?: boolean }[]>('/v1/processes')).find(p => p.id === id)).toMatchObject({
        timedOut: true,
      });
    },
  );

  it.skipIf(!procfs)(
    'ends a job that left the output and ignores SIGTERM, with SIGKILL once the output has closed',
    async () => {
      const { id } = await spawn(`(trap '' TERM; exec sleep 60) >/dev/null 2>&1 & echo $! > job.pid; sleep 30`, {
        timeoutMs: 500,
      });
      const out = await outputOf(id);
      expect(out).toMatchObject({ exitCode: 124, timedOut: true });
      const job = Number(fs.readFileSync(path.join(tmp, 'job.pid'), 'utf8'));
      for (let i = 0; i < 60 && alive(job); i++) await new Promise(r => setTimeout(r, 100));
      expect(alive(job)).toBe(false);
    },
  );

  it.skipIf(!procfs)(
    'keeps the exit code of a shell that exited by itself, and ends what it left holding the output',
    async () => {
      const { id } = await spawn(`sleep 60 & echo $! > job.pid; exit 3`, { timeoutMs: 600 });
      const out = await outputOf(id);
      expect(out).toMatchObject({ exitCode: 3, timedOut: true, running: false });
      const job = Number(fs.readFileSync(path.join(tmp, 'job.pid'), 'utf8'));
      expect(alive(job)).toBe(false);
    },
  );

  it('has no time limit of its own when given none or 0, and refuses a negative one', async () => {
    for (const more of [{}, { timeoutMs: 0 }]) {
      const out = await outputOf((await spawn('sleep 1.2; echo done', more)).id);
      expect(out).toMatchObject({ exitCode: 0 });
      expect(out.timedOut).toBeUndefined();
    }
    const r = await api('/v1/processes', { method: 'POST', body: JSON.stringify({ command: 'true', timeoutMs: -1 }) });
    expect(r.status).toBe(400);
  });
});

describe('sandboxd request ids at their limit', () => {
  let d: LocalSandboxd;
  let tmp: string;
  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-ids-'));
    d = await launchSandboxd({ SANDBOXD_REQUEST_IDS_KEPT: '3' });
  });
  afterEach(() => {
    d.child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses a new change once it keeps as many ids as it may, rather than forget one whose repeat could run again', async () => {
    const mkdir = (name: string, rid?: string) =>
      fetch(`http://127.0.0.1:${d.api}/v1/fs/op`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(rid ? { 'x-mastra-request-id': rid } : {}) },
        body: JSON.stringify({ op: 'mkdir', path: path.join(tmp, name), recursive: false }),
      });
    for (const n of ['a', 'b', 'c']) expect((await mkdir(n, n)).status).toBe(200);
    const refused = await mkdir('d', 'd');
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: 'EBUSY' });
    expect(fs.existsSync(path.join(tmp, 'd'))).toBe(false);
    // The ids it keeps still answer their repeats without running them again.
    fs.rmdirSync(path.join(tmp, 'a'));
    expect((await mkdir('a', 'a')).status).toBe(200);
    expect(fs.existsSync(path.join(tmp, 'a'))).toBe(false);
  });
});

describe('the fake control plane stopping sandboxd', () => {
  let d: LocalSandboxd;
  let tmp: string;
  let session: number | undefined;
  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-stop-'));
    d = await launchSandboxd();
  });
  afterEach(() => {
    // Whatever the test's teardown left of the command's session (its process group), then sandboxd.
    if (session) {
      try {
        process.kill(-session, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    d.child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** A command whose session holds a job that would outlive sandboxd; sandboxd itself then can't be asked for its list. */
  const startDetachedJob = async () => {
    const r = await fetch(`http://127.0.0.1:${d.api}/v1/processes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'sleep 60 & echo $! > job.pid; sleep 60', cwd: tmp }),
    });
    session = Number(((await r.json()) as { pid: string }).pid);
    const pidFile = path.join(tmp, 'job.pid');
    // The shell creates the file before it writes the pid: read until it holds a whole one.
    const read = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : '');
    for (let i = 0; i < 50 && !/^\d+\n$/.test(read()); i++) await new Promise(res => setTimeout(res, 50));
    const text = read();
    expect(text).toMatch(/^\d+\n$/);
    const pid = Number(text);
    expect(pid).toBeGreaterThan(0);
    if (procfs) expect(alive(pid)).toBe(true);
    return pid;
  };

  it.skipIf(!procfs)('ends the command sessions of a sandboxd that does not answer, found through /proc', async () => {
    const job = await startDetachedJob();
    await stopSandboxd({ ...d, api: await freePort() });
    for (let i = 0; i < 40 && alive(job); i++) await new Promise(res => setTimeout(res, 50));
    expect(alive(job)).toBe(false);
  });

  it.skipIf(!procfs)(
    'ends a job a finished command left running with its output redirected away, its record released',
    async () => {
      const r = await fetch(`http://127.0.0.1:${d.api}/v1/processes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! > job.pid', cwd: tmp }),
      });
      const { id, pid } = (await r.json()) as { id: string; pid: string };
      session = Number(pid);
      // The shell exits and its output closes: sandboxd lists the command as finished, its job still running.
      let running = true;
      for (let i = 0; i < 100 && running; i++) {
        await new Promise(res => setTimeout(res, 50));
        const list = (await (await fetch(`http://127.0.0.1:${d.api}/v1/processes`)).json()) as {
          id: string;
          running: boolean;
        }[];
        running = list.find(p => p.id === id)?.running ?? true;
      }
      expect(running).toBe(false);
      const job = Number(fs.readFileSync(path.join(tmp, 'job.pid'), 'utf8'));
      expect(alive(job)).toBe(true);
      // Released, as runInVm releases each command: sandboxd no longer lists it, and its shell is gone.
      await fetch(`http://127.0.0.1:${d.api}/v1/processes/${id}`, { method: 'DELETE' });
      const list = (await (await fetch(`http://127.0.0.1:${d.api}/v1/processes`)).json()) as { id: string }[];
      expect(list.map(p => p.id)).not.toContain(id);
      await stopSandboxd(d);
      for (let i = 0; i < 40 && alive(job); i++) await new Promise(res => setTimeout(res, 50));
      expect(alive(job)).toBe(false);
    },
  );

  it.skipIf(!procfs)('ends a job that cleared its environment, through its command session', async () => {
    const r = await fetch(`http://127.0.0.1:${d.api}/v1/processes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'env -i sleep 60 </dev/null >/dev/null 2>&1 & echo $! > job.pid', cwd: tmp }),
    });
    session = Number(((await r.json()) as { pid: string }).pid);
    // The job is the shell's fork until `env -i` has run `sleep` in it.
    const pidFile = path.join(tmp, 'job.pid');
    const isSleep = (pid: number) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith('sleep\0');
      } catch {
        return false;
      }
    };
    let job = 0;
    for (let i = 0; i < 100 && !(job && isSleep(job)); i++) {
      await new Promise(res => setTimeout(res, 20));
      job = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
    }
    expect(isSleep(job)).toBe(true);
    // It carries no token: only its session ties it to the command.
    expect(fs.readFileSync(`/proc/${job}/environ`, 'utf8')).not.toContain(d.token);
    await stopSandboxd(d);
    for (let i = 0; i < 40 && alive(job); i++) await new Promise(res => setTimeout(res, 50));
    expect(alive(job)).toBe(false);
  });

  it.skipIf(procfs)(
    'fails the teardown when the sessions of a sandboxd that does not answer cannot be listed',
    async () => {
      await startDetachedJob();
      await expect(stopSandboxd({ ...d, api: await freePort() })).rejects.toThrow(/what it started could not be found/);
    },
  );
});

describe('sandboxd log', () => {
  /** The process_started line of one command, run on a sandboxd started with `env`. */
  const startedLine = async (env: Record<string, string>) => {
    const d = await launchSandboxd(env, { logs: 'pipe' });
    let lines = '';
    d.child.stdout!.setEncoding('utf8').on('data', (s: string) => (lines += s));
    try {
      const r = await fetch(`http://127.0.0.1:${d.api}/v1/processes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'TOKEN=abc123 echo hi', timeoutMs: 5000 }),
      });
      const { id } = (await r.json()) as { id: string };
      // Complete lines only: the buffer can end part way through the next record.
      const complete = () => lines.slice(0, lines.lastIndexOf('\n') + 1);
      for (let i = 0; i < 50 && !complete().includes('process_started'); i++) await new Promise(r => setTimeout(r, 20));
      const started = complete()
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l) as Record<string, unknown>)
        .find(l => l.event === 'process_started');
      return { id, started, lines };
    } finally {
      d.child.kill();
    }
  };

  it('logs each command as it starts with its id and time limit, and no command text by default', async () => {
    const { id, started, lines } = await startedLine({});
    expect(started).toMatchObject({ id, timeoutMs: 5000 });
    expect(started).not.toHaveProperty('command');
    expect(lines).not.toContain('abc123');
  });

  it('logs the command text, its credentials redacted, when SANDBOXD_LOG_COMMANDS=1', async () => {
    const { id, started, lines } = await startedLine({ SANDBOXD_LOG_COMMANDS: '1' });
    expect(started).toMatchObject({ id, command: 'TOKEN=[redacted] echo hi', timeoutMs: 5000 });
    expect(lines).not.toContain('abc123');
  });
});
