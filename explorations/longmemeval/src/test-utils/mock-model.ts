import type { LanguageModelV3, LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from '@ai-sdk/provider';

/**
 * Mock Language Model V3 for testing/ingestion purposes.
 * Can be used in production code (doesn't depend on vitest).
 */
export class MockLanguageModelV3 implements LanguageModelV3 {
  readonly specificationVersion = 'v3';
  readonly provider = 'mock-provider';
  readonly modelId = 'mock-model';
  readonly supportedUrls = {};

  private readonly doGenerateFunc: LanguageModelV3['doGenerate'];
  private readonly doStreamFunc?: LanguageModelV3['doStream'];

  constructor(config: { doGenerate: LanguageModelV3['doGenerate']; doStream?: LanguageModelV3['doStream'] }) {
    this.doGenerateFunc = config.doGenerate;
    this.doStreamFunc = config.doStream;
  }

  async doGenerate(
    options: Parameters<LanguageModelV3['doGenerate']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV3['doGenerate']>>> {
    return this.doGenerateFunc(options);
  }

  async doStream(
    options: Parameters<LanguageModelV3['doStream']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV3['doStream']>>> {
    if (this.doStreamFunc) {
      return this.doStreamFunc(options);
    }

    // Replay the generate result as a stream so callers that stream still work.
    const result = await this.doGenerateFunc(options);
    const parts: LanguageModelV3StreamPart[] = [{ type: 'stream-start', warnings: result.warnings }];
    result.content.forEach((part, i) => {
      if (part.type !== 'text') return;
      const id = `text-${i}`;
      parts.push({ type: 'text-start', id }, { type: 'text-delta', id, delta: part.text }, { type: 'text-end', id });
    });
    parts.push({ type: 'finish', finishReason: result.finishReason, usage: result.usage });

    return {
      stream: new ReadableStream({
        start(controller) {
          parts.forEach(part => controller.enqueue(part));
          controller.close();
        },
      }),
    };
  }
}

export function createMockTextResult(text?: string): LanguageModelV3GenerateResult {
  return {
    content: text === undefined ? [] : [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: undefined },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 20, text: 20, reasoning: undefined },
    },
    warnings: [],
  };
}
