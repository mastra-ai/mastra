import { convertArrayToReadableStream, MockLanguageModelV3 } from '@internal/ai-v6/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../memory/mock';
import type { Processor } from '../../processors';
import { ModerationProcessor } from '../../processors/processors/moderation';
import { InMemoryStore } from '../../storage';
import { isFeedbackContinuation, reconcileBufferedStepTexts } from '../../stream/base/output';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../message-list';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

function scripted(steps: unknown[][]) {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `id-${call}`, modelId: 'mock', timestamp: new Date(0) },
        ...steps[Math.min(call++, steps.length - 1)]!,
      ] as never[]),
    }),
  });
}

const text = (id: string, delta: string) => [
  { type: 'text-start', id },
  { type: 'text-delta', id, delta },
  { type: 'text-end', id },
];
const reasoning = (id: string, delta: string) => [
  { type: 'reasoning-start', id },
  { type: 'reasoning-delta', id, delta },
  { type: 'reasoning-end', id },
];
const toolCall = (id: string) => ({ type: 'tool-call', toolCallId: id, toolName: 'lookup', input: '{"q":"x"}' });
const finish = (reason: string) => ({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage });

const lookup = createTool({
  id: 'lookup',
  description: 'look something up',
  inputSchema: z.object({ q: z.string() }),
  execute: async () => ({ ok: true }),
});

const partTypes = (message: MastraDBMessage) =>
  (message.content.parts ?? []).map(part => part.type).filter(type => type !== 'step-start');

async function runWithObserver(steps: unknown[][], threadId: string) {
  const seen: MastraDBMessage[][] = [];
  const observer: Processor = {
    id: 'observer',
    processOutputResult: async ({ messages }) => {
      seen.push(messages.filter(message => message.role === 'assistant'));
      return messages;
    },
  };
  const memory = new MockMemory({ storage: new InMemoryStore() });
  const agent = new Agent({
    id: 'shape',
    name: 'shape',
    instructions: 'x',
    model: scripted(steps),
    tools: { lookup },
    memory,
    outputProcessors: [observer],
  });
  const stream = await agent.stream('hi', { maxSteps: 3, memory: { thread: threadId, resource: 'r' } });
  const output = await stream.getFullOutput();
  const stored = (await memory.recall({ threadId })).messages.filter(message => message.role === 'assistant');
  return { seen: seen.at(-1)!, stored, output };
}

