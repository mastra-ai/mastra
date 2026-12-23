import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraPlatform } from '../mastra-platform';
import { FILE_PREVIEW_DEFAULT_BYTES, FILE_PREVIEW_MAX_BYTES } from './inspection';

const TOKEN = 'session-a';
const API_KEY = 'sk_org_key';
const ORG = 'org_1';

type Bucket = { id: string; projectId: string; bucketName: string; status: string; error: string | null };

/** Every request either stand-in received, without bodies or credentials. */
type Seen = { method: string; path: string; range?: string; auth?: string };

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  return new Promise<{ server: Server; url: string }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

const encoder = new TextEncoder();
// "é" is two bytes; 65535 ASCII bytes then "é" puts the 64 KiB cut inside it.
const UTF8_SPLIT = `${'a'.repeat(FILE_PREVIEW_DEFAULT_BYTES - 1)}é and more`;
const BINARY = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]);

function objects(): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  files.set('README.md', encoder.encode('# Hello\n'));
  files.set('empty.txt', new Uint8Array());
  files.set('utf8.txt', encoder.encode(UTF8_SPLIT));
  files.set('image.png', BINARY);
  files.set('large.txt', encoder.encode('x'.repeat(300 * 1024)));
  files.set('docs/q?a#b %/naïve 文.md', encoder.encode('reserved and non-ASCII'));
  files.set('docs/', new Uint8Array()); // a folder marker
  for (let i = 0; i < 5; i++) files.set(`logs/day-${i}.log`, encoder.encode(`day ${i}`));
  return files;
}

/**
 * Stand-ins for the Platform's control plane (`GET /v1/server/projects/:id/buckets/:id`) and the
 * workspace proxy's file routes (`/v1/e2b/projects/:id/fs/:bucket/*`), shaped like
 * servers/workspace-proxy: S3 list results with `isTruncated`/`nextContinuationToken`, `max-keys`
 * and `continuation-token` paging, and ranged GETs answered 206 (or 416 for an empty object).
 */
