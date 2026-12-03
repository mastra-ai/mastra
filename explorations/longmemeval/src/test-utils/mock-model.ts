import type { LanguageModelV2 } from '@ai-sdk/provider';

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
    if (!this.doStreamFunc) {
      throw new Error('Streaming not supported in this mock model');
    }
    return this.doStreamFunc(options);
  }
}
