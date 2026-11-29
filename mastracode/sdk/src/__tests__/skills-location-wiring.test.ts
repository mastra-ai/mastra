/**
 * r722: the Mastra Code agent itself must list plugin skills by plugin name, not by install path.
 *
 * Builds the real code agent with createMastraCode (plugins, MCP, hooks and env files off) and asks it
 * for the input processors it would run for a request whose plugin skills live in a release folder.
 * Nothing reaches a provider.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMastraCode } from '../index.js';

vi.setConfig({ testTimeout: 60_000 });

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch(): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'mc-r722-wiring-')));
  directories.push(directory);
  return directory;
}

function release(base: string, sha: string): string {
  const root = path.join(base, 'releases', 'director', sha, 'skills');
  mkdirSync(path.join(root, 'member-plan'), { recursive: true });
  writeFileSync(
    path.join(root, 'member-plan', 'SKILL.md'),
    '---\nname: member-plan\ndescription: Plan the work.\n---\n\n# Plan\n',
  );
  return root;
}

async function codeAgent(directory: string) {
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath: path.join(directory, 'settings.json'),
    storage: new LibSQLStore({ id: 'r722-wiring', url: `file:${path.join(directory, 'mastra.db')}` }),
    storageBackend: 'libsql',
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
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
    pluginSkillRoots: [{ pluginId: 'director', path: root }],
  });
  requestContext.set('controller', { modeId: 'build', getState, session: { state: { get: getState } } });
  return requestContext;
}

describe('Mastra Code agent skills catalog (r722)', () => {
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
    expect(configuredSkills.length, 'R722-WIRING: the code agent configures no skills processor').toBe(1);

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
      system.includes('<location>plugin:director/member-plan/SKILL.md</location>'),
      'catalog lacks the plugin location',
    ).toBe(true);
    expect(system.includes('releases/director/aaaa'), 'catalog names the release folder').toBe(false);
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
