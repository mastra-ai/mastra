import { describe, expect, it } from 'vitest';

import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../state/types';

const compactOutput = {
  type: 'content',
  value: [{ type: 'media', data: 'aGVsbG8=', mediaType: 'image/png' }],
};

function makeToolResultMessage(mastraMetadata?: object): MastraDBMessage {
  return {
    id: 'tool-result-message',
    role: 'assistant',
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            state: 'result',
            toolCallId: 'call-1',
            toolName: 'exampleTool',
            args: {},
            result: { raw: 'RAW_RESULT' },
          },
          ...(mastraMetadata ? { providerMetadata: { mastra: mastraMetadata } } : {}),
        },
      ],
    },
    createdAt: new Date(0),
  } as MastraDBMessage;
}

function toolResultPart(prompt: Awaited<ReturnType<MessageList['get']['all']['aiV5']['llmPrompt']>>) {
  const toolMessage = prompt.find(message => message.role === 'tool');
  return toolMessage?.content.find(part => part.type === 'tool-result');
}

function hasExplicitModelOutput(part: ReturnType<typeof toolResultPart>): boolean {
  const mastraMetadata = part?.providerOptions?.mastra;
  return Boolean(mastraMetadata && Object.hasOwn(mastraMetadata, 'modelOutput') && mastraMetadata.modelOutput != null);
}

describe('explicit tool model output provenance', () => {
  it.each([
    ['aiV5', (list: MessageList) => list.get.all.aiV5.llmPrompt({})],
    ['aiV6', (list: MessageList) => list.get.all.aiV6.llmPrompt({})],
    ['aiV7', (list: MessageList) => list.get.all.aiV7.llmPrompt({})],
  ] as const)('survives the %s prompt path as own Mastra metadata', async (_, getPrompt) => {
    const list = new MessageList();
    list.add(makeToolResultMessage({ modelOutput: compactOutput }), 'memory');

    const prompt = await getPrompt(list);
    const part = toolResultPart(prompt);

    expect(part).toBeDefined();
    expect(hasExplicitModelOutput(part)).toBe(true);
    expect(part).not.toHaveProperty('providerMetadata.mastra');
    expect(part).toHaveProperty('providerOptions.mastra.modelOutput', compactOutput);
    expect(hasExplicitModelOutput(structuredClone(part))).toBe(true);
  });

  it.each([
    ['absent', undefined],
    ['inherited', Object.create({ modelOutput: compactOutput })],
  ])('does not create provenance for %s model output metadata', async (_, metadata) => {
    const list = new MessageList();
    list.add(makeToolResultMessage(metadata), 'memory');

    for (const prompt of [
      await list.get.all.aiV5.llmPrompt({}),
      await list.get.all.aiV6.llmPrompt({}),
      await list.get.all.aiV7.llmPrompt({}),
    ]) {
      expect(hasExplicitModelOutput(toolResultPart(prompt))).toBe(false);
    }
  });
});

// #33027: threads stored before core 1.81.0 kept an untagged hook-block object
// as `mastra.modelOutput`. Copying it into the prompt dropped the tool-result
// `output`, and OpenAI Responses rejected every later turn with
// "Missing required parameter: 'input[N].output'".
describe('stored tool model output repair', () => {
  const promptPaths = [
    ['aiV5', (list: MessageList) => list.get.all.aiV5.llmPrompt({})],
    ['aiV6', (list: MessageList) => list.get.all.aiV6.llmPrompt({})],
    ['aiV7', (list: MessageList) => list.get.all.aiV7.llmPrompt({})],
  ] as const;

  it.each(promptPaths)(
    'sends a legacy { error } hook block as error-text on the %s prompt path',
    async (_, getPrompt) => {
      const list = new MessageList();
      list.add(
        makeToolResultMessage({ modelOutput: { error: 'Blocked by repro hook: blockme is not allowed' } }),
        'memory',
      );

      const part = toolResultPart(await getPrompt(list));

      expect(part?.output).toEqual({ type: 'error-text', value: 'Blocked by repro hook: blockme is not allowed' });
    },
  );

  it.each(promptPaths)(
    'falls back to the raw result for another untagged stored object on the %s prompt path',
    async (_, getPrompt) => {
      const list = new MessageList();
      list.add(makeToolResultMessage({ modelOutput: { message: 'not a tool output', code: 7 } }), 'memory');

      const part = toolResultPart(await getPrompt(list));

      expect(part?.output).toEqual({ type: 'json', value: { raw: 'RAW_RESULT' } });
    },
  );

  it.each(promptPaths)('keeps valid stored outputs unchanged on the %s prompt path', async (_, getPrompt) => {
    for (const modelOutput of [
      { type: 'text', value: 'Temperature: 72°F' },
      { type: 'json', value: { temperature: 72 } },
      { type: 'error-text', value: 'Blocked by hook' },
      { type: 'error-json', value: { reason: 'blocked' } },
    ]) {
      const list = new MessageList();
      list.add(makeToolResultMessage({ modelOutput }), 'memory');

      const part = toolResultPart(await getPrompt(list));

      expect(part?.output).toEqual(modelOutput);
    }

    const list = new MessageList();
    list.add(makeToolResultMessage({ modelOutput: compactOutput }), 'memory');
    const output = toolResultPart(await getPrompt(list))?.output as { type: string; value: unknown[] };
    expect(output.type).toBe('content');
    expect(output.value).toHaveLength(1);
  });

  it.each(promptPaths)(
    'uses the raw result when stored metadata is absent or nullish on the %s prompt path',
    async (_, getPrompt) => {
      for (const metadata of [undefined, { modelOutput: null }, { modelOutput: undefined }]) {
        const list = new MessageList();
        list.add(makeToolResultMessage(metadata), 'memory');

        const part = toolResultPart(await getPrompt(list));

        expect(part?.output).toEqual({ type: 'json', value: { raw: 'RAW_RESULT' } });
      }
    },
  );
});
