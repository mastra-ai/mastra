import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import { TRAFFIC_HEADER } from './test-ssh.js';
import type { SshBridgeFixture } from './test-ssh.js';

const runnerScript = fileURLToPath(new URL('./coding/test-runner.mjs', import.meta.url));

interface FixtureSandbox {
  id: string;
  /** The sandbox's home directory, a real directory on this machine. */
  home: string;
  createdAt: string;
  destroyed: boolean;
}

/**
 * Stand-ins for the workspace proxy's sandbox routes. Each sandbox is a temp directory used as its
 * `$HOME`; exec runs a real `sh` there. `npm` is a stand-in that installs the scripted runner
 * (`coding/test-runner.mjs`) where `npm install -g --prefix` would put `mastracode`. Git
 * repositories are served over Git's dumb HTTP protocol with Basic auth, so clones exercise real
 * `git` and real credential helpers.
 */
export function mountSandboxes(app: Hono, token: string) {
  const root = mkdtempSync(join(tmpdir(), 'workstation-sandboxes-'));
  const toolBin = join(root, 'bin');
  mkdirSync(toolBin);
  // `--prefix <dir>` is where the runner lands; everything else is refused, so a test fails loudly
  // if the session asks npm for something else.
  writeFileSync(
    join(toolBin, 'npm'),
    `#!/bin/sh
echo "$*" >> "$HOME/.fixture-npm.log"
prefix=""; pkg=""
while [ $# -gt 0 ]; do
  case "$1" in
    install|-g) ;;
    --prefix) shift; prefix="$1" ;;
    mastracode|mastracode@*) pkg="$1" ;;
    *) echo "fixture npm: unsupported argument $1" >&2; exit 1 ;;
  esac
  shift
done
[ -n "$prefix" ] && [ -n "$pkg" ] || { echo "fixture npm: expected install -g --prefix <dir> mastracode" >&2; exit 1; }
[ -n "$FIXTURE_NPM_FAIL" ] && { echo "npm error 404 Not Found - GET https://registry.npmjs.org/$pkg" >&2; exit 1; }
mkdir -p "$prefix/bin" "$prefix/lib"
if [ -n "$FIXTURE_RUNNER_COMMAND" ]; then
  printf '#!/bin/sh\\nexec %s "$@"\\n' "$FIXTURE_RUNNER_COMMAND" > "$prefix/bin/mastracode"
else
  cp '${runnerScript}' "$prefix/lib/mastracode.mjs"
  printf '#!/bin/sh\\nexec node %s "$@"\\n' "$prefix/lib/mastracode.mjs" > "$prefix/bin/mastracode"
fi
chmod +x "$prefix/bin/mastracode"
echo "added 1 package in 1s"
`,
  );
  chmodSync(join(toolBin, 'npm'), 0o755);
  // curl serves the one release download a test provides (`state.downloads`) and fails anything else.
  writeFileSync(
    join(toolBin, 'curl'),
    `#!/bin/sh
out=
while [ $# -gt 1 ]; do
  case "$1" in -o) out=$2; shift ;; esac
  shift
done
url=$1
echo "$url" >> "$HOME/.fixture-curl.log"
file=$(printf '%s' "$FIXTURE_DOWNLOADS" | tr ';' '\\n' | sed -n "s|^$url=||p" | head -n 1)
[ -n "$file" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
`,
  );
  chmodSync(join(toolBin, 'curl'), 0o755);

  const sandboxes = new Map<string, FixtureSandbox>();
  const repos = new Map<string, { dir: string; token?: string }>();
  const state = {
    /** Every create body, in order. */
    creates: [] as Record<string, unknown>[],
    /** Every exec, with the env it carried. */
    execs: [] as { sandboxId: string; command: string; env: Record<string, string> }[],
    /** Which scripted runner behavior runs (`FIXTURE_SCENARIO` for coding/test-runner.mjs). */
    scenario: 'happy',
    /** Installs a runner whose `--help` lacks `--approvals-file`, as `mastracode@0.52.1` does. */
    runnerWithoutApprovalsFile: false,
    /** Makes the npm stand-in fail. */
    npmFails: false,
    /**
     * A command that runs Mastra Code. When set, the npm stand-in installs a wrapper around it
     * instead of the scripted runner, so a run exercises the real headless CLI.
     */
    runnerCommand: undefined as string | undefined,
    /** Fails the next exec with this status. */
    failNextExec: undefined as number | undefined,
    /** Stops that never take: a command that kills a process group answers that it still runs. */
    failKill: false,
    /** Holds an exec's answer after it has run until the promise this returns settles, as a slow link would. */
    holdAnswer: undefined as ((command: string, env: Record<string, string>) => Promise<void> | undefined) | undefined,
    /**
     * SSH: the bridge a lease points at, the user it names, and the file the stand-in sshd reads keys
     * from (a lease adds the posted key, as the real route authorizes it). Unset, leases answer 501.
     */
    ssh: undefined as
      | { bridge: SshBridgeFixture; user: string; authorizedKeys?: string; expiresInMs?: number }
      | undefined,
    /** Every lease asked for, with the key it carried. */
    sshLeases: [] as { sandboxId: string; publicKey: string }[],
    /** Leaves this machine's `nvim` off the sandbox's PATH, as on the real image. */
    noNvim: false,
    /** What the curl stand-in serves: URL to local file. */
    downloads: {} as Record<string, string>,
  };

  /** The environment a sandbox command runs with, for exec and for the editor's stand-in transport. */
  const environment = (record: FixtureSandbox): Record<string, string> => {
    const path = (process.env.PATH ?? '').split(':').filter(dir => !state.noNvim || !existsSync(join(dir, 'nvim')));
    return {
      PATH: [toolBin, ...path].join(':'),
      HOME: record.home,
      FIXTURE_SCENARIO: state.scenario,
      FIXTURE_DOWNLOADS: Object.entries(state.downloads)
        .map(([url, file]) => `${url}=${file}`)
        .join(';'),
      ...(state.runnerWithoutApprovalsFile ? { FIXTURE_NO_APPROVALS_FILE: '1' } : {}),
      ...(state.npmFails ? { FIXTURE_NPM_FAIL: '1' } : {}),
      ...(state.runnerCommand ? { FIXTURE_RUNNER_COMMAND: state.runnerCommand } : {}),
    };
  };

  const sandbox = (id: string) => sandboxes.get(id);
  const authorized = (header: string | undefined) => header === `Bearer ${token}`;

  app.post('/v1/e2b/projects/:projectId/sandbox', async c => {
    if (!authorized(c.req.header('authorization'))) return c.json({ error: 'Unauthorized' }, 401);
    const body = (await c.req.json()) as Record<string, unknown>;
    state.creates.push(body);
    const id = `sbx-${sandboxes.size + 1}`;
    const home = join(root, id);
    mkdirSync(home);
    const record = { id, home, createdAt: new Date().toISOString(), destroyed: false };
    sandboxes.set(id, record);
    return c.json({ id, status: 'running', createdAt: record.createdAt, instanceUrl: null }, 201);
  });

  app.get('/v1/e2b/projects/:projectId/sandbox/:sandboxId', c => {
    if (!authorized(c.req.header('authorization'))) return c.json({ error: 'Unauthorized' }, 401);
    const record = sandbox(c.req.param('sandboxId'));
    if (!record) return c.json({ error: 'Sandbox not found' }, 404);
    if (record.destroyed) return c.json({ error: 'Sandbox destroyed' }, 410);
    return c.json({ id: record.id, status: 'running', createdAt: record.createdAt, instanceUrl: null });
  });

  app.post('/v1/e2b/projects/:projectId/sandbox/:sandboxId/ssh-lease', async c => {
    if (!authorized(c.req.header('authorization'))) return c.json({ error: 'Unauthorized' }, 401);
    const record = sandbox(c.req.param('sandboxId'));
    if (!record) return c.json({ error: 'Sandbox not found' }, 404);
    if (record.destroyed) return c.json({ error: 'Sandbox destroyed' }, 410);
    const { publicKey } = (await c.req.json()) as { publicKey?: unknown };
    if (typeof publicKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [^\r\n]*)?$/.test(publicKey))
      return c.json(
        { error: { type: 'invalid_request', message: 'publicKey must be one OpenSSH public key line' } },
        400,
      );
    state.sshLeases.push({ sandboxId: record.id, publicKey });
    if (!state.ssh)
      return c.json({ error: { type: 'ssh_unsupported', message: 'SSH is not available for this sandbox' } }, 501);
    const { bridge, user, authorizedKeys, expiresInMs } = state.ssh;
    if (authorizedKeys && !readFileSync(authorizedKeys, 'utf8').split('\n').includes(publicKey))
      appendFileSync(authorizedKeys, `${publicKey}\n`);
    return c.json({
      provider: 'e2b',
      sandboxId: record.id,
      providerResourceId: `e2b_${record.id}`,
      url: bridge.url,
      headers: { [TRAFFIC_HEADER]: bridge.mint() },
      user,
      expiresAt: expiresInMs === undefined ? null : new Date(Date.now() + expiresInMs).toISOString(),
    });
  });

  app.post('/v1/e2b/projects/:projectId/sandbox/:sandboxId/exec', async c => {
    if (!authorized(c.req.header('authorization'))) return c.json({ error: 'Unauthorized' }, 401);
    const record = sandbox(c.req.param('sandboxId'));
    if (!record) return c.json({ error: 'Sandbox not found' }, 404);
    if (record.destroyed) return c.json({ error: 'Sandbox destroyed' }, 410);
    const { command, env = {} } = (await c.req.json()) as { command: string; env?: Record<string, string> };
    state.execs.push({ sandboxId: record.id, command, env });
    if (state.failKill && command.includes('kill -TERM'))
      return c.json({ exitCode: 0, stdout: 'running\n', stderr: '', timedOut: false, truncated: false });
    if (state.failNextExec) {
      const status = state.failNextExec;
      state.failNextExec = undefined;
      return c.json({ error: 'fixture: injected exec failure' }, status as 502);
    }
    const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(resolve => {
      const child = spawn('sh', ['-c', command], {
        cwd: record.home,
        env: { ...environment(record), ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', chunk => stdout.push(chunk));
      child.stderr.on('data', chunk => stderr.push(chunk));
      child.on('close', exitCode =>
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }),
      );
    });
    await state.holdAnswer?.(command, env);
    return c.json({ ...result, timedOut: false, truncated: false });
  });

  // Git's dumb HTTP protocol: static files out of a bare repository, behind Basic auth when the
  // repository has a token.
  app.get('/git/:repo/*', c => {
    const repo = repos.get(c.req.param('repo'));
    if (!repo) return c.text('Repository not found', 404);
    if (repo.token) {
      const header = c.req.header('authorization') ?? '';
      const password = Buffer.from(header.replace(/^Basic /, ''), 'base64')
        .toString()
        .split(':')
        .slice(1)
        .join(':');
      if (!header.startsWith('Basic ') || password !== repo.token)
        return c.text('Authentication required', 401, { 'www-authenticate': 'Basic realm="fixture"' });
    }
    const relative = normalize(c.req.path.slice(`/git/${c.req.param('repo')}/`.length));
    if (relative.startsWith('..')) return c.text('Not found', 404);
    const file = join(repo.dir, relative);
    if (!existsSync(file) || !statSync(file).isFile()) return c.text('Not found', 404);
    return c.body(readFileSync(file), 200, { 'content-type': 'application/octet-stream' });
  });

  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.com',
      },
    });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };

  return {
    state,
    /** The sandbox's home directory on this machine, to inspect what the session left behind. */
    home: (id: string) => sandbox(id)?.home,
    /**
     * What an SSH login to the sandbox would run `command` with: the sandbox's shell, home and PATH.
     * The editor's stand-in transport runs under the pane's PTY with it.
     */
    login(id: string, command: string) {
      const record = sandbox(id);
      if (!record || record.destroyed) throw new Error(`fixture: no sandbox ${id}`);
      return { file: 'sh', args: ['-c', command], cwd: record.home, env: environment(record) };
    },
    /** The live sandboxes. */
    ids: () => [...sandboxes.values()].filter(record => !record.destroyed).map(record => record.id),
    /** Destroys a sandbox as idle GC would: its processes die and its routes answer 410. */
    destroy(id: string) {
      const record = sandbox(id);
      if (!record) return;
      record.destroyed = true;
      // The runner is installed under the sandbox's home, so its command line names it; killing its
      // process group takes down everything the run started.
      // Never this process's own group: an exec in flight runs in it.
      const own = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
      const ps = spawnSync('ps', ['-axo', 'pgid=,command='], { encoding: 'utf8' }).stdout;
      for (const line of ps.split('\n')) {
        const [pgid, ...command] = line.trim().split(/\s+/);
        if (pgid && pgid !== own && command.join(' ').includes(record.home)) spawnSync('kill', ['-KILL', `-${pgid}`]);
      }
    },
    /**
     * Publishes a repository at `<apiUrl>/git/<name>`, with `files` committed on `main`. With a
     * token, fetches need Basic auth with the token as the password.
     */
    createRepo(name: string, files: Record<string, string>, options: { token?: string } = {}) {
      const work = mkdtempSync(join(root, `${name}-work-`));
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(work, path, '..'), { recursive: true });
        writeFileSync(join(work, path), content);
      }
      git(work, 'init', '-q', '-b', 'main');
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', 'Initial commit');
      const bare = join(root, `${name}.git`);
      git(root, 'clone', '-q', '--bare', work, bare);
      git(bare, 'update-server-info');
      repos.set(name, { dir: bare, token: options.token });
      return { head: git(bare, 'rev-parse', 'HEAD') };
    },
  };
}
