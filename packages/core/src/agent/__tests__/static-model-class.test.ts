import { convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

class StaticModel {
  static readonly specificationVersion = 'v2' as const;
  static readonly provider = 'static';
  static readonly modelId = 'static-model';
  static readonly supportedUrls = {};
  static async doGenerate() {
    return {
      content: [{ type: 'text' as const, text: 'hello' }],
      finishReason: 'stop' as const,
      usage,
      warnings: [],
    };
  }
  static async doStream() {
    return {
      stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 't' },
        { type: 'text-delta' as const, id: 't', delta: 'hello' },
        { type: 'text-end' as const, id: 't' },
        { type: 'finish' as const, finishReason: 'stop' as const, usage },
      ]),
    };
  }
}

describe('a class whose static members implement the model interface (#34367)', () => {
  it.each([
    ['passed directly', StaticModel],
    ['returned from a model function', () => StaticModel],
    ['listed as a fallback', [{ model: StaticModel, maxRetries: 0 }]],
  ])('works when %s', async (_name, model) => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'test', model: model as any });

    expect((await agent.generate('hi')).text).toBe('hello');
    expect(await (await agent.stream('hi')).text).toBe('hello');
  });
});
