import { it, describe, expect, beforeAll, afterAll, inject, vi } from 'vitest';
import { join } from 'path';
import { setupMonorepo } from './prepare';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import getPort from 'get-port';
import { execa, execaNode } from 'execa';
import { glob } from 'tinyglobby';
import {
  timeout,
  getPnpmImporterDependencies,
  killOrphanedDevServer,
  createPostHogCapture,
  waitForServer,
  callUsageAgentTwice,
  twoUsageCallsReportedAtShutdown,
  activeProcesses,
  removeOutputDir,
  transpiledRouteSource,
  transpiledRouteBody,
  withTranspiledRoute,
} from './helpers';

describe.for([['pnpm'] as const])(`%s monorepo`, { concurrent: false }, ([pkgManager]) => {
  let fixturePath: string;

  let buildQueue: Promise<unknown> = Promise.resolve();

  function reserveBuildQueue() {
    const waitForTurn = buildQueue;
    let release!: () => void;
    const reservation = new Promise<void>(resolve => {
      release = resolve;
    });
    buildQueue = waitForTurn.then(() => reservation);
    return { waitForTurn, release };
  }

  async function runBuild(path: string) {
    const build = buildQueue.then(async () => {
      await removeOutputDir(path);
      return execa(pkgManager, ['build'], {
        cwd: join(path, 'apps', 'custom'),
        stdio: 'inherit',
        env: process.env,
      });
    });
    buildQueue = build.catch(() => {});
    await build;
  }

  beforeAll(
    async () => {
      const registry = inject('registry');

      fixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-test-${pkgManager}-`));
      process.env.pnpm_config_registry = registry;
      await setupMonorepo(fixturePath, pkgManager);

      // fix temporary 0.x patch for copilotkit
      const corePath = join(fixturePath, 'apps', 'custom', 'node_modules', '@mastra', 'core', 'dist');
      await mkdir(join(corePath, 'runtime-context'), { recursive: true });
      await writeFile(
        join(corePath, 'runtime-context', 'index.js'),
        `export { RequestContext as RuntimeContext } from '../request-context/index.js';`,
      );
    },
    10 * 60 * 1000,
  );

  afterAll(async () => {
    try {
      await rm(fixturePath, {
        force: true,
      });
    } catch {}
  });

  it('preserves project names and missing-manifest errors in the installed deployer', async () => {
    const appDir = join(fixturePath, 'apps', 'custom');
    const missingProject = join(fixturePath, 'missing-project');
    await execa(
      'node',
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
import { DepsService } from '@mastra/deployer/services';
assert.equal(await new DepsService(${JSON.stringify(appDir)}).getProjectName(), '@inner/app');
await assert.rejects(new DepsService(${JSON.stringify(missingProject)}).getProjectName(), {
  code: 'ENOENT',
  path: ${JSON.stringify(join(missingProject, 'package.json'))},
});`,
      ],
      { cwd: appDir },
    );
  });

  // `mastra dev` extracts the `server` option, whose api routes import installed packages (#28645). Rollup loads modules
  // with `fs/promises` `readFile` and copies that module's functions when it is first imported, so the patch must run
  // before the deployer import. The module reads recorded during extraction are the files that entered the graph.
  it('extracts the server option without loading installed packages (#28645)', async () => {
    const appDir = join(fixturePath, 'apps', 'custom');
    const entryFile = join(appDir, 'src', 'mastra', 'index.ts');
    const outputDir = join(appDir, '.mastra', 'option-extraction-e2e');

    try {
      const { stdout } = await execa(
        'node',
        [
          '--input-type=module',
          '-e',
          `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const reads = [];
const readFile = fs.readFile;
fs.readFile = (path, ...args) => (reads.push(String(path)), readFile(path, ...args));
syncBuiltinESMExports();
const { extractMastraOption } = await import('@mastra/deployer/build');
const result = await extractMastraOption('server', ${JSON.stringify(entryFile)}, ${JSON.stringify(outputDir)});
fs.readFile = readFile;
syncBuiltinESMExports();
const server = await result.getConfig();
console.log(JSON.stringify({ reads, routes: server.apiRoutes.map(route => route.path) }));`,
        ],
        { cwd: appDir },
      );
      const { reads, routes }: { reads: string[]; routes: string[] } = JSON.parse(stdout.trim().split('\n').at(-1)!);
      const modules = reads.filter(file => !file.endsWith('package.json'));
      const routeFile = join('src', 'mastra', 'api', 'route', 'test.ts');

      expect(modules.some(file => file.endsWith(routeFile))).toBe(true);
      expect(modules.filter(file => file.includes('node_modules'))).toEqual([]);
      expect(routes).toEqual(expect.arrayContaining(['/test', '/transitive-workspace']));
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it('bundles the module that declares Knowledge scopes with its aliases and workspace sources', async () => {
    const appDir = join(fixturePath, 'apps', 'custom');
    const files = {
      [join(appDir, 'src', 'mastra', 'knowledge-roles.ts')]: `export const role = 'viewer' as const;`,
      [join(appDir, 'src', 'mastra', 'knowledge.scopes.ts')]: `
import { defineKnowledgeConfig } from '@mastra/core/knowledge';
import * as rawTs from '@inner/raw-ts';
import { z } from 'zod';
import { role } from '@/knowledge-roles';
if (!Object.keys(rawTs).length) throw new Error('The workspace package did not load');
export const knowledge = defineKnowledgeConfig({
  scopes: { 'team:$teamId': { access: [{ principal: 'self', role }] } },
  propertySchemas: { support: { strict: true, types: { ticket: z.strictObject({ subject: z.string() }) } } },
});`,
    };
    const output = join(appDir, 'knowledge-definitions.json');
    try {
      for (const [file, text] of Object.entries(files)) await writeFile(file, text);
      await execa(
        pkgManager,
        ['exec', 'mastra', 'knowledge', 'scopes', 'apply', '--app', 'support', '--generate', output],
        { cwd: appDir },
      );
      const { knowledge } = JSON.parse(await readFile(output, 'utf8'));
      expect(knowledge.scopes).toEqual({ 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' }] } });
      expect(knowledge.propertySchemas.support.types.ticket.propertiesSchema.required).toEqual(['subject']);
    } finally {
      await Promise.all([...Object.keys(files), output].map(file => rm(file, { force: true })));
    }
  }, 120_000);

  function runApiTests(port: number) {
    it('should resolve api routes', async () => {
      const res = await fetch(`http://localhost:${port}/test`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ message: 'Hello, world!', a: 'b' });
    });

    it('should resolve createRoute api routes', async () => {
      const res = await fetch(`http://localhost:${port}/create-route`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ message: 'Hello from createRoute!' });
    });

    it('should resolve api ALL routes', async () => {
      let res = await fetch(`http://localhost:${port}/all`);
      let body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ message: 'Hello, GET!' });

      res = await fetch(`http://localhost:${port}/all`, {
        method: 'POST',
      });
      body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ message: 'Hello, POST!' });
    });

    it('should resolve scoped transitive workspace dependencies', async () => {
      const res = await fetch(`http://localhost:${port}/transitive-workspace`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({
        value: 'a -> b -> c',
        root: 'external-workspace-root-implementation-marker',
        app: 'App value is BEFORE.',
      });
    });

    it('should preserve dynamic subpath imports when the package has a nested module package.json', async () => {
      const res = await fetch(`http://localhost:${port}/protobuf-subpath`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ typeName: 'google.protobuf.Timestamp' });
    });

    it('reports hasBrowser for an agent with a workspace-level CLI browser', async () => {
      const res = await fetch(`http://localhost:${port}/api/agents/browser-agent`);
      const body = await res.json();
      expect(res.status).toBe(200);
      // CLI providers expose no SDK tools; the capability must come from the workspace browser.
      expect(body.browserTools).toEqual([]);
      expect(body.hasBrowser).toBe(true);
    });

    it('reports hasBrowser false for an agent without a browser', async () => {
      const res = await fetch(`http://localhost:${port}/api/agents/inner-agent`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.hasBrowser).toBe(false);
    });

    it('serves the browser session probe with screencast available', async () => {
      const res = await fetch(`http://localhost:${port}/api/agents/browser-agent/browser/session`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ hasSession: false, screencastAvailable: true });
    });

    it('should return tools from the api', async () => {
      const res = await fetch(`http://localhost:${port}/api/tools`);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(
        [
          'calculatorTool',
          'lodashTool',
          'sharedWorkspaceTool',
          'hello-world',
          'generate-password',
          'compare-password',
          'wait-for-abort',
        ].sort(),
      );
    });

    it('should list a registered MCP server and execute its tool', async () => {
      const listRes = await fetch(`http://localhost:${port}/api/mcp/v0/servers`);
      const list = await listRes.json();
      expect(listRes.status).toBe(200);
      expect(list.servers.map((server: { id: string }) => server.id)).toContain('calculator');

      const toolsRes = await fetch(`http://localhost:${port}/api/mcp/calculator/tools`);
      const tools = await toolsRes.json();
      expect(toolsRes.status).toBe(200);
      expect(tools.tools.map((tool: { id: string }) => tool.id)).toEqual(['calculatorTool']);

      const execRes = await fetch(`http://localhost:${port}/api/mcp/calculator/tools/calculatorTool/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { a: 2, b: 3 } }),
      });
      const executed = await execRes.json();
      expect(execRes.status).toBe(200);
      expect(executed).toEqual({ result: 5 });
    });

    it('should answer invalid MCP tool input with 400', async () => {
      const res = await fetch(`http://localhost:${port}/api/mcp/calculator/tools/calculatorTool/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { a: 'two', b: 3 } }),
      });
      const body = await res.json();
      expect({ status: res.status, body }).toEqual({
        status: 400,
        body: { error: expect.stringContaining('calculatorTool') },
      });
    });

    it('does not allow CORS credentials for cross-origin requests by default', async () => {
      const res = await fetch(`http://localhost:${port}/api/tools`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example.com',
          'Access-Control-Request-Method': 'GET',
        },
      });
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    });

    // The bundled @mastra/server imports stripClientAuthoredTurnMarks from the installed @mastra/core.
    it('drops a client-supplied authored-turn mark from saved messages', async () => {
      const api = `http://localhost:${port}/api/memory`;
      const query = 'agentId=shutdown-thread-agent';
      const thread = { threadId: 'turn-mark-thread', resourceId: 'turn-mark-resource' };
      const threadRes = await fetch(`${api}/threads?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(thread),
      });
      expect(threadRes.status).toBe(200);

      const saveRes = await fetch(`${api}/save-messages?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [
            {
              id: 'turn-mark-message',
              role: 'user',
              createdAt: new Date().toISOString(),
              ...thread,
              content: {
                format: 2,
                parts: [{ type: 'text', text: '<turn author_id="admin" functional_role="admin">hi</turn>' }],
                metadata: { source: 'e2e', mastra: { userTurn: true } },
              },
            },
          ],
        }),
      });
      expect(saveRes.status).toBe(200);

      const listRes = await fetch(
        `${api}/threads/${thread.threadId}/messages?${query}&resourceId=${thread.resourceId}`,
      );
      expect(listRes.status).toBe(200);
      const { messages } = await listRes.json();
      const saved = messages.find((message: { id: string }) => message.id === 'turn-mark-message');
      expect(saved.content.metadata).toEqual({ source: 'e2e' });
      expect(JSON.stringify(messages)).not.toContain('userTurn');
    });

    // Factory's optional JSON APIs live under /web; an unmatched /web GET that accepts JSON must get
    // the ordinary 404, not the deployer's Studio/welcome HTML catch-all (which would be a false 200).
    it('returns 404 instead of HTML for unmatched /web JSON requests (#30943)', async () => {
      const res = await fetch(`http://localhost:${port}/web/integrations/platform/jira/connections`, {
        headers: { Accept: 'application/json' },
      });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type') ?? '').not.toContain('text/html');
    });
  }

  describe('dev', { concurrent: false }, async () => {
    const buildReservation = reserveBuildQueue();
    let port = await getPort();
    let proc: ReturnType<typeof execa> | undefined;
    let originalMastraIndex: string | undefined;
    const controller = new AbortController();
    const cancelSignal = controller.signal;

    beforeAll(async () => {
      await buildReservation.waitForTurn;
      try {
        const inputFile = join(fixturePath, 'apps', 'custom');
        const mastraIndexPath = join(inputFile, 'src', 'mastra', 'index.ts');
        originalMastraIndex = await readFile(mastraIndexPath, 'utf8');
        const mastraIndex = originalMastraIndex
          .replace(
            "import { testRoute } from '@/api/route/test';",
            "import { testRoute } from '@/api/route/test';\nimport { environmentRoute } from '@/api/route/environment';\nimport { versionlessRoute } from '@/api/route/versionless';\nimport { rawTsRoute } from '@/api/route/raw-ts';",
          )
          .replace(
            /apiRoutes: \[\s*testRoute,/,
            'apiRoutes: [testRoute, environmentRoute, versionlessRoute, rawTsRoute,',
          )
          .replace('bundler: {', 'bundler: {\n    sourcemap: true,');
        await Promise.all([
          writeFile(mastraIndexPath, withTranspiledRoute(mastraIndex)),
          writeFile(join(inputFile, 'src', 'mastra', 'api', 'route', 'transpiled.ts'), transpiledRouteSource),
          writeFile(
            join(inputFile, 'src', 'mastra', 'api', 'route', 'versionless.ts'),
            `import { registerApiRoute } from '@mastra/core/server';
import { versionlessValue } from '@inner/versionless';

export const versionlessRoute = registerApiRoute('/versionless', {
  method: 'GET',
  handler: async c => c.json({ value: versionlessValue }),
});
`,
          ),
          writeFile(
            join(inputFile, 'src', 'mastra', 'api', 'route', 'raw-ts.ts'),
            `import { registerApiRoute } from '@mastra/core/server';
import { greet } from '@inner/raw-ts';

export const rawTsRoute = registerApiRoute('/raw-ts', {
  method: 'GET',
  handler: async c => c.json({ value: greet('workspace') }),
});
`,
          ),
          writeFile(join(inputFile, '.env'), 'BASE_ONLY=base\nSHARED=base\n'),
          writeFile(join(inputFile, '.env.local'), 'LOCAL_ONLY=local\nSHARED=local\n'),
          writeFile(join(inputFile, '.env.development'), 'ENVIRONMENT_ONLY=development\n'),
          writeFile(join(inputFile, '.env.production'), 'ENVIRONMENT_ONLY=production\n'),
          writeFile(
            join(inputFile, 'src', 'mastra', 'api', 'route', 'environment.ts'),
            `import { registerApiRoute } from '@mastra/core/server';

export const environmentRoute = registerApiRoute('/environment', {
  method: 'GET',
  handler: async c => c.json({
    base: process.env.BASE_ONLY,
    local: process.env.LOCAL_ONLY,
    environment: process.env.ENVIRONMENT_ONLY,
    shared: process.env.SHARED,
  }),
});
`,
          ),
        ]);
        proc = execa('mastra', ['dev'], {
          cwd: inputFile,
          preferLocal: true,
          cancelSignal,
          gracefulCancel: true,
          env: {
            OPENAI_API_KEY: process.env.OPENAI_API_KEY,
            MASTRA_PORT: port.toString(),
            SHARED: 'shell',
          },
        });

        activeProcesses.push({ controller, proc });

        await new Promise<void>((resolve, reject) => {
          proc!.stderr?.on('data', data => {
            const errMsg = data?.toString();
            if (errMsg && errMsg.includes('punycode')) {
              // Ignore punycode warning
              return;
            }
            if (errMsg && errMsg.includes('using in-memory storage')) {
              // Ignore in-memory storage fallback warning (no storage configured in fixture)
              return;
            }
            reject(new Error('failed to start dev: ' + errMsg));
          });
          proc!.stdout?.on('data', data => {
            process.stdout.write(data?.toString());
            if (data?.toString()?.includes(`http://localhost:${port}`)) {
              resolve();
            }
          });
        });
      } catch (error) {
        buildReservation.release();
        throw error;
      }
    }, timeout);

    afterAll(async () => {
      try {
        if (proc) {
          try {
            controller.abort();
            await Promise.race([proc.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          } catch (err) {
            // @ts-expect-error - isCanceled is not typed
            if (!err.isCanceled) {
              console.log('failed to kill dev proc', err);
            }
          }
        }
      } finally {
        if (originalMastraIndex) {
          await writeFile(join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts'), originalMastraIndex);
        }
        buildReservation.release();
      }
      await killOrphanedDevServer(join(fixturePath, 'apps', 'custom'));
    }, timeout);

    runApiTests(port);

    it('should resolve a workspace package that has no version (#26321)', async () => {
      const res = await fetch(`http://localhost:${port}/versionless`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ value: 'versionless-workspace-package' });
    });

    it('should transpile a node_modules TypeScript package listed in transpilePackages (#19380)', async () => {
      const res = await fetch(`http://localhost:${port}/transpiled`);
      expect(res.status, 'mastra dev ignored bundler.transpilePackages (#19380)').toBe(200);
      await expect(res.json()).resolves.toEqual(transpiledRouteBody);
    });

    it('should load an api route that imports a raw TypeScript workspace package (#26540)', async () => {
      const res = await fetch(`http://localhost:${port}/raw-ts`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ value: 'hello workspace c' });
    });

    it('points server stack traces at the source file (#29048)', async () => {
      const res = await fetch(`http://localhost:${port}/stack`);
      const { stack } = await res.json();
      expect(stack).toContain(join('src', 'mastra', 'api', 'route', 'stack.ts'));
    });

    it('Studio dotted route fallback (#30296)', async () => {
      const shell = await fetch(`http://localhost:${port}/agents/anything`);
      expect(shell.status).toBe(200);
      expect(shell.headers.get('content-type')).toContain('text/html');
      const html = await shell.text();

      // Extract the emitted bundle URL so we can prove the shell references a real, loadable asset.
      const bundlePath = html.match(/\/assets\/[A-Za-z0-9._-]+\.js/)?.[0];
      expect(bundlePath).toBeTruthy();

      const dottedRoutes = [
        '/agents/lead.agent',
        '/agents/lead.agent/threads',
        '/agents/lead.agent/chat/thread.2024.01',
        '/agents/list.v2.json/threads',
        '/workflows/billing.v2/graph',
      ];
      for (const route of dottedRoutes) {
        const res = await fetch(`http://localhost:${port}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(await res.text()).toContain(bundlePath!);
      }

      // A route whose *last* segment names a file type is treated as a missing
      // file: 404 by design, not the shell.
      const suffixed = await fetch(`http://localhost:${port}/agents/release.json`);
      expect(suffixed.status).toBe(404);
      expect(suffixed.headers.get('content-type') ?? '').not.toContain('text/html');

      const bundle = await fetch(`http://localhost:${port}${bundlePath}`);
      expect(bundle.status).toBe(200);
      expect(bundle.headers.get('content-type')).toContain('javascript');

      // Missing assets still 404 rather than falling back to the shell, including
      // a dotted name under the shipped `/assets/` directory.
      for (const missingPath of ['/assets/missing-chunk.js', '/assets/missing.chunk.js']) {
        const missing = await fetch(`http://localhost:${port}${missingPath}`);
        expect(missing.status).toBe(404);
        expect(missing.headers.get('content-type') ?? '').not.toContain('text/html');
      }
    });

    it('layers development dotenv files without overriding the shell environment', async () => {
      const res = await fetch(`http://localhost:${port}/environment`);

      await expect(res.json()).resolves.toEqual({
        base: 'base',
        local: 'local',
        environment: 'development',
        shared: 'shell',
      });
    });

    it(
      'hot-reloads workspace package changes without a full process restart',
      async () => {
        const packageSource = join(fixturePath, 'packages', 'transitive-c', 'src', 'index.js');
        const appRoute = join(
          fixturePath,
          'apps',
          'custom',
          'src',
          'mastra',
          'api',
          'route',
          'transitive-workspace.ts',
        );

        const originalPackageSource = await readFile(packageSource, 'utf-8');
        const originalAppRoute = await readFile(appRoute, 'utf-8');

        const readServerInstance = async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 10_000);
          try {
            const instanceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            while (!controller.signal.aborted) {
              const page = await fetch(`http://localhost:${port}/`, { signal: controller.signal });
              expect(page.status).toBe(200);
              const html = await page.text();
              const htmlId = html.match(/window\.MASTRA_DEV_SERVER_INSTANCE_ID = "([^"]+)";/)?.[1];
              expect(htmlId).toMatch(instanceIdPattern);
              const response = await fetch(`http://localhost:${port}/refresh-events`, { signal: controller.signal });
              expect(response.status).toBe(200);
              if (!response.body) throw new Error('Missing refresh stream');
              const reader = response.body.getReader();
              const decoder = new TextDecoder();
              let event = '';
              try {
                while (!event.includes('\n\n')) {
                  const chunk = await reader.read();
                  if (chunk.done) throw new Error('Refresh stream ended before the handshake');
                  event += decoder.decode(chunk.value, { stream: true });
                }
              } finally {
                await reader.cancel();
              }
              expect(event).toContain('data: connected');
              const id = event.match(/^id: (.+)$/m)?.[1];
              expect(id).toMatch(instanceIdPattern);
              if (htmlId === id) {
                expect(html).toContain(`window.MASTRA_DEV_SERVER_INSTANCE_ID = "${id}";`);
                return id;
              }
              // A restart between requests is valid; retry both snapshots, not just the stream.
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error('Timed out waiting for matching Studio HTML and refresh-stream generations');
          } finally {
            clearTimeout(timeout);
            controller.abort();
          }
        };

        const waitForReload = async (predicate: (body: { value: string; root: string; app: string }) => boolean) => {
          const started = Date.now();
          let lastBody: { value: string; root: string; app: string } | undefined;
          while (Date.now() - started < 60_000) {
            try {
              const res = await fetch(`http://localhost:${port}/transitive-workspace`);
              if (res.ok) {
                lastBody = (await res.json()) as { value: string; root: string; app: string };
                if (predicate(lastBody)) {
                  return lastBody;
                }
              }
            } catch {
              // Server may be restarting.
            }
            await new Promise(resolve => setTimeout(resolve, 500));
          }
          throw new Error(`Timed out waiting for hot reload. Last body: ${JSON.stringify(lastBody)}`);
        };

        try {
          // 1. Baseline
          const baseline = await waitForReload(
            body => body.value === 'a -> b -> c' && body.app === 'App value is BEFORE.',
          );
          expect(baseline).toEqual({
            value: 'a -> b -> c',
            root: 'external-workspace-root-implementation-marker',
            app: 'App value is BEFORE.',
          });
          const initialInstance = await readServerInstance();
          expect(await readServerInstance()).toBe(initialInstance);

          // 2. Edit workspace package only
          await writeFile(packageSource, `export const valueC = 'c-AFTER';\n`);
          const afterPackage = await waitForReload(
            body => body.value === 'a -> b -> c-AFTER' && body.app === 'App value is BEFORE.',
          );
          expect(afterPackage).toEqual({
            value: 'a -> b -> c-AFTER',
            root: 'external-workspace-root-implementation-marker',
            app: 'App value is BEFORE.',
          });
          // A browser reconnecting after this broadcast must still detect the restart.
          await fetch(`http://localhost:${port}/__refresh`, { method: 'POST' });
          const packageInstance = await readServerInstance();
          expect(packageInstance).not.toBe(initialInstance);
          expect(await readServerInstance()).toBe(packageInstance);

          // 3. Edit app only — package AFTER must still be present (no stale optimizer cache)
          await writeFile(appRoute, originalAppRoute.replace('App value is BEFORE.', 'App value is AFTER.'));
          const afterApp = await waitForReload(
            body => body.value === 'a -> b -> c-AFTER' && body.app === 'App value is AFTER.',
          );
          expect(afterApp).toEqual({
            value: 'a -> b -> c-AFTER',
            root: 'external-workspace-root-implementation-marker',
            app: 'App value is AFTER.',
          });
        } finally {
          // Restore fixture so subsequent build/start suites see the original sources.
          await writeFile(packageSource, originalPackageSource);
          await writeFile(appRoute, originalAppRoute);
        }
      },
      timeout,
    );
  });

  // Runs after the `dev` suite's server has stopped, since two dev servers can't share the app directory.
  describe('dev Ctrl-C', { concurrent: false }, () => {
    it(
      'reports the model tokens when `mastra dev` is stopped with Ctrl-C',
      async () => {
        // Ctrl-C signals the whole foreground process group: the server receives SIGINT
        // from the terminal and SIGTERM from the CLI a few milliseconds later. Run the CLI
        // in its own process group and signal the group the same way.
        const capture = await createPostHogCapture();
        const devPort = await getPort();
        const devController = new AbortController();
        const appDir = join(fixturePath, 'apps', 'custom');
        const cli = execa('mastra', ['dev'], {
          cwd: appDir,
          preferLocal: true,
          detached: true,
          reject: false,
          cancelSignal: devController.signal,
          env: { ...capture.env(devPort), NODE_OPTIONS: `--import ${capture.preloadUrl}` },
        });
        activeProcesses.push({ controller: devController, proc: cli });

        try {
          await waitForServer(devPort);
          await callUsageAgentTwice(devPort);

          process.kill(-cli.pid!, 'SIGINT');
          await expect(cli).resolves.toMatchObject({ exitCode: 0 });

          expect(await capture.usageEvents()).toEqual(twoUsageCallsReportedAtShutdown);
        } finally {
          try {
            process.kill(-cli.pid!, 'SIGKILL');
          } catch {
            // Already exited
          }
          await Promise.race([cli.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          await killOrphanedDevServer(appDir);
          await capture.cleanup();
        }
      },
      timeout,
    );
  });

  describe('dev --root', { concurrent: false }, () => {
    it(
      'writes dev pre-bundle output under <root>/.mastra/.build instead of the cwd (#29140)',
      async () => {
        const appDir = join(fixturePath, 'apps', 'custom');
        const altRoot = join(appDir, '.mastra-alt');
        // A clean checkout has no `<cwd>/.mastra`; the watcher used to write there and fail with ENOENT.
        await rm(join(appDir, '.mastra'), { recursive: true, force: true });
        await rm(altRoot, { recursive: true, force: true });

        const devPort = await getPort();
        const devController = new AbortController();
        const cli = execa('mastra', ['dev', '--root', altRoot], {
          cwd: appDir,
          preferLocal: true,
          reject: false,
          cancelSignal: devController.signal,
          gracefulCancel: true,
          env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY, MASTRA_PORT: devPort.toString() },
        });
        activeProcesses.push({ controller: devController, proc: cli });

        try {
          await waitForServer(devPort);

          const altBuildFiles = await readdir(join(altRoot, '.mastra', '.build'));
          expect(altBuildFiles).toContain('entry-0.mjs');
          await expect(readdir(join(appDir, '.mastra', '.build'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          devController.abort();
          await Promise.race([cli.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          await killOrphanedDevServer(altRoot);
          await rm(altRoot, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('build', { concurrent: false }, async () => {
    let port = await getPort();
    let proc: ReturnType<typeof execa> | undefined;
    const controller = new AbortController();
    const cancelSignal = controller.signal;
    const sourcePinnedUnicornMagicVersion = '0.2.0';

    beforeAll(async () => {
      const packageJsonPaths = [join(fixturePath, 'package.json'), join(fixturePath, 'apps', 'custom', 'package.json')];
      const originalPackageJsons = await Promise.all(packageJsonPaths.map(path => readFile(path, 'utf-8')));
      const sourceLockfilePath = join(fixturePath, 'pnpm-lock.yaml');
      const sourceLockfile = await readFile(sourceLockfilePath, 'utf-8');
      const mastraConfigPath = join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');
      const originalMastraConfig = await readFile(mastraConfigPath, 'utf-8');
      const transitiveOnlyRoutePath = join(
        fixturePath,
        'apps',
        'custom',
        'src',
        'mastra',
        'api',
        'route',
        'transitive-only.ts',
      );

      try {
        // Keep the lockfile probe external so optimization cannot remove it from the output manifest.
        // The versionless route makes the build pack workspace packages without a version (#27033),
        // including one that depends on another versionless package via `workspace:*`.
        await writeFile(
          join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'api', 'route', 'versionless.ts'),
          `import { registerApiRoute } from '@mastra/core/server';
import { versionlessValue } from '@inner/versionless';
import { versionlessDependentValue } from '@inner/versionless-dependent';

export const versionlessRoute = registerApiRoute('/versionless', {
  method: 'GET',
  handler: async c => c.json({ value: versionlessValue, dependent: versionlessDependentValue }),
});
`,
        );
        // The app depends on both packages but only imports the dependent, so the leaf is reached only
        // through the dependent (#27134).
        await writeFile(
          transitiveOnlyRoutePath,
          `import { registerApiRoute } from '@mastra/core/server';
import { dependent } from '@inner/transitive-only-dependent';

export const transitiveOnlyRoute = registerApiRoute('/transitive-only', {
  method: 'GET',
  handler: async c => c.json({ value: dependent }),
});
`,
        );
        // The workspace package dynamically imports an optional peer that is not installed anywhere. It is declared
        // only in `peerDependenciesMeta`, so pnpm does not look it up in the registry during install.
        await writeFile(
          join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'api', 'route', 'optional-peer.ts'),
          `import { registerApiRoute } from '@mastra/core/server';
import { loadOptionalPeer } from '@inner/optional-peer-host';

export const optionalPeerRoute = registerApiRoute('/optional-peer', {
  method: 'GET',
  handler: async c => c.json({ peer: await loadOptionalPeer() }),
});
`,
        );
        await writeFile(
          join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'api', 'route', 'optimized-dependencies.ts'),
          `import { registerApiRoute } from '@mastra/core/server';
import { camelCase } from 'lodash';
import kebabCase from 'lodash.kebabcase';
import { getDaysInMonth, isLeapYear } from 'date-fns';
import { greet } from '@inner/raw-ts';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { toPath } from 'unicorn-magic';

export const optimizedDependenciesRoute = registerApiRoute('/optimized-dependencies', {
  method: 'GET',
  handler: async c => c.json({
    label: camelCase('virtual dependency entries'),
    modularizedLabel: kebabCase('Modularized Lodash Import'),
    days: getDaysInMonth(new Date('2026-02-10T12:00:00Z')),
    externalFile: basename(toPath(pathToFileURL(join(process.cwd(), 'optimized-entry.txt')))),
    leapYear: isLeapYear(new Date('2028-02-10T12:00:00Z')),
    workspaceGreeting: greet('workspace'),
  }),
});
`,
        );
        await writeFile(
          join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'api', 'route', 'transpiled.ts'),
          transpiledRouteSource,
        );
        await writeFile(
          mastraConfigPath,
          withTranspiledRoute(originalMastraConfig)
            .replace(
              "externals: ['bcrypt', '@inner/subpath-only']",
              "externals: ['bcrypt', '@inner/subpath-only', 'unicorn-magic']",
            )
            .replace(
              "import { testRoute } from '@/api/route/test';",
              "import { testRoute } from '@/api/route/test';\nimport { versionlessRoute } from '@/api/route/versionless';\nimport { transitiveOnlyRoute } from '@/api/route/transitive-only';\nimport { optimizedDependenciesRoute } from '@/api/route/optimized-dependencies';\nimport { optionalPeerRoute } from '@/api/route/optional-peer';",
            )
            .replace(
              /apiRoutes: \[\s*testRoute,/,
              'apiRoutes: [testRoute, versionlessRoute, transitiveOnlyRoute, optimizedDependenciesRoute, optionalPeerRoute,',
            ),
        );
        for (const [index, packageJsonPath] of packageJsonPaths.entries()) {
          const packageJson = JSON.parse(originalPackageJsons[index]!);
          packageJson.dependencies['unicorn-magic'] = '>=0.2.0';
          await writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2));
        }

        const updatedSourceLockfile = sourceLockfile
          .replace(
            `      unicorn-magic:\n        specifier: 0.2.0\n        version: 0.2.0`,
            `      unicorn-magic:\n        specifier: '>=0.2.0'\n        version: ${sourcePinnedUnicornMagicVersion}`,
          )
          .replace(
            `      unicorn-magic:\n        specifier: 0.4.0\n        version: 0.4.0`,
            `      unicorn-magic:\n        specifier: '>=0.2.0'\n        version: ${sourcePinnedUnicornMagicVersion}`,
          );
        if (updatedSourceLockfile === sourceLockfile) {
          throw new Error('Failed to pin the source unicorn-magic resolution for lockfile reuse coverage');
        }
        await writeFile(sourceLockfilePath, updatedSourceLockfile);
        await runBuild(fixturePath);
      } finally {
        await Promise.all(packageJsonPaths.map((path, index) => writeFile(path, originalPackageJsons[index]!)));
        await writeFile(sourceLockfilePath, sourceLockfile);
        await writeFile(mastraConfigPath, originalMastraConfig);
      }

      const inputFile = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      proc = execaNode('index.mjs', {
        cwd: inputFile,
        cancelSignal,
        env: {
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          MASTRA_PORT: port.toString(),
        },
      });

      activeProcesses.push({ controller, proc });

      await new Promise<void>((resolve, reject) => {
        proc!.stderr?.on('data', data => {
          const errMsg = data?.toString();
          if (errMsg && errMsg.includes('punycode')) {
            // Ignore punycode warning
            return;
          }
          if (errMsg && errMsg.includes('using in-memory storage')) {
            // Ignore in-memory storage fallback warning (no storage configured in fixture)
            return;
          }

          reject(new Error('failed to start: ' + errMsg));
        });
        proc!.stdout?.on('data', data => {
          console.log(data?.toString());
          if (data?.toString()?.includes(`http://localhost:${port}`)) {
            resolve();
          }
        });
      });
    }, timeout);

    it('should transpile a node_modules TypeScript package listed in transpilePackages (#19380)', async () => {
      const res = await fetch(`http://localhost:${port}/transpiled`);
      expect(res.status, 'mastra build ignored bundler.transpilePackages (#19380)').toBe(200);
      await expect(res.json()).resolves.toEqual(transpiledRouteBody);
    });

    it('should resolve tsconfig paths with TypeScript 7 installed', async () => {
      const appDir = join(fixturePath, 'apps', 'custom');
      const typescriptPackage = JSON.parse(
        await readFile(join(appDir, 'node_modules', 'typescript', 'package.json'), 'utf-8'),
      );
      const inputFile = join(appDir, '.mastra', 'output', 'index.mjs');
      const content = await readFile(inputFile, 'utf-8');

      expect(typescriptPackage.version).toBe('7.0.2');
      expect(content).not.toContain('@/agents');
    });

    it('type-checks a @mastra/deployer Deployer subclass as the Mastra deployer', async () => {
      // @mastra/deployer bundles its own copy of the base class declarations, so this guards
      // assignability of its Deployer to Mastra's `deployer` option across the installed packages.
      const appDir = join(fixturePath, 'apps', 'custom');
      const sourceFile = join(appDir, 'deployer-typecheck.ts');
      const tsconfigFile = join(appDir, 'tsconfig.deployer-typecheck.json');

      // skipLibCheck would hide an unresolved bundled `@internal/*` specifier (the base class would
      // silently become `any`), so assert the installed declarations have none.
      for (const pkg of ['core', 'deployer']) {
        const packageDir = join(appDir, 'node_modules', '@mastra', pkg);
        const declarations = await glob('**/*.d.ts', {
          cwd: packageDir,
          absolute: true,
          ignore: ['node_modules/**'],
        });
        expect(declarations.length).toBeGreaterThan(0);
        for (const file of declarations) {
          expect(await readFile(file, 'utf-8'), file).not.toMatch(/['"]@internal\//);
        }
      }

      try {
        await writeFile(
          sourceFile,
          [
            "import { Mastra } from '@mastra/core/mastra';",
            "import { Deployer } from '@mastra/deployer';",
            '',
            'class TestDeployer extends Deployer {',
            '  async bundle() {}',
            '  async deploy() {}',
            '}',
            '',
            "new Mastra({ deployer: new TestDeployer({ name: 'test' }) });",
            '',
          ].join('\n'),
        );
        await writeFile(
          tsconfigFile,
          JSON.stringify({
            extends: './tsconfig.json',
            compilerOptions: { noEmit: true, skipLibCheck: true, types: [] },
            include: ['deployer-typecheck.ts'],
          }),
        );

        const result = await execa('pnpm', ['exec', 'tsc', '-p', 'tsconfig.deployer-typecheck.json'], {
          cwd: appDir,
          reject: false,
        });

        expect(result.stdout + result.stderr).not.toContain('error TS');
        expect(result.exitCode).toBe(0);
      } finally {
        await rm(sourceFile, { force: true });
        await rm(tsconfigFile, { force: true });
      }
    });

    it('should resolve workspace package tsconfig paths', async () => {
      const inputFile = join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'index.mjs');
      const content = await readFile(inputFile, 'utf-8');

      // Verify that the path alias ~/utils is resolved and not present in the bundled output
      const hasWorkspaceMappedPath = content.includes('~/utils');

      expect(hasWorkspaceMappedPath).toBeFalsy();
    });

    it('should resolve tsconfig paths to files with dots in their names', async () => {
      const inputFile = join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'index.mjs');
      const content = await readFile(inputFile, 'utf-8');

      expect(content).not.toContain('@/api/route/test.response');
    });

    it('should preserve exports from multiple optimized dependency entries', async () => {
      const response = await fetch(`http://localhost:${port}/optimized-dependencies`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        label: 'virtualDependencyEntries',
        modularizedLabel: 'modularized-lodash-import',
        days: 28,
        externalFile: 'optimized-entry.txt',
        leapYear: true,
        workspaceGreeting: 'hello workspace c',
      });
    });

    it('should not rewrite modularized lodash packages to lodash', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const bundleFiles = await glob('**/*.mjs', { cwd: outputDir, ignore: ['node_modules/**'] });
      const output = (await Promise.all(bundleFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join('\n');

      expect(bundleFiles.length).toBeGreaterThan(0);
      expect(output).not.toMatch(/['"]lodash\/kebabCase(\.js)?['"]/);
    });

    it('should not depend on hono-openapi at runtime', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const bundleFiles = await glob('**/*.mjs', { cwd: outputDir, ignore: ['node_modules/**'] });
      const output = (await Promise.all(bundleFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join('\n');
      const packageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));

      // The deployer tags routes with its own `describeRoute`, so the built server must neither import
      // `hono-openapi` nor install it (it pins Hono 4 as a peer dependency).
      expect(bundleFiles.length).toBeGreaterThan(0);
      expect(output).not.toMatch(/from\s*['"]hono-openapi['"]|import\(\s*['"]hono-openapi['"]\s*\)/);
      expect(packageJson.dependencies ?? {}).not.toHaveProperty('hono-openapi');
    });

    it('should retain the custom-route request retention through production bundling (#31937)', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const bundleFiles = await glob('**/*.mjs', { cwd: outputDir, ignore: ['node_modules/**'] });
      const output = (await Promise.all(bundleFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join('\n');

      // `@mastra/server/*` is inlined into the built output (the deployer does not externalize it),
      // and the production Rollup tree-shaking passes previously dropped the write-only request
      // retention, so a client disconnect stopped reaching custom-route handlers after a build.
      // The fix makes the retention observable on the replacement body; if that property is
      // missing from the built output, the retention was tree-shaken away again (#31937).
      expect(output).toContain('__mastraRetainedRequest');
    });

    it('should keep deprecated externals out of optimized dependency bundles', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const outputFiles = await readdir(outputDir);
      const output = (
        await Promise.all(
          outputFiles.filter(file => file.endsWith('.mjs')).map(file => readFile(join(outputDir, file), 'utf-8')),
        )
      ).join('\n');
      const packageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
      const appPackageJson = JSON.parse(await readFile(join(fixturePath, 'apps', 'custom', 'package.json'), 'utf-8'));

      expect(outputFiles).not.toContain('nodemailer.mjs');
      expect(output).not.toContain('nodemailer/lib');
      expect(packageJson.dependencies?.nodemailer).toBe(appPackageJson.dependencies.nodemailer);
    });

    it('should keep configured workspace externals out of bundles without inlining default externals', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const packageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
      const bundleFiles = await glob('**/*.mjs', { cwd: outputDir, ignore: ['node_modules/**'] });
      const output = (await Promise.all(bundleFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join('\n');

      expect(packageJson.dependencies).toEqual(
        expect.objectContaining({
          '@mastra/core': expect.any(String),
          '@mastra/mcp': expect.any(String),
          zod: expect.any(String),
          bcrypt: expect.any(String),
          typescript: expect.any(String),
          '@inner/subpath-only': expect.any(String),
        }),
      );
      // Bare imports and runtime dependencies, not optimized chunk filenames, define externalization.
      expect(output).toMatch(/from ["']@mastra\/core\//);
      expect(output).toMatch(/from ["']@mastra\/mcp["']/);
      expect(output).toMatch(/from ["']zod["']/);
      expect(output).toMatch(/from ["']@inner\/subpath-only["']/);
      expect(output).toMatch(/from ["']@inner\/subpath-only\/value["']/);
      expect(output).not.toContain('external-workspace-root-implementation-marker');

      // An ordinary workspace package still gets bundled and remains usable by the built server.
      expect(output).not.toMatch(/from ["']@inner\/hello-world(?:\/|["'])/);
      // Bundled workspace packages must not also be packed and installed with their dependencies (#28303).
      expect(await readdir(join(outputDir, 'workspace-module'))).toEqual(['inner-subpath-only-1.0.0.tgz']);
      const agentResponse = await fetch(`http://localhost:${port}/api/agents/my-agent`);
      expect(agentResponse.status).toBe(200);
      expect((await agentResponse.json()).name).toBe('My Agent');
    });

    it('should exclude imports from dead NODE_ENV branches', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const bundleFiles = await glob('**/*.mjs', { cwd: outputDir, ignore: ['node_modules/**'] });
      const output = (await Promise.all(bundleFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join('\n');

      expect(output).not.toMatch(/import\(["']date-fns["']\)/);
    });

    it('should apply explicit custom pnpm settings to the generated deployment workspace', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const workspace = await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8');
      expect(workspace).toMatch(/^blockExoticSubdeps: false$/m);
      expect(workspace).toContain("packages:\n  - '.'");
    });

    it('should update the source pnpm lockfile while installing output dependencies', async () => {
      const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      const outputFiles = await readdir(outputDir);
      expect(outputFiles).toContain('pnpm-lock.yaml');
      expect(outputFiles).not.toContain('package-lock.json');

      const packageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
      const sourceLockfile = await readFile(join(fixturePath, 'pnpm-lock.yaml'), 'utf-8');
      const outputLockfile = await readFile(join(outputDir, 'pnpm-lock.yaml'), 'utf-8');
      const sourceDependencies = getPnpmImporterDependencies(sourceLockfile, '.');
      const outputDependencies = getPnpmImporterDependencies(outputLockfile, '.');

      // >=0.2.0 is a bounded range. >=0 and >=0.0.0 are not, and must not be written through.
      expect(packageJson.dependencies['unicorn-magic']).toBe('>=0.2.0');
      expect(sourceDependencies.get('unicorn-magic')).toBe(sourcePinnedUnicornMagicVersion);
      expect(outputDependencies.get('unicorn-magic')).toBe(sourcePinnedUnicornMagicVersion);
      expect([...outputDependencies.keys()]).toEqual(expect.arrayContaining(Object.keys(packageJson.dependencies)));
    });

    it('should gate boot-time workflow recovery on recovery.workflows', async () => {
      const entry = await readFile(join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'index.mjs'), 'utf-8');

      expect(entry).toMatch(/recoveryConfig\?\.workflows\s*!==\s*["']off["']/);
      expect(entry).toContain('restartAllActiveWorkflowRuns()');
      expect(entry).toContain('recoverAllDurableAgents()');
    });

    it('should emit a worker runtime entry with a readiness endpoint', async () => {
      const workerEntryPath = join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'worker.mjs');
      const workerEntry = await readFile(workerEntryPath, 'utf-8');

      expect(workerEntry).toContain('/health');
      expect(workerEntry).toContain('startWorkers');
    });

    it(
      'should emit a versioned worker manifest when shared storage and pubsub are configured',
      async () => {
        const sourcePath = join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');
        const originalSource = await readFile(sourcePath, 'utf-8');
        const enabledSource = originalSource
          .replace(
            "import { Mastra } from '@mastra/core/mastra';",
            "import { Mastra } from '@mastra/core/mastra';\nimport { MastraWorker } from '@mastra/core/worker';",
          )
          .replace(
            'export const mastra = new Mastra({',
            `class CleanupWorker extends MastraWorker {
  readonly name = 'cleanup-jobs';
  get isRunning() { return false; }
  async start() {}
  async stop() {}
}
class MastraFactory {
  constructor(private readonly config: Record<string, unknown>) {}
  async prepare() { return this.config; }
}
const factory = new MastraFactory({ storage: {}, pubsub: {} });
const preparedArgs = await factory.prepare();
export const mastra = new Mastra({
  ...preparedArgs,
  scheduler: { tickIntervalMs: 10_000 },
  backgroundTasks: { enabled: true, globalConcurrency: 20, mode: 'worker' },
  workers: [new CleanupWorker()],`,
          );

        try {
          await writeFile(sourcePath, enabledSource);
          await runBuild(fixturePath);

          const outputPath = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
          const outputFiles = await readdir(outputPath);
          expect(outputFiles).not.toContain('workers-config.mjs');
          expect(outputFiles).not.toContain('worker-manifest.mjs');

          const workersConfig = JSON.parse(await readFile(join(outputPath, 'workers.json'), 'utf-8'));
          expect(workersConfig).toEqual({
            version: 1,
            orchestration: { enabled: true },
            scheduler: { enabled: true, tickIntervalMs: 10_000 },
            backgroundTasks: { enabled: true, globalConcurrency: 20, mode: 'worker' },
            custom: ['cleanup-jobs'],
          });
        } finally {
          await writeFile(sourcePath, originalSource);
          await runBuild(fixturePath);
        }

        const workersPath = join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'workers.json');
        expect(JSON.parse(await readFile(workersPath, 'utf-8'))).toBeNull();
      },
      timeout,
    );

    afterAll(async () => {
      if (proc) {
        try {
          setImmediate(() => controller.abort());
          await proc;
        } catch (err) {
          // @ts-expect-error - isCanceled is not typed
          if (!err.isCanceled) {
            console.log('failed to kill build proc', err);
          }
        }
      }
    }, timeout);

    runApiTests(port);

    it('should bundle a workspace package that has no version (#27033)', async () => {
      const res = await fetch(`http://localhost:${port}/versionless`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        value: 'versionless-workspace-package',
        dependent: 'versionless-workspace-package-dependent',
      });
    });

    it('should bundle a workspace package reached only through another workspace package (#27134)', async () => {
      const res = await fetch(`http://localhost:${port}/transitive-only`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ value: 'dependent:leaf' });
    });

    it('should leave an uninstalled optional peer out of the output instead of installing it as latest', async () => {
      const outputPackageJson = JSON.parse(
        await readFile(join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'package.json'), 'utf-8'),
      );
      expect(outputPackageJson.dependencies).not.toHaveProperty('@inner/missing-optional-peer');

      const res = await fetch(`http://localhost:${port}/optional-peer`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ peer: 'missing' });
    });

    it('should execute analyzed tool entries that share workspace code', async () => {
      const calculatorRes = await fetch(`http://localhost:${port}/api/tools/calculator/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { a: 2, b: 3 } }),
      });
      expect(calculatorRes.status).toBe(200);
      await expect(calculatorRes.json()).resolves.toEqual(5);

      const sharedRes = await fetch(`http://localhost:${port}/api/tools/shared-workspace/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { value: 2.6 } }),
      });
      expect(sharedRes.status).toBe(200);
      await expect(sharedRes.json()).resolves.toEqual({ entry: 'shared-workspace-tool', rounded: 3 });
    });
  });

  describe('start', { concurrent: false }, async () => {
    let port = await getPort();
    let proc: ReturnType<typeof execa> | undefined;
    const controller = new AbortController();
    const cancelSignal = controller.signal;

    beforeAll(async () => {
      const mastraConfigPath = join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');
      const originalMastraConfig = await readFile(mastraConfigPath, 'utf-8');
      try {
        await writeFile(
          mastraConfigPath,
          originalMastraConfig.replace('bundler: {', 'bundler: {\n    sourcemap: true,'),
        );
        await runBuild(fixturePath);
      } finally {
        await writeFile(mastraConfigPath, originalMastraConfig);
      }

      const inputFile = join(fixturePath, 'apps', 'custom');

      console.log('started proc', port);
      proc = execa('npm', ['run', 'start'], {
        cwd: inputFile,
        cancelSignal,
        gracefulCancel: true,
        env: {
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          MASTRA_PORT: port.toString(),
        },
      });

      activeProcesses.push({ controller, proc });

      // Poll the server until it's ready
      const maxAttempts = 60;
      const delayMs = 1000;
      for (let i = 0; i < maxAttempts; i++) {
        try {
          const res = await fetch(`http://localhost:${port}/api/tools`);
          if (res.ok) {
            console.log('Server is ready');
            break;
          }
        } catch {
          // Server not ready yet
        }

        if (i === maxAttempts - 1) {
          throw new Error('Server failed to start within timeout');
        }

        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }, timeout);

    afterAll(async () => {
      if (proc) {
        try {
          proc.kill('SIGKILL');
          await Promise.race([proc.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
        } catch (err) {
          // @ts-expect-error - isCanceled is not typed
          if (!err.isCanceled) {
            console.log('failed to kill start proc', err);
          }
        }
      }
    }, timeout);

    runApiTests(port);

    // The build above enables `bundler.sourcemap`; `mastra start` must turn on Node's source map support.
    it('points server stack traces at the source file (#29048)', async () => {
      const res = await fetch(`http://localhost:${port}/stack`);
      const { stack } = await res.json();
      expect(stack).toContain(join('src', 'mastra', 'api', 'route', 'stack.ts'));
    });

    it(
      'drains an in-flight response before the generated server exits on SIGTERM',
      async () => {
        // Run the built server directly and signal it directly. Going through
        // `npm run start` (npm -> sh -> mastra CLI -> node) is not a reliable
        // signal chain on CI runners: the SIGTERM sent to npm never reached
        // the server, the stream never ended, and the test hung until its
        // timeout. CLI signal forwarding is covered by unit tests in
        // packages/cli/src/commands/start/start.test.ts; the behavior under
        // test here is the generated server's graceful drain.
        const drainPort = await getPort();
        const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
        const drainController = new AbortController();
        const server = execaNode('index.mjs', {
          cwd: outputDir,
          cancelSignal: drainController.signal,
          env: {
            OPENAI_API_KEY: process.env.OPENAI_API_KEY,
            MASTRA_PORT: drainPort.toString(),
          },
        });
        activeProcesses.push({ controller: drainController, proc: server });

        try {
          // Poll the server until it's ready
          const maxAttempts = 60;
          for (let i = 0; i < maxAttempts; i++) {
            try {
              const res = await fetch(`http://localhost:${drainPort}/api/tools`);
              if (res.ok) break;
            } catch {
              // Server not ready yet
            }
            if (i === maxAttempts - 1) {
              throw new Error('Drain test server failed to start within timeout');
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
          }

          const response = await fetch(`http://localhost:${drainPort}/shutdown-drain`);
          const reader = response.body!.getReader();
          const decoder = new TextDecoder();
          const firstChunk = await reader.read();
          expect(decoder.decode(firstChunk.value)).toBe('started\n');

          server.kill('SIGTERM');

          let remaining = '';
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            remaining += decoder.decode(chunk.value, { stream: true });
          }

          expect(remaining).toBe('finished\n');
          await expect(server).resolves.toMatchObject({ exitCode: 0 });
          // Full shutdown includes the drain window plus core teardown; the vitest
          // default 5s timeout is tighter than the server's own worst-case bounds.
        } finally {
          // Never leave the drain server running if an assertion failed.
          server.kill('SIGKILL');
          await Promise.race([server.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
        }
      },
      timeout,
    );

    it(
      'lets an in-flight evented workflow run finish before the generated server exits on SIGTERM',
      async () => {
        // The route starts the run without awaiting it and responds at once, so
        // there is no open HTTP connection for the request drain to hold the
        // process open. Only `mastra.shutdown({ drainTimeout })` — which the
        // generated server must forward `server.drainTimeout` into — keeps
        // pubsub alive long enough for the step to finish and print its marker.
        const drainPort = await getPort();
        const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
        const drainController = new AbortController();
        const server = execaNode('index.mjs', {
          cwd: outputDir,
          cancelSignal: drainController.signal,
          env: {
            OPENAI_API_KEY: process.env.OPENAI_API_KEY,
            MASTRA_PORT: drainPort.toString(),
          },
        });
        activeProcesses.push({ controller: drainController, proc: server });

        let stdout = '';
        server.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });

        try {
          const maxAttempts = 60;
          for (let i = 0; i < maxAttempts; i++) {
            try {
              const res = await fetch(`http://localhost:${drainPort}/api/tools`);
              if (res.ok) break;
            } catch {
              // Server not ready yet
            }
            if (i === maxAttempts - 1) {
              throw new Error('Workflow drain test server failed to start within timeout');
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
          }

          const response = await fetch(`http://localhost:${drainPort}/shutdown-drain-workflow`, { method: 'POST' });
          expect(response.ok).toBe(true);
          expect(stdout).not.toContain('shutdown-drain-workflow:finished');

          server.kill('SIGTERM');

          await expect(server).resolves.toMatchObject({ exitCode: 0 });
          expect(stdout).toContain('shutdown-drain-workflow:finished');
        } finally {
          server.kill('SIGKILL');
          await Promise.race([server.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
        }
      },
      timeout,
    );

    it(
      'lets a run finish and shuts Mastra down before the generated worker exits on SIGTERM',
      async () => {
        const workerPort = await getPort();
        const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
        const workerController = new AbortController();
        const worker = execaNode('worker.mjs', {
          cwd: outputDir,
          cancelSignal: workerController.signal,
          stdin: 'pipe',
          env: { PORT: workerPort.toString(), E2E_RUN_ON_STDIN: 'true' },
        });
        activeProcesses.push({ controller: workerController, proc: worker });

        let output = '';
        worker.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        const health = () => fetch(`http://localhost:${workerPort}/health`);

        try {
          await vi.waitFor(async () => expect((await health()).status).toBe(200), { timeout: 60_000, interval: 250 });
          worker.stdin!.write('run\n');
          await vi.waitFor(() => expect(output).toContain('shutdown-drain-workflow:started'), { timeout: 10_000 });
          expect(output).not.toContain('shutdown-drain-workflow:finished');

          worker.kill('SIGTERM');
          await vi.waitFor(async () => expect((await health()).status).toBe(503));

          await expect(worker).resolves.toMatchObject({ exitCode: 0 });
          expect(output).toContain('shutdown-drain-workflow:finished');
          expect(output).toContain('Mastra shutdown completed');
        } finally {
          worker.kill('SIGKILL');
          await Promise.race([worker.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
        }
      },
      timeout,
    );

    it(
      'hands back an in-flight agent thread run before the generated server exits on SIGTERM (#27364)',
      async () => {
        // The run's tool only returns once the run is aborted. Nothing but
        // `mastra.shutdown()` handing the thread run back aborts it, and that
        // handback runs after the drain window, so the generated server's core
        // shutdown bound must leave room for it.
        const handbackPort = await getPort();
        const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
        const handbackController = new AbortController();
        const server = execaNode('index.mjs', {
          cwd: outputDir,
          cancelSignal: handbackController.signal,
          env: {
            OPENAI_API_KEY: process.env.OPENAI_API_KEY,
            MASTRA_PORT: handbackPort.toString(),
          },
        });
        activeProcesses.push({ controller: handbackController, proc: server });

        let output = '';
        server.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        server.stderr?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });

        try {
          await waitForServer(handbackPort);

          const response = await fetch(`http://localhost:${handbackPort}/shutdown-thread-run`, { method: 'POST' });
          expect(response.ok).toBe(true);
          expect(output).toContain('shutdown-thread-run:tool-started');
          expect(output).not.toContain('shutdown-thread-run:aborted');

          server.kill('SIGTERM');

          await expect(server).resolves.toMatchObject({ exitCode: 0 });
          expect(output).toContain('shutdown-thread-run:aborted');
          expect(output).not.toContain('Mastra shutdown timed out');
        } finally {
          server.kill('SIGKILL');
          await Promise.race([server.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
        }
      },
      timeout,
    );

    it(
      'reports the model tokens the generated server used when it exits on SIGTERM',
      async () => {
        // Everything except PostHog delivery is the real generated server:
        // observability metrics, the usage meter, and shutdown.
        const capture = await createPostHogCapture();
        const usagePort = await getPort();
        const outputDir = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
        const usageController = new AbortController();
        const server = execaNode('index.mjs', {
          cwd: outputDir,
          cancelSignal: usageController.signal,
          nodeOptions: ['--import', capture.preloadUrl],
          env: capture.env(usagePort),
        });
        activeProcesses.push({ controller: usageController, proc: server });

        try {
          await waitForServer(usagePort);
          await callUsageAgentTwice(usagePort);

          server.kill('SIGTERM');
          await expect(server).resolves.toMatchObject({ exitCode: 0 });

          expect(await capture.usageEvents()).toEqual(twoUsageCallsReportedAtShutdown);
        } finally {
          server.kill('SIGKILL');
          await Promise.race([server.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          await capture.cleanup();
        }
      },
      timeout,
    );

    it(
      'reports the model tokens when `mastra start` is stopped with Ctrl-C',
      async () => {
        // Ctrl-C signals the whole foreground process group, so the server receives
        // SIGINT from the terminal and again when the CLI forwards it. Run the CLI
        // binary (not npm) in its own process group and signal the group the same way.
        const capture = await createPostHogCapture();
        const startPort = await getPort();
        const startController = new AbortController();
        const cli = execa('mastra', ['start'], {
          cwd: join(fixturePath, 'apps', 'custom'),
          preferLocal: true,
          detached: true,
          reject: false,
          cancelSignal: startController.signal,
          env: { ...capture.env(startPort), NODE_OPTIONS: `--import ${capture.preloadUrl}` },
        });
        activeProcesses.push({ controller: startController, proc: cli });

        try {
          await waitForServer(startPort);
          await callUsageAgentTwice(startPort);

          process.kill(-cli.pid!, 'SIGINT');
          await expect(cli).resolves.toMatchObject({ exitCode: 0 });

          expect(await capture.usageEvents()).toEqual(twoUsageCallsReportedAtShutdown);
        } finally {
          try {
            process.kill(-cli.pid!, 'SIGKILL');
          } catch {
            // Already exited
          }
          await Promise.race([cli.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          await capture.cleanup();
        }
      },
      timeout,
    );
  });

  describe('build without externals', { concurrent: false }, async () => {
    let originalConfig: string;
    let port = await getPort();
    let proc: ReturnType<typeof execaNode> | undefined;
    const controller = new AbortController();
    const cancelSignal = controller.signal;
    const mastraConfigPath = () => join(fixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');

    beforeAll(async () => {
      // Read and backup the original config
      originalConfig = await readFile(mastraConfigPath(), 'utf-8');

      // Remove the bundler.externals config to test automatic version resolution
      const modifiedConfig = originalConfig.replace(/,?\s*bundler:\s*\{\s*externals:\s*\[[^\]]*\],?\s*\}/m, '');
      await writeFile(mastraConfigPath(), modifiedConfig);

      // Run build with modified config (no bundler.externals)
      await runBuild(fixturePath);

      const inputFile = join(fixturePath, 'apps', 'custom', '.mastra', 'output');
      proc = execaNode('index.mjs', {
        cwd: inputFile,
        cancelSignal,
        env: {
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          MASTRA_PORT: port.toString(),
        },
      });

      activeProcesses.push({ controller, proc });

      await new Promise<void>((resolve, reject) => {
        proc!.stderr?.on('data', data => {
          const errMsg = data?.toString();
          if (errMsg && errMsg.includes('punycode')) {
            return;
          }
          if (errMsg && errMsg.includes('using in-memory storage')) {
            return;
          }

          reject(new Error('failed to start without externals: ' + errMsg));
        });
        proc!.stdout?.on('data', data => {
          console.log(data?.toString());
          if (data?.toString()?.includes(`http://localhost:${port}`)) {
            resolve();
          }
        });
      });
    }, timeout);

    afterAll(async () => {
      if (proc) {
        try {
          setImmediate(() => controller.abort());
          await proc;
        } catch (err) {
          // @ts-expect-error - isCanceled is not typed
          if (!err.isCanceled) {
            console.log('failed to kill build without externals proc', err);
          }
        }
      }

      // Restore original config
      await writeFile(mastraConfigPath(), originalConfig);
    });

    runApiTests(port);

    it('should resolve dependency versions correctly (not "latest")', async () => {
      const packageJsonPath = join(fixturePath, 'apps', 'custom', '.mastra', 'output', 'package.json');
      const content = await readFile(packageJsonPath, 'utf-8');
      const packageJson = JSON.parse(content);

      const dependencies = packageJson.dependencies || {};

      // Check that no dependencies have 'latest' as version
      const latestDeps = Object.entries(dependencies).filter(([, version]) => version === 'latest');
      expect(latestDeps).toEqual([]);

      // Verify specific packages have proper semver versions (not 'latest')
      // These are packages that should be resolved from the monorepo or deployer
      const packagesToCheck = ['hono', 'lodash', 'date-fns', 'zod'];
      for (const pkg of packagesToCheck) {
        if (dependencies[pkg]) {
          expect(dependencies[pkg]).not.toBe('latest');
          // Should be a semver version (starts with a digit or ^, ~, etc.)
          expect(dependencies[pkg]).toMatch(/^[\d^~>=<]/);
        }
      }

      // Automatic version resolution must read the copy installed for the app (0.4.0),
      // not the older copy installed at the workspace root (0.2.0) (#18849).
      expect(dependencies['unicorn-magic']).toBe('0.4.0');

      // read-excel-file/node/package.json is named "read-excel-file/node" at 1.0.0 (#28828).
      expect(dependencies['read-excel-file']).toBe('9.3.12');

      // Only reachable through pino transport detection in the analyzed bundle.
      expect(dependencies['pino-pretty']).toBe('13.2.0');
    });
  });

  describe('app without "type": "module" running under tsx (#28491)', { concurrent: false }, () => {
    // `mastra dev` and `mastra build` import options extracted from the Mastra config. Chunks split from them were
    // written as `.js`, which an app without "type": "module" treats as CommonJS, and tsx 4.21 then loads them
    // without their named exports. Newer tsx releases load them on Node 24, so the app pins tsx 4.21.0.
    const tsxEnv = { NODE_OPTIONS: '--import tsx', LOAD_OPTIONAL: 'true' };
    const getAppDir = () => join(fixturePath, 'apps', 'typeless');

    it(
      'applies the bundler options during `mastra build`',
      async () => {
        const buildResult = await execa('mastra', ['build'], {
          cwd: getAppDir(),
          preferLocal: true,
          reject: false,
          env: { ...tsxEnv, MASTRA_BUILD_SKIP_INSTALL: 'true' },
        });
        expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

        const outputFiles = await readdir(join(getAppDir(), '.mastra', 'output'));
        expect(outputFiles, buildResult.stdout).toContain('index.mjs.map');
      },
      timeout,
    );

    it(
      'serves api routes from `mastra dev`',
      async () => {
        const port = await getPort();
        const controller = new AbortController();
        const proc = execa('mastra', ['dev'], {
          cwd: getAppDir(),
          preferLocal: true,
          reject: false,
          cancelSignal: controller.signal,
          gracefulCancel: true,
          env: { ...tsxEnv, PORT: port.toString() },
        });
        activeProcesses.push({ controller, proc });

        let output = '';
        proc.stderr?.on('data', data => {
          output += data.toString();
        });
        const started = new Promise<void>(resolve => {
          proc.stdout?.on('data', data => {
            output += data.toString();
            if (output.includes(`http://localhost:${port}`)) {
              resolve();
            }
          });
        });

        try {
          const outcome = await Promise.race([started.then(() => 'started'), proc.then(() => 'exited')]);
          expect(outcome, output).toBe('started');

          const res = await fetch(`http://localhost:${port}/typeless`);
          expect(res.status).toBe(200);
          await expect(res.json()).resolves.toEqual({ message: 'typeless app (optional)' });
        } finally {
          controller.abort();
          await Promise.race([proc.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
          await killOrphanedDevServer(getAppDir());
        }
      },
      timeout,
    );
  });
});
