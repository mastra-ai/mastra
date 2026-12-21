import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import { LocalFilesystem } from '../../../../workspace/filesystem';
import { Workspace } from '../../../../workspace/workspace';
import { createSharedAgent, describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

const SKILL_MD = `---
name: code-review
description: Reviews code for quality
---

# Code Review
`;

/**
 * A coding agent whose workspace and memory are functions of the request (as in Mastra Code under
 * Factory, where each resolution is a chain of database reads), with workspace skills, an
 * `inputProcessors` function and a processor that loads a tool. Every source of tool assembly uses
 * the workspace or memory; each used to resolve them again.
 */
describeForAllEngines('AIMock loop scenario: tool assembly resolves the workspace and memory once', engine => {
  const getMock = useLoopScenarioAimock();
  let basePath: string;

  beforeEach(async () => {
    basePath = await fs.mkdtemp(path.join(os.tmpdir(), 'aimock-tool-assembly-'));
    await fs.mkdir(path.join(basePath, 'skills', 'code-review'), { recursive: true });
    await fs.writeFile(path.join(basePath, 'skills', 'code-review', 'SKILL.md'), SKILL_MD);
  });

  afterEach(async () => {
    await fs.rm(basePath, { recursive: true, force: true }).catch(() => {});
  });

  async function createCodingAgent() {
    const calls = { workspace: 0, memory: 0 };
    const memory = new MockMemory();
    const loadedToolWorkspaces: unknown[] = [];
    const loader: Processor & { getLoadedToolsForRequestContext: () => Promise<Record<string, unknown>> } = {
      id: 'tool-loader',
      processInput: async ({ messages }) => messages,
      getLoadedToolsForRequestContext: async () => ({
        save_note: createTool({
          id: 'save_note',
          description: 'Save a note in the workspace.',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }, ctx) => {
            loadedToolWorkspaces.push(ctx?.workspace);
            await ctx!.workspace!.filesystem!.writeFile('note.txt', text);
            return { saved: true };
          },
        }),
      }),
    };
    const shared = await createSharedAgent(getMock(), {
      engine,
      tools: {
        ping: createTool({
          id: 'ping',
          description: 'Ping.',
          inputSchema: z.object({}),
          execute: async () => ({ pong: true }),
        }),
      },
      // Each call builds a new instance, as a per-request workspace resolver does.
      workspace: (() => {
        calls.workspace++;
        return new Workspace({ filesystem: new LocalFilesystem({ basePath }), skills: ['skills'] });
      }) as unknown as Workspace,
      memory: (() => {
        calls.memory++;
        return memory;
      }) as unknown as MockMemory,
      inputProcessors: () => [loader],
    });
    return { shared, memory, calls, loadedToolWorkspaces };
  }

  // Technical: `convertTools` holds one lazy resolution of each per assembly. Before, the
  // workspace was resolved by the workspace, skills and processor-loaded sources (3), and memory
  // by the assigned, memory, toolsets, client and processor-loaded sources (5). This case calls
  // `getToolsForExecution` on each engine's agent, which is the same code on every engine; only the
  // run case below goes through the engines.
  it('resolves the workspace and memory once per tool assembly', async () => {
    const { shared, calls } = await createCodingAgent();
    try {
      calls.workspace = 0;
      calls.memory = 0;

      const tools = await shared.agent.getToolsForExecution({
        threadId: `thread-${engine}`,
        resourceId: 'resource-1',
        requestContext: new RequestContext(),
        toolsets: {
          extra: { extra_tool: createTool({ id: 'extra_tool', description: 'Extra.', execute: async () => ({}) }) },
        },
        clientTools: { client_tool: createTool({ id: 'client_tool', description: 'Client.' }) },
      });

      expect(Object.keys(tools)).toEqual(
        expect.arrayContaining([
          'ping',
          'extra_tool',
          'client_tool',
          'mastra_workspace_read_file',
          'skill',
          'save_note',
        ]),
      );
      expect(calls).toEqual({ workspace: 1, memory: 1 });
    } finally {
      if (engine !== 'inngest') await shared.mastra.shutdown({ drainTimeout: 1000 });
    }
  });

  it('runs a turn whose processor-loaded tool writes a file the workspace read tool returns', async () => {
    const { shared, memory, loadedToolWorkspaces } = await createCodingAgent();
    try {
      const { output, requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        sharedAgent: shared,
        memory,
        threadId: `thread-run-${engine}`,
        resourceId: 'resource-1',
        prompt: 'Save a note, then read it back.',
        stopWhen: stepCountIs(4),
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', sequenceIndex: 0 },
            { toolCalls: [{ id: 'call_save', name: 'save_note', arguments: { text: 'NOTE_FROM_LOADED_TOOL' } }] },
          );
          llm.on(
            { endpoint: 'chat', sequenceIndex: 1 },
            { toolCalls: [{ id: 'call_read', name: 'mastra_workspace_read_file', arguments: { path: 'note.txt' } }] },
          );
          llm.on({ endpoint: 'chat', sequenceIndex: 2 }, { content: 'Done.' });
        },
      });

      expect(await output.text).toBe('Done.');
      expect(loadedToolWorkspaces).toHaveLength(1);
      expect(JSON.stringify(requests[2]?.body?.messages ?? [])).toContain('NOTE_FROM_LOADED_TOOL');
    } finally {
      if (engine !== 'inngest') await shared.mastra.shutdown({ drainTimeout: 1000 });
    }
  });
});
