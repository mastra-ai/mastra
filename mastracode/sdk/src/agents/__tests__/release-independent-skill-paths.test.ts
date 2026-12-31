/**
 * a new plugin release must not change the system text that comes before Anthropic's cache marks.
 *
 * Two fixture releases hold the same plugin skills under different install paths. The real Mastra Code
 * workspace and the real core Agent build the system messages, and an in-process mock model captures
 * the prompt. Nothing reaches a provider, and no session, plugin, credential or database is loaded.
 *
 * Big strings are compared with a boolean and a short message, so a failure never diffs whole prompts.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { OBSERVATION_CONTEXT_PROMPT } from '@mastra/memory/processors';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANTHROPIC_PROMPT_CACHE_TTL } from '../../providers/anthropic-prompt-cache.js';
// A namespace import, so the file still loads where the skills processor helper does not exist yet:
// the Agent then adds its default skills processor, and the assertions below show what that costs.
import * as workspaceModule from '../workspace.js';

const { getDynamicWorkspace } = workspaceModule;

const SKILLS: Record<string, string> = {
  'plan-work': '---\nname: plan-work\ndescription: Plan the work.\n---\n\n# Plan\n',
  review: '---\nname: review\ndescription: Review a change.\n---\n\n# Review\n',
};
const REFERENCE = { dir: 'plan-work', file: 'references/notes.md', text: 'Plan notes.\n' };
const PLAN_LOCATION = 'plugin:tools/plan-work/SKILL.md';

function toStream(chunks: any[]) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

const textTurn = () => ({
  rawCall: { rawPrompt: null, rawSettings: {} },
  warnings: [],
  stream: toStream([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'id-1', modelId: 'mock', timestamp: new Date(0) },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: 'OK' },
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]),
});

const toolTurn = (toolName: string, input: unknown) => ({
  rawCall: { rawPrompt: null, rawSettings: {} },
  warnings: [],
  stream: toStream([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
    { type: 'tool-call', toolCallId: 'call-1', toolCallType: 'function', toolName, input: JSON.stringify(input) },
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ]),
});

/** The index of the first entry that differs, or -1 when both lists are equal. */
function firstDifference(a: string[], b: string[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return i;
  return -1;
}

describe('plugin skill paths in the system prompt', () => {
  let base: string;
  let project: string;
  let home: string;

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mc-skill-paths-')));
    project = path.join(base, 'project');
    home = path.join(base, 'home');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(home, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  async function makeRelease(sha: string, overrides: Record<string, string> = {}): Promise<string> {
    const root = path.join(base, 'releases', 'tools', sha, 'skills');
    for (const [dir, text] of Object.entries({ ...SKILLS, ...overrides })) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
      await fs.writeFile(path.join(root, dir, 'SKILL.md'), text);
    }
    await fs.mkdir(path.dirname(path.join(root, REFERENCE.dir, REFERENCE.file)), { recursive: true });
    await fs.writeFile(path.join(root, REFERENCE.dir, REFERENCE.file), REFERENCE.text);
    return root;
  }

  function requestContextFor(root: string): RequestContext {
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

  /**
   * One turn through the real workspace and Agent. With `tool`, the mock model calls that tool first.
   * Returns the first prompt the model received, its tools, and the tool's result.
   */
  async function turnFor(root: string, tool?: { name: string; input: unknown }) {
    const requestContext = requestContextFor(root);
    const workspace = await getDynamicWorkspace({ requestContext });
    const prompts: any[][] = [];
    let capturedTools: unknown;
    const agent = new Agent({
      id: 'skill-paths-agent',
      name: 'skill paths agent',
      instructions: 'You are a test agent.',
      // The same skills processor the Mastra Code agent configures for each request.
      inputProcessors: ({ requestContext }) => {
        const skills = (workspaceModule as any).mastraCodeSkillsProcessor?.({ workspace, requestContext });
        return skills ? [skills] : [];
      },
      workspace,
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ prompt, tools }: { prompt: any[]; tools?: unknown }) => {
          prompts.push(prompt);
          if (prompts.length === 1) capturedTools = tools;
          return tool && prompts.length === 1 ? toolTurn(tool.name, tool.input) : textTurn();
        },
      }) as any,
    });
    const result = await agent.stream('Hello', { requestContext });
    let toolResult: string | undefined;
    for await (const chunk of result.fullStream as AsyncIterable<any>) {
      if (chunk.type === 'tool-result') toolResult = String(chunk.payload?.result);
    }
    expect(prompts.length > 0, 'the mock model was not called').toBe(true);
    return { prompt: prompts[0]!, tools: JSON.stringify(capturedTools ?? null), toolResult, workspace };
  }

  const systemOf = (prompt: any[]) => prompt.filter(m => m.role === 'system').map(m => String(m.content));

  /** The prompt as memory would extend and hint it, marked by Mastra Code's Anthropic cache processor. */
  async function markedPrompt(prompt: any[]) {
    const lastSystem = prompt.map(m => m.role).lastIndexOf('system');
    const withMemory = [
      ...prompt.slice(0, lastSystem),
      {
        ...prompt[lastSystem],
        providerOptions: { mastra: { cacheBoundary: true, boundaryName: 'before-observations' } },
      },
      { role: 'system', content: `${OBSERVATION_CONTEXT_PROMPT}\n<observations>synthetic</observations>` },
      ...prompt.slice(lastSystem + 1),
    ];
    const result = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL }).processLLMRequest({
      prompt: withMemory,
      apiProviderId: 'anthropic.messages',
      state: {},
    } as any);
    const marked = result!.prompt;
    const marks = (marked as any[]).flatMap((m, i) => {
      const own = m.providerOptions?.anthropic?.cacheControl;
      const part = Array.isArray(m.content) ? m.content.at(-1)?.providerOptions?.anthropic?.cacheControl : undefined;
      return own || part ? [i] : [];
    });
    return { marked: marked as any[], marks };
  }

  it('gives byte-identical system messages for two releases with the same skills', async () => {
    const a = await turnFor(await makeRelease('aaaa'));
    const b = await turnFor(await makeRelease('bbbb'));
    const systemA = systemOf(a.prompt);
    const systemB = systemOf(b.prompt);
    const differs = firstDifference(systemA, systemB);
    // The byte-stability check comes first, so it is the assertion that fails when release paths leak in.
    expect(differs === -1, `BYTES: system messages differ between releases at message ${differs}`).toBe(true);
    expect(systemA.join('\n').includes('releases/tools/aaaa'), 'system text names release aaaa').toBe(false);
    // Tools come before system text in an Anthropic request, so they must not name the release either.
    expect(a.tools.includes('releases/tools/aaaa'), 'tools name release aaaa').toBe(false);
    expect(b.tools === a.tools, 'tool definitions differ between releases').toBe(true);
  });

  it('still names the plugin skills and the plugin folder access in the prompt', async () => {
    const { prompt } = await turnFor(await makeRelease('aaaa'));
    const system = systemOf(prompt).join('\n');
    expect(system.includes(`<location>${PLAN_LOCATION}</location>`), 'catalog lacks plan-work location').toBe(true);
    expect(system.includes('<location>plugin:tools/review/SKILL.md</location>'), 'catalog lacks review location').toBe(
      true,
    );
    expect(system.includes('the skills folder of plugin "tools"'), 'filesystem text lacks plugin label').toBe(true);
  });

  it('puts the same cache marks in the same places, and the plugin text sits inside the marked prefix', async () => {
    const a = await markedPrompt((await turnFor(await makeRelease('aaaa'))).prompt);
    const b = await markedPrompt((await turnFor(await makeRelease('bbbb'))).prompt);
    expect(b.marks).toEqual(a.marks);

    const memoryIndex = a.marked.findIndex(m => String(m.content).startsWith(OBSERVATION_CONTEXT_PROMPT));
    expect(a.marks).toContain(memoryIndex - 1);
    const catalogIndex = a.marked.findIndex(m => String(m.content).includes('<available_skills>'));
    const filesystemIndex = a.marked.findIndex(m => String(m.content).includes('following allowed paths'));
    expect(catalogIndex).toBeGreaterThanOrEqual(0);
    expect(filesystemIndex).toBeGreaterThanOrEqual(0);
    expect(catalogIndex).toBeLessThan(memoryIndex);
    expect(filesystemIndex).toBeLessThan(memoryIndex);

    const prefix = (marked: any[]) => marked.slice(0, memoryIndex).map(m => JSON.stringify(m));
    const differs = firstDifference(prefix(a.marked), prefix(b.marked));
    expect(differs === -1, `PREFIX: marked prefix differs between releases at message ${differs}`).toBe(true);
  });

  it('still changes the prompt when a skill itself changes (negative control)', async () => {
    const a = await turnFor(await makeRelease('aaaa'));
    const changed = await turnFor(
      await makeRelease('cccc', { 'plan-work': '---\nname: plan-work\ndescription: Plan it differently.\n---\n' }),
    );
    const systemA = systemOf(a.prompt);
    const systemC = systemOf(changed.prompt);
    const differing = systemA.flatMap((text, i) => (text === systemC[i] ? [] : [i]));
    expect(differing.length, 'CONTROL: number of system messages that differ').toBe(1);
    expect(systemA[differing[0]!]!.includes('<available_skills>'), 'the differing message is not the catalog').toBe(
      true,
    );
    expect(systemC.join('\n').includes('Plan it differently.'), 'changed description missing').toBe(true);
  });

  it('gives the same bytes when the same release is rendered twice', async () => {
    const root = await makeRelease('aaaa');
    const first = systemOf((await turnFor(root)).prompt);
    const second = systemOf((await turnFor(root)).prompt);
    const differs = firstDifference(first, second);
    expect(differs === -1, `same release rendered differently at message ${differs}`).toBe(true);
  });

  it('resolves a listed location to the release this workspace loaded, even after a newer one appears', async () => {
    const rootA = await makeRelease('aaaa');
    const { workspace: workspaceA } = await turnFor(rootA);
    const rootB = await makeRelease('bbbb', { 'plan-work': '---\nname: plan-work\ndescription: Newer.\n---\n' });

    const fromA = await workspaceA.skills!.get(PLAN_LOCATION);
    expect(fromA?.path).toBe(path.join(rootA, 'plan-work'));
    expect(fromA?.description).toBe('Plan the work.');

    const { workspace: workspaceB } = await turnFor(rootB);
    expect((await workspaceB.skills!.get(PLAN_LOCATION))?.path).toBe(path.join(rootB, 'plan-work'));
    expect((await workspaceA.skills!.get('plugin:tools/review/SKILL.md'))?.path).toBe(path.join(rootA, 'review'));
  });

  it('activates a plugin skill through the skill tool by its listed location', async () => {
    const root = await makeRelease('aaaa');
    const { toolResult } = await turnFor(root, { name: 'skill', input: { name: PLAN_LOCATION } });
    expect(toolResult !== undefined, 'the skill tool returned no result').toBe(true);
    expect(toolResult!.includes('# Plan'), `SKILL: skill tool did not load ${PLAN_LOCATION}`).toBe(true);
  });

  it("names a plugin skill's own folder when it activates a skill with scripts, so the scripts can be run", async () => {
    const root = await makeRelease('aaaa');
    const folder = path.join(root, 'plan-work');
    await fs.mkdir(path.join(folder, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(folder, 'scripts', 'run.sh'), '#!/bin/sh\necho planned\n');
    const { toolResult } = await turnFor(root, { name: 'skill', input: { name: PLAN_LOCATION } });
    expect(toolResult !== undefined, 'the skill tool returned no result').toBe(true);
    expect(toolResult!.includes('- scripts/run.sh'), 'activation lacks the scripts list').toBe(true);
    const named = /Skill folder: (.+)/.exec(toolResult!)?.[1]?.trim();
    expect(named, 'activation names no skill folder').toBe(folder);
    await expect(fs.access(path.join(named!, 'scripts', 'run.sh'))).resolves.toBeUndefined();
  });

  it('adds no folder line for a skill outside every plugin root, whose catalog location is already its path', async () => {
    const root = await makeRelease('aaaa');
    const folder = path.join(project, '.mastracode', 'skills', 'local-work');
    await fs.mkdir(path.join(folder, 'scripts'), { recursive: true });
    await fs.writeFile(
      path.join(folder, 'SKILL.md'),
      '---\nname: local-work\ndescription: Do local work.\n---\n\n# Local\n',
    );
    await fs.writeFile(path.join(folder, 'scripts', 'run.sh'), '#!/bin/sh\necho local\n');
    const { toolResult } = await turnFor(root, { name: 'skill', input: { name: 'local-work' } });
    expect(toolResult !== undefined, 'the skill tool returned no result').toBe(true);
    expect(toolResult!.includes('# Local'), 'SKILL: skill tool did not load local-work').toBe(true);
    expect(toolResult!.includes('Skill folder:'), 'a project skill gained a folder line').toBe(false);
  });

  it('reads a plugin skill file through skill_read by its listed location', async () => {
    const root = await makeRelease('aaaa');
    const { toolResult } = await turnFor(root, {
      name: 'skill_read',
      input: { skillName: PLAN_LOCATION, path: REFERENCE.file },
    });
    expect(toolResult !== undefined, 'skill_read returned no result').toBe(true);
    expect(toolResult!.includes('Plan notes.'), `READ: skill_read did not read ${REFERENCE.file}`).toBe(true);
  });

  it('keeps the plugin folder exactly as accessible as before, with no links added', async () => {
    const root = await makeRelease('aaaa');
    const { workspace } = await turnFor(root);
    const filesystem = workspace.filesystem as any;
    expect((filesystem.allowedPaths as string[]).includes(root), 'plugin folder is no longer allowed').toBe(true);
    const text = await filesystem.readFile(path.join(root, 'plan-work', 'SKILL.md'), { encoding: 'utf-8' });
    expect(String(text).includes('# Plan'), 'plugin skill file is not readable').toBe(true);
    // The temp folder is itself an allowed path, so probe a path outside it (nothing is created there).
    await expect(filesystem.readFile('/var/empty/not-allowed/x.txt')).rejects.toThrow(/Permission|access/i);
    // Nothing in the test folder (releases, project, home) became a link.
    const entries = await fs.readdir(base, { recursive: true, withFileTypes: true });
    const links = entries.filter(entry => entry.isSymbolicLink()).map(entry => path.join(entry.parentPath, entry.name));
    expect(links.length === 0, `links were created: ${links.join(', ')}`).toBe(true);
  });
});