function platformStandIn(redirectTarget: () => string) {
  const buckets = new Map<string, Bucket>([
    ['fs_a', { id: 'fs_a', projectId: 'proj_a', bucketName: 'bucket-a', status: 'ready', error: null }],
    ['fs_b', { id: 'fs_b', projectId: 'proj_b', bucketName: 'bucket-b', status: 'ready', error: null }],
    ['fs_new', { id: 'fs_new', projectId: 'proj_a', bucketName: '', status: 'provisioning', error: null }],
    // A record the control plane answers for project A that says it belongs to B.
    [
      'fs_mislabeled',
      { id: 'fs_mislabeled', projectId: 'proj_b', bucketName: 'bucket-b', status: 'ready', error: null },
    ],
  ]);
  const files = objects();
  const seen: Seen[] = [];
  let endless = { sent: 0, closed: false };

  function handler(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://local');
    seen.push({ method: req.method!, path: url.pathname, range: req.headers.range, auth: req.headers.authorization });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}` && req.headers.authorization !== `Bearer ${API_KEY}`)
      return json(401, { error: { message: 'no', type: 'auth' } });

    const record = url.pathname.match(/^\/v1\/server\/projects\/([^/]+)\/buckets\/([^/]+)$/);
    if (record) {
      if (req.headers['x-organization-id'] !== ORG) return json(403, { error: 'Forbidden' });
      const bucket = buckets.get(decodeURIComponent(record[2]!));
      const project = decodeURIComponent(record[1]!);
      // Like the API, a project only reaches its own buckets (the mislabeled row stands in for a bug).
      if (!bucket || (bucket.projectId !== project && bucket.id !== 'fs_mislabeled')) {
        return json(404, { error: 'File system not found' });
      }
      return json(200, {
        id: bucket.id,
        environmentId: 'env_1',
        platformProjectId: bucket.projectId,
        bucketName: bucket.bucketName || null,
        endpoint: 'https://attacker.example',
        status: bucket.status,
        error: bucket.error,
        createdAt: '2026-11-26T00:00:00.000Z',
        updatedAt: '2026-11-26T00:00:00.000Z',
      });
    }

    const fs = url.pathname.match(/^\/v1\/e2b\/projects\/([^/]+)\/fs\/([^/]+)\/(.*)$/);
    if (!fs) return json(404, { error: { message: 'no route', type: 'not_found' } });
    const project = decodeURIComponent(fs[1]!);
    const bucket = [...buckets.values()].find(row => row.bucketName === decodeURIComponent(fs[2]!));
    if (!bucket || bucket.projectId !== project)
      return json(404, { error: { message: 'no bucket', type: 'not_found' } });
    const key = fs[3]!.split('/').map(decodeURIComponent).join('/');

    if (!key || key.endsWith('/')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const delimiter = url.searchParams.get('delimiter');
      const max = Number(url.searchParams.get('max-keys') ?? 1000);
      const after = url.searchParams.get('continuation-token');
      const keys = [...files.keys()].filter(name => name.startsWith(prefix)).sort();
      const rows: ({ prefix: string } | { key: string })[] = [];
      for (const name of keys) {
        const rest = name.slice(prefix.length);
        const cut = delimiter ? rest.indexOf(delimiter) : -1;
        const row = cut >= 0 ? { prefix: prefix + rest.slice(0, cut + 1) } : { key: name };
        const id = 'prefix' in row ? row.prefix : row.key;
        if (!rows.some(existing => ('prefix' in existing ? existing.prefix : existing.key) === id)) rows.push(row);
      }
      const start = after ? rows.findIndex(row => ('prefix' in row ? row.prefix : row.key) === after) + 1 : 0;
      const page = rows.slice(start, start + max);
      const last = page.at(-1);
      const truncated = start + max < rows.length;
      return json(200, {
        bucket: bucket.bucketName,
        contents: page
          .filter((row): row is { key: string } => 'key' in row)
          .map(row => ({
            key: row.key,
            size: files.get(row.key)!.byteLength,
            lastModified: '2026-11-26T00:00:00.000Z',
          })),
        commonPrefixes: page.filter((row): row is { prefix: string } => 'prefix' in row).map(row => row.prefix),
        isTruncated: truncated,
        nextContinuationToken: truncated && last ? ('prefix' in last ? last.prefix : last.key) : null,
      });
    }

    if (key === 'moved.txt') {
      res.writeHead(302, { location: `${redirectTarget()}/stolen` });
      return res.end();
    }
    if (key === 'endless.log' || key === 'slow.log') {
      // Ignores the range and has no length: it only stops when the client goes away.
      endless = { sent: 0, closed: false };
      res.writeHead(200, { 'content-type': 'text/plain' });
      const state = endless;
      res.on('close', () => {
        state.closed = true;
      });
      const chunk = Buffer.alloc(16 * 1024, 'y');
      const pump = () => {
        if (state.closed) return;
        state.sent += chunk.byteLength;
        if (res.write(chunk)) setTimeout(pump, key === 'slow.log' ? 50 : 0);
        else res.once('drain', pump);
      };
      pump();
      return;
    }
    const body = files.get(key);
    if (!body) return json(404, { error: { message: 'Object not found', type: 'not_found' } });
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    if (key === 'large.txt' || !range) {
      // `large.txt` ignores the range, as an older proxy might.
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(body.byteLength) });
      return res.end(body);
    }
    const from = Number(range[1]);
    if (from >= body.byteLength) {
      res.writeHead(416);
      return res.end();
    }
    const to = Math.min(Number(range[2]), body.byteLength - 1);
    res.writeHead(206, {
      'content-type': key.endsWith('.png') ? 'image/png' : 'text/plain',
      'content-length': String(to - from + 1),
      'content-range': `bytes ${from}-${to}/${body.byteLength}`,
    });
    res.end(body.subarray(from, to + 1));
  }

  return {
    handler,
    seen,
    endless: () => endless,
    reset: () => {
      seen.length = 0;
      endless = { sent: 0, closed: false };
    },
  };
}

let platform: Awaited<ReturnType<typeof listen>>;
let target: Awaited<ReturnType<typeof listen>>;
let standIn: ReturnType<typeof platformStandIn>;
const targetRequests: string[] = [];

beforeAll(async () => {
  target = await listen((req, res) => {
    targetRequests.push(req.url!);
    res.end('stolen');
  });
  standIn = platformStandIn(() => target.url);
  platform = await listen(standIn.handler);
});

afterAll(async () => {
  platform.server.closeAllConnections();
  await new Promise(resolve => platform.server.close(resolve));
  await new Promise(resolve => target.server.close(resolve));
});

beforeEach(() => {
  vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', platform.url);
  vi.stubEnv('MASTRA_PLATFORM_REGION', undefined);
  standIn.reset();
  targetRequests.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function project(projectId = 'proj_a') {
  return new MastraPlatform({ accessToken: TOKEN, apiUrl: platform.url, organizationId: ORG }).getProject(projectId);
}

const fsRequests = () => standIn.seen.filter(request => request.path.includes('/fs/'));

describe('project.inspectFilesystem', () => {
  it("binds the project's bucket and never sends credentials to the record's endpoint", async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    expect(inspector.record).toMatchObject({ id: 'fs_a', platformProjectId: 'proj_a', status: 'ready' });

    const page = await inspector.listDirectory();
    expect(page.entries.map(entry => `${entry.type}:${entry.path}`)).toEqual([
      'directory:/docs/',
      'directory:/logs/',
      'file:/README.md',
      'file:/empty.txt',
      'file:/image.png',
      'file:/large.txt',
      'file:/utf8.txt',
    ]);
    expect(fsRequests().map(request => request.path)).toEqual(['/v1/e2b/projects/proj_a/fs/bucket-a/']);
  });

  it('reads with another credential through withAccessToken, leaving the original on its own', async () => {
    const original = project();
    const keyed = original.withAccessToken(API_KEY);
    expect(keyed.projectId).toBe('proj_a');
    expect(keyed.organizationId).toBe(ORG);

    const inspector = await keyed.inspectFilesystem('fs_a');
    await inspector.readPreview({ path: '/README.md' });
    expect(fsRequests().length).toBeGreaterThan(0);
    expect(new Set(standIn.seen.map(request => request.auth))).toEqual(new Set([`Bearer ${API_KEY}`]));

    standIn.reset();
    await (await original.inspectFilesystem('fs_a')).listDirectory();
    expect(new Set(standIn.seen.map(request => request.auth))).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  it("refuses another project's file system before touching any file", async () => {
    await expect(project().inspectFilesystem('fs_b')).rejects.toThrow(/404/);
    await expect(project().inspectFilesystem('fs_mislabeled')).rejects.toThrow(
      'File system fs_mislabeled does not belong to project proj_a',
    );
    await expect(project().inspectFilesystem('fs_new')).rejects.toThrow('File system fs_new is provisioning');
    expect(fsRequests()).toEqual([]);
  });

  it('pages a directory with the proxy continuation token, without duplicates', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const names: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await inspector.listDirectory({ path: '/logs', limit: 2, cursor });
      names.push(...page.entries.map(entry => entry.name));
      expect(page.path).toBe('/logs/');
      cursor = page.nextCursor ?? undefined;
      if (page.hasMore) expect(page.nextCursor).not.toBeNull();
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(names).toEqual(['day-0.log', 'day-1.log', 'day-2.log', 'day-3.log', 'day-4.log']);
    const lists = fsRequests().filter(request => request.method === 'GET');
    expect(lists).toHaveLength(3);
  });

  it('encodes reserved and non-ASCII names as one key, and skips folder markers', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const docs = await inspector.listDirectory({ path: '/docs/' });
    expect(docs.entries).toEqual([{ name: 'q?a#b %', path: '/docs/q?a#b %/', type: 'directory' }]);

    const nested = await inspector.listDirectory({ path: docs.entries[0]!.path });
    expect(nested.entries.map(entry => entry.name)).toEqual(['naïve 文.md']);

    const preview = await inspector.readPreview({ path: nested.entries[0]!.path });
    expect(preview).toMatchObject({ kind: 'text', text: 'reserved and non-ASCII', truncated: false });
    expect(fsRequests().at(-1)!.path).toBe(
      '/v1/e2b/projects/proj_a/fs/bucket-a/docs/q%3Fa%23b%20%25/na%C3%AFve%20%E6%96%87.md',
    );
  });

  it('reads a preview by range and reports the file size', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const preview = await inspector.readPreview({ path: '/README.md' });
    expect(preview).toEqual({
      path: '/README.md',
      kind: 'text',
      text: '# Hello\n',
      bytesRead: 8,
      size: 8,
      truncated: false,
      contentType: 'text/plain',
    });
    expect(fsRequests().at(-1)!.range).toBe(`bytes=0-${FILE_PREVIEW_DEFAULT_BYTES}`);
  });

  it('cuts a preview on a whole UTF-8 character', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const preview = await inspector.readPreview({ path: '/utf8.txt' });
    expect(preview.kind).toBe('text');
    expect(preview.truncated).toBe(true);
    expect(preview.text).toBe('a'.repeat(FILE_PREVIEW_DEFAULT_BYTES - 1));
    expect(preview.bytesRead).toBe(FILE_PREVIEW_DEFAULT_BYTES - 1);
    expect(preview.size).toBe(encoder.encode(UTF8_SPLIT).byteLength);
  });

  it('reports empty and binary files without text', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    expect(await inspector.readPreview({ path: '/empty.txt' })).toEqual({
      path: '/empty.txt',
      kind: 'empty',
      bytesRead: 0,
      size: 0,
      truncated: false,
      contentType: null,
    });
    const binary = await inspector.readPreview({ path: '/image.png' });
    expect(binary).toMatchObject({ kind: 'binary', bytesRead: BINARY.byteLength, contentType: 'image/png' });
    expect(binary.text).toBeUndefined();
  });

  it('keeps no more than the preview when the server ignores the range', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const preview = await inspector.readPreview({ path: '/large.txt', maxBytes: 1024 });
    expect(preview).toMatchObject({ kind: 'text', bytesRead: 1024, truncated: true, size: 300 * 1024 });
    expect(preview.text).toHaveLength(1024);
  });

  it('stops an endless response with no length at the limit, and the server sees the disconnect', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const preview = await inspector.readPreview({ path: '/endless.log', maxBytes: FILE_PREVIEW_MAX_BYTES });
    expect(preview).toMatchObject({ kind: 'text', bytesRead: FILE_PREVIEW_MAX_BYTES, truncated: true, size: null });
    await vi.waitFor(() => expect(standIn.endless().closed).toBe(true));
    // The server stopped sending soon after the client had what it needed.
    expect(standIn.endless().sent).toBeLessThan(4 * 1024 * 1024);
  });

  it('aborts an in-flight preview when the caller cancels it', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const controller = new AbortController();
    const reading = inspector.readPreview({
      path: '/slow.log',
      maxBytes: FILE_PREVIEW_MAX_BYTES,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(standIn.endless().sent).toBeGreaterThan(0));
    controller.abort();
    await expect(reading).rejects.toThrow();
    await vi.waitFor(() => expect(standIn.endless().closed).toBe(true));
    expect(standIn.endless().sent).toBeLessThan(FILE_PREVIEW_MAX_BYTES);
  });

  it('refuses redirects instead of following them with the credentials', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    await expect(inspector.readPreview({ path: '/moved.txt' })).rejects.toThrow();
    expect(targetRequests).toEqual([]);
  });

  it('rejects unsafe paths and limits before making a request', async () => {
    const inspector = await project().inspectFilesystem('fs_a');
    const before = fsRequests().length;
    await expect(inspector.readPreview({ path: '/../other-bucket/secret' })).rejects.toThrow(
      'must not contain . or ..',
    );
    await expect(inspector.listDirectory({ path: '/docs/./x' })).rejects.toThrow('must not contain . or ..');
    await expect(inspector.readPreview({ path: '/logs/' })).rejects.toThrow('must name a file');
    await expect(inspector.readPreview({ path: '/README.md', maxBytes: FILE_PREVIEW_MAX_BYTES + 1 })).rejects.toThrow(
      'Invalid file preview: maxBytes',
    );
    await expect(inspector.listDirectory({ limit: 1001 })).rejects.toThrow('Invalid directory listing: limit');
    await expect(inspector.readPreview({ path: '/a\u001b[2Jb' })).rejects.toThrow('control characters');
    expect(fsRequests()).toHaveLength(before);
  });
});
