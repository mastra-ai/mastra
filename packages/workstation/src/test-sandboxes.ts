import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { TRAFFIC_HEADER } from './test-ssh.js';
import type { SshBridgeFixture } from './test-ssh.js';

interface FixtureSandbox {
  id: string;
  /** The sandbox's home directory, a real directory on this machine. */
  home: string;
  createdAt: string;
  destroyed: boolean;
}

/**
 * Stand-ins for the workspace proxy's sandbox routes. Each sandbox is a temp directory used as its
 * `$HOME`; exec runs a real `sh` there, with a `curl` stand-in that serves only the downloads a
 * test provides.
 */
export function mountSandboxes(app: Hono, token: string) {
  const root = mkdtempSync(join(tmpdir(), 'workstation-sandboxes-'));
  const toolBin = join(root, 'bin');
  mkdirSync(toolBin);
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
  const state = {
    /** Every create body, in order. */
    creates: [] as Record<string, unknown>[],
    /** Every exec, with the env it carried. */
    execs: [] as { sandboxId: string; command: string; env: Record<string, string> }[],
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
      FIXTURE_DOWNLOADS: Object.entries(state.downloads)
        .map(([url, file]) => `${url}=${file}`)
        .join(';'),
    };
  };

  const sandbox = (id: string) => sandboxes.get(id);
  const authorized = (header: string | undefined) => header === `Bearer ${token}`;

  const create = (existing?: string, named?: string) => {
    const id = named ?? `sbx-${sandboxes.size + 1}`;
    const home = existing ?? join(root, id);
    if (!existing) mkdirSync(home);
    const record = { id, home, createdAt: new Date().toISOString(), destroyed: false };
    sandboxes.set(id, record);
    return record;
  };
  /** The sandbox each managed agent's thread runs commands in, keyed `agentId/resourceId/threadId`. */
  const threads = new Map<string, string>();

  app.post('/v1/e2b/projects/:projectId/sandbox', async c => {
    if (!authorized(c.req.header('authorization'))) return c.json({ error: 'Unauthorized' }, 401);
    const body = (await c.req.json()) as Record<string, unknown>;
    state.creates.push(body);
    const record = create();
    return c.json({ id: record.id, status: 'running', createdAt: record.createdAt, instanceUrl: null }, 201);
  });

  // Managed agents' read-only lookup: a thread's live sandbox, never one started for the asking.
  app.get('/v1/server/projects/:projectId/agents/:agentId/threads/:threadId/sandbox', c => {
    const { agentId, threadId } = c.req.param();
    const id = threads.get(`${agentId}/${c.req.query('resourceId')}/${threadId}`);
    const record = id ? sandbox(id) : undefined;
    if (!record || record.destroyed) return c.json({ sandbox: null });
    return c.json({
      sandbox: { id: record.id, environmentId: 'env-staging', status: 'ready', createdAt: record.createdAt },
    });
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
    /**
     * Starts the sandbox an agent works in for a thread, as its first command there would. `home` makes
     * an existing directory the sandbox's, such as the one the agent's file tools work in.
     */
    startForThread(agentId: string, resourceId: string, threadId: string, options: { home?: string } = {}): string {
      const record = create(options.home);
      threads.set(`${agentId}/${resourceId}/${threadId}`, record.id);
      return record.id;
    },
    /** Starts a sandbox under `id`, as another fixture (such as the infrastructure listing) names it. */
    start(id: string): string {
      return create(undefined, id).id;
    },
    /** The live sandboxes. */
    ids: () => [...sandboxes.values()].filter(record => !record.destroyed).map(record => record.id),
    /** Destroys a sandbox as idle GC would: its routes answer 410. */
    destroy(id: string) {
      const record = sandbox(id);
      if (record) record.destroyed = true;
    },
  };
}
