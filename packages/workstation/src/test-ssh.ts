import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

/** The header a lease's handshake carries, as E2B's traffic token does. */
export const TRAFFIC_HEADER = 'e2b-traffic-access-token';

/** One WebSocket frame for the client: unmasked, as a server sends. */
function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  if (length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  if (length < 65_536) return Buffer.concat([Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]), payload]);
  const head = Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  head[1] = 127;
  head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, payload]);
}

/** Splits masked client frames off `buffer`; returns the frames and whatever is left of a partial one. */
function readFrames(buffer: Buffer): { frames: { opcode: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { opcode: number; payload: Buffer }[] = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset]! & 15;
    let length = buffer[offset + 1]! & 127;
    let at = offset + 2;
    if (length === 126) {
      if (buffer.length < at + 2) break;
      length = buffer.readUInt16BE(at);
      at += 2;
    } else if (length === 127) {
      if (buffer.length < at + 8) break;
      length = Number(buffer.readBigUInt64BE(at));
      at += 8;
    }
    if (buffer.length < at + 4 + length) break;
    const mask = buffer.subarray(at, at + 4);
    const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
    for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
    frames.push({ opcode, payload });
    offset = at + 4 + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export interface SshBridgeFixture {
  /** The `ws://` URL a lease points at. */
  url: string;
  /** Mints a token the bridge accepts from now on, as a lease does. */
  mint(): string;
  /** Turns away the next `count` handshakes with 403, as an expired token is. */
  refuse(count: number): void;
  /** Handshakes seen, accepted or not, with the token each carried. */
  handshakes: { token: string | undefined; accepted: boolean }[];
  /** Tunnels currently open. */
  readonly open: number;
  /** Drops every open tunnel, as a sandbox that goes away does. */
  drop(): void;
  close(): Promise<void>;
}

/**
 * A stand-in for the sandbox's SSH sidecar (`websocat --binary ws-l:… tcp:127.0.0.1:22`): a WebSocket
 * server that carries binary frames to a TCP port. Handshakes need a token from `mint()`.
 */
export async function startSshBridge(target: () => number): Promise<SshBridgeFixture> {
  const tokens = new Set<string>();
  const tunnels = new Set<Socket>();
  const handshakes: SshBridgeFixture['handshakes'] = [];
  let refusals = 0;
  const server = createServer((_request, response) => response.writeHead(426).end());
  server.on('upgrade', (request: IncomingMessage, client: Socket) => {
    const token = request.headers[TRAFFIC_HEADER] as string | undefined;
    const accepted = !!token && tokens.has(token) && refusals === 0;
    handshakes.push({ token, accepted });
    if (!accepted) {
      if (refusals > 0) refusals--;
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    client.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const upstream = connect(target(), '127.0.0.1');
    tunnels.add(client);
    let pending: Buffer = Buffer.alloc(0);
    const close = () => {
      tunnels.delete(client);
      upstream.destroy();
      client.destroy();
    };
    upstream.on('data', data => client.write(frame(2, data)));
    upstream.on('close', () => {
      if (!client.destroyed) client.end(frame(8, Buffer.alloc(0)));
      tunnels.delete(client);
    });
    upstream.on('error', close);
    client.on('data', data => {
      const { frames, rest } = readFrames(Buffer.concat([pending, data]));
      pending = rest;
      for (const { opcode, payload } of frames) {
        if (opcode === 2 || opcode === 0) upstream.write(payload);
        else if (opcode === 9) client.write(frame(10, payload));
        else if (opcode === 8) close();
      }
    });
    client.on('close', close);
    client.on('error', close);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    mint() {
      const token = randomBytes(16).toString('hex');
      tokens.add(token);
      return token;
    },
    refuse(count) {
      refusals = count;
    },
    handshakes,
    get open() {
      return tunnels.size;
    },
    drop() {
      for (const tunnel of tunnels) tunnel.destroy();
      tunnels.clear();
    },
    async close() {
      for (const tunnel of tunnels) tunnel.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** A TCP server that echoes what it reads back, for tunnel tests without sshd. */
export async function startEcho(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createTcpServer(socket => socket.pipe(socket));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

export interface LocalSshd {
  port: number;
  /** The file sshd reads keys from; a lease adds the caller's key here. */
  authorizedKeys: string;
  /** The account sshd lets in: whoever runs the tests, since it runs unprivileged. */
  user: string;
  stop(): Promise<void>;
}

/**
 * A real sshd on loopback, run unprivileged as the current user, standing in for the sandbox's. Resolves
 * undefined with the reason when this machine can't run one (no sshd, or it won't start unprivileged).
 */
export async function startSshd(): Promise<LocalSshd | { unavailable: string }> {
  const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find(path => existsSync(path));
  if (!sshd) return { unavailable: 'no sshd binary in /usr/sbin or /usr/bin' };
  const dir = mkdtempSync(join(tmpdir(), 'workstation-sshd-'));
  const port = await new Promise<number>(resolve => {
    const probe = createTcpServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture-host', '-f', join(dir, 'host')]);
  const authorizedKeys = join(dir, 'authorized_keys');
  writeFileSync(authorizedKeys, '', { mode: 0o600 });
  writeFileSync(
    join(dir, 'sshd_config'),
    [
      'ListenAddress 127.0.0.1',
      `Port ${port}`,
      `HostKey ${join(dir, 'host')}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      'StrictModes no',
      'UsePAM no',
      'AuthenticationMethods publickey',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
    ].join('\n') + '\n',
  );
  const child: ChildProcess = spawn(sshd, ['-D', '-e', '-f', join(dir, 'sshd_config')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  child.stderr?.on('data', data => (log += String(data)));
  const ready = await new Promise<boolean>(resolve => {
    const deadline = Date.now() + 5_000;
    const attempt = () => {
      if (child.exitCode !== null) return resolve(false);
      const socket = connect(port, '127.0.0.1');
      socket.once('data', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 50);
      });
    };
    attempt();
  });
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  };
  if (!ready) {
    await stop();
    return { unavailable: `sshd wouldn't start unprivileged: ${log.trim().split('\n').at(-1) ?? 'no output'}` };
  }
  return { port, authorizedKeys, user: userInfo().username, stop };
}
