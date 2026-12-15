/** @license Mastra Enterprise License - see ee/LICENSE */
import { once } from 'node:events';
import { createServer as httpsServer } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createServer } from 'node:tls';
import type { TLSSocket, SecureContextOptions } from 'node:tls';
import type { Vault } from '@internal/auth/vault';

type Certificate = Required<Pick<SecureContextOptions, 'key' | 'cert'>>;

async function read(socket: TLSSocket, size: number): Promise<Buffer> {
  if (!size) throw new Error('Empty field');
  for (;;) {
    const data = socket.read(size);
    if (data) return data;
    if (socket.destroyed || socket.readableEnded) throw new Error('Closed');
    await once(socket, 'readable');
  }
}

const hop = new Set([
  'connection',
  'expect',
  'upgrade',
  'proxy-authorization',
  'proxy-authenticate',
  'transfer-encoding',
  'te',
  'trailer',
  'keep-alive',
  'proxy-connection',
  'host',
  'content-length',
]);

/** TLS-only sandbox listener. The operator provisions certificates for each permitted destination. */
export function createVaultForwardProxy({
  vault,
  tls,
  destinations,
}: {
  vault: Vault;
  tls: Certificate;
  destinations: ReadonlyMap<string, Certificate>;
}) {
  async function handle(socket: TLSSocket) {
    const first = (await read(socket, 1))[0];
    if (first !== 5 && first !== 0x43) return socket.destroy();
    const socks = first === 5;
    let user: string, token: string, host: string;
    if (socks) {
      const methods = await read(socket, (await read(socket, 1))[0]!);
      if (!methods.includes(2)) return socket.end(Buffer.from([5, 255]));
      socket.write(Buffer.from([5, 2]));
      if ((await read(socket, 1))[0] !== 1) return socket.destroy();
      const field = async () => (await read(socket, (await read(socket, 1))[0]!)).toString();
      user = await field();
      token = await field();
      socket.write(Buffer.from([1, 0]));
      if (!(await read(socket, 4)).equals(Buffer.from([5, 1, 0, 3]))) return socket.destroy();
      host = await field();
      if ((await read(socket, 2)).readUInt16BE() !== 443) return socket.destroy();
    } else {
      let headers = 'C';
      while (!headers.endsWith('\r\n\r\n')) {
        if (headers.length >= 8192) return socket.destroy();
        headers += (await read(socket, 1)).toString('latin1');
      }
      const target = /^CONNECT ([a-z0-9.-]+):443 HTTP\/1\.[01]\r\n/.exec(headers);
      const auth = /\r\nproxy-authorization: Basic ([a-z0-9+/=]+)\r\n/i.exec(headers);
      if (!target || !auth)
        return socket.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Vault"\r\n\r\n',
        );
      host = target[1]!;
      const credentials = Buffer.from(auth[1]!, 'base64').toString();
      user = credentials.slice(0, credentials.indexOf(':'));
      token = credentials.slice(credentials.indexOf(':') + 1);
    }
    const cert = destinations.get(host);
    const deny = () =>
      socket.end(socks ? Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]) : 'HTTP/1.1 403 Forbidden\r\n\r\n');
    if (!cert || !/^[a-z0-9.-]+$/.test(host) || new URL(`https://${host}`).hostname !== host) return deny();
    const decision = await vault.check({ token, request: { method: 'GET', url: new URL(`https://${host}`) } });
    if (
      !decision.ok ||
      decision.session.metadata?.vaultTarget !== 'sandbox' ||
      decision.session.metadata.vaultBindingId !== user
    )
      return deny();
    const server = httpsServer({ key: cert.key, cert: cert.cert, handshakeTimeout: 10000 }, (req, res) => {
      const forward = async () => {
        if (!req.url?.startsWith('/') || ![host, `${host}:443`].includes(req.headers.host ?? '') || req.headers.upgrade)
          return res.writeHead(400).end();
        const url = new URL(`https://${host}${req.url}`);
        if (url.host !== host) return res.writeHead(400).end();
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers))
          if (value && !hop.has(name) && name !== 'authorization' && name !== 'cookie')
            headers.set(name, String(value));
        const init: RequestInit & { duplex: 'half' } = { method: req.method, headers, duplex: 'half' };
        if (req.method !== 'GET' && req.method !== 'HEAD')
          init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        const response = await vault.fetch({ token, request: new Request(url, init) });
        res.statusCode = response.status;
        response.headers.forEach((value, name) => {
          if (!hop.has(name) && !['content-encoding', 'set-cookie'].includes(name)) res.setHeader(name, value);
        });
        if (response.body) await pipeline(response.body, res);
        else res.end();
      };
      forward().catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
    });
    server.maxRequestsPerSocket = 1;
    socket.write(socks ? Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]) : 'HTTP/1.1 200 Connection Established\r\n\r\n');
    server.emit('connection', socket);
  }
  return createServer({ key: tls.key, cert: tls.cert, handshakeTimeout: 10000 }, socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(30000, () => socket.destroy());
    handle(socket).catch(() => socket.destroy());
  });
}
