import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { prepareFsAgentsEntry, writeFsAgentsEntry } from '@mastra/deployer/build';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev } from 'wrangler';
import { z } from 'zod';

import { CloudflareDeployer } from './index.js';

const threadSchema = z.object({ title: z.string().optional() });

// workerd cancels a request's outstanding I/O once its response is sent unless the work is handed to
// ctx.waitUntil, so a title generated after the agent response only lands if the server forwards it.
describe('CloudflareDeployer background thread title generation in workerd', () => {
  const llm = new LLMock({ port: 0 });
  let projectDir: string;
  const previousSkipInstall = process.env.MASTRA_BUILD_SKIP_INSTALL;

  beforeAll(async () => {
    process.env.MASTRA_BUILD_SKIP_INSTALL = 'true';
    await llm.start();
    // The title call finishes well after the agent response has been sent.
    llm.on({ systemMessage: /title/i }, { content: 'Workerd Title' }, { chaos: { latencyMs: 1_500 } });
    llm.on({ endpoint: 'chat' }, { content: 'hi from aimock' });

    projectDir = await mkdtemp(join(import.meta.dirname, '..', '.workerd-test-'));
    const mastraDir = join(projectDir, 'src', 'mastra');
    await mkdir(mastraDir, { recursive: true });
    await mkdir(join(projectDir, 'node_modules', '@mastra'), { recursive: true });
    await symlink(join(import.meta.dirname, '..'), join(projectDir, 'node_modules', '@mastra', 'deployer-cloudflare'));
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'title-worker', type: 'module' }));
    // libsql can't run in workerd; the in-memory store lives as long as the isolate, which spans requests.
    await writeFile(
      join(mastraDir, 'index.ts'),
      `import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { CloudflareDeployer } from '@mastra/deployer-cloudflare';

const storage = new InMemoryStore();

export const mastra = new Mastra({
  deployer: new CloudflareDeployer({ name: 'title-worker' }),
  storage,
  agents: {
    edge: new Agent({
      id: 'edge',
      name: 'edge',
      instructions: 'Be brief.',
      model: { id: 'openai/gpt-4o-mini', url: '${llm.url.replace(/\/+$/, '')}/v1', apiKey: 'aimock-test-key' },
      memory: new MockMemory({ storage, options: { generateTitle: true } }),
    }),
  },
});
`,
    );
  });

  afterAll(async () => {
    if (previousSkipInstall === undefined) {
      delete process.env.MASTRA_BUILD_SKIP_INSTALL;
    } else {
      process.env.MASTRA_BUILD_SKIP_INSTALL = previousSkipInstall;
    }
    await llm.stop();
    await rm(projectDir, { recursive: true, force: true });
  });

  it('persists the generated title after the agent route has responded', async () => {
    const mastraDir = join(projectDir, 'src', 'mastra');
    const userEntry = join(mastraDir, 'index.ts');
    const outputDirectory = join(projectDir, '.mastra');

    // Same steps, in the same order, as the platform deployer branch of packages/cli/src/commands/build/build.ts.
    const fsAgents = await prepareFsAgentsEntry(mastraDir, userEntry, outputDirectory);
    const deployer = new CloudflareDeployer({ name: 'title-worker' });
    deployer.setConfigEntryFile(userEntry);
    const toolsPaths = deployer.getAllToolPaths(mastraDir, fsAgents.toolPaths);
    await deployer.prepare(outputDirectory);
    await writeFsAgentsEntry(fsAgents);
    await deployer.bundle(fsAgents.entryFile, outputDirectory, { toolsPaths, projectRoot: projectDir });

    const cwd = process.cwd();
    process.chdir(projectDir);
    try {
      const dev = await unstable_dev(join(outputDirectory, 'output', 'index.mjs'), {
        config: join(projectDir, 'wrangler.jsonc'),
        ip: '127.0.0.1',
        port: 0,
        logLevel: 'error',
        experimental: { disableExperimentalWarning: true, testMode: true },
      });
      try {
        const generate = await dev.fetch('/api/agents/edge/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            messages: 'Plan a trip to Lisbon',
            memory: { thread: 'thread-1', resource: 'user-1' },
          }),
        });
        expect(generate.status, await generate.clone().text()).toBe(200);

        let title: string | undefined;
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const thread = await dev.fetch('/api/memory/threads/thread-1?agentId=edge');
          expect(thread.status, await thread.clone().text()).toBe(200);
          title = threadSchema.parse(await thread.json()).title;
          if (title === 'Workerd Title') break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        expect(title, JSON.stringify(llm.getRequests().map(request => request.body))).toBe('Workerd Title');
      } finally {
        await dev.stop();
      }
    } finally {
      process.chdir(cwd);
    }
  }, 120_000);
});
