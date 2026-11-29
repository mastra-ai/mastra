/**
 * Real-server regression tests for dotted Studio routes (#30296).
 *
 * Hard loads of client-side Studio routes whose segments contain a dot (for
 * example `/agents/lead.agent`) used to skip the SPA fallback and 404, because
 * the deployer catch-all treated *any* request path containing a dot as a
 * static file. These tests boot a real `@hono/node-server` instance so both the
 * catch-all and `@hono/node-server/serve-static` participate, then assert that
 * dotted Studio routes serve the shell while real static files and missing
 * assets keep their existing behavior.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Mastra } from '@mastra/core/mastra';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHonoServer } from '../index';

const SHELL_MARKER = 'data-mastra-studio-shell';
const BUNDLE_MARKER = 'console.log("studio-shell-bundle");';

let studioPath: string;

const startServer = async (app: Awaited<ReturnType<typeof createHonoServer>>) => {
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected the test server to bind to a TCP port');
  }
  return { server, port: address.port };
};

const get = async (port: number, path: string) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    text: await res.text(),
  };
};

const createStudioApp = (studioBase: string) =>
  createHonoServer(new Mastra({ server: { studioBase } }), { tools: {}, studio: true });

beforeAll(async () => {
  studioPath = await mkdtemp(join(tmpdir(), 'mastra-dotted-routes-'));
  await mkdir(join(studioPath, 'assets', 'nested'), { recursive: true });
  await mkdir(join(studioPath, 'fonts'), { recursive: true });
  await mkdir(join(studioPath, 'data'), { recursive: true });
  await writeFile(
    join(studioPath, 'index.html'),
    `<!DOCTYPE html>
<html>
<head>
  <base href="%%MASTRA_STUDIO_BASE_PATH%%/" />
  <link rel="icon" href="./favicon.ico" />
  <script type="module" crossorigin src="./assets/index-abc123.js"></script>
  <link rel="stylesheet" crossorigin href="./assets/style-xyz789.css" />
</head>
<body>
  <div id="root" ${SHELL_MARKER}></div>
  <script>
    window.MASTRA_DEV_SERVER_INSTANCE_ID = '%%MASTRA_DEV_SERVER_INSTANCE_ID%%';
    window.MASTRA_STUDIO_BASE_PATH = '%%MASTRA_STUDIO_BASE_PATH%%';
  </script>
</body>
</html>`,
  );
  await Promise.all([
    writeFile(join(studioPath, 'assets', 'index-abc123.js'), BUNDLE_MARKER),
    writeFile(join(studioPath, 'assets', 'style-xyz789.css'), 'body{color:#000}'),
    writeFile(join(studioPath, 'assets', 'nested', 'chunk-def456.js'), 'export const chunk = true;'),
    writeFile(join(studioPath, 'fonts', 'ui.css'), '@font-face{font-family:ui}'),
    writeFile(join(studioPath, 'data', 'robots'), 'User-agent: *'),
    writeFile(join(studioPath, 'mastra-dark-tile.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    writeFile(join(studioPath, 'routes-manifest.json'), '{"routes":[]}'),
  ]);
  vi.stubEnv('MASTRA_STUDIO_PATH', studioPath);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(studioPath, { recursive: true, force: true });
});

const expectShell = async (port: number, path: string) => {
  const res = await get(port, path);
  expect(res.status).toBe(200);
  expect(res.contentType).toContain('text/html');
  expect(res.text).toContain(SHELL_MARKER);
};

const expectMissing = async (port: number, path: string) => {
  const res = await get(port, path);
  expect(res.status).toBe(404);
  expect(res.text).not.toContain(SHELL_MARKER);
};

describe('dotted Studio routes at the root', () => {
  let server: ReturnType<typeof serve>;
  let port: number;

  beforeAll(async () => {
    ({ server, port } = await startServer(await createStudioApp('/')));
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it.each([
    '/agents/lead.agent',
    '/agents/lead.agent/threads',
    '/agents/lead.agent/chat/thread.2024.01',
    '/workflows/billing.v2/graph',
  ])('serves the shell for the dotted deep link %s', async path => {
    await expectShell(port, path);
  });

  it.each(['/agents/anything', '/', '/index.html', '/docs.html'])(
    'keeps serving the shell for the control route %s',
    async path => {
      await expectShell(port, path);
    },
  );

  it('serves existing nested assets with their real bodies', async () => {
    const bundle = await get(port, '/assets/index-abc123.js');
    expect(bundle.status).toBe(200);
    expect(bundle.contentType).toContain('javascript');
    expect(bundle.text).toContain(BUNDLE_MARKER);

    const css = await get(port, '/assets/style-xyz789.css');
    expect(css.status).toBe(200);
    expect(css.contentType).toContain('css');
    expect(css.text).toContain('body{color:#000}');

    const nested = await get(port, '/assets/nested/chunk-def456.js');
    expect(nested.status).toBe(200);
    expect(nested.contentType).toContain('javascript');
    expect(nested.text).toContain('chunk = true');
  });

  it('serves top-level static files with their real bodies', async () => {
    const svg = await get(port, '/mastra-dark-tile.svg');
    expect(svg.status).toBe(200);
    expect(svg.contentType).toContain('svg');
    expect(svg.text).toContain('<svg');

    const manifest = await get(port, '/routes-manifest.json');
    expect(manifest.status).toBe(200);
    expect(manifest.contentType).toContain('json');
    expect(manifest.text).toContain('"routes"');
  });

  it('serves a nested static file that lives outside /assets/', async () => {
    const css = await get(port, '/fonts/ui.css');
    expect(css.status).toBe(200);
    expect(css.contentType).toContain('css');
    expect(css.text).toContain('font-family:ui');
    expect(css.text).not.toContain(SHELL_MARKER);
  });

  it('serves an extension-less nested file via the filesystem fallback', async () => {
    const robots = await get(port, '/data/robots');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).not.toContain(SHELL_MARKER);
  });

  it.each([
    '/assets/missing-chunk.js',
    '/assets/nested/missing.css',
    '/fonts/missing.css',
    '/favicon.ico',
    '/.well-known/appspecific/com.chrome.devtools.json',
  ])('still 404s the missing static path %s without the shell', async path => {
    await expectMissing(port, path);
  });

  it('serves the shell for a deeply nested dotted path', async () => {
    const deep = `/agents/${Array.from({ length: 100 }, (_, i) => `segment.v${i}`).join('/')}`;
    await expectShell(port, deep);
  });
});

describe('dotted Studio routes under a custom base path', () => {
  let server: ReturnType<typeof serve>;
  let port: number;

  beforeAll(async () => {
    ({ server, port } = await startServer(await createStudioApp('/studio')));
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it.each([
    '/studio/agents/lead.agent',
    '/studio/agents/lead.agent/threads',
    '/studio/agents/lead.agent/chat/thread.2024.01',
    '/studio/workflows/billing.v2/graph',
  ])('serves the shell for the prefixed dotted deep link %s', async path => {
    await expectShell(port, path);
  });

  it('serves existing prefixed assets and top-level files', async () => {
    const bundle = await get(port, '/studio/assets/index-abc123.js');
    expect(bundle.status).toBe(200);
    expect(bundle.contentType).toContain('javascript');
    expect(bundle.text).toContain(BUNDLE_MARKER);

    const svg = await get(port, '/studio/mastra-dark-tile.svg');
    expect(svg.status).toBe(200);
    expect(svg.contentType).toContain('svg');
  });

  it('serves a prefixed nested static file outside /assets/', async () => {
    const css = await get(port, '/studio/fonts/ui.css');
    expect(css.status).toBe(200);
    expect(css.contentType).toContain('css');
    expect(css.text).toContain('font-family:ui');
    expect(css.text).not.toContain(SHELL_MARKER);
  });

  it('serves a prefixed extension-less nested file via the filesystem fallback', async () => {
    const robots = await get(port, '/studio/data/robots');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).not.toContain(SHELL_MARKER);
  });

  it.each(['/studio/assets/missing-chunk.js', '/studio/fonts/missing.css', '/studio/favicon.ico'])(
    'still 404s the prefixed missing static path %s without the shell',
    async path => {
      await expectMissing(port, path);
    },
  );

  it('keeps unprefixed dotted paths outside Studio', async () => {
    await expectMissing(port, '/agents/lead.agent');
    await expectMissing(port, '/api/not-a-route/lead.agent');
  });

  it('keeps the welcome behavior for a non-dotted outside route', async () => {
    const res = await get(port, '/agents/anything');
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/html');
    expect(res.text).not.toContain(SHELL_MARKER);
  });
});
