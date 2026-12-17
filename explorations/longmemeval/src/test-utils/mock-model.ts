import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider';

/**
 * Mock Language Model V2 for testing/ingestion purposes.
 * Can be used in production code (doesn't depend on vitest).
 */
export class MockLanguageModelV2 implements LanguageModelV2 {
  readonly specificationVersion = 'v2';
  readonly provider = 'mock-provider';
  readonly modelId = 'mock-model';
  readonly supportedUrls = {};

  private readonly doGenerateFunc: LanguageModelV2['doGenerate'];
  private readonly doStreamFunc?: LanguageModelV2['doStream'];

  constructor(config: { doGenerate: LanguageModelV2['doGenerate']; doStream?: LanguageModelV2['doStream'] }) {
    this.doGenerateFunc = config.doGenerate;
    this.doStreamFunc = config.doStream;
  }

  async doGenerate(
    options: Parameters<LanguageModelV2['doGenerate']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV2['doGenerate']>>> {
    return this.doGenerateFunc(options);
  }

  async doStream(
    options: Parameters<LanguageModelV2['doStream']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV2['doStream']>>> {
    if (this.doStreamFunc) {
      return this.doStreamFunc(options);
    }

    // Replay the generate result as a stream so callers that stream still work.
    const result = await this.doGenerateFunc(options);
    const parts: LanguageModelV2StreamPart[] = [{ type: 'stream-start', warnings: result.warnings }];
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
