/**
 * the Mastra Code agent itself must list plugin skills by plugin name, not by install path.
 *
 * Builds the real code agent with createMastraCode (plugins, MCP, hooks and env files off) and asks it
 * for the input processors it would run for a request whose plugin skills live in a release folder.
 * Nothing reaches a provider.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageList } from '@mastra/core/agent';
import type { InputProcessor } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';

type CodeConfig = NonNullable<Parameters<typeof createMastraCode>[0]>;

vi.setConfig({ testTimeout: 60_000 });

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch(): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mc-wiring-')));
  directories.push(directory);
  return directory;
}

function release(base: string, sha: string): string {
  const root = path.join(base, 'releases', 'tools', sha, 'skills');
  mkdirSync(path.join(root, 'plan-work'), { recursive: true });
  writeFileSync(
    path.join(root, 'plan-work', 'SKILL.md'),
    '---\nname: plan-work\ndescription: Plan the work.\n---\n\n# Plan\n',
  );
  return root;
}

async function codeAgent(directory: string, inputProcessors?: CodeConfig['inputProcessors']) {
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath: path.join(directory, 'settings.json'),
    storage: new LibSQLStore({ id: 'skill-wiring', url: `file:${path.join(directory, 'mastra.db')}` }),
    storageBackend: 'libsql',
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    inputProcessors,
  });
  return code.controller.getMastra()!.getAgentById('code-agent');
}

function requestContextFor(project: string, home: string, root: string): RequestContext {
  const requestContext = new RequestContext();
  const getState = () => ({
    projectPath: project,
    homeDir: home,
    sandboxAllowedPaths: [],
    pluginSkillPaths: [root],
    pluginSkillRoots: [{ pluginId: 'tools', path: root }],
  });
  requestContext.set('controller', { modeId: 'build', getState, session: { state: { get: getState } } });
  return requestContext;
}

describe('Mastra Code agent skills catalog', () => {
  it('configures one skills processor that lists plugin skills by plugin name', async () => {
    const base = scratch();
    const project = path.join(base, 'project');
    const home = path.join(base, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    const root = release(base, 'aaaa');

    const agent = await codeAgent(base);
    const requestContext = requestContextFor(project, home, root);

    const configured = await agent.listConfiguredInputProcessors(requestContext);
    const configuredSkills = configured.filter((p: any) => p.id === 'skills-processor');
    expect(configuredSkills.length, 'WIRING: the code agent configures no skills processor').toBe(1);

    // The Agent skips its own default skills processor when one is configured, so the catalog has one source.
    // listInputProcessors folds the lane into one workflow, so read the lane before that step.
    const all = await (agent as any).resolveInputProcessors(requestContext);
    expect(all.filter((p: any) => p.id === 'skills-processor').length, 'skills processors in the full lane').toBe(1);

    const messageList = new MessageList();
    await (configuredSkills[0] as any).processInputStep({ messageList, stepNumber: 1, requestContext });
    const system = messageList
      .getSystemMessages()
      .map(m => String(m.content))
      .join('\n');
    expect(
      system.includes('<location>plugin:tools/plan-work/SKILL.md</location>'),
      'catalog lacks the plugin location',
    ).toBe(true);
    expect(system.includes('releases/tools/aaaa'), 'catalog names the release folder').toBe(false);
  });

  it.each([
    ['as a list', (processor: InputProcessor) => [processor]],
    ['from a resolver', (processor: InputProcessor) => () => [processor]],
  ] as const)(
    "leaves the catalog out when the embedder's processors discover skills on demand (%s)",
    async (_label, wrap) => {
      const base = scratch();
      const project = path.join(base, 'project');
      const home = path.join(base, 'home');
      mkdirSync(project, { recursive: true });
      mkdirSync(home, { recursive: true });
      const root = release(base, 'aaaa');
      const onDemand: InputProcessor = { id: 'embedder-skill-search', providesSkillDiscovery: 'on-demand' };

      const agent = await codeAgent(base, wrap(onDemand));
      const all = await (agent as any).resolveInputProcessors(requestContextFor(project, home, root));
      const ids = all.map((p: any) => p.id);
      expect(ids.includes('embedder-skill-search'), 'the embedder processor is missing').toBe(true);
      expect(ids.includes('skills-processor'), 'an eager catalog runs beside on-demand discovery').toBe(false);
    },
  );

  it("keeps only the embedder's own skills processor when it configures one", async () => {
    const base = scratch();
    const project = path.join(base, 'project');
    const home = path.join(base, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    const root = release(base, 'aaaa');
    const own: InputProcessor = { id: 'skills-processor', name: 'embedder catalog' };

    const agent = await codeAgent(base, [own]);
    const all = await (agent as any).resolveInputProcessors(requestContextFor(project, home, root));
    const skills = all.filter((p: any) => p.id === 'skills-processor');
    expect(skills.length, 'skills processors in the full lane').toBe(1);
    expect(skills[0], 'the catalog is not the embedder processor').toBe(own);
  });

  it('keeps the input lane when the workspace cannot be resolved', async () => {
    const base = scratch();
    const agent = await codeAgent(base);
    // No project path: the workspace resolver throws. The lane also runs outside requests, where a
    // throw would drop every processor, so it must resolve without a skills processor instead.
    const requestContext = new RequestContext();
    requestContext.set('controller', {
      modeId: 'build',
      getState: () => ({}),
      session: { state: { get: () => ({}) } },
    });
    const configured = await agent.listConfiguredInputProcessors(requestContext);
    expect(configured.length > 0, 'the lane lost its processors').toBe(true);
    expect(
      configured.some((p: any) => p.id === 'skills-processor'),
      'skills processor without a workspace',
    ).toBe(false);
  });
});
