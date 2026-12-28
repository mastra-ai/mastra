import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { projectId, startTestPlatform } from '../test-server.js';
import { startEcho, startSshBridge, startSshd } from '../test-ssh.js';
import type { SshBridgeFixture } from '../test-ssh.js';
import { connectSsh, ensureSshKey } from './ssh.js';
import type { SshConnection, SshKey, SshLease } from './ssh.js';

const sshd = await startSshd();
if ('unavailable' in sshd) console.info(`Skipping the sshd tests: ${sshd.unavailable}.`);
const withSshd = 'unavailable' in sshd ? undefined : sshd;

let server: Awaited<ReturnType<typeof startTestPlatform>>;
let bridge: SshBridgeFixture;
let echo: Awaited<ReturnType<typeof startEcho>>;
let target: () => number;
let sandboxId: string;
let key: SshKey;
const connections: SshConnection[] = [];

beforeAll(async () => {
  server = await startTestPlatform();
  echo = await startEcho();
  bridge = await startSshBridge(() => target());
  // Production keeps the key under the home directory, which may hold spaces or a %.
  key = await ensureSshKey(join(mkdtempSync(join(tmpdir(), 'workstation ssh %h-')), 'ssh'));
  sandboxId = (await server.platform.getProject(projectId).createSandbox({ environmentId: 'env-production' }))
    .sandboxId!;
});

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  bridge.refuse(0);
  bridge.handshakes.length = 0;
  server.sandboxes.state.sshLeases.length = 0;
  server.sandboxes.state.ssh = undefined;
});

afterAll(async () => {
  await bridge?.close();
  await echo?.close();
  await withSshd?.stop();
});

function useBridge(to: 'sshd' | 'echo', options: { expiresInMs?: number } = {}) {
  target = () => (to === 'sshd' ? withSshd!.port : echo.port);
  server.sandboxes.state.ssh = {
    bridge,
    user: withSshd?.user ?? 'user',
    authorizedKeys: withSshd?.authorizedKeys,
    ...options,
  };
}

const lease = (publicKey: string, signal?: AbortSignal) =>
  server.platform.getProject(projectId).sandboxes.createSshLease(sandboxId, { publicKey, signal });

