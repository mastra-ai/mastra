import { describe, it, expect, vi, afterEach } from 'vitest';

import { MDocument } from './document';
import type { BaseExtractor } from './extractors/base';
import { KeywordExtractor } from './extractors/keywords';
import { QuestionsAnsweredExtractor } from './extractors/questions';
import { SummaryExtractor } from './extractors/summary';
import { TitleExtractor } from './extractors/title';
import type { ExtractParams } from './types';

const sourceText = 'This is a test document for metadata extraction behavior.';

// The four enablement-controlled extractors share the same boolean-or-options
// contract. `false` must disable extraction entirely; `true` and an options
// object enable it.
type ExtractorCase = {
  option: 'summary' | 'title' | 'questions' | 'keywords';
  Extractor: typeof BaseExtractor;
  metadataKey: string;
};

const extractorCases: ExtractorCase[] = [
  { option: 'summary', Extractor: SummaryExtractor, metadataKey: 'sectionSummary' },
  { option: 'title', Extractor: TitleExtractor, metadataKey: 'documentTitle' },
  { option: 'questions', Extractor: QuestionsAnsweredExtractor, metadataKey: 'questionsThisExcerptCanAnswer' },
  { option: 'keywords', Extractor: KeywordExtractor, metadataKey: 'excerptKeywords' },
];

// Spy on the extractor prototype's `extract()` so an accidental invocation is
// observable and yields a deterministic marker without a live model.
function installExtractSpy({ Extractor, metadataKey }: ExtractorCase) {
  return vi
    .spyOn(Extractor.prototype, 'extract')
    .mockImplementation(async nodes => nodes.map(() => ({ [metadataKey]: 'generated' })));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('extractMetadata enablement', () => {
  describe('explicit false disables extraction', () => {
    it.each(extractorCases)('does not run the $option extractor when $option is false', async c => {
      const extractSpy = installExtractSpy(c);

      const doc = MDocument.fromText(sourceText, { source: 'unit-test', customField: 123 });
      const chunks = await doc.chunk({ extract: { [c.option]: false } as ExtractParams });

      expect(extractSpy).not.toHaveBeenCalled();
      for (const chunk of chunks) {
        expect(chunk.metadata).not.toHaveProperty(c.metadataKey);
        expect(chunk.metadata?.source).toBe('unit-test');
        expect(chunk.metadata?.customField).toBe(123);
      }
    });

    it('honors a mixed false/true configuration passed to extractMetadata()', async () => {
      const doc = MDocument.fromText(sourceText, { source: 'unit-test', customField: 123 });
      await doc.chunk();

      const summarySpy = installExtractSpy(extractorCases[0]!);
      const titleSpy = installExtractSpy(extractorCases[1]!);

      await doc.extractMetadata({ summary: false, title: true });

      expect(summarySpy).not.toHaveBeenCalled();
      expect(titleSpy).toHaveBeenCalledTimes(1);

      for (const chunk of doc.getDocs()) {
        expect(chunk.metadata).not.toHaveProperty('sectionSummary');
        expect(chunk.metadata?.documentTitle).toBe('generated');
        expect(chunk.metadata?.source).toBe('unit-test');
        expect(chunk.metadata?.customField).toBe(123);
      }
    });
  });

  describe('true and options objects enable extraction', () => {
    it.each(extractorCases)('runs the $option extractor when $option is true', async c => {
      const extractSpy = installExtractSpy(c);

      const doc = MDocument.fromText(sourceText, { source: 'unit-test', customField: 123 });
      const chunks = await doc.chunk({ extract: { [c.option]: true } as ExtractParams });

      expect(extractSpy).toHaveBeenCalledTimes(1);
      for (const chunk of chunks) {
        expect(chunk.metadata?.[c.metadataKey]).toBe('generated');
        expect(chunk.metadata?.source).toBe('unit-test');
        expect(chunk.metadata?.customField).toBe(123);
      }
    });

    it.each(extractorCases)('runs the $option extractor when $option is an options object', async c => {
      const extractSpy = installExtractSpy(c);

      const doc = MDocument.fromText(sourceText, { source: 'unit-test', customField: 123 });
      const chunks = await doc.chunk({ extract: { [c.option]: {} } as ExtractParams });

      expect(extractSpy).toHaveBeenCalledTimes(1);
      for (const chunk of chunks) {
        expect(chunk.metadata?.[c.metadataKey]).toBe('generated');
        expect(chunk.metadata?.source).toBe('unit-test');
        expect(chunk.metadata?.customField).toBe(123);
      }
    });
  });

  describe('omitted extraction stays disabled', () => {
    it('does not run any extractor when chunk() is called without extract', async () => {
      const spies = extractorCases.map(installExtractSpy);

      const doc = MDocument.fromText(sourceText, { source: 'unit-test' });
      const chunks = await doc.chunk();

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      for (const c of extractorCases) {
        for (const chunk of chunks) {
          expect(chunk.metadata).not.toHaveProperty(c.metadataKey);
        }
      }
    });

    it('does not run any extractor when extract is an empty object', async () => {
      const spies = extractorCases.map(installExtractSpy);

      const doc = MDocument.fromText(sourceText, { source: 'unit-test' });
      const chunks = await doc.chunk({ extract: {} });

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      for (const c of extractorCases) {
        for (const chunk of chunks) {
          expect(chunk.metadata).not.toHaveProperty(c.metadataKey);
        }
      }
    });
  });
});
