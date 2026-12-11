import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

type Call = { toolName: string; input: unknown } | { text: string };

function scriptedModel(calls: Call[]) {
  let step = 0;
  return new MockLanguageModelV2({
    doGenerate: async () => {
      const call = calls[step++] ?? { text: 'Done.' };
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if ('text' in call) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop' as const,
          usage,
          content: [{ type: 'text' as const, text: call.text }],
          warnings: [],
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls' as const,
        usage,
        content: [
          {
            type: 'tool-call' as const,
            toolCallId: `call-${step}`,
            toolName: call.toolName,
            input: JSON.stringify(call.input),
          },
        ],
        warnings: [],
      };
    },
  });
}

type RunResult = Awaited<ReturnType<Agent['generate']>>;

function toolOutputs(result: RunResult): Array<{ error?: string; result?: any }> {
  return result.steps.flatMap(step =>
    step.content.flatMap((part: any) => {
      if (part.type !== 'tool-result') return [];
      if (part.output?.type === 'error-text') return [{ error: String(part.output.value) }];
      return [{ result: part.output?.value ?? part.output }];
    }),
  );
}

function heldAddresses(result: RunResult): string[] {
  const read = toolOutputs(result)[0]!;
  if (read.error) throw new Error(read.error);
  return (read.result.scopes as Array<{ address: string }>).map(scope => scope.address).sort();
}

async function runWithThreadMetadata(
  metadata: Record<string, unknown> | undefined,
  warn: (message: string, meta?: Record<string, unknown>) => void = () => {},
) {
  const storage = new InMemoryStore({ id: 'thread-scopes' });
  const memory = new MockMemory({ storage });
  await memory.createThread({ threadId: 'thread-1', resourceId: 'slack:U123', ...(metadata ? { metadata } : {}) });
  const knowledge = new Knowledge({
    storage,
    tools: true,
    scopes: {
      ...knowledgeMemoryScopes(),
      'kb:$kbId': { children: [{ name: 'internal' }] },
      'org:$orgId': { access: [] },
    },
  });
  const agent = new Agent({
    id: 'a1b2',
    name: 'a1b2',
    instructions: 'x',
    model: scriptedModel([{ toolName: 'knowledge_read', input: {} }]),
    knowledge,
    memory,
    scopes: ['org:org_2x9'],
  });
  vi.spyOn(agent.logger, 'warn').mockImplementation(warn);
  return heldAddresses(
    await agent.generate('who am I', { maxSteps: 2, memory: { resource: 'slack:U123', thread: 'thread-1' } }),
  );
}

describe('thread metadata Knowledge scopes', () => {
  it('holds a declared scope the host stored on the thread', async () => {
    const held = await runWithThreadMetadata({ mastra__knowledgeScopes: ['kb:docs'] });
    expect(held).toContain('kb:docs');
  });

  it('holds nothing extra without the metadata key', async () => {
    const held = await runWithThreadMetadata(undefined);
    expect(held).not.toContain('kb:docs');
  });

  it('drops undeclared, identity and malformed values without failing the run', async () => {
    const held = await runWithThreadMetadata({
      mastra__knowledgeScopes: [
        'nope:x',
        'org:other',
        'resource:slack%3AU999',
        'thread:t9',
        'agent:evil',
        'kb:docs',
        7,
        'no-colon',
      ],
    });
    expect(held).toContain('kb:docs');
    expect(held).not.toContain('nope:x');
    expect(held).not.toContain('org:other');
    expect(held).not.toContain('resource:slack%3AU999');
    expect(held).not.toContain('thread:t9');
    expect(held).not.toContain('agent:evil');
  });

  it('logs each dropped value with its reason', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    await runWithThreadMetadata({ mastra__knowledgeScopes: ['kb:docs', 'nope:x', 'thread:t9', 7] }, (_message, meta) =>
      warnings.push(meta),
    );
    expect(warnings).toEqual([
      { threadId: 'thread-1', value: 'nope:x', reason: 'undeclared' },
      { threadId: 'thread-1', value: 'thread:t9', reason: 'identity' },
      { threadId: 'thread-1', value: 7, reason: 'not-string' },
    ]);
  });

  it('drops a declared child scope without losing the valid scopes beside it', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    const held = await runWithThreadMetadata(
      { mastra__knowledgeScopes: ['kb:docs/internal', 'kb:docs'] },
      (_message, meta) => warnings.push(meta),
    );
    expect(held).toContain('kb:docs');
    expect(held).not.toContain('kb:docs/internal');
    expect(warnings).toEqual([{ threadId: 'thread-1', value: 'kb:docs/internal', reason: 'undeclared' }]);
  });
});
