import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { MockLanguageModelV2 } from './mock-model';

describe('resuming a call to a tool that was removed', () => {
  it.each(['lookup', 'toString', 'constructor'])('reports the missing tool to the model for %s', async toolName => {
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV2({
      doGenerate: async ({ prompt }: any) => {
        prompts.push(prompt);
        const first = prompts.length === 1;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: first ? 'tool-calls' : 'stop',
          content: first
            ? [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: '{}' }]
            : [{ type: 'text', text: 'done' }],
        } as any;
      },
    });
    const tool = createTool({
      id: 'removable',
      description: 'Suspends',
      inputSchema: z.object({}),
      execute: async (_input, { agent }) => agent!.suspend({}),
    });
    let removed = false;
    const agent = new Agent({
      id: 'resumer',
      name: 'resumer',
      instructions: 'x',
      model,
      tools: () => (removed ? {} : { [toolName]: tool }) as any,
    });
    new Mastra({ agents: { resumer: agent }, storage: new InMemoryStore(), logger: false });

    const suspended = await agent.generate('go');
    expect(suspended.finishReason).toBe('suspended');
    removed = true;
    const resumed = await agent.resumeGenerate({}, { runId: suspended.runId! });

    expect(resumed.text).toBe('done');
    expect(prompts).toHaveLength(2);
    const sent = JSON.stringify(prompts[1]);
    expect(sent).toContain('call-1');
    expect(sent).toMatch(/not found/i);
  });
});