describe('processOutputResult receives the whole response', () => {
  it('keeps a reasoning reply in one message under its stored id', async () => {
    const { seen, stored, output } = await runWithObserver(
      [[...reasoning('r', 'think'), ...text('t', 'Hello.'), finish('stop')]],
      'reasoning',
    );

    expect(seen).toHaveLength(1);
    expect(partTypes(seen[0]!)).toEqual(['reasoning', 'text']);
    expect(seen[0]!.id).toBe(stored[0]!.id);
    expect(output.text).toBe('Hello.');
  });

  it('keeps a multi-step tool reply in one message and keeps per-step text', async () => {
    const { seen, stored, output } = await runWithObserver(
      [
        [...text('t1', 'Before. '), toolCall('c1'), finish('tool-calls')],
        [...text('t2', 'After.'), finish('stop')],
      ],
      'tools',
    );

    expect(seen).toHaveLength(1);
    expect(partTypes(seen[0]!)).toEqual(['text', 'tool-invocation', 'text']);
    expect(seen[0]!.id).toBe(stored[0]!.id);
    expect(output.steps.map(step => step.text)).toEqual(['Before. ', 'After.']);
    expect(output.text).toBe('Before. After.');
  });

  it('keeps reasoning from every step in the one message', async () => {
    const { seen, stored } = await runWithObserver(
      [
        [...reasoning('r1', 'plan'), toolCall('c1'), finish('tool-calls')],
        [...reasoning('r2', 'done'), ...text('t', 'Answer.'), finish('stop')],
      ],
      'reasoning-tools',
    );

    expect(seen).toHaveLength(1);
    expect(partTypes(seen[0]!)).toEqual(['reasoning', 'tool-invocation', 'reasoning', 'text']);
    expect(seen[0]!.id).toBe(stored[0]!.id);
  });

  it('still separates earlier iterations after a feedback continuation', async () => {
    const seen: MastraDBMessage[][] = [];
    const agent = new Agent({
      id: 'feedback',
      name: 'feedback',
      instructions: 'x',
      model: scripted([
        [...text('t1', 'first'), finish('stop')],
        [...text('t2', 'MORE'), finish('stop')],
      ]),
      outputProcessors: [
        {
          id: 'observer',
          processOutputResult: async ({ messages }) => {
            seen.push(messages.filter(message => message.role === 'assistant'));
            return messages;
          },
        },
      ],
    });
    let iteration = 0;
    const stream = await agent.stream('hi', {
      maxSteps: 3,
      onIterationComplete: async () => (++iteration === 1 ? { continue: true, feedback: 'go on' } : undefined),
    });
    const output = await stream.getFullOutput();

    expect(seen.at(-1)!.length).toBeGreaterThan(1);
    expect(output.text).toBe('firstMORE');
  });

  async function runMultiStepWith(processor: Processor) {
    const agent = new Agent({
      id: 'edited',
      name: 'edited',
      instructions: 'x',
      model: scripted([
        [...text('t1', 'Before. '), toolCall('c1'), finish('tool-calls')],
        [...text('t2', 'After.'), finish('stop')],
      ]),
      tools: { lookup },
      outputProcessors: [processor],
    });
    const stream = await agent.stream('hi', { maxSteps: 3 });
    return stream.getFullOutput();
  }

  it('keeps earlier step text in another message when a processor edits the latest response', async () => {
    let scorerCalls = 0;
    const scorer = {
      id: 'fail-then-pass',
      name: 'fail-then-pass',
      run: async () => (scorerCalls++ === 0 ? { score: 0, reason: 'not yet' } : { score: 1, reason: 'done' }),
    };
    const agent = new Agent({
      id: 'retried',
      name: 'retried',
      instructions: 'x',
      model: scripted([
        [...text('t1', 'Attempt one.'), finish('stop')],
        [...text('t2', 'Done.'), finish('stop')],
      ]),
      outputProcessors: [
        {
          id: 'signer',
          processOutputResult: async ({ messages }) =>
            messages.map(message =>
              message.role !== 'assistant'
                ? message
                : {
                    ...message,
                    content: {
                      ...message.content,
                      parts: message.content.parts.map(part =>
                        part.type === 'text' && part.text === 'Done.' ? { ...part, text: 'Done. Signed.' } : part,
                      ),
                    },
                  },
            ),
        },
      ],
    });
    const stream = await agent.stream('hi', { maxSteps: 4, isTaskComplete: { scorers: [scorer as any] } });
    const output = await stream.getFullOutput();

    expect(output.steps.map(step => step.text)).toEqual(['Attempt one.', 'Done. Signed.']);
  });

  it('drops every step text when a processor removes a multi-step response', async () => {
    const output = await runMultiStepWith({
      id: 'remover',
      processOutputResult: async ({ messages }) => messages.filter(message => message.role !== 'assistant'),
    });

    expect(output.steps.map(step => step.text)).toEqual(['', '']);
    expect(output.text).toBe('');
  });

  it('updates only the edited step when a processor rewrites earlier step text', async () => {
    const output = await runMultiStepWith({
      id: 'rewriter',
      processOutputResult: async ({ messages }) =>
        messages.map(message =>
          message.role !== 'assistant'
            ? message
            : {
                ...message,
                content: {
                  ...message.content,
                  parts: message.content.parts.map(part =>
                    part.type === 'text' && part.text === 'Before. ' ? { ...part, text: 'Earlier. ' } : part,
                  ),
                },
              },
        ),
    });

    expect(output.steps.map(step => step.text)).toEqual(['Earlier. ', 'After.']);
    expect(output.text).toBe('Earlier. After.');
  });

  it('lets a lastMessageOnly check see text from earlier steps', async () => {
    const judged: string[] = [];
    const judge = new MockLanguageModelV3({
      doGenerate: async options => {
        judged.push(JSON.stringify(options.prompt));
        return {
          content: [{ type: 'text', text: '{"category_scores":[],"reason":null}' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        };
      },
    });
    const agent = new Agent({
      id: 'moderated',
      name: 'moderated',
      instructions: 'x',
      model: scripted([
        [...text('t1', 'Earlier step text. '), toolCall('c1'), finish('tool-calls')],
        [...text('t2', 'Done.'), finish('stop')],
      ]),
      tools: { lookup },
      outputProcessors: [new ModerationProcessor({ model: judge, lastMessageOnly: true, strategy: 'warn' })],
    });

    const stream = await agent.stream('hi', { maxSteps: 3 });
    await stream.getFullOutput();

    const resultPhase = judged.at(-1)!;
    expect(resultPhase).toContain('Earlier step text.');
    expect(resultPhase).toContain('Done.');
  });
});

describe('isFeedbackContinuation', () => {
  const listWith = (metadata: Record<string, unknown>) => {
    const list = new MessageList();
    list.add(
      {
        id: 'm1',
        role: 'assistant',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: 'x' }], metadata },
      } as MastraDBMessage,
      'response',
    );
    return list;
  };

  it('is true for onIterationComplete feedback', () => {
    expect(
      isFeedbackContinuation(listWith({ iterationFeedback: true, completionResult: { suppressFeedback: true } }), [
        {},
        {},
      ]),
    ).toBe(true);
  });

  it('ignores completion-check results that suppress feedback', () => {
    expect(
      isFeedbackContinuation(listWith({ completionResult: { passed: false, suppressFeedback: true } }), [{}, {}]),
    ).toBe(false);
  });
});

describe('reconcileBufferedStepTexts without step boundaries', () => {
  const steps = () => [{ text: 'Before. ' }, { text: 'After.' }] as never[] as { text: string }[];

  it('keeps text a processor appended after the last step', () => {
    const s = steps();
    reconcileBufferedStepTexts(s as never, 'Before. After. Signed.', undefined, undefined, 'Before. After.');
    expect(s.map(step => step.text)).toEqual(['Before. ', 'After. Signed.']);
  });

  it('clears later steps once a processor rewrites an earlier one', () => {
    const s = steps();
    reconcileBufferedStepTexts(s as never, 'Rewritten.', undefined, undefined, 'Before. After.');
    expect(s.map(step => step.text)).toEqual(['Rewritten.', '']);
  });
});