async function open(
  options: {
    lease?: (publicKey: string, signal?: AbortSignal) => Promise<SshLease>;
    command?: string;
    tty?: boolean;
    knownHosts?: string;
    signal?: AbortSignal;
  } = {},
) {
  const connection = await connectSsh({
    key,
    lease: options.lease ?? lease,
    knownHosts: options.knownHosts ?? join(mkdtempSync(join(tmpdir(), 'workstation-known-')), 'known_hosts'),
    hostAlias: `mastra-sandbox-${sandboxId}`,
    command: options.command,
    ...(options.tty === false ? { tty: false } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  connections.push(connection);
  return connection;
}

function runSsh(
  connection: SshConnection,
  stdin?: Buffer,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(connection.file, connection.args, { stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (stdin) child.stdin!.end(stdin);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', data => (stdout += String(data)));
    child.stderr!.on('data', data => (stderr += String(data)));
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

/** A raw client on the connection's loopback port, standing in for ssh. */
function client(connection: SshConnection) {
  const port = Number(connection.args[connection.args.indexOf('-p') + 1]);
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', data => chunks.push(data));
  // A refused connection surfaces as `close`, which `received` and `closed` report.
  socket.on('error', () => {});
  const received = (bytes: number) =>
    new Promise<Buffer>((resolve, reject) => {
      const check = () => {
        const all = Buffer.concat(chunks);
        if (all.length >= bytes) return resolve(all);
        if (socket.destroyed) return reject(new Error(`Socket closed after ${all.length} of ${bytes} bytes.`));
        setTimeout(check, 5);
      };
      check();
    });
  const closed = new Promise<void>(resolve => socket.on('close', () => resolve()));
  return { socket, received, closed };
}

const privateBody = () =>
  readFileSync(key.path, 'utf8')
    .split('\n')
    .filter(line => line && !line.startsWith('-----'))
    .join('');

describe('ensureSshKey', () => {
  it('generates one private key, readable only by its owner, and reuses it', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'workstation-key-')), 'ssh');
    const keys = await Promise.all(Array.from({ length: 5 }, () => ensureSshKey(dir)));
    expect(new Set(keys.map(each => each.publicKey)).size).toBe(1);
    expect(keys[0]!.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( mastra-workstation)?$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(keys[0]!.path).mode & 0o777).toBe(0o600);
    const inode = statSync(keys[0]!.path).ino;

    chmodSync(keys[0]!.path, 0o644);
    const again = await ensureSshKey(dir);
    expect(again).toEqual(keys[0]);
    expect(statSync(again.path).ino).toBe(inode);
    expect(statSync(again.path).mode & 0o777).toBe(0o600);
  });
});

describe('connectSsh', () => {
  it.skipIf(!withSshd)('logs in to the sandbox through the lease, with the install key', async () => {
    useBridge('sshd');
    // A home directory can have spaces, and ssh expands `%` tokens in this option.
    const knownHosts = join(mkdtempSync(join(tmpdir(), 'workstation known %h-')), 'known_hosts');
    const connection = await open({ command: 'echo signed-in-as-$(id -un)', knownHosts });
    const result = await runSsh(connection);
    expect(result.stdout).toContain(`signed-in-as-${withSshd!.user}`);
    expect(result.code).toBe(0);
    expect(server.sandboxes.state.sshLeases).toEqual([{ sandboxId, publicKey: key.publicKey }]);
    expect(bridge.handshakes).toHaveLength(1);
    expect(bridge.handshakes[0]!.accepted).toBe(true);
    // The host key is kept under the sandbox's alias in the Workstation's own file.
    expect(readFileSync(knownHosts, 'utf8')).toMatch(new RegExp(`^mastra-sandbox-${sandboxId} ssh-ed25519 `));

    // The lease's credential and the private key reach neither ssh's command line nor the reported failure.
    const token = bridge.handshakes[0]!.token!;
    expect(connection.args.join(' ')).not.toContain(token);
    expect(connection.args.join(' ')).not.toContain(privateBody());
    expect(connection.failure).toBeUndefined();

    // A later session trusts the host key it saved.
    const later = await runSsh(await open({ command: 'echo again', knownHosts }));
    expect(later).toMatchObject({ code: 0, stdout: expect.stringContaining('again') });
  });

  it.skipIf(!withSshd)('carries binary stdin intact to a command run without a terminal', async () => {
    useBridge('sshd');
    // Every byte value, as an archive has: a terminal would translate some of them.
    const data = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(256 * 1024)]);
    const digest = createHash('sha256').update(data).digest('hex');

    const connection = await open({
      command: 'f=$(mktemp); cat > "$f"; (sha256sum "$f" || shasum -a 256 "$f") | cut -c1-64; wc -c < "$f"; rm -f "$f"',
      tty: false,
    });
    expect(connection.args).toContain('-T');
    expect(connection.args).not.toContain('-t');
    const result = await runSsh(connection, data);
    expect(result.code).toBe(0);
    expect(result.stdout.split(/\s+/).filter(Boolean)).toEqual([digest, String(data.length)]);
  });

  it('carries bytes both ways, in order, through a tunnel', async () => {
    useBridge('echo');
    const { socket, received } = client(await open());
    const payload = randomBytes(3 << 20);
    socket.write(payload);
    const echoed = await received(payload.length);
    expect(createHash('sha256').update(echoed).digest('hex')).toBe(createHash('sha256').update(payload).digest('hex'));
  });

  it('replaces a refused lease once and connects', async () => {
    useBridge('echo');
    bridge.refuse(1);
    const { socket, received } = client(await open());
    socket.write('after-refusal');
    expect(String(await received(13))).toBe('after-refusal');
    expect(server.sandboxes.state.sshLeases).toHaveLength(2);
    expect(bridge.handshakes.map(each => each.accepted)).toEqual([false, true]);
  });

  it('fails with the reason when the fresh lease is refused too', async () => {
    useBridge('echo');
    bridge.refuse(2);
    const connection = await open();
    const { closed } = client(connection);
    await closed;
    expect(connection.failure).toBe('The sandbox refused the SSH tunnel.');
    expect(server.sandboxes.state.sshLeases).toHaveLength(2);
  });

  it.skipIf(!withSshd)('ends ssh with a failure ssh itself can only see as a closed connection', async () => {
    useBridge('sshd');
    bridge.refuse(2);
    const connection = await open({ command: 'echo unreachable' });
    const result = await runSsh(connection);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain('unreachable');
    expect(connection.failure).toBe('The sandbox refused the SSH tunnel.');
  });

  it('replaces a lease that is about to expire before connecting', async () => {
    useBridge('echo', { expiresInMs: 10_000 });
    const { socket, received } = client(await open());
    socket.write('fresh');
    await received(5);
    expect(server.sandboxes.state.sshLeases).toHaveLength(2);
    expect(bridge.handshakes).toHaveLength(1);
  });

  it('takes one connection only', async () => {
    useBridge('echo');
    const connection = await open();
    const first = client(connection);
    first.socket.write('one');
    await first.received(3);
    const second = client(connection);
    await expect(second.received(1)).rejects.toThrow('Socket closed');
  });

  it.skipIf(!withSshd)('ends ssh when the tunnel drops mid-session, and a new connection leases again', async () => {
    useBridge('sshd');
    const first = await open({ command: 'echo up; exec sleep 30' });
    const ssh = spawn(first.file, first.args);
    onTestFinished(() => {
      ssh.kill('SIGKILL');
      first.close();
    });
    let out = '';
    ssh.stdout.on('data', chunk => (out += String(chunk)));
    await vi.waitFor(() => expect(out).toContain('up'), { timeout: 10_000 });
    expect(bridge.open).toBe(1);

    // The sandbox goes away under a live session: ssh ends instead of hanging on a dead tunnel.
    bridge.drop();
    const code = await new Promise<number | null>(resolve => ssh.on('close', resolve));
    expect(code).not.toBe(0);

    // Reconnecting asks the Platform for a fresh lease rather than reusing the old one.
    const leases = server.sandboxes.state.sshLeases.length;
    const later = await runSsh(await open({ command: 'echo back' }));
    expect(later).toMatchObject({ code: 0, stdout: expect.stringContaining('back') });
    expect(server.sandboxes.state.sshLeases).toHaveLength(leases + 1);
  });

  it('ends the session when closed', async () => {
    useBridge('echo');
    const connection = await open();
    const { socket, received, closed } = client(connection);
    socket.write('hi');
    await received(2);
    connection.close();
    await closed;
  });

  it('ends a tunnel that is still opening when closed, instead of leaving it to time out', async () => {
    // A sandbox that takes the connection and never answers the WebSocket handshake.
    const stalled: Socket[] = [];
    // Read what arrives (the handshake request), so the socket sees the other end hang up.
    const silent = createServer(socket => stalled.push(socket.resume()));
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      for (const socket of stalled) socket.destroy();
      silent.close();
    });
    const { port } = silent.address() as { port: number };
    const connection = await open({
      lease: async () => ({ url: `ws://127.0.0.1:${port}`, headers: {}, user: 'user', expiresAt: null }),
    });
    const { closed } = client(connection);
    await vi.waitFor(() => expect(stalled).toHaveLength(1));

    const started = Date.now();
    connection.close();
    await closed;
    await new Promise<void>(resolve => (stalled[0]!.destroyed ? resolve() : stalled[0]!.once('close', resolve)));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('calls off a lease still being minted when closed', async () => {
    // The first lease is about to expire, so the connection asks for another, which never answers.
    const signals: (AbortSignal | undefined)[] = [];
    const connection = await open({
      lease: (_key, signal) => {
        signals.push(signal);
        if (signals.length > 1)
          return new Promise<SshLease>((_, reject) =>
            signal?.addEventListener('abort', () => reject(new Error('The lease request was aborted.'))),
          );
        return Promise.resolve({
          url: 'ws://127.0.0.1:9',
          headers: {},
          user: 'user',
          expiresAt: new Date().toISOString(),
        });
      },
    });
    client(connection);
    await vi.waitFor(() => expect(signals).toHaveLength(2));

    connection.close();
    expect(signals[1]?.aborted).toBe(true);
    // The aborted request settles, and our own close isn't reported as the connection failing.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(connection.failure).toBeUndefined();
  });

  it('ends the session when its signal aborts', async () => {
    useBridge('echo');
    const abort = new AbortController();
    const connection = await open({ signal: abort.signal });
    const { socket, received, closed } = client(connection);
    socket.write('hi');
    await received(2);
    abort.abort();
    await closed;
    expect(bridge.open).toBe(0);
  });

  it("refuses a lease whose user could pass for one of ssh's options", async () => {
    const hostile = async (): Promise<SshLease> => ({
      url: bridge.url,
      headers: {},
      user: '-oProxyCommand=touch /tmp/pwned',
      expiresAt: null,
    });
    await expect(open({ lease: hostile })).rejects.toThrow("The sandbox's SSH user isn't a valid login name.");
  });

  it("reports a sandbox whose image has no SSH as the Platform's error", async () => {
    await expect(open()).rejects.toMatchObject({ status: 501, code: 'ssh_unsupported' });
    expect(server.sandboxes.state.sshLeases).toEqual([{ sandboxId, publicKey: key.publicKey }]);
  });
});
