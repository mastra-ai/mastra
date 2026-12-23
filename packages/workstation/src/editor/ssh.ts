import { execFile } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import type { EditorConnect } from './editor-session.js';

/** SSH access to a sandbox over a WebSocket tunnel, as `@mastra/platform`'s `createSshLease` returns it. */
export interface SshLease {
  url: string;
  /** Handshake headers. A credential: never log, persist or put on a command line. */
  headers: Record<string, string>;
  user: string;
  expiresAt: string | null;
}

export interface SshKey {
  /** The private key file; only `ssh` reads it. */
  path: string;
  /** The OpenSSH public key line. */
  publicKey: string;
}

const KEY_FILE = 'id_ed25519';
/** A lease this close to expiring is replaced before connecting. */
const EXPIRY_MARGIN_MS = 30_000;
/** How long a refused handshake waits before the lease is replaced. */
const OPEN_TIMEOUT_MS = 15_000;
/** Above this much unsent data, reading from ssh pauses until the tunnel drains. */
const HIGH_WATER_BYTES = 1 << 20;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(file, args, (error, stdout, stderr) =>
      error ? reject(new Error(`${file} failed: ${String(stderr).trim() || error.message}`)) : resolve(String(stdout)),
    ),
  );
}

/**
 * The install's SSH key in `dir`, generated on first use. The private half never leaves the file:
 * only `ssh` reads it, and the public half is derived with `ssh-keygen -y`.
 */
export async function ensureSshKey(dir: string): Promise<SshKey> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, KEY_FILE);
  const present = await stat(path).then(
    () => true,
    () => false,
  );
  if (!present) {
    // Generated aside and linked in, so two Workstations starting at once keep one key between them.
    const staging = await mkdtemp(join(dir, '.key-'));
    try {
      await run('ssh-keygen', [
        '-q',
        '-t',
        'ed25519',
        '-N',
        '',
        '-C',
        'mastra-workstation',
        '-f',
        join(staging, KEY_FILE),
      ]);
      await link(join(staging, KEY_FILE), path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  // ssh refuses a key others can read.
  await chmod(path, 0o600);
  const publicKey = (await run('ssh-keygen', ['-y', '-f', path])).trim();
  return { path, publicKey };
}

/** A lease's SSH user ends up in ssh's arguments, so anything that could read as an option is refused. */
const SSH_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;

function expired(lease: SshLease): boolean {
  return lease.expiresAt !== null && Date.parse(lease.expiresAt) - Date.now() < EXPIRY_MARGIN_MS;
}

/** Node's WebSocket also takes handshake headers, which the DOM typing of it doesn't know. */
const NodeWebSocket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;

function openTunnel(lease: SshLease, signal: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('The SSH connection was closed.'));
    const socket = new NodeWebSocket(lease.url, { headers: lease.headers });
    socket.binaryType = 'arraybuffer';
    const stop = () => {
      clearTimeout(timer);
      socket.close();
      reject(new Error('The SSH connection was closed.'));
    };
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      socket.close();
      reject(new Error("The sandbox's SSH tunnel didn't open."));
    }, OPEN_TIMEOUT_MS);
    socket.onopen = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      socket.onerror = null;
      resolve(socket);
    };
    // The handshake's status isn't exposed; a refused token and an unreachable sandbox look the same.
    socket.onerror = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(new Error('The sandbox refused the SSH tunnel.'));
    };
  });
}

function pipe(local: Socket, tunnel: WebSocket): void {
  const close = () => {
    local.destroy();
    if (tunnel.readyState === WebSocket.OPEN || tunnel.readyState === WebSocket.CONNECTING) tunnel.close();
  };
  tunnel.onmessage = event => local.write(Buffer.from(event.data as ArrayBuffer));
  tunnel.onclose = () => local.end();
  tunnel.onerror = close;
  local.on('data', data => {
    tunnel.send(data);
    if (tunnel.bufferedAmount > HIGH_WATER_BYTES) {
      local.pause();
      const drain = setInterval(() => {
        if (tunnel.readyState !== WebSocket.OPEN || tunnel.bufferedAmount <= HIGH_WATER_BYTES / 2) {
          clearInterval(drain);
          local.resume();
        }
      }, 10);
    }
  });
  local.on('close', close);
  local.on('error', close);
}

export interface SshConnectOptions {
  key: SshKey;
  /** Mints a lease for the key; called again for a fresh one when a lease is refused or near expiry. */
  lease(publicKey: string, signal?: AbortSignal): Promise<SshLease>;
  /** Host keys the Workstation has seen, kept apart from `~/.ssh/known_hosts`. */
  knownHosts: string;
  /** Names the sandbox's host key in `knownHosts`, since every tunnel lands on 127.0.0.1. */
  hostAlias: string;
  /** Run instead of a login shell, through the sandbox user's shell. */
  command?: string;
  /** False runs without a terminal (`-T`), for a command that reads data on stdin; true by default. */
  tty?: boolean;
  signal?: AbortSignal;
}

