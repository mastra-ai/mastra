import { it, describe, expect, beforeAll, inject } from 'vitest';
import { join } from 'path';
import { setupMonorepo } from './prepare';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import getPort from 'get-port';
import { execa, execaNode } from 'execa';
import { timeout, activeProcesses, waitForServer } from './helpers';

describe.for([['pnpm'] as const])(`%s monorepo`, { concurrent: false }, ([pkgManager]) => {
  beforeAll(() => {
    process.env.pnpm_config_registry = inject('registry');
  });

  it.each(['shared', 'separate', 'alias'])(
    'serves Studio and reloads tools with a transitive Node dev server (%s)',
    async layout => {
      const separateCli = layout === 'separate';
      const root = await mkdtemp(join(tmpdir(), 'mastra strict dev '));
      const cwd = join(root, 'app');
      const cli = separateCli ? join(root, 'cli') : cwd;
      const src = join(cwd, 'src', 'mastra');
      const tag = inject('tag');
      try {
        await mkdir(src, { recursive: true });
        await writeFile(
          join(cwd, 'package.json'),
          JSON.stringify({
            name: 'strict-dev',
            private: true,
            type: 'module',
            dependencies: { '@mastra/core': tag, zod: '4' },
            devDependencies: separateCli ? {} : { mastra: tag },
          }),
        );
        if (layout === 'alias') {
          await writeFile(
            join(cwd, 'tsconfig.json'),
            JSON.stringify({ compilerOptions: { paths: { '@mastra/core/local': ['./context.ts'] } } }),
          );
          await writeFile(join(cwd, 'context.ts'), `export { RequestContext } from '@mastra/core/request-context';`);
        }
        const studio = join(root, 'custom-studio');
        if (separateCli) {
          await mkdir(cli);
          await writeFile(
            join(cli, 'package.json'),
            JSON.stringify({ dependencies: { mastra: tag, '@mastra/core': tag, zod: '4' } }),
          );
          await mkdir(join(studio, 'assets'), { recursive: true });
          await writeFile(
            join(studio, 'index.html'),
            '<html><body><script src="/assets/probe.js"></script></body></html>',
          );
          await writeFile(join(studio, 'assets/probe.js'), 'window.probe = true;');
        }
        for (const dir of new Set([cwd, cli])) {
          await writeFile(join(dir, '.npmrc'), `registry=${inject('registry')}/\n`);
          await writeFile(
            join(dir, 'pnpm-workspace.yaml'),
            'nodeLinker: isolated\nhoist: false\nallowBuilds:\n  esbuild: false\n',
          );
          await execa(pkgManager, ['install'], { cwd: dir });
        }
        await writeFile(
          join(src, 'index.ts'),
          `
        import { Mastra } from '@mastra/core/mastra';
        import { Agent } from '@mastra/core/agent';
        import { ping } from './ping';
        const probe = new Agent({ id: 'probe', name: 'probe', instructions: 'probe', model: 'openai/gpt-4o-mini', tools: { ping } });
        export const mastra = new Mastra({ agents: { probe } });
      `,
        );
        const edit = (revision: number) =>
          writeFile(
            join(src, 'ping.ts'),
            `
        import { createTool } from '@mastra/core/tools';
        import { z } from 'zod';
        import { RequestContext } from '${layout === 'alias' ? '@mastra/core/local' : '@mastra/core/request-context'}';
        export const ping = createTool({ id: 'ping', description: 'ping', inputSchema: z.object({}), execute: async (_, ctx) => ({ revision: ${revision}, shared: ctx.requestContext instanceof RequestContext }) });
      `,
          );
        await edit(1);
        expect(await readdir(join(cwd, 'node_modules', '@mastra'))).not.toContain('deployer');
        const port = await getPort();
        const base = `http://localhost:${port}`;
        const controller = new AbortController();
        const proc = execaNode(join(cli, 'node_modules/mastra/dist/bin.js'), ['dev'], {
          cwd,
          reject: false,
          cancelSignal: controller.signal,
          env: {
            PORT: String(port),
            MASTRA_STUDIO_PATH: separateCli ? studio : undefined,
            MASTRA_TELEMETRY_DISABLED: '1',
          },
        });
        activeProcesses.push({ controller, proc });
        try {
          await waitForServer(port);
          const entry = await readFile(join(cwd, '.mastra/output/index.mjs'), 'utf8');
          const packagedServer = /from ['"]file:\/\/[^'"]*\/deployer\/dist\/server\/index\.js['"]/;
          if (layout !== 'shared') {
            expect(entry).not.toMatch(packagedServer);
            expect(entry).toContain('/__hot-reload-status');
          } else {
            expect(entry).toMatch(packagedServer);
            expect(entry).not.toContain('/__hot-reload-status');
          }
          const page = await fetch(base, { headers: { accept: 'text/html' } });
          expect(page.status).toBe(200);
          expect(page.headers.get('content-type')).toContain('text/html');
          const asset = (await page.text()).match(/src="([^"]*assets\/[^"?]+\.js[^"]*)"/)?.[1];
          expect(asset).toBeTruthy();
          const script = await fetch(new URL(asset!, base));
          expect(script.status).toBe(200);
          expect(script.headers.get('content-type')).toContain('javascript');
          const ping = async () => {
            const response = await fetch(`${base}/api/agents/probe/tools/ping/execute`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: {} }),
            });
            expect(response.status).toBe(200);
            return response.json();
          };
          if (separateCli) expect(await script.text()).toBe('window.probe = true;');
          expect((await fetch(`${base}/api/agents/missing`)).status).toBe(404);
          expect(await ping()).toEqual({ revision: 1, shared: true });
          await edit(2);
          await expect.poll(ping, { timeout: 30000 }).toEqual({ revision: 2, shared: true });
        } finally {
          controller.abort();
          await proc;
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    timeout,
  );

  describe('deployer module aliases', { concurrent: false }, () => {
    it(
      'should replace aliased dependencies in every bundling pass',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-deployer-alias-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const mastraConfigPath = join(appDir, 'src', 'mastra', 'index.ts');
          const ajvShimPath = join(appDir, 'src', 'ajv-shim.mjs');
          const ajv2020ShimPath = join(appDir, 'src', 'ajv-2020-shim.mjs');
          const ajvFormatsShimPath = join(appDir, 'src', 'ajv-formats-shim.mjs');
          await Promise.all([
            writeFile(
              ajvShimPath,
              `globalThis.MASTRA_AJV_SHIM = true;
export class Ajv {
  compile() { const validate = () => true; validate.errors = null; return validate; }
  addFormat() { return this; }
  addKeyword() { return this; }
}
export default Ajv;
`,
            ),
            writeFile(ajv2020ShimPath, `export { Ajv as default, Ajv, Ajv as Ajv2020 } from './ajv-shim.mjs';\n`),
            writeFile(ajvFormatsShimPath, `export default function addFormats(ajv) { return ajv; }\n`),
          ]);

          const originalConfig = await readFile(mastraConfigPath, 'utf-8');
          const deployerSource = `
import { Deployer } from '@mastra/deployer';
import { aliasValidators } from '@inner/alias-source';

(globalThis as any).MASTRA_ALIAS_VALIDATORS = aliasValidators;

class AliasDeployer extends Deployer {
  protected platform = 'browser' as const;
  protected defaultExternalsPreset = true;

  constructor() { super({ name: 'alias-test' }); }

  async bundle(entryFile: string, outputDirectory: string, { toolsPaths, projectRoot }: { toolsPaths: (string | string[])[]; projectRoot: string }) {
    await this._bundle(\`
      import { scoreTracesWorkflow } from '@mastra/core/evals/scoreTraces';
      import { mastra } from '#mastra';
      import { createNodeServer, getToolExports } from '#server';
      import { tools } from '#tools';
      await createNodeServer(mastra, { tools: getToolExports(tools), studio: false });
      const storage = mastra.getStorage();
      if (storage) {
        if (!storage.disableInit) await storage.init();
        mastra.__registerInternalWorkflow(scoreTracesWorkflow);
      }
    \`, entryFile, {
      outputDirectory,
      projectRoot,
      alias: {
        ajv: '@inner/alias-source/replacement',
        'ajv/dist/2020.js': './src/ajv-2020-shim.mjs',
        'ajv-formats': './src/ajv-formats-shim.mjs',
      },
    }, toolsPaths);
  }

  async deploy(_outputDirectory: string) {}
}
`;
          await writeFile(
            mastraConfigPath,
            `${deployerSource}\n${originalConfig
              .replace(
                'export const mastra = new Mastra({',
                'export const mastra = new Mastra({\n  deployer: new AliasDeployer(),',
              )
              .replace(
                "externals: ['bcrypt', '@inner/subpath-only']",
                "externals: ['bcrypt', '@inner/subpath-only', '@mastra/deployer', 'ajv']",
              )}`,
          );

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, MASTRA_BUILD_SKIP_INSTALL: 'true' },
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          const outputFiles = (await readdir(outputDir)).filter(file => file.endsWith('.mjs'));
          const output = (await Promise.all(outputFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join(
            '\n',
          );
          expect(output).toContain('MASTRA_BROWSER_CJS_ALIAS_SHIM');
          expect(output).not.toContain('MASTRA_NODE_ALIAS_SHIM');
          // #29572: the deployer is stripped from the entry
          expect(output).not.toContain('alias-test');

          const outputPackageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
          expect(outputPackageJson.dependencies ?? {}).not.toHaveProperty('ajv');
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('generated server waitUntil', { concurrent: false }, () => {
    // Serverless entries (Vercel) pass the platform's waitUntil to the generated server so the
    // background thread title keeps running after the agent route has responded.
    it(
      'hands background title generation to the waitUntil passed to the generated server',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-wait-until-${pkgManager}-`));
        let controller: AbortController | undefined;
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const mastraDir = join(appDir, 'src', 'mastra');
          await writeFile(
            join(mastraDir, 'agents', 'title-agent.ts'),
            `import { Agent } from '@mastra/core/agent';
import { MockMemory } from '@mastra/core/memory';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const text = 'E2E Title';

const titleModel = {
  specificationVersion: 'v2' as const,
  provider: 'e2e-provider',
  modelId: 'e2e-title-model',
  supportedUrls: {},
  async doGenerate() {
    await new Promise(resolve => setTimeout(resolve, 300));
    return { content: [{ type: 'text' as const, text }], finishReason: 'stop' as const, usage, warnings: [] };
  },
  async doStream() {
    await new Promise(resolve => setTimeout(resolve, 300));
    const chunks = [
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'e2e-title', modelId: 'e2e-title-model', timestamp: new Date() },
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: text },
      { type: 'text-end', id: 'text' },
      { type: 'finish', finishReason: 'stop', usage },
    ];
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    };
  },
};

export const titleAgent = new Agent({
  id: 'title-agent',
  name: 'Title Agent',
  instructions: 'Reply with the title.',
  model: titleModel,
  memory: new MockMemory({ options: { generateTitle: true } }),
});
`,
          );

          const mastraConfigPath = join(mastraDir, 'index.ts');
          const originalConfig = await readFile(mastraConfigPath, 'utf-8');
          const deployerSource = `
import { Deployer } from '@mastra/deployer';
import { titleAgent } from '@/agents/title-agent';

class WaitUntilDeployer extends Deployer {
  constructor() { super({ name: 'wait-until-deployer' }); }

  async bundle(entryFile: string, outputDirectory: string, { toolsPaths, projectRoot }: { toolsPaths: (string | string[])[]; projectRoot: string }) {
    await this._bundle(\`
      import { mastra } from '#mastra';
      import { createNodeServer, getToolExports } from '#server';
      import { tools } from '#tools';
      const waitUntil = promise => {
        console.log('e2e-wait-until:registered');
        promise.then(() => console.log('e2e-wait-until:settled'));
      };
      void createNodeServer(mastra, { tools: getToolExports(tools), studio: false, waitUntil });
    \`, entryFile, { outputDirectory, projectRoot }, toolsPaths);
  }

  async deploy(_outputDirectory: string) {}
}
`;
          const patchedConfig = `${deployerSource}\n${originalConfig
            .replace(
              'export const mastra = new Mastra({',
              'export const mastra = new Mastra({\n  deployer: new WaitUntilDeployer(),',
            )
            .replace('agents: { innerAgent,', "agents: { 'title-agent': titleAgent, innerAgent,")
            .replace(/externals:\s*\[[^\]]*\]/, 'externals: true')}`;
          expect(patchedConfig).toContain('deployer: new WaitUntilDeployer(),');
          expect(patchedConfig).toContain("'title-agent': titleAgent");
          expect(patchedConfig).toContain('externals: true');
          await writeFile(mastraConfigPath, patchedConfig);

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const port = await getPort();
          controller = new AbortController();
          let serverOutput = '';
          const proc = execaNode(join(appDir, '.mastra', 'output', 'index.mjs'), [], {
            cwd: join(appDir, '.mastra', 'output'),
            cancelSignal: controller.signal,
            reject: false,
            env: { MASTRA_PORT: port.toString() },
          });
          activeProcesses.push({ controller, proc });
          proc.stdout?.on('data', data => (serverOutput += data.toString()));
          proc.stderr?.on('data', data => (serverOutput += data.toString()));
          await waitForServer(port).catch(error => {
            throw new Error(`${error.message}\n${serverOutput}`);
          });

          const thread = { thread: 'wait-until-thread', resource: 'wait-until-resource' };
          const res = await fetch(`http://localhost:${port}/api/agents/title-agent/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: 'Name this conversation', memory: thread }),
          });
          expect(res.status, await res.clone().text()).toBe(200);

          let title = '';
          for (let i = 0; i < 50 && (title !== 'E2E Title' || !serverOutput.includes('e2e-wait-until:settled')); i++) {
            await new Promise(resolve => setTimeout(resolve, 200));
            const threadRes = await fetch(
              `http://localhost:${port}/api/memory/threads/${thread.thread}?agentId=title-agent`,
            );
            if (threadRes.ok) title = (await threadRes.json()).title;
          }
          expect(title, serverOutput).toBe('E2E Title');
          expect(serverOutput).toContain('e2e-wait-until:registered');
          expect(serverOutput).toContain('e2e-wait-until:settled');
        } finally {
          controller?.abort();
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('side-effect imports', { concurrent: false }, () => {
    // The user-code bundle used `treeshake: 'smallest'`, which dropped `import './setup'` (#32986).
    it(
      "keeps the project's own side-effect imports in the build output (#32986)",
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-side-effects-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const mastraDir = join(appDir, 'src', 'mastra');
          const mastraConfigPath = join(mastraDir, 'index.ts');
          await writeFile(join(mastraDir, 'setup.ts'), `process.env.MASTRA_SIDE_EFFECT_MARKER = 'side-effect-ran';\n`);
          await writeFile(mastraConfigPath, `import './setup';\n${await readFile(mastraConfigPath, 'utf-8')}`);

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, MASTRA_BUILD_SKIP_INSTALL: 'true' },
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          const files = (await readdir(outputDir, { recursive: true })).filter(f => f.endsWith('.mjs'));
          const code = (await Promise.all(files.map(f => readFile(join(outputDir, f), 'utf-8')))).join('\n');
          expect(code).toContain('side-effect-ran');
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('bundler options with file-based agents', { concurrent: false }, () => {
    // `mastra build` bundles a generated wrapper when file-based agents exist. The wrapper has no
    // `new Mastra({...})`, so the `bundler` block was dropped for defaults (#29048), and the
    // config check and the public directory looked next to the wrapper (#29996).
    it(
      'reads index.ts and its public directory when the project has file-based agents (#29048, #29996)',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-fs-agents-bundler-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const mastraDir = join(appDir, 'src', 'mastra');
          const agentDir = join(mastraDir, 'agents', 'fs-helper');
          await mkdir(agentDir, { recursive: true });
          await mkdir(join(mastraDir, 'public'), { recursive: true });
          await Promise.all([
            writeFile(join(agentDir, 'config.ts'), `export default { model: 'openai/gpt-5-mini' };\n`),
            writeFile(join(agentDir, 'instructions.md'), 'You are a helper.\n'),
            writeFile(join(mastraDir, 'public', 'fs-agents-public.txt'), 'public\n'),
          ]);

          const mastraConfigPath = join(mastraDir, 'index.ts');
          const mastraConfig = await readFile(mastraConfigPath, 'utf-8');
          await writeFile(mastraConfigPath, mastraConfig.replace('bundler: {', 'bundler: {\n    sourcemap: true,'));

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, MASTRA_BUILD_SKIP_INSTALL: 'true' },
          });
          const buildOutput = `${buildResult.stdout}\n${buildResult.stderr}`;
          expect(buildResult.exitCode, buildOutput).toBe(0);
          expect(buildOutput).not.toContain('Invalid Mastra config');

          const outputFiles = await readdir(join(appDir, '.mastra', 'output'));
          expect(outputFiles).toContain('index.mjs.map');
          expect(outputFiles).toContain('fs-agents-public.txt');
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    // The wrapper only imports index.ts, so the build stripped the deployer from the wrapper
    // and left it, with its build-time dependencies, in the server bundle (#29996).
    it(
      'strips the deployer from index.ts when the project has file-based agents (#29996)',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-fs-agents-deployer-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const mastraDir = join(appDir, 'src', 'mastra');
          const agentDir = join(mastraDir, 'agents', 'fs-helper');
          await mkdir(agentDir, { recursive: true });
          await Promise.all([
            writeFile(join(agentDir, 'config.ts'), `export default { model: 'openai/gpt-5-mini' };\n`),
            writeFile(join(agentDir, 'instructions.md'), 'You are a fs-agents helper.\n'),
          ]);

          const mastraConfigPath = join(mastraDir, 'index.ts');
          const originalConfig = await readFile(mastraConfigPath, 'utf-8');
          const deployerSource = `
import { Deployer } from '@mastra/deployer';

class FsAgentsDeployer extends Deployer {
  constructor() { super({ name: 'fs-agents-deployer' }); }

  async bundle(entryFile: string, outputDirectory: string, { toolsPaths, projectRoot }: { toolsPaths: (string | string[])[]; projectRoot: string }) {
    await this._bundle(\`
      import { mastra } from '#mastra';
      import { createNodeServer, getToolExports } from '#server';
      import { tools } from '#tools';
      await createNodeServer(mastra, { tools: getToolExports(tools), studio: false });
    \`, entryFile, { outputDirectory, projectRoot }, toolsPaths);
  }

  async deploy(_outputDirectory: string) {}
}
`;
          const patchedConfig = `${deployerSource}\n${originalConfig
            .replace(
              'export const mastra = new Mastra({',
              'export const mastra = new Mastra({\n  deployer: new FsAgentsDeployer(),',
            )
            .replace(
              "externals: ['bcrypt', '@inner/subpath-only']",
              "externals: ['bcrypt', '@inner/subpath-only', '@mastra/deployer']",
            )}`;
          expect(patchedConfig).toContain('deployer: new FsAgentsDeployer(),');
          expect(patchedConfig).toContain("'@inner/subpath-only', '@mastra/deployer'");
          await writeFile(mastraConfigPath, patchedConfig);

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, MASTRA_BUILD_SKIP_INSTALL: 'true' },
          });
          const buildOutput = `${buildResult.stdout}\n${buildResult.stderr}`;
          expect(buildResult.exitCode, buildOutput).toBe(0);
          expect(buildOutput).not.toContain('Invalid Mastra config');

          const outputDir = join(appDir, '.mastra', 'output');
          const outputFiles = (await readdir(outputDir)).filter(file => file.endsWith('.mjs'));
          const output = (await Promise.all(outputFiles.map(file => readFile(join(outputDir, file), 'utf-8')))).join(
            '\n',
          );
          expect(output).toContain('You are a fs-agents helper.');
          expect(output).not.toContain('fs-agents-deployer');
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });
});
