import { APICallError } from '@internal/ai-sdk-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../../agent';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { MockMemory } from '../../memory/mock';
import { ProviderHistoryCompat } from '../../processors';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

/** Signs its thinking with the tools list and, like newer Claude models, rejects it under another list. */
function toolBoundClaude() {
  const calls: { tools: string; thinking: string[]; hasToolResult: boolean }[] = [];
  const model = new MockLanguageModelV2({
    provider: 'anthropic.messages',
    modelId: 'claude-test',
    doStream: async ({ prompt, tools }) => {
      const signature = (tools ?? [])
        .map(tool => tool.name)
        .sort()
        .join(',');
      const thinking = prompt.flatMap(message =>
        message.role === 'assistant'
          ? message.content
              .filter(part => part.type === 'reasoning')
              .map(part => String(part.providerOptions?.anthropic?.signature))
          : [],
      );
      const hasToolResult = prompt.some(message => message.role === 'tool');
      calls.push({ tools: signature, thinking, hasToolResult });

      if (thinking.some(signed => signed !== signature)) {
        throw new APICallError({
          message:
            'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. The `tools` list differs from the one this block was created with.',
          url: 'https://api.anthropic.com/v1/messages',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }

      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      return {
        stream: convertArrayToReadableStream(
          hasToolResult
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'building' },
                { type: 'text-end', id: 't' },
                { type: 'finish', finishReason: 'stop', usage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'reasoning-start', id: 'r' },
                { type: 'reasoning-delta', id: 'r', delta: 'plan is ready' },
                { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature } } },
                {
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: 'submit_plan',
                  input: JSON.stringify({ path: '.mastracode/plans/p.md' }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ],
        ),
      };
    },
  });
  return { model, calls };
}

it('continues after a plan approval that changes the tools under signed thinking (#31812)', async () => {
  const { model, calls } = toolBoundClaude();
  const agent = new Agent({
    id: 'planner',
    name: 'planner',
    instructions: 'test',
    model,
    errorProcessors: [new ProviderHistoryCompat()],
    tools: {
      write_note: createTool({
        id: 'write_note',
        description: 'write a note',
        inputSchema: z.object({ text: z.string() }),
        execute: async () => ({ written: true }),
      }),
    },
  });
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'signed-thinking-controller',
    storage: new InMemoryStore(),
    memory: new MockMemory({ storage: new InMemoryStore() }),
    modes: [
      {
        id: 'plan',
        name: 'Plan',
        default: true,
        agent,
        defaultModelId: 'mock-model',
        availableTools: ['submit_plan'],
        transitionsTo: 'build',
      },
      { id: 'build', name: 'Build', agent, defaultModelId: 'mock-model', availableTools: ['write_note'] },
    ],
  });
  await controller.init();
  const session = await controller.createSession({
    id: 'signed-thinking-session',
    ownerId: 'owner',
    resourceId: 'signed-thinking-user',
    threadId: 'signed-thinking-thread',
  });
  await controller.getMastra()?.startWorkers();
  const events: AgentControllerEvent[] = [];
  session.subscribe(event => events.push(event));
  await session.permissions.setForTool({ toolName: 'submit_plan', policy: 'allow' });

  void session.sendMessage({ content: 'plan it' }).catch(() => {});
  await vi.waitFor(() => expect(events.some(event => event.type === 'tool_suspended')).toBe(true), {
    timeout: 10_000,
  });
  await session.respondToToolSuspension({ toolCallId: 'call-1', resumeData: { action: 'approved' } });
  await vi.waitFor(
    () => expect(events.some(event => event.type === 'agent_end' && event.reason !== 'suspended')).toBe(true),
    { timeout: 10_000 },
  );

  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(calls).toEqual([
    { tools: 'submit_plan', thinking: [], hasToolResult: false },
    { tools: 'write_note', thinking: ['submit_plan'], hasToolResult: true },
    { tools: 'write_note', thinking: [], hasToolResult: true },
  ]);
}, 30_000);