/** An `ssh` invocation through a loopback tunnel; spawn it under a PTY. */
export interface SshConnection {
  file: 'ssh';
  args: string[];
  /** Why the tunnel failed, if it did; ssh itself only sees a closed connection. */
  readonly failure: string | undefined;
  /** Closes the tunnel, which ends the ssh session. */
  close(): void;
}

/**
 * A path as one value of an ssh option, which ssh would otherwise split on spaces (home directories
 * can have them) and expand `%` tokens in.
 */
function sshPath(path: string): string {
  return `"${path.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
}

/**
 * Leases SSH access and opens a one-connection loopback listener that carries it over the lease's
 * WebSocket, so the credential stays in this process: off ssh's command line and out of any shell.
 * A refused or expiring lease is replaced once, then the connection fails.
 */
export async function connectSsh(options: SshConnectOptions): Promise<SshConnection> {
  let lease = await options.lease(options.key.publicKey, options.signal);
  if (!SSH_USER.test(lease.user)) throw new Error(`The sandbox's SSH user isn't a valid login name.`);
  const user = lease.user;
  let failure: string | undefined;
  const tunnels = new Set<WebSocket>();
  // Closing reaches a tunnel still opening, and ssh's side of it, as well as open ones.
  const closing = new AbortController();
  const leaseSignal = options.signal ? AbortSignal.any([options.signal, closing.signal]) : closing.signal;
  const locals = new Set<Socket>();

  const server = createServer({ pauseOnConnect: true }, async local => {
    // ssh is the only client; nothing else gets a second connection.
    server.close();
    locals.add(local);
    local.once('close', () => locals.delete(local));
    try {
      let tunnel: WebSocket;
      try {
        if (expired(lease)) lease = await options.lease(options.key.publicKey, leaseSignal);
        tunnel = await openTunnel(lease, closing.signal);
      } catch (error) {
        if (closing.signal.aborted) throw error;
        lease = await options.lease(options.key.publicKey, leaseSignal);
        tunnel = await openTunnel(lease, closing.signal);
      }
      if (closing.signal.aborted) {
        tunnel.close();
        local.destroy();
        return;
      }
      tunnels.add(tunnel);
      tunnel.addEventListener('close', () => tunnels.delete(tunnel));
      pipe(local, tunnel);
      local.resume();
    } catch (error) {
      // Our own close isn't a failure to report.
      if (!closing.signal.aborted) failure = error instanceof Error ? error.message : String(error);
      local.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const close = () => {
    options.signal?.removeEventListener('abort', close);
    closing.abort();
    server.close();
    for (const tunnel of tunnels) tunnel.close();
    tunnels.clear();
    for (const local of locals) local.destroy();
  };
  if (options.signal?.aborted) {
    close();
    throw new Error('The SSH connection was closed.');
  }
  options.signal?.addEventListener('abort', close, { once: true });

  const args = [
    '-F',
    'none',
    '-o',
    'BatchMode=yes',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `IdentityFile=${sshPath(options.key.path)}`,
    '-o',
    `UserKnownHostsFile=${sshPath(options.knownHosts)}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `HostKeyAlias=${options.hostAlias}`,
    '-o',
    'LogLevel=ERROR',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-p',
    String(port),
    options.tty === false ? '-T' : '-t',
    `${user}@127.0.0.1`,
    ...(options.command ? [options.command] : []),
  ];
  return {
    file: 'ssh',
    args,
    get failure() {
      return failure;
    },
    close,
  };
}

/**
 * The editor's connection to a sandbox: `ssh` with the install's key from `dir`, over a lease the
 * Platform mints for it. Host keys go to `dir/known_hosts`, one alias per sandbox.
 */
export function sshEditorConnect(options: {
  dir: string;
  lease(sandboxId: string, publicKey: string, signal?: AbortSignal): Promise<SshLease>;
}): EditorConnect {
  return async ({ sandboxId, command, tty, signal }) =>
    connectSsh({
      key: await ensureSshKey(options.dir),
      lease: (publicKey, leaseSignal) => options.lease(sandboxId, publicKey, leaseSignal),
      knownHosts: join(options.dir, 'known_hosts'),
      hostAlias: `mastra-sandbox-${sandboxId}`,
      command,
      ...(tty === false ? { tty } : {}),
      ...(signal ? { signal } : {}),
    });
}
