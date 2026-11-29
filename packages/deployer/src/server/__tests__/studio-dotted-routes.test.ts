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
import { join, relative } from 'node:path';
import { serve } from '@hono/node-server';
import { Mastra } from '@mastra/core/mastra';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHonoServer } from '../index';

const SHELL_MARKER = 'data-mastra-studio-shell';
const BUNDLE_MARKER = 'console.log("studio-shell-bundle");';
const OUTSIDE_MARKER = 'outside-studio-marker';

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
    // An extension that is not a known asset type, so only the filesystem
    // lookup — not any extension rule — can explain it being served.
    writeFile(join(studioPath, 'fonts', 'ui.custom'), '@font-face{font-family:custom}'),
    writeFile(join(studioPath, 'data', 'robots'), 'User-agent: *'),
    writeFile(join(studioPath, 'mastra-dark-tile.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    // The real Studio build ships this manifest as a top-level file; here it also
    // proves a real top-level JSON file keeps being served. The classifier does
    // not read it.
    writeFile(join(studioPath, 'routes-manifest.json'), JSON.stringify(['agents', 'workflows'])),
    // Sibling of the Studio build: reachable only by escaping it.
    writeFile(join(studioPath, '..', 'outside-studio.txt'), OUTSIDE_MARKER),
  ]);
  vi.stubEnv('MASTRA_STUDIO_PATH', studioPath);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(join(studioPath, '..', 'outside-studio.txt'), { force: true });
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
    '/agents/lead.agent/',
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
    expect(manifest.text).toContain('agents');
  });

  it('serves a nested static file that lives outside /assets/', async () => {
    const css = await get(port, '/fonts/ui.css');
    expect(css.status).toBe(200);
    expect(css.contentType).toContain('css');
    expect(css.text).toContain('font-family:ui');
    expect(css.text).not.toContain(SHELL_MARKER);
  });

  it('serves a nested file whose extension is not a known asset type', async () => {
    // `.custom` is deliberately not an asset extension, so a pass here can only
    // come from the filesystem lookup, never from an extension-based rule.
    const custom = await get(port, '/fonts/ui.custom');
    expect(custom.status).toBe(200);
    expect(custom.text).toContain('font-family:custom');
    expect(custom.text).not.toContain(SHELL_MARKER);
  });

  it('serves an extension-less nested file via the filesystem fallback', async () => {
    const robots = await get(port, '/data/robots');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).not.toContain(SHELL_MARKER);
  });

  it.each(['/agents/release.json', '/agents/report.csv', '/agents/list.v2.json/threads'])(
    'serves the shell for a dotted client link with a file-like last segment %s',
    async path => {
      await expectShell(port, path);
    },
  );

  it.each([
    '/fonts/missing.css',
    '/fonts/missing.dat',
    '/fonts/nested/missing.css',
    '/fonts/missing.css/',
    '/data/missing.dat',
  ])('still 404s the missing nested asset %s without the shell', async path => {
    // The build ships `fonts/` and `data/`, so a missing dotted path in them is an
    // asset, exactly as it was before the dotted-route fix — at any depth.
    await expectMissing(port, path);
  });

  it.each(['/nonexistent-dir/missing.css', '/data/missing', '/nonexistent-dir/plain'])(
    'serves the shell for a path with no file and no shipped directory behind it (%s)',
    async path => {
      // Nothing in the build could serve these: no such directory exists, and
      // non-dotted nested paths were always routes.
      await expectShell(port, path);
    },
  );

  it.each([
    '/assets/missing-chunk.js',
    '/assets/nested/missing.css',
    '/favicon.ico',
    '/.well-known/appspecific/com.chrome.devtools.json',
  ])('still 404s the missing static path %s without the shell', async path => {
    await expectMissing(port, path);
  });

  it.each(['/%2e%2e/outside-studio.txt', '/../outside-studio.txt', '/fonts/%2e%2e/%2e%2e/outside-studio.txt'])(
    'never serves a file outside the Studio root (%s)',
    async path => {
      const res = await get(port, path);
      expect(res.text).not.toContain(OUTSIDE_MARKER);
    },
  );

  it('serves the shell for a deeply nested dotted path', async () => {
    const deep = `/agents/${Array.from({ length: 100 }, (_, i) => `segment.v${i}`).join('/')}`;
    await expectShell(port, deep);
  }, 15_000);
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
    '/studio/agents/release.json',
    '/studio/agents/report.csv',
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

  it('serves a prefixed nested file whose extension is not a known asset type', async () => {
    const custom = await get(port, '/studio/fonts/ui.custom');
    expect(custom.status).toBe(200);
    expect(custom.text).toContain('font-family:custom');
    expect(custom.text).not.toContain(SHELL_MARKER);
  });

  it('serves a prefixed extension-less nested file via the filesystem fallback', async () => {
    const robots = await get(port, '/studio/data/robots');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).not.toContain(SHELL_MARKER);
  });

  it.each([
    '/studio/fonts/missing.css',
    '/studio/fonts/missing.dat',
    '/studio/fonts/nested/missing.css',
    '/studio/fonts/missing.css/',
    '/studio/data/missing.dat',
  ])('still 404s the prefixed missing nested asset %s without the shell', async path => {
    await expectMissing(port, path);
  });

  it('serves the shell for a prefixed path with no shipped directory behind it', async () => {
    await expectShell(port, '/studio/nonexistent-dir/missing.css');
    await expectShell(port, '/studio/data/missing');
  });

  it.each(['/studio/assets/missing-chunk.js', '/studio/favicon.ico'])(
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

describe('dotted Studio routes with a relative Studio root', () => {
  let server: ReturnType<typeof serve>;
  let port: number;

  beforeAll(async () => {
    // `MASTRA_STUDIO_PATH` is documented as a path and may be relative (e.g.
    // `studio`). The file lookup has to normalise it before its containment
    // check, or every nested file looks like it escapes the root and the shell
    // is served instead.
    vi.stubEnv('MASTRA_STUDIO_PATH', relative(process.cwd(), studioPath));
    ({ server, port } = await startServer(await createStudioApp('/')));
  });

  afterAll(async () => {
    vi.stubEnv('MASTRA_STUDIO_PATH', studioPath);
    await new Promise(resolve => server.close(resolve));
  });

  it('still serves nested files through the filesystem lookup', async () => {
    const custom = await get(port, '/fonts/ui.custom');
    expect(custom.status).toBe(200);
    expect(custom.text).toContain('font-family:custom');
    expect(custom.text).not.toContain(SHELL_MARKER);

    const robots = await get(port, '/data/robots');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('User-agent: *');
    expect(robots.text).not.toContain(SHELL_MARKER);
  });

  it('still serves the shell for a dotted client link', async () => {
    await expectShell(port, '/agents/release.json');
  });

  it('still classifies a missing nested asset as missing', async () => {
    await expectMissing(port, '/fonts/missing.css');
  });
});

describe('a Studio build without routes-manifest.json', () => {
  let server: ReturnType<typeof serve>;
  let port: number;
  let barePath: string;

  beforeAll(async () => {
    // Nothing in the build lists client routes, and the classifier does not
    // depend on such a list: a real custom Studio directory keeps working.
    barePath = await mkdtemp(join(tmpdir(), 'mastra-dotted-routes-bare-'));
    await mkdir(join(barePath, 'fonts'), { recursive: true });
    await writeFile(
      join(barePath, 'index.html'),
      `<!DOCTYPE html><html><body><div id="root" ${SHELL_MARKER}></div></body></html>`,
    );
    await writeFile(join(barePath, 'fonts', 'ui.css'), '@font-face{font-family:ui}');
    vi.stubEnv('MASTRA_STUDIO_PATH', barePath);
    ({ server, port } = await startServer(await createStudioApp('/')));
  });

  afterAll(async () => {
    vi.stubEnv('MASTRA_STUDIO_PATH', studioPath);
    await new Promise(resolve => server.close(resolve));
    await rm(barePath, { recursive: true, force: true });
  });

  it('keeps dotted deep links on the shell', async () => {
    await expectShell(port, '/agents/release.json');
    await expectShell(port, '/agents/lead.agent');
  });

  it('still serves real nested files', async () => {
    const css = await get(port, '/fonts/ui.css');
    expect(css.status).toBe(200);
    expect(css.text).toContain('font-family:ui');
    expect(css.text).not.toContain(SHELL_MARKER);
  });

  it('still 404s a missing nested asset under a shipped directory', async () => {
    await expectMissing(port, '/fonts/missing.css');
  });
});
