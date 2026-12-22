import { MockLanguageModelV1 } from '@internal/ai-sdk-v4/test';
import { embedMany } from 'ai';
import type { EmbeddingModel } from 'ai';
import { describe, it, expect, vi } from 'vitest';

import { MDocument } from './document';
import { RecursiveJsonTransformer } from './transformers/json';
import { Language } from './types';

const sampleMarkdown = `
# Complete Guide to Modern Web Development
## Introduction
Welcome to our comprehensive guide on modern web development. This resource covers essential concepts, best practices, and tools that every developer should know in 2024.

### Who This Guide Is For
- Beginning developers looking to establish a solid foundation
- Intermediate developers wanting to modernize their skillset
- Senior developers seeking a refresher on current best practices
`;

// Mock embedding model for testing
const mockEmbeddingModel: EmbeddingModel<string> = {
  specificationVersion: 'v1',
  provider: 'mock-provider',
  modelId: 'mock-embedding-model',
  maxEmbeddingsPerCall: 128,
  supportsParallelCalls: true,
  async doEmbed({ values }: { values: string[] }) {
    // Return dummy embeddings with consistent dimension (384)
    const dimension = 384;
    const embeddings: number[][] = values.map(() =>
      Array(dimension)
        .fill(0)
        .map(() => Math.random()),
    );
    return { embeddings };
  },
};

// Mock language model for keyword/title/summary/questions extraction
// Returns different responses based on input text to make tests more realistic
const mockLanguageModel = new MockLanguageModelV1({
  doGenerate: async ({ prompt }) => {
    // Generate a simple response based on the input
    let mockResponse = 'keyword1, keyword2, keyword3';

    // Check if this is a title extraction (look for context in the prompt)
    const promptText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
    const lowerPrompt = promptText.toLowerCase();

    // Return different responses based on the type of extraction being done
    // Match on the actual prompt patterns used by each extractor
    if (promptText.includes('Alpha')) {
      // Title extraction for Alpha document
      mockResponse = 'Title for Alpha Document';
    } else if (promptText.includes('Beta')) {
      // Title extraction for Beta document
      mockResponse = 'Title for Beta Document';
    } else if (lowerPrompt.includes('extract') && lowerPrompt.includes('keywords')) {
      // Keyword extraction (matches: "extract up to {maxKeywords} keywords")
      mockResponse = 'KEYWORDS: keyword1, keyword2, keyword3';
    } else if (lowerPrompt.includes('write a summary')) {
      // Summary extraction
      mockResponse = 'SUMMARY: This is a summary of the document content.';
    } else if (lowerPrompt.includes('generate') && lowerPrompt.includes('questions')) {
      // Question extraction
      mockResponse = 'QUESTIONS: 1. What is this about?\n2. Why is this important?';
    } else if (lowerPrompt.includes('give a title')) {
      // Title extraction
      mockResponse = 'Generated Document Title';
    } else if (lowerPrompt.includes('based on the above candidate titles')) {
      // Title combine template
      mockResponse = 'Combined Document Title';
    }

    return {
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 20 },
      text: mockResponse,
    };
  },
  doStream: async () => {
    throw new Error('Streaming not implemented for mock');
  },
});

vi.setConfig({ testTimeout: 100_000, hookTimeout: 100_000 });

describe('MDocument', () => {
  describe('basics', () => {
    let chunks: MDocument['chunks'];
    let doc: MDocument;
    it('initialization', () => {
      const doc = new MDocument({ docs: [{ text: 'test' }], type: 'text' });
      expect(doc.getDocs()).toHaveLength(1);
      expect(doc.getText()?.[0]).toBe('test');
    });

    it('initialization with array', () => {
      doc = new MDocument({ docs: [{ text: 'test' }, { text: 'test2' }], type: 'text' });
      expect(doc.getDocs()).toHaveLength(2);
      expect(doc.getDocs()[0]?.text).toBe('test');
      expect(doc.getDocs()[1]?.text).toBe('test2');
    });

    it('chunk - metadata title', async () => {
      const doc = MDocument.fromMarkdown(sampleMarkdown);

      chunks = await doc.chunk({
        maxSize: 1500,
        overlap: 0,
        extract: {
          keywords: { llm: mockLanguageModel },
        },
      });

      expect(doc.getMetadata()?.[0]).toBeTruthy();
      expect(chunks).toBeInstanceOf(Array);
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0].metadata.excerptKeywords).toBeDefined();
    });

    it('embed - create embedding from chunk', async () => {
      // Ensure chunks are available (either from previous test or create new ones)
      if (!chunks || chunks.length === 0) {
        const testDoc = MDocument.fromMarkdown(sampleMarkdown);
        chunks = await testDoc.chunk({ maxSize: 1500, overlap: 0 });
      }

      const embeddings = await embedMany({
        values: chunks.map(chunk => chunk.text),
        model: mockEmbeddingModel,
      });

      expect(embeddings).toBeDefined();
      expect(embeddings.embeddings).toBeInstanceOf(Array);
      expect(embeddings.embeddings.length).toBe(chunks.length);

      // Verify each embedding has the correct dimension
      embeddings.embeddings.forEach(embedding => {
        expect(embedding).toBeInstanceOf(Array);
        expect(embedding.length).toBe(384);

        // Verify embeddings contain actual numbers (not all zeros)
        const hasVariance = embedding.some(val => val !== embedding[0]);
        expect(hasVariance).toBe(true);
      });
    });
  });

  describe('chunkCharacter', () => {
    it('should split text on simple separator', async () => {
      const text = 'Hello world\n\nHow are you\n\nI am fine';

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'character',
        separator: '\n\n',
        isSeparatorRegex: false,
        maxSize: 50,
        overlap: 5,
      });

      const chunks = doc.getDocs();

      expect(chunks).toHaveLength(3);
      expect(chunks?.[0]?.text).toBe('Hello world');
      expect(chunks?.[1]?.text).toBe('How are you');
      expect(chunks?.[2]?.text).toBe('I am fine');
    });

    it('should handle regex separator', async () => {
      const text = 'Hello   world\n\nHow    are    you';

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'character',
        separator: '\\s+',
        isSeparatorRegex: true,
        maxSize: 50,
        overlap: 5,
      });

      expect(doc.getText().join(' ')).toBe('Hello world How are you');
    });

    describe('separator handling', () => {
      it('should keep separator at end when specified', async () => {
        const text = 'Hello\n\nWorld';

        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'character',
          separator: '\n\n',
          isSeparatorRegex: false,
          maxSize: 50,
          overlap: 5,
          separatorPosition: 'end',
        });

        const chunks = doc.getText();

        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toBe('Hello\n\n');
        expect(chunks[1]).toBe('World');
      });

      it('should keep separator at start when specified', async () => {
        const text = 'Hello\n\nWorld\n\nTest';

        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'character',
          separator: '\n\n',
          isSeparatorRegex: false,
          maxSize: 50,
          overlap: 5,
          separatorPosition: 'start',
        });

        const chunks = doc.getText();

        expect(chunks).toHaveLength(3);
        expect(chunks[0]).toBe('Hello');
        expect(chunks[1]).toBe('\n\nWorld');
        expect(chunks[2]).toBe('\n\nTest');
      });

      it('should handle multiple consecutive separators', async () => {
        const text = 'Hello\n\n\n\nWorld';

        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'character',
          separator: '\n\n',
          isSeparatorRegex: false,
          maxSize: 50,
          overlap: 5,
          separatorPosition: 'end',
        });

        const chunks = doc.getText();

        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.join('')).toBe(text);
      });

      it('should handle text ending with separator', async () => {
        const text = 'Hello\n\nWorld\n\n';

        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'character',
          separator: '\n\n',
          isSeparatorRegex: false,
          maxSize: 50,
          overlap: 5,
          separatorPosition: 'end',
        });

        const chunks = doc.getText();

        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.join('')).toBe(text);
      });

      it('should handle text starting with separator', async () => {
        const text = '\n\nHello\n\nWorld';

        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'character',
          separator: '\n\n',
          isSeparatorRegex: false,
          maxSize: 50,
          overlap: 5,
          separatorPosition: 'start',
        });

        const chunks = doc.getText();

        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.join('')).toBe(text);
      });
    });
    it('should properly implement overlap in character chunking', async () => {
      // Test basic overlap functionality
      const text = 'a'.repeat(500) + 'b'.repeat(500) + 'c'.repeat(500);
      const chunkSize = 600;
      const overlap = 100;
      const doc = MDocument.fromText(text);

      const result = await doc.chunk({
        strategy: 'character',
        maxSize: chunkSize,
        overlap,
      });

      // Verify overlap between chunks
      for (let i = 1; i < result.length; i++) {
        const prevChunk = result[i - 1]?.text;
        const currentChunk = result[i]?.text;

        if (prevChunk && currentChunk) {
          // Get the end of the previous chunk and start of current chunk
          const prevEnd = prevChunk.slice(-overlap);
          const currentStart = currentChunk.slice(0, overlap);

          // There should be a common substring of length >= min(overlap, chunk length)
          const commonSubstring = findCommonSubstring(prevEnd, currentStart);
          expect(commonSubstring.length).toBeGreaterThan(0);
        }
      }
    });

    it('should ensure character chunks never exceed size limit', async () => {
      // Create text with varying content to test size limits
      const text = 'a'.repeat(50) + 'b'.repeat(100) + 'c'.repeat(30);
      const chunkSize = 50;
      const overlap = 10;

      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'character',
        maxSize: chunkSize,
        overlap,
      });

      chunks.forEach((chunk, i) => {
        if (i > 0) {
          const prevChunk = chunks[i - 1]?.text;
          const actualOverlap = chunk.text.slice(0, overlap);
          const expectedOverlap = prevChunk?.slice(-overlap);
          expect(actualOverlap).toBe(expectedOverlap);
        }
      });

      // Verify each chunk's size
      let allChunksValid = true;
      for (const chunk of chunks) {
        if (chunk.text.length > chunkSize) {
          allChunksValid = false;
        }
      }
      expect(allChunksValid).toBe(true);

      // Verify overlaps between consecutive chunks
      for (let i = 1; i < chunks.length; i++) {
        const prevChunk = chunks[i - 1]!;
        const currentChunk = chunks[i]!;

        // The end of the previous chunk should match the start of the current chunk
        const prevEnd = prevChunk.text.slice(-overlap);
        const currentStart = currentChunk.text.slice(0, overlap);

        expect(currentStart).toBe(prevEnd);
        expect(currentStart.length).toBeLessThanOrEqual(overlap);
      }
    });

    it('should handle end chunks properly in character chunking', async () => {
      const text = 'This is a test document that needs to be split into chunks with proper handling of the end.';
      const chunkSize = 20;
      const overlap = 5;

      const testDoc = MDocument.fromText(text);
      const chunks = await testDoc.chunk({
        strategy: 'character',
        maxSize: chunkSize,
        overlap,
      });

      // Verify no tiny fragments at the end
      const lastChunk = chunks[chunks.length - 1]?.text;
      expect(lastChunk?.length).toBeGreaterThan(5);

      // Verify each chunk respects size limit
      let allChunksValid = true;
      for (const chunk of chunks) {
        if (chunk.text.length > chunkSize) {
          allChunksValid = false;
        }
      }
      expect(allChunksValid).toBe(true);

      // Verify the size of each chunk explicitly
      for (const chunk of chunks) {
        expect(chunk.text.length).toBeLessThanOrEqual(chunkSize);
      }

      // Verify overlaps between consecutive chunks
      for (let i = 1; i < chunks.length; i++) {
        const prevChunk = chunks[i - 1]!;
        const currentChunk = chunks[i]!;

        // The end of the previous chunk should match the start of the current chunk
        const prevEnd = prevChunk.text.slice(-overlap);
        const currentStart = currentChunk.text.slice(0, overlap);

        expect(currentStart).toBe(prevEnd);
        expect(currentStart.length).toBeLessThanOrEqual(overlap);
      }
    });
    it('should not create tiny chunks at the end', async () => {
      const text = 'ABCDEFGHIJ'; // 10 characters
      const chunkSize = 4;
      const overlap = 2;

      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'character',
        maxSize: chunkSize,
        overlap,
      });

      // Verify we don't have tiny chunks
      chunks.forEach(chunk => {
        // Each chunk should be either:
        // 1. Full size (chunkSize)
        // 2. Or at least half the chunk maxSize if it's the last chunk
        const minSize = chunk === chunks[chunks.length - 1] ? Math.floor(chunkSize / 2) : chunkSize;
        expect(chunk.text.length).toBeGreaterThanOrEqual(minSize);
      });

      // Verify overlaps are maintained
      for (let i = 1; i < chunks.length; i++) {
        const prevChunk = chunks[i - 1]!;
        const currentChunk = chunks[i]!;
        const actualOverlap = currentChunk.text.slice(0, overlap);
        const expectedOverlap = prevChunk.text.slice(-overlap);
        expect(actualOverlap).toBe(expectedOverlap);
      }
    });
  });

  describe('text transformer overlap', () => {
    it('should properly implement overlap in text splitting', async () => {
      // Create a text with distinct sections that will be split
      const text = 'Section1'.repeat(100) + '\n\n' + 'Section2'.repeat(100) + '\n\n' + 'Section3'.repeat(100);
      const size = 300;
      const overlapSize = 50;
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'recursive',
        maxSize: size,
        overlap: overlapSize,
        separators: ['\n\n'], // Split on double newlines
      });

      const docs = doc.getDocs();
      expect(docs.length).toBeGreaterThan(1); // Should create multiple chunks

      for (let i = 1; i < docs.length; i++) {
        const prevChunk = docs[i - 1]?.text;
        const currentChunk = docs[i]?.text;

        if (prevChunk && currentChunk) {
          // Check if there's some overlap between chunks
          // We should find some common text between the end of the previous chunk
          // and the beginning of the current chunk
          const commonText = findCommonSubstring(prevChunk, currentChunk);
          expect(commonText.length).toBeGreaterThan(0);
        }
      }
    });
  });

  describe('addStartIndex', () => {
    const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');

    const expectCorrectStartIndexes = (
      chunks: { text: string; metadata: Record<string, any> }[],
      source: string = text,
    ) => {
      expect(chunks.length).toBeGreaterThan(1);
      let previous = -1;
      for (const chunk of chunks) {
        const startIndex = chunk.metadata.startIndex;
        expect(startIndex).toBeGreaterThan(previous);
        expect(source.slice(startIndex).startsWith(chunk.text)).toBe(true);
        previous = startIndex;
      }
    };

    // Exact offsets for chunks whose whitespace was normalized, so the chunk text is
    // intentionally not a literal substring of the source at `startIndex`.
    const expectStartIndexes = (chunks: { text: string; metadata: Record<string, any> }[], expected: number[]) => {
      expect(chunks.map(chunk => chunk.metadata.startIndex)).toEqual(expected);
    };

    it('reports the real start of every chunk with the token strategy and overlap', async () => {
      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({ strategy: 'token', maxSize: 50, overlap: 10, addStartIndex: true });

      expectCorrectStartIndexes(chunks);
      expect(chunks[1]!.metadata.startIndex).toBe(130);
    });

    it('reports the real start of every chunk with a token-counting lengthFunction', async () => {
      const { getEncoding } = await import('js-tiktoken');
      const encoding = getEncoding('cl100k_base');
      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'recursive',
        maxSize: 50,
        overlap: 10,
        addStartIndex: true,
        lengthFunction: t => encoding.encode(t).length,
      });

      expectCorrectStartIndexes(chunks);
    });

    it('keeps correct start indexes with the default character length', async () => {
      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({ strategy: 'recursive', maxSize: 200, overlap: 40, addStartIndex: true });

      expectCorrectStartIndexes(chunks);
    });

    it('keeps correct start indexes with the token strategy and no overlap', async () => {
      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({ strategy: 'token', maxSize: 50, overlap: 0, addStartIndex: true });

      expectCorrectStartIndexes(chunks);
    });

    it('reports the real start of every chunk with the token strategy across Unicode scripts', async () => {
      const unicodeText = 'English 中文 हिन्दी 日本語 👋🏽🌍🚀🧪\n'.repeat(12);
      const doc = MDocument.fromText(unicodeText);
      const chunks = await doc.chunk({
        strategy: 'token',
        encodingName: 'cl100k_base',
        maxSize: 7,
        overlap: 2,
        stripWhitespace: false,
        addStartIndex: true,
      });

      expectCorrectStartIndexes(chunks, unicodeText);
      expect(chunks.filter(chunk => chunk.text.includes('\uFFFD'))).toEqual([]);
    });

    it('reports the real start of every chunk for mixed scripts without repeated sections', async () => {
      const unicodeText =
        'English 中文 हिन्दी 日本語 👋🏽🌍🚀🧪 ' +
        'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu ' +
        '检索增强生成 हिन्दी पाठ 👋🏽🌍 ' +
        'nu xi omicron pi rho sigma tau upsilon phi chi psi omega ' +
        '日本語 中文 हिन्दी English 🚀🧪🌍👋🏽 ' +
        'one two three four five six seven eight nine ten ' +
        'अल्फा बीटा गामा डेल्टा 中文 日本語 ' +
        'eleven twelve thirteen fourteen fifteen sixteen seventeen';
      const doc = MDocument.fromText(unicodeText);
      const chunks = await doc.chunk({
        strategy: 'token',
        encodingName: 'cl100k_base',
        maxSize: 7,
        overlap: 2,
        stripWhitespace: false,
        addStartIndex: true,
      });

      expectCorrectStartIndexes(chunks, unicodeText);
      expect(chunks.filter(chunk => chunk.text.includes('\uFFFD'))).toEqual([]);
    });

    it('reports source offsets for sentence chunks whose whitespace was normalized', async () => {
      const source = 'First sentence here.\nSecond sentence here.\nThird one is a bit longer than that.';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'sentence',
        maxSize: 60,
        minSize: 1,
        overlap: 0,
        addStartIndex: true,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual([
        'First sentence here. Second sentence here.',
        'Third one is a bit longer than that.',
      ]);
      expectStartIndexes(chunks, [0, 43]);
    });

    it('reports source offsets for recursive chunks whose blank-line runs were collapsed', async () => {
      const source = 'First paragraph here.\n\n\n\nSecond paragraph here.\n\nThird paragraph here.';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'recursive',
        maxSize: 50,
        overlap: 0,
        addStartIndex: true,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual([
        'First paragraph here.\n\nSecond paragraph here.',
        'Third paragraph here.',
      ]);
      expectStartIndexes(chunks, [0, 49]);
    });

    it('anchors an overlap chunk at the retained repeated sentence, not an earlier duplicate', async () => {
      const source = 'Alpha.\nBeta.\nAlpha.\nBeta.';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'sentence',
        maxSize: 20,
        minSize: 1,
        targetSize: 16,
        overlap: 6,
        addStartIndex: true,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual(['Alpha. Beta. Alpha.', 'Alpha. Beta.']);
      expectStartIndexes(chunks, [0, 13]);
    });

    it('offsets oversized-sentence word fallback chunks relative to their sentence', async () => {
      const source = 'aaa\n\nbbb ccc';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'sentence',
        maxSize: 7,
        minSize: 1,
        overlap: 0,
        addStartIndex: true,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual(['aaa bbb', 'ccc']);
      expectStartIndexes(chunks, [0, 9]);
    });

    it('rebases nested recursive chunk offsets against the original source', async () => {
      const source = 'Intro.\n\naaaa  bbbb cccc\n\nTail.';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'recursive',
        maxSize: 11,
        overlap: 0,
        addStartIndex: true,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual(['Intro.', 'aaaa bbbb', 'cccc', 'Tail.']);
      expectStartIndexes(chunks, [0, 8, 19, 25]);
    });

    it('keeps the recursive reproduction offsets with explicit separator positions', async () => {
      const source = 'First paragraph here.\n\n\n\nSecond paragraph here.\n\nThird paragraph here.';
      for (const separatorPosition of ['start', 'end'] as const) {
        const chunks = await MDocument.fromText(source).chunk({
          strategy: 'recursive',
          maxSize: 50,
          overlap: 0,
          addStartIndex: true,
          separatorPosition,
        });

        expectStartIndexes(chunks, [0, 49]);
      }
    });

    it('keeps regex-separator offsets aligned with the retained source pieces', async () => {
      const source = '# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.';
      const chunks = await MDocument.fromText(source).chunk({
        strategy: 'recursive',
        maxSize: 22,
        overlap: 0,
        addStartIndex: true,
        isSeparatorRegex: true,
        separators: ['\n#{1,6} ', '\n\n', '\n', ' ', ''],
      });

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.metadata.startIndex).toBe(source.indexOf(chunk.text));
      }
    });

    it('reports the real source start when trimmed whitespace spans collapsed separators', async () => {
      const cases = [
        { source: 'Hello', startIndex: 0 },
        { source: ' Hello', startIndex: 1 },
        { source: '  \n\nHello', startIndex: 4 },
        { source: '   \n\nHello', startIndex: 5 },
        { source: '\n\n\n\nHello', startIndex: 4 },
        // Reviewed reproduction: a run of blank lines collapses to one '\n\n' separator in the
        // merged chunk, so the trimmed length (4) is not the source offset of `Hello` (6).
        { source: '  \n\n\n\nHello', startIndex: 6 },
        { source: '\t \n\n  \n\nHello', startIndex: 8 },
      ];

      for (const { source, startIndex } of cases) {
        const chunks = await MDocument.fromText(source).chunk({
          strategy: 'recursive',
          maxSize: 50,
          overlap: 0,
          addStartIndex: true,
        });

        expect(chunks.map(chunk => chunk.text)).toEqual(['Hello']);
        expectStartIndexes(chunks, [startIndex]);
        expect(source.slice(startIndex)).toBe('Hello');
      }
    });
  });

  describe('chunkRecursive', () => {
    it('chunkRecursive', async () => {
      const text =
        'Hello world.\n\nThis is a test of the recursive splitting system.\nIt should handle multiple lines and different separators appropriately.';

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'recursive',
        separators: ['\n\n', '\n', ' ', ''],
        isSeparatorRegex: false,
        maxSize: 50,
        overlap: 5,
      });

      expect(doc.getDocs()?.length).toBeGreaterThan(1);

      doc.getText()?.forEach(t => {
        expect(t.length).toBeLessThanOrEqual(50);
      });
    });

    it('chunkRecursive - language options', async () => {
      const tsCode = `
              interface User {
                name: string;
                age: number;
              }

              function greet(user: User) {
                console.log(\`Hello \${user.name}\`);
              }
            `;

      const doc = MDocument.fromText(tsCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 50,
        overlap: 5,
        language: Language.TS,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('interface'))).toBe(true);
      expect(doc.getText().some(chunk => chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - PHP language support', async () => {
      const phpCode = `
              namespace App\\Controllers;

              use App\\Models\\User;

              class UserController {
                public function index() {
                  return User::all();
                }

                private function validate($data) {
                  if (empty($data)) {
                    return false;
                  }
                  return true;
                }
              }
            `;

      const doc = MDocument.fromText(phpCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.PHP,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class'))).toBe(true);
      expect(doc.getText().some(chunk => chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - GO language support', async () => {
      const goCode = `
              package main

              import "fmt"

              type User struct {
                Name string
                Age  int
              }

              func main() {
                user := User{Name: "John", Age: 30}
                fmt.Println(user)
              }

              func validate(data string) bool {
                if data == "" {
                  return false
                }
                return true
              }
            `;

      const doc = MDocument.fromText(goCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.GO,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('func'))).toBe(true);
    });

    it('chunkRecursive - JAVA language support', async () => {
      const javaCode = `
              package com.example;

              import java.util.List;

              public class User {
                private String name;
                private int age;

                public String getName() {
                  return name;
                }

                public void setName(String name) {
                  this.name = name;
                }
              }
            `;

      const doc = MDocument.fromText(javaCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.JAVA,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('public'))).toBe(true);
    });

    it('chunkRecursive - KOTLIN language support', async () => {
      const kotlinCode = `
              package com.example

              import kotlin.collections.List

              data class User(val name: String, val age: Int)

              fun main() {
                val user = User("John", 30)
                println(user)
              }

              fun validate(data: String): Boolean {
                if (data.isEmpty()) {
                  return false
                }
                return true
              }
            `;

      const doc = MDocument.fromText(kotlinCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.KOTLIN,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('fun'))).toBe(true);
    });

    it('chunkRecursive - JS language support', async () => {
      const jsCode = `
              class User {
                constructor(name, age) {
                  this.name = name;
                  this.age = age;
                }

                getName() {
                  return this.name;
                }
              }

              function validate(data) {
                if (!data) {
                  return false;
                }
                return true;
              }

              const user = new User("John", 30);
            `;

      const doc = MDocument.fromText(jsCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.JS,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - PYTHON language support', async () => {
      const pythonCode = `
              class User:
                def __init__(self, name, age):
                  self.name = name
                  self.age = age

                def get_name(self):
                  return self.name

              def validate(data):
                if not data:
                  return False
                return True

              async def fetch_user():
                return User("John", 30)
            `;

      const doc = MDocument.fromText(pythonCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.PYTHON,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('def'))).toBe(true);
    });

    it('chunkRecursive - RUBY language support', async () => {
      const rubyCode = `
              module MyApp
                class User
                  def initialize(name, age)
                    @name = name
                    @age = age
                  end

                  def get_name
                    @name
                  end
                end

                def validate(data)
                  if data.nil?
                    return false
                  end
                  true
                end
              end
            `;

      const doc = MDocument.fromText(rubyCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.RUBY,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('def'))).toBe(true);
    });

    it('chunkRecursive - RUST language support', async () => {
      const rustCode = `
              mod user {
                pub struct User {
                  name: String,
                  age: u32,
                }

                impl User {
                  pub fn new(name: String, age: u32) -> Self {
                    User { name, age }
                  }

                  pub fn get_name(&self) -> &str {
                    &self.name
                  }
                }
              }

              fn validate(data: &str) -> bool {
                if data.is_empty() {
                  return false;
                }
                true
              }
            `;

      const doc = MDocument.fromText(rustCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.RUST,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('fn') || chunk.includes('impl'))).toBe(true);
    });

    it('chunkRecursive - SWIFT language support', async () => {
      const swiftCode = `
              import Foundation

              struct User {
                var name: String
                var age: Int

                func getName() -> String {
                  return name
                }
              }

              class UserManager {
                func validate(data: String) -> Bool {
                  if data.isEmpty {
                    return false
                  }
                  return true
                }
              }
            `;

      const doc = MDocument.fromText(swiftCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.SWIFT,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('struct') || chunk.includes('func'))).toBe(true);
    });

    it('chunkRecursive - HTML language support', async () => {
      const htmlCode = `
              <html>
              <body>
                <header>
                  <h1>Title</h1>
                </header>
                <div class="container">
                  <p>Paragraph 1</p>
                  <p>Paragraph 2</p>
                  <ul>
                    <li>Item 1</li>
                    <li>Item 2</li>
                  </ul>
                </div>
                <footer>
                  <p>Footer</p>
                </footer>
              </body>
              </html>
            `;

      const doc = MDocument.fromText(htmlCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.HTML,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('<') && chunk.includes('>'))).toBe(true);
    });

    it('chunkRecursive - SOL language support', async () => {
      const solCode = `
              pragma solidity ^0.8.0;

              import "./Token.sol";

              contract MyContract {
                address public owner;
                uint256 public value;

                event ValueChanged(uint256 newValue);

                modifier onlyOwner() {
                  require(msg.sender == owner);
                  _;
                }

                function setValue(uint256 _value) public onlyOwner {
                  value = _value;
                  emit ValueChanged(_value);
                }
              }
            `;

      const doc = MDocument.fromText(solCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.SOL,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('contract') || chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - CSHARP language support', async () => {
      const csharpCode = `
              namespace MyApp.Models
              {
                using System;

                public class User
                {
                  private string name;
                  private int age;

                  public string GetName()
                  {
                    return name;
                  }

                  public void SetName(string value)
                  {
                    name = value;
                  }
                }
              }
            `;

      const doc = MDocument.fromText(csharpCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.CSHARP,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('public'))).toBe(true);
    });

    it('chunkRecursive - SCALA language support', async () => {
      const scalaCode = `
              package com.example

              import scala.collection.immutable.List

              case class User(name: String, age: Int)

              object UserManager {
                def validate(data: String): Boolean = {
                  if (data.isEmpty) {
                    false
                  } else {
                    true
                  }
                }
              }
            `;

      const doc = MDocument.fromText(scalaCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.SCALA,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('class') || chunk.includes('case'))).toBe(true);
    });

    it('chunkRecursive - LUA language support', async () => {
      const luaCode = `
              function User:new(name, age)
                local obj = {name = name, age = age}
                setmetatable(obj, self)
                self.__index = self
                return obj
              end

              local function validate(data)
                if data == nil then
                  return false
                end
                return true
              end

              for i = 1, 10 do
                print(i)
              end
            `;

      const doc = MDocument.fromText(luaCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.LUA,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - PERL language support', async () => {
      const perlCode = `
              package User;

              use strict;
              use warnings;

              sub new {
                my $class = shift;
                my $self = {
                  name => shift,
                  age => shift,
                };
                return bless $self, $class;
              }

              sub validate {
                my $data = shift;
                if (!$data) {
                  return 0;
                }
                return 1;
              }
            `;

      const doc = MDocument.fromText(perlCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.PERL,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('sub') || chunk.includes('package'))).toBe(true);
    });

    it('chunkRecursive - HASKELL language support', async () => {
      const haskellCode = `
              module User where

              import Data.Maybe

              data User = User { name :: String, age :: Int }

              getName :: User -> String
              getName user = name user

              validate :: Maybe String -> Bool
              validate Nothing = False
              validate (Just str) = not (null str)

              instance Show User where
                show user = "User: " ++ name user
            `;

      const doc = MDocument.fromText(haskellCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.HASKELL,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('data') || chunk.includes('module'))).toBe(true);
    });

    it('chunkRecursive - ELIXIR language support', async () => {
      const elixirCode = `
              defmodule User do
                defstruct [:name, :age]

                def new(name, age) do
                  %User{name: name, age: age}
                end

                def get_name(%User{name: name}) do
                  name
                end
              end

              defmodule Validator do
                def validate(data) do
                  if data == nil do
                    false
                  else
                    true
                  end
                end
              end
            `;

      const doc = MDocument.fromText(elixirCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.ELIXIR,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('defmodule') || chunk.includes('def'))).toBe(true);
    });

    it('chunkRecursive - POWERSHELL language support', async () => {
      const powershellCode = `
              function Get-User {
                param(
                  [string]$Name,
                  [int]$Age
                )

                $user = @{
                  Name = $Name
                  Age = $Age
                }

                return $user
              }

              function Test-Data {
                param([string]$Data)

                if ([string]::IsNullOrEmpty($Data)) {
                  return $false
                }
                return $true
              }

              foreach ($i in 1..10) {
                Write-Host $i
              }
            `;

      const doc = MDocument.fromText(powershellCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.POWERSHELL,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('function'))).toBe(true);
    });

    it('chunkRecursive - PROTO language support', async () => {
      const protoCode = `
              syntax = "proto3";

              package example;

              import "google/protobuf/timestamp.proto";

              message User {
                string name = 1;
                int32 age = 2;
                google.protobuf.Timestamp created_at = 3;
              }

              service UserService {
                rpc GetUser (GetUserRequest) returns (User);
                rpc ListUsers (ListUsersRequest) returns (stream User);
              }

              message GetUserRequest {
                string user_id = 1;
              }
            `;

      const doc = MDocument.fromText(protoCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.PROTO,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('message') || chunk.includes('service'))).toBe(true);
    });

    it('chunkRecursive - RST language support', async () => {
      const rstCode = `
              Title
              =====

              Section 1
              ---------

              This is a paragraph.

              Section 2
              ---------

              Another paragraph.

              .. code-block:: python

                 def hello():
                   print("Hello")

              Subsection
              **********

              More content here.
            `;

      const doc = MDocument.fromText(rstCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.RST,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.length > 0)).toBe(true);
    });

    it('chunkRecursive - COBOL language support', async () => {
      const cobolCode = `
              IDENTIFICATION DIVISION.
              PROGRAM-ID. SAMPLE.

              ENVIRONMENT DIVISION.

              DATA DIVISION.
              WORKING-STORAGE SECTION.
              01 WS-NAME PIC X(20).
              01 WS-AGE PIC 99.

              PROCEDURE DIVISION.
              MAIN-PARA.
                DISPLAY "Enter name: ".
                ACCEPT WS-NAME.

                IF WS-NAME = SPACES
                  DISPLAY "Invalid"
                ELSE
                  DISPLAY "Valid".

                STOP RUN.
            `;

      const doc = MDocument.fromText(cobolCode, { meta: 'data' });

      await doc.chunk({
        maxSize: 100,
        overlap: 5,
        language: Language.COBOL,
      });

      expect(doc.getDocs().length).toBeGreaterThan(1);
      expect(doc.getText().some(chunk => chunk.includes('DIVISION') || chunk.includes('SECTION'))).toBe(true);
    });

    it('should throw error for unsupported language', async () => {
      const doc = MDocument.fromText('tsCode', { meta: 'data' });

      await expect(
        doc.chunk({
          maxSize: 50,
          overlap: 5,
          language: 'invalid-language' as any,
        }),
      ).rejects.toThrow();
    });

    it('should maintain context with overlap', async () => {
      // Create a longer text that will definitely be split into multiple chunks
      const text =
        'This is a test paragraph. '.repeat(50) +
        '\n\n' +
        'This is a second paragraph with different content. '.repeat(50) +
        '\n\n' +
        'This is a third paragraph with more unique content. '.repeat(50);
      const doc = MDocument.fromText(text, { meta: 'data' });
      const overlapSize = 20; // Explicit overlap size

      await doc.chunk({
        strategy: 'recursive',
        maxSize: 500, // Smaller chunk maxSize to ensure multiple chunks
        overlap: overlapSize,
      });

      const docs = doc.getDocs();

      // Ensure we have multiple chunks to test overlap
      expect(docs.length).toBeGreaterThan(1);

      for (let i = 1; i < docs.length; i++) {
        const prevChunk = docs[i - 1]?.text;
        const currentChunk = docs[i]?.text;

        if (prevChunk && currentChunk) {
          // Test using two methods:

          // 1. Check for shared words (original test)
          const hasWordOverlap = prevChunk.split(' ').some(word => word.length > 1 && currentChunk.includes(word));

          // 2. Check for shared character sequences
          const commonText = findCommonSubstring(prevChunk, currentChunk);

          // At least one of these overlap detection methods should succeed
          expect(hasWordOverlap || commonText.length > 5).toBe(true);
        }
      }
    });

    it('should respect the specified overlap size', async () => {
      const text = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(10); // Long repeating text
      const chunkSize = 50;
      const overlapSize = 20;
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'recursive',
        maxSize: chunkSize,
        overlap: overlapSize,
      });

      const docs = doc.getDocs();
      // Skip first chunk as it doesn't have a previous chunk to overlap with
      for (let i = 1; i < docs.length; i++) {
        const prevChunk = docs[i - 1]?.text;
        const currentChunk = docs[i]?.text;

        if (prevChunk && currentChunk) {
          // Get the end of the previous chunk
          const prevEnd = prevChunk.slice(-overlapSize);
          // Get the start of the current chunk
          const currentStart = currentChunk.slice(0, overlapSize);

          // There should be some overlap between the end of the previous chunk
          // and the start of the current chunk
          expect(prevEnd).toContain(currentStart.slice(0, 5));
          // The overlap shouldn't be the entire chunk
          expect(prevChunk).not.toBe(currentChunk);
        }
      }
    });
  });

  describe('chunkHTML', () => {
    it('should split HTML with headers correctly', async () => {
      const html = `
              <html>
                <body>
                  <h1>Main Title</h1>
                  <p>Main content.</p>
                  <h2>Section 1</h2>
                  <p>Section 1 content.</p>
                  <h3>Subsection 1.1</h3>
                  <p>Subsection content.</p>
                </body>
              </html>
            `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });

      await doc.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
      });

      const docs = doc.getDocs();
      expect(docs.length).toBeGreaterThan(1);
      expect(docs?.[0]?.metadata?.['Header 1']).toBe('Main Title');
      expect(docs?.[1]?.metadata?.['Header 2']).toBe('Section 1');
    });

    it('should handle nested content', async () => {
      const html = `
              <html>
                <body>
                  <h1>Title</h1>
                  <div>
                    <p>Nested content.</p>
                    <div>
                      <p>Deeply nested content.</p>
                    </div>
                  </div>
                </body>
              </html>
            `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });

      await doc.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
      });

      const docs = doc.getDocs();
      const mainSection = docs.find(doc => doc.metadata?.['Header 1'] === 'Title');
      expect(mainSection?.text).toContain('Nested content');
      expect(mainSection?.text).toContain('Deeply nested content');
    });

    it('should respect returnEachElement option', async () => {
      const html = `
      <html>
        <body>
          <h1>Title</h1>
          <p>Paragraph 1</p>
          <h1>Title</h1>
          <p>Paragraph 2</p>
          <h1>Title</h1>
          <p>Paragraph 3</p>
        </body>
      </html>
    `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });

      await doc.chunk({
        strategy: 'html',

        returnEachLine: true,
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
      });

      const docs = doc.getDocs();

      expect(docs.length).toBeGreaterThan(2);
      docs.forEach(doc => {
        expect(doc.metadata?.['Header 1']).toBe('Title');
      });
    });

    it('should split HTML into sections', async () => {
      const html = `
              <html>
                <body>
                  <h1>Document Title</h1>
                  <p>Introduction text.</p>
                  <h2>First Section</h2>
                  <p>First section content.</p>
                  <h2>Second Section</h2>
                  <p>Second section content.</p>
                </body>
              </html>
            `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });

      await doc.chunk({
        strategy: 'html',
        sections: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });
      const docs = doc.getDocs();

      expect(docs.length).toBe(3);
      expect(docs?.[0]?.metadata?.['Header 1']).toBe('Document Title');
      expect(docs?.[1]?.metadata?.['Header 2']).toBe('First Section');
    });

    it('should respect maxSize option for sections strategy', async () => {
      // Create HTML with large content that should be split
      const longContent = 'This is some section content that needs to be chunked properly. '.repeat(30);
      const html = `
        <html>
          <body>
            <h1>Main Title</h1>
            <p>${longContent}</p>
            <h2>Second Section</h2>
            <p>${longContent}</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        sections: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
        maxSize: 300,
        overlap: 30,
      });

      const docs = doc.getDocs();
      // Content should be split into multiple chunks (more than 2 sections)
      expect(docs.length).toBeGreaterThan(2);
      // Each chunk should be roughly within maxSize
      docs.forEach(d => {
        expect(d.text.length).toBeLessThanOrEqual(400); // Some tolerance for overlap
      });
    });

    it('should properly merge metadata', async () => {
      const doc = new MDocument({
        docs: [
          {
            text: `
                        <h1>Title 1</h1>
                        <p>Content 1</p>
                      `,
            metadata: { source: 'doc1' },
          },
          {
            text: `
                        <h1>Title 2</h1>
                        <p>Content 2</p>
                      `,
            metadata: { source: 'doc2' },
          },
        ],
        type: 'html',
      });

      await doc.chunk({
        strategy: 'html',
        sections: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      doc.getDocs().forEach(doc => {
        expect(doc?.metadata).toHaveProperty('source');
        expect(doc?.metadata).toHaveProperty('Header 1');
      });
    });

    it('should handle empty or invalid HTML', async () => {
      const emptyHtml = '';
      const invalidHtml = '<unclosed>test';
      const noHeadersHtml = '<div>test</div>';

      const doc1 = MDocument.fromHTML(emptyHtml, { meta: 'data' });
      const doc2 = MDocument.fromHTML(invalidHtml, { meta: 'data' });
      const doc3 = MDocument.fromHTML(noHeadersHtml, { meta: 'data' });

      await doc1.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      await doc2.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      await doc3.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      expect(doc1.getDocs()).toHaveLength(0);
      expect(doc2.getDocs()).toHaveLength(0);
      expect(doc3.getDocs()).toHaveLength(0);
    });

    it('should handle complex nested header hierarchies', async () => {
      const html = `
        <html>
          <body>
            <h1>Main Title</h1>
            <p>Main content</p>
            <h2>Section 1</h2>
            <p>Section 1 content</p>
            <h3>Subsection 1.1</h3>
            <p>Subsection 1.1 content</p>
            <h2>Section 2</h2>
            <h3>Subsection 2.1</h3>
            <p>Subsection 2.1 content</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
      });

      const docs = doc.getDocs();
      expect(docs.length).toBeGreaterThan(3);
      expect(docs.some(d => d.metadata?.['Header 1'] === 'Main Title')).toBe(true);
      expect(docs.some(d => d.metadata?.['Header 2'] === 'Section 1')).toBe(true);
      expect(docs.some(d => d.metadata?.['Header 3'] === 'Subsection 1.1')).toBe(true);
    });

    it('should handle headers with mixed content and special characters', async () => {
      const html = `
        <html>
          <body>
            <h1>Title with <strong>bold</strong> &amp; <em>emphasis</em></h1>
            <p>Content 1</p>
            <h2>Section with &lt;tags&gt; &amp; symbols</h2>
            <p>Content 2</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      const docs = doc.getDocs();
      expect(docs.length).toBeGreaterThan(1);
      expect(docs[0]?.metadata?.['Header 1']).toContain('bold');
      expect(docs[0]?.metadata?.['Header 1']).toContain('&');
      expect(docs[0]?.metadata?.['Header 1']).toContain('emphasis');
      expect(docs[1]?.metadata?.['Header 2']).toContain('<tags>');
    });

    it('should handle headers with no content or whitespace content', async () => {
      const html = `
        <html>
          <body>
            <h1>Empty Section</h1>
            <h2>Whitespace Section</h2>
            
            <h2>Valid Section</h2>
            <p>Content</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
        ],
      });

      const docs = doc.getDocs();
      expect(docs.some(d => d.metadata?.['Header 1'] === 'Empty Section')).toBe(true);
      expect(docs.some(d => d.metadata?.['Header 2'] === 'Valid Section')).toBe(true);
      expect(docs.find(d => d.metadata?.['Header 2'] === 'Valid Section')?.text).toContain('Content');
    });

    it('should generate correct XPaths for deeply nested elements', async () => {
      const html = `
        <html>
          <body>
            <div class="container">
              <section id="main">
                <div>
                  <h1>Deeply Nested Title</h1>
                  <p>Content</p>
                </div>
                <div>
                  <h1>Second Title</h1>
                  <p>More Content</p>
                </div>
              </section>
            </div>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [['h1', 'Header 1']],
      });

      const docs = doc.getDocs();
      expect(docs).toHaveLength(2);

      // First h1
      expect(docs[0]?.metadata?.['Header 1']).toBe('Deeply Nested Title');
      const xpath1 = docs[0]?.metadata?.xpath as string;
      expect(xpath1).toBeDefined();
      expect(xpath1).toMatch(/^\/html\[1\]\/body\[1\]\/div\[1\]\/section\[1\]\/div\[1\]\/h1\[1\]$/);

      // Second h1
      expect(docs[1]?.metadata?.['Header 1']).toBe('Second Title');
      const xpath2 = docs[1]?.metadata?.xpath as string;
      expect(xpath2).toBeDefined();
      expect(xpath2).toMatch(/^\/html\[1\]\/body\[1\]\/div\[1\]\/section\[1\]\/div\[2\]\/h1\[1\]$/);
    });

    it('should respect maxSize option for headers strategy', async () => {
      // Create HTML with large content that should be split
      const longContent = 'This is some content. '.repeat(50); // ~1100 chars
      const html = `
        <html>
          <body>
            <h1>Title</h1>
            <p>${longContent}</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [['h1', 'Header 1']],
        maxSize: 200,
        overlap: 20,
      });

      const docs = doc.getDocs();
      // Content should be split into multiple chunks
      expect(docs.length).toBeGreaterThan(1);
      // Each chunk should be roughly within maxSize
      docs.forEach(d => {
        expect(d.text.length).toBeLessThanOrEqual(250); // Some tolerance for overlap
      });
    });

    it('should not split chunks when maxSize is not specified', async () => {
      const longContent = 'This is some content. '.repeat(50);
      const html = `
        <html>
          <body>
            <h1>Title</h1>
            <p>${longContent}</p>
          </body>
        </html>
      `;

      const doc = MDocument.fromHTML(html, { meta: 'data' });
      await doc.chunk({
        strategy: 'html',
        headers: [['h1', 'Header 1']],
        // No maxSize specified
      });

      const docs = doc.getDocs();
      // Should have exactly 1 chunk (not split by size)
      expect(docs.length).toBe(1);
      expect(docs[0]?.text.length).toBeGreaterThan(1000);
    });

    it('should handle complex academic paper structure with maxSize (arXiv-style HTML)', async () => {
      // Simulate the structure of an academic paper like "Attention Is All You Need"
      // from https://arxiv.org/html/1706.03762 - this addresses GitHub Issue #7942
      const abstractContent = `The dominant sequence transduction models are based on complex recurrent or 
        convolutional neural networks that include an encoder and a decoder. The best performing models 
        also connect the encoder and decoder through an attention mechanism. We propose a new simple 
        network architecture, the Transformer, based solely on attention mechanisms, dispensing with 
        recurrence and convolutions entirely. Experiments on two machine translation tasks show these 
        models to be superior in quality while being more parallelizable and requiring significantly 
        less time to train.`;

      const introContent = `Recurrent neural networks, long short-term memory and gated recurrent neural 
        networks in particular, have been firmly established as state of the art approaches in sequence 
        modeling and transduction problems such as language modeling and machine translation. Numerous 
        efforts have since continued to push the boundaries of recurrent language models and encoder-decoder 
        architectures. Recurrent models typically factor computation along the symbol positions of the 
        input and output sequences. Aligning the positions to steps in computation time, they generate 
        a sequence of hidden states as a function of the previous hidden state and the input for position.
        This inherently sequential nature precludes parallelization within training examples, which becomes 
        critical at longer sequence lengths, as memory constraints limit batching across examples.`;

      const modelContent = `In this work we propose the Transformer, a model architecture eschewing recurrence 
        and instead relying entirely on an attention mechanism to draw global dependencies between input 
        and output. The Transformer allows for significantly more parallelization and can reach a new 
        state of the art in translation quality after being trained for as little as twelve hours on 
        eight P100 GPUs. Self-attention, sometimes called intra-attention is an attention mechanism 
        relating different positions of a single sequence in order to compute a representation of the 
        sequence. Self-attention has been used successfully in a variety of tasks including reading 
        comprehension, abstractive summarization, textual entailment and learning task-independent 
        sentence representations.`;

      const attentionContent = `An attention function can be described as mapping a query and a set of 
        key-value pairs to an output, where the query, keys, values, and output are all vectors. The 
        output is computed as a weighted sum of the values, where the weight assigned to each value is 
        computed by a compatibility function of the query with the corresponding key. We call our 
        particular attention Scaled Dot-Product Attention. The input consists of queries and keys of 
        dimension dk, and values of dimension dv. We compute the dot products of the query with all 
        keys, divide each by sqrt(dk), and apply a softmax function to obtain the weights on the values.`;

      const html = `
        <html>
          <head><title>Attention Is All You Need</title></head>
          <body>
            <h1>Attention Is All You Need</h1>
            <h2>Abstract</h2>
            <p>${abstractContent}</p>
            
            <h2>1 Introduction</h2>
            <p>${introContent}</p>
            
            <h2>2 Model Architecture</h2>
            <p>${modelContent}</p>
            
            <h3>2.1 Attention</h3>
            <p>${attentionContent}</p>
            
            <h3>2.2 Multi-Head Attention</h3>
            <p>Instead of performing a single attention function with d-dimensional keys, values and 
            queries, we found it beneficial to linearly project the queries, keys and values h times 
            with different, learned linear projections to dk, dk and dv dimensions, respectively.</p>
            
            <h2>3 Conclusion</h2>
            <p>In this work, we presented the Transformer, the first sequence transduction model based 
            entirely on attention, replacing the recurrent layers most commonly used in encoder-decoder 
            architectures with multi-headed self-attention.</p>
          </body>
        </html>
      `;

      // Test 1: Without maxSize - should produce fewer, larger chunks
      const docWithoutMaxSize = MDocument.fromHTML(html, { source: 'arxiv' });
      await docWithoutMaxSize.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
      });
      const docsWithoutMaxSize = docWithoutMaxSize.getDocs();

      // Calculate max chunk size without maxSize option
      const maxSizeWithout = Math.max(...docsWithoutMaxSize.map(d => d.text.length));

      // Test 2: With maxSize=512 - should produce more, smaller chunks
      const docWithMaxSize = MDocument.fromHTML(html, { source: 'arxiv' });
      await docWithMaxSize.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
        maxSize: 512,
        overlap: 50,
      });
      const docsWithMaxSize = docWithMaxSize.getDocs();

      // Calculate max chunk size with maxSize option
      const maxSizeWith = Math.max(...docsWithMaxSize.map(d => d.text.length));

      // Verify that maxSize creates more chunks (when content is large enough to split)
      expect(docsWithMaxSize.length).toBeGreaterThanOrEqual(docsWithoutMaxSize.length);

      // Verify chunk sizes are controlled (should be smaller with maxSize)
      expect(maxSizeWith).toBeLessThanOrEqual(maxSizeWithout);

      // Verify all chunks with maxSize are within the limit (with some tolerance)
      docsWithMaxSize.forEach(d => {
        expect(d.text.length).toBeLessThanOrEqual(600); // Allow some tolerance for overlap
      });

      // Test 3: Even smaller chunks for embedding use case
      const docSmallChunks = MDocument.fromHTML(html, { source: 'arxiv' });
      await docSmallChunks.chunk({
        strategy: 'html',
        headers: [
          ['h1', 'Header 1'],
          ['h2', 'Header 2'],
          ['h3', 'Header 3'],
        ],
        maxSize: 256,
        overlap: 25,
      });
      const docsSmallChunks = docSmallChunks.getDocs();

      // Should have even more chunks with smaller maxSize
      expect(docsSmallChunks.length).toBeGreaterThanOrEqual(docsWithMaxSize.length);

      // Verify all chunks are within size limit
      docsSmallChunks.forEach(d => {
        expect(d.text.length).toBeLessThanOrEqual(320); // Allow some tolerance
      });
    });

    // Integration test that hits the actual arXiv URL
    // Skip in CI - run with: pnpm test -- --grep "arXiv integration"
    it.skipIf(process.env.CI === 'true')(
      'should chunk real arXiv paper HTML with maxSize (integration test)',
      async () => {
        // Fetch the actual "Attention Is All You Need" paper
        // https://arxiv.org/html/1706.03762
        const paperUrl = 'https://arxiv.org/html/1706.03762';
        const response = await fetch(paperUrl);
        expect(response.ok).toBe(true);

        const paperText = await response.text();
        expect(paperText.length).toBeGreaterThan(10000); // Should be a substantial HTML document

        // Test 1: Without maxSize - large chunks
        const docWithoutMaxSize = MDocument.fromHTML(paperText, { source: paperUrl });
        await docWithoutMaxSize.chunk({
          strategy: 'html',
          headers: [
            ['h1', 'Header 1'],
            ['h2', 'Header 2'],
            ['h3', 'Header 3'],
          ],
        });
        const docsWithoutMaxSize = docWithoutMaxSize.getDocs();

        // Should have chunks (the paper has multiple sections)
        expect(docsWithoutMaxSize.length).toBeGreaterThan(0);

        // Calculate stats for without maxSize
        const sizesWithout = docsWithoutMaxSize.map(d => d.text.length);
        const maxWithout = Math.max(...sizesWithout);
        const avgWithout = sizesWithout.reduce((a, b) => a + b, 0) / sizesWithout.length;

        // Test 2: With maxSize=512 - controlled chunks
        const docWithMaxSize = MDocument.fromHTML(paperText, { source: paperUrl });
        await docWithMaxSize.chunk({
          strategy: 'html',
          headers: [
            ['h1', 'Header 1'],
            ['h2', 'Header 2'],
            ['h3', 'Header 3'],
          ],
          maxSize: 512,
          overlap: 50,
        });
        const docsWithMaxSize = docWithMaxSize.getDocs();

        // Calculate stats for with maxSize
        const sizesWith = docsWithMaxSize.map(d => d.text.length);
        const maxWith = Math.max(...sizesWith);

        // Key assertion: maxSize should control chunk sizes
        expect(maxWith).toBeLessThan(maxWithout);
        expect(docsWithMaxSize.length).toBeGreaterThanOrEqual(docsWithoutMaxSize.length);

        // Verify chunks are within size limit (with tolerance)
        docsWithMaxSize.forEach(d => {
          expect(d.text.length).toBeLessThanOrEqual(600);
        });

        // Log results for visibility when running locally
        console.log('\n📊 arXiv Paper Chunking Results:');
        console.log(`   Paper size: ${paperText.length.toLocaleString()} chars`);
        console.log(
          `   Without maxSize: ${docsWithoutMaxSize.length} chunks, max: ${maxWithout}, avg: ${Math.round(avgWithout)}`,
        );
        console.log(`   With maxSize=512: ${docsWithMaxSize.length} chunks, max: ${maxWith}`);
      },
      30000, // 30 second timeout for network request
    );
  });

  describe('chunkJson', () => {
    it.each([0.5, 20, 20.9])('rejects maxSize %s instead of hanging on long JSON strings (#30166)', async maxSize => {
      const doc = MDocument.fromJSON(JSON.stringify({ text: 'x'.repeat(100) }));

      await expect(doc.chunk({ strategy: 'json', maxSize })).rejects.toThrow(/maxSize.*21/);
    });

    it.each([0.5, 20, 20.9])('rejects maxSize %s when constructing the JSON transformer (#30166)', maxSize => {
      expect(() => new RecursiveJsonTransformer({ maxSize })).toThrow(/maxSize.*21/);
    });

    it('reconstructs long JSON strings at the smallest supported maxSize (#30166)', async () => {
      const value = 'x'.repeat(100);
      const doc = MDocument.fromJSON(JSON.stringify({ text: value }));

      await doc.chunk({ strategy: 'json', maxSize: 21 });

      expect(doc.getText().length).toBeGreaterThan(1);
      expect(
        doc
          .getText()
          .map(text => JSON.parse(text).text)
          .join(''),
      ).toBe(value);
    });

    describe('long field names and escaped values (#30405)', () => {
      it.each(['root', 'config', '\u0000root'])('keeps a top-level %j key in every chunk (#33732)', async key => {
        const value = { a: 'x'.repeat(40), b: 'y'.repeat(40) };
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: value }));

        await doc.chunk({ strategy: 'json', maxSize: 60, minSize: 1 });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));
        expect(chunks).toEqual([{ [key]: { a: value.a } }, { [key]: { b: value.b } }]);
      });

      it.each(['root', '\u0000root'])('keeps a top-level %j key whose value is an empty object (#33732)', async key => {
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: {} }));

        await doc.chunk({ strategy: 'json', maxSize: 60, minSize: 1 });

        expect(doc.getText().map(chunk => JSON.parse(chunk))).toEqual([{ [key]: {} }]);
      });

      it('keeps string content when the field name exceeds the fixed split overhead', async () => {
        const key = 'a_long_document_field_name_that_exceeds_the_fixed_overhead';
        const value = 'ordinary'.repeat(10);
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: value }));

        await doc.chunk({
          strategy: 'json',
          maxSize: 90,
          minSize: 1,
          ensureAscii: false,
        });

        const chunks = doc.getText();
        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.map(chunk => JSON.parse(chunk)[key]).join('')).toBe(value);
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(90);
        });
      });

      it.each([12, 13, 14, 20, 40])('keeps every character for a %i-character field name', async keyLength => {
        const key = 'k'.repeat(keyLength);
        const value = 'x'.repeat(3000);
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: value }));

        await doc.chunk({ strategy: 'json', maxSize: 500 });

        const chunks = doc.getText();
        expect(chunks.map(chunk => JSON.parse(chunk)[key]).join('')).toBe(value);
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(500);
        });
      });

      it('keeps string content when JSON escaping expands the value', async () => {
        const value = '"'.repeat(300);
        const doc = MDocument.fromJSON(JSON.stringify({ text: value }));

        await doc.chunk({ strategy: 'json', maxSize: 60, ensureAscii: false });

        const chunks = doc.getText();
        expect(chunks.map(chunk => JSON.parse(chunk).text).join('')).toBe(value);
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(60);
        });
      });

      it('never splits a surrogate pair', async () => {
        const value = '🌍'.repeat(50);
        const doc = MDocument.fromJSON(JSON.stringify({ text: value }));

        await doc.chunk({ strategy: 'json', maxSize: 25, ensureAscii: false });

        const chunks = doc.getText();
        const pieces = chunks.map(chunk => JSON.parse(chunk).text as string);
        expect(pieces.join('')).toBe(value);
        pieces.forEach(piece => {
          expect(piece.isWellFormed()).toBe(true);
        });
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(25);
        });
      });

      it('keeps a non-string primitive when the field path exceeds maxSize', async () => {
        const key = 'k'.repeat(60);
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: 12345 }));

        await doc.chunk({ strategy: 'json', maxSize: 30 });

        const chunks = doc.getText();
        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.map(chunk => JSON.parse(chunk)[key])).toContain(12345);
      });

      it('keeps the remainder as an oversized chunk when the field path leaves no room', async () => {
        const key = 'k'.repeat(40);
        const value = 'y'.repeat(200);
        const doc = MDocument.fromJSON(JSON.stringify({ [key]: value }));

        await doc.chunk({ strategy: 'json', maxSize: 21 });

        const chunks = doc.getText();
        expect(chunks.length).toBeGreaterThan(0);
        expect(chunks.map(chunk => JSON.parse(chunk)[key]).join('')).toBe(value);
      });

      it('chunks a very large string in roughly linear time (#30405)', async () => {
        const value = 'x'.repeat(1_000_000);
        const doc = MDocument.fromJSON(JSON.stringify({ text: value }));

        const started = performance.now();
        await doc.chunk({ strategy: 'json', maxSize: 500 });
        const elapsed = performance.now() - started;

        const chunks = doc.getText();
        expect(chunks.map(chunk => JSON.parse(chunk).text).join('')).toBe(value);
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(500);
        });
        // Each piece must search only within maxSize. Searching the whole
        // remaining value makes this input take seconds instead of tens of
        // milliseconds.
        expect(elapsed).toBeLessThan(1000);
      });
    });

    describe('Unicode handling', () => {
      it('should handle Unicode characters correctly', async () => {
        const input = {
          key1: '你好',
          key2: '世界',
        };

        const doc = MDocument.fromJSON(JSON.stringify(input), { meta: 'data' });

        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 50,
          ensureAscii: true,
        });

        expect(doc.getText().some(chunk => chunk.includes('\\u'))).toBe(true);
        expect(doc.getText().every(chunk => /^[\x00-\x7F]*$/.test(chunk))).toBe(true);

        const combined = doc
          .getText()
          .map(chunk => JSON.parse(chunk))
          .reduce((acc, curr) => ({ ...acc, ...curr }), {});

        expect(combined).toEqual(input);
      });

      it('should handle non-ASCII without escaping when ensureAscii is false', async () => {
        const input = {
          key1: '你好',
          key2: '世界',
        };

        const doc = MDocument.fromJSON(JSON.stringify(input), { meta: 'data' });

        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          ensureAscii: false,
        });

        expect(doc.getText().some(chunk => chunk.includes('你好'))).toBe(true);

        const combined = doc
          .getText()
          .map(chunk => JSON.parse(chunk))
          .reduce((acc, curr) => ({ ...acc, ...curr }), {});

        expect(combined.key1).toBe('你好');
        expect(combined.key2).toBe('世界');
      });

      const roundTripInput = {
        text: '你好',
        café: 'clé',
        emoji: 'Hello 🌍',
        literal: '\\u00e9 and \\\\u0041',
        nested: { ключ: ['ü', { deep: '日本' }] },
      };

      it.each([true, false, undefined])(
        'should round-trip keys, values, emoji and literal escapes with ensureAscii=%s',
        async ensureAscii => {
          const doc = MDocument.fromJSON(JSON.stringify(roundTripInput));

          await doc.chunk({ strategy: 'json', maxSize: 1000, ensureAscii });

          const chunks = doc.getText();
          const combined = chunks.map(chunk => JSON.parse(chunk)).reduce((acc, curr) => ({ ...acc, ...curr }), {});
          expect(combined).toEqual(roundTripInput);

          const raw = chunks.join('\n');
          if (ensureAscii === false) {
            expect(raw).toContain('你好');
            expect(raw).toContain('🌍');
            expect(raw).toContain('ключ');
          } else {
            expect(chunks.every(chunk => /^[\x00-\x7F]*$/.test(chunk))).toBe(true);
            expect(raw).toContain('\\\\u00e9');
          }
        },
      );

      it.each([true, false])(
        'should round-trip non-ASCII data across multiple chunks with ensureAscii=%s',
        async ensureAscii => {
          const input = {
            名前: '山田太郎',
            ville: 'Zürich',
            ключ: 'значение',
            emoji: '🚀🌍',
            literal: 'C:\\u0041',
          };
          const doc = MDocument.fromJSON(JSON.stringify(input));

          await doc.chunk({ strategy: 'json', maxSize: 30, ensureAscii });

          const chunks = doc.getText();
          expect(chunks.length).toBeGreaterThan(1);
          if (ensureAscii) {
            expect(chunks.every(chunk => /^[\x00-\x7F]*$/.test(chunk))).toBe(true);
          }

          const combined = chunks.map(chunk => JSON.parse(chunk)).reduce((acc, curr) => ({ ...acc, ...curr }), {});
          expect(combined).toEqual(input);
        },
      );
    });

    describe('JSON structure handling', () => {
      it('should handle flat objects', async () => {
        const flatJson = {
          name: 'John',
          age: 30,
          email: 'john@example.com',
        };

        const doc = MDocument.fromJSON(JSON.stringify(flatJson), { meta: 'data' });
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();
        expect(chunks.length).toBeGreaterThan(0);

        // Verify all data is preserved
        const reconstructed = chunks.map(chunk => JSON.parse(chunk)).reduce((acc, curr) => ({ ...acc, ...curr }), {});
        expect(reconstructed).toEqual(flatJson);
      });

      it('should handle nested objects', async () => {
        const nestedJson = {
          user: {
            name: 'John',
            contact: {
              email: 'john@example.com',
              phone: '123-456-7890',
            },
          },
        };

        const doc = MDocument.fromJSON(JSON.stringify(nestedJson), { meta: 'data' });
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();
        expect(chunks.length).toBeGreaterThan(0);

        // Verify nested structure is maintained
        chunks.forEach(chunk => {
          const parsed = JSON.parse(chunk);
          expect(parsed).toHaveProperty('user');
        });
      });

      it('should handle arrays of objects', async () => {
        const arrayJson = [
          { id: 1, value: 'first' },
          { id: 2, value: 'second' },
        ];

        const doc = MDocument.fromJSON(JSON.stringify(arrayJson), { meta: 'data' });
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();
        expect(chunks.length).toBe(2);
        chunks.forEach((chunk, index) => {
          const parsed = JSON.parse(chunk);
          expect(parsed[index]).toEqual(arrayJson[index]);
        });
      });

      it('should handle mixed types', async () => {
        const mixedJson = {
          string: 'hello',
          number: 123,
          boolean: true,
          array: [1, 2, 3],
          object: {
            nested: 'value',
          },
        };

        const doc = MDocument.fromJSON(JSON.stringify(mixedJson), { meta: 'data' });
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();
        const reconstructed = chunks.map(chunk => JSON.parse(chunk)).reduce((acc, curr) => ({ ...acc, ...curr }), {});

        expect(reconstructed).toEqual(mixedJson);
      });

      it('should properly split long string values', async () => {
        const longStringJson = {
          title: 'Short title',
          description:
            'This is a very long description that should definitely exceed our maxSize limit of 128 characters. It contains multiple sentences and should be split into multiple chunks while maintaining proper structure.',
        };

        const doc = MDocument.fromJSON(JSON.stringify(longStringJson), { meta: 'data' });
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();

        // Verify the short field is kept intact
        expect(
          chunks.some(chunk => {
            const parsed = JSON.parse(chunk);
            return parsed.title === 'Short title';
          }),
        ).toBe(true);

        // Verify the long field is split
        const descriptionChunks = chunks
          .map(chunk => JSON.parse(chunk))
          .filter(parsed => parsed.description)
          .map(parsed => parsed.description);

        expect(descriptionChunks.length).toBeGreaterThan(1);
        expect(descriptionChunks.join('')).toBe(longStringJson.description);
      });

      it('should respect maxSize in all chunks', async () => {
        const doc = MDocument.fromJSON(
          JSON.stringify({
            key: 'x'.repeat(200), // Deliberately exceed maxSize
          }),
          { meta: 'data' },
        );

        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText();
        chunks.forEach(chunk => {
          expect(chunk.length).toBeLessThanOrEqual(50);
        });
      });

      it('should properly group array items when possible', async () => {
        const arrayData = [
          { id: 1, name: 'Item 1', description: 'Short desc' },
          { id: 2, name: 'Item 2', description: 'Short desc' },
          {
            id: 3,
            name: 'Item 3',
            description: 'This is a much longer description that should cause this item to be in its own chunk',
          },
          { id: 4, name: 'Item 4', description: 'Short desc' },
        ];

        const doc = MDocument.fromJSON(JSON.stringify({ items: arrayData }));
        await doc.chunk({
          strategy: 'json',
          maxSize: 100,
          minSize: 10,
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));

        // Change expectation: No items should be grouped when maxSize is too small
        expect(chunks.every(chunk => !chunk.items || !Array.isArray(chunk.items) || chunk.items.length === 1)).toBe(
          true,
        );
      });

      it('should group items with larger maxSize', async () => {
        const arrayData = [
          { id: 1, name: 'Item 1', description: 'Short desc' },
          { id: 2, name: 'Item 2', description: 'Short desc' },
          {
            id: 3,
            name: 'Item 3',
            description: 'This is a much longer description that should cause this item to be in its own chunk',
          },
          { id: 4, name: 'Item 4', description: 'Short desc' },
        ];

        const doc = MDocument.fromJSON(JSON.stringify({ items: arrayData }));
        await doc.chunk({
          strategy: 'json',
          maxSize: 150, // Larger maxSize to allow grouping
          minSize: 10,
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));

        // Should group first two items
        expect(
          chunks.some(
            chunk =>
              chunk.items &&
              Array.isArray(chunk.items) &&
              chunk.items.length === 2 &&
              chunk.items[0].id === 1 &&
              chunk.items[1].id === 2,
          ),
        ).toBe(true);

        // Long item should still be separate
        expect(
          chunks.some(
            chunk => chunk.items && Array.isArray(chunk.items) && chunk.items.length === 1 && chunk.items[0].id === 3,
          ),
        ).toBe(true);
      });

      it('should group smaller items within maxSize limit', async () => {
        const arrayData = [
          { id: 1, name: 'A', desc: 'x' }, // Minimal items
          { id: 2, name: 'B', desc: 'y' },
          { id: 3, name: 'C', desc: 'This is the long one' },
          { id: 4, name: 'D', desc: 'z' },
          { id: 5, name: 'E', desc: 'w' }, // Added fifth item
        ];

        const doc = MDocument.fromJSON(JSON.stringify({ items: arrayData }));
        await doc.chunk({
          strategy: 'json',
          maxSize: 100,
          minSize: 10,
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));

        // Change expectation: Should group 2 items (not 3)
        expect(
          chunks.some(
            chunk => chunk.items && Array.isArray(chunk.items) && chunk.items.length === 2, // Changed from >= 3
          ),
        ).toBe(true);
      });

      it('should handle convertLists option', async () => {
        const data = {
          items: [1, 2, 3],
          nested: {
            list: ['a', 'b', 'c'],
          },
        };

        const doc = MDocument.fromJSON(JSON.stringify(data));
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
          convertLists: true,
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));

        // Check that arrays were converted to objects with numeric keys
        expect(
          chunks.some(chunk => chunk.items && typeof chunk.items === 'object' && !Array.isArray(chunk.items)),
        ).toBe(true);
      });

      it('should handle ensureAscii option', async () => {
        const data = {
          text: 'Hello café world 🌍',
        };

        const doc = MDocument.fromJSON(JSON.stringify(data));

        // With ensureAscii true
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
          ensureAscii: true,
        });

        const asciiChunks = doc.getText();
        expect(asciiChunks[0]).not.toMatch(/[^\x00-\x7F]/);
        expect(JSON.parse(asciiChunks[0]!).text).toBe('Hello café world 🌍');

        // With ensureAscii false
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
          ensureAscii: false,
        });

        const unicodeChunks = doc.getText();
        expect(JSON.parse(unicodeChunks[0]).text).toMatch(/[^\x00-\x7F]/);
        expect(JSON.parse(unicodeChunks[0]!).text).toBe('Hello café world 🌍');
      });

      it('should handle deeply nested structures', async () => {
        const deepData = {
          level1: {
            level2: {
              level3: {
                level4: {
                  value: 'deep',
                },
              },
            },
          },
        };

        const doc = MDocument.fromJSON(JSON.stringify(deepData));
        await doc.chunk({
          strategy: 'json',
          maxSize: 50,
          minSize: 10,
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));
        // Verify we can still access deeply nested value
        chunks.forEach(chunk => {
          expect(chunk).toHaveProperty('level1');
        });
        const hasDeepValue = chunks.some(chunk => {
          try {
            return chunk.level1?.level2?.level3?.level4?.value === 'deep';
          } catch {
            return false;
          }
        });
        expect(hasDeepValue).toBe(true);
      });

      it('should handle complex deeply nested structures with mixed types', async () => {
        const complexData = {
          organization: {
            name: 'TechCorp',
            departments: {
              engineering: {
                teams: [
                  {
                    name: 'Frontend',
                    projects: {
                      main: {
                        title: 'Website Redesign',
                        status: 'active',
                        tasks: [
                          { id: 1, description: 'Update homepage', status: 'done' },
                          { id: 2, description: 'Refactor CSS', status: 'in-progress' },
                        ],
                        metrics: {
                          performance: {
                            loadTime: '1.2s',
                            score: 95,
                            details: {
                              mobile: { score: 90, issues: ['image optimization'] },
                              desktop: { score: 98, issues: [] },
                            },
                          },
                        },
                      },
                    },
                    members: [
                      { id: 1, name: 'Alice', role: 'Lead' },
                      { id: 2, name: 'Bob', role: 'Senior Dev' },
                    ],
                  },
                ],
              },
            },
          },
        };

        const doc = MDocument.fromJSON(JSON.stringify(complexData));
        await doc.chunk({
          strategy: 'json',
          maxSize: 500, // Increased to more realistic size for JSON structures
          minSize: 50, // Increased to account for JSON path overhead
        });

        const chunks = doc.getText().map(chunk => JSON.parse(chunk));

        // Test complete objects are kept together when possible
        expect(
          chunks.some(chunk => {
            const members = chunk.organization?.departments?.engineering?.teams?.[0]?.members;
            return Array.isArray(members) && members.length === 2; // Both members should be in same chunk
          }),
        ).toBe(true);

        // Test large nested objects are split appropriately
        expect(
          chunks.some(
            chunk =>
              chunk.organization?.departments?.engineering?.teams?.[0]?.projects?.main?.metrics?.performance
                ?.loadTime === '1.2s',
          ),
        ).toBe(true);

        // Test array items are handled properly
        const taskChunks = chunks.filter(chunk => {
          const tasks = chunk.organization?.departments?.engineering?.teams?.[0]?.projects?.main?.tasks;
          return Array.isArray(tasks) || (tasks && typeof tasks === 'object');
        });
        expect(taskChunks.length).toBeGreaterThan(0);

        // Test that related data stays together when under maxSize
        expect(
          chunks.some(chunk => {
            const mobile =
              chunk.organization?.departments?.engineering?.teams?.[0]?.projects?.main?.metrics?.performance?.details
                ?.mobile;
            return mobile && mobile.score === 90 && Array.isArray(mobile.issues);
          }),
        ).toBe(true);
      });
    });

    describe('minSize does not drop data', () => {
      it('keeps array items when a completed group is smaller than minSize', async () => {
        const doc = MDocument.fromJSON(JSON.stringify({ items: ['aaaa', 'bbbb', 'c'] }));

        await doc.chunk({ strategy: 'json', maxSize: 24, minSize: 20 });

        expect(doc.getText().flatMap(text => JSON.parse(text).items)).toEqual(['aaaa', 'bbbb', 'c']);
      });

      it('keeps nested object fields when a completed chunk is smaller than minSize', async () => {
        const doc = MDocument.fromJSON(JSON.stringify({ item: { a: 'aaaa', b: 'bbbb', c: 'c' } }));

        await doc.chunk({ strategy: 'json', maxSize: 28, minSize: 25 });

        const merged = doc
          .getText()
          .map(text => JSON.parse(text).item)
          .reduce((acc, curr) => ({ ...acc, ...curr }), {});
        expect(merged).toEqual({ a: 'aaaa', b: 'bbbb', c: 'c' });
      });

      it('returns chunks for a nonempty document with the default minSize', async () => {
        const doc = MDocument.fromJSON(JSON.stringify({ items: ['aaaa', 'bbbb', 'c'] }));

        await doc.chunk({ strategy: 'json', maxSize: 24 });

        expect(doc.getText().length).toBeGreaterThan(0);
        expect(doc.getText().flatMap(text => JSON.parse(text).items)).toEqual(['aaaa', 'bbbb', 'c']);
      });

      it('keeps every array item with the default minSize at a typical maxSize', async () => {
        const items = Array.from({ length: 150 }, (_, i) => ({ id: i, name: `item-${i}` }));
        const doc = MDocument.fromJSON(JSON.stringify({ items }));

        await doc.chunk({ strategy: 'json', maxSize: 2000 });

        const texts = doc.getText();
        const ids = texts.flatMap(text => JSON.parse(text).items.map((item: { id: number }) => item.id));
        expect(ids).toEqual(items.map(item => item.id));
        for (const text of texts) {
          expect(text.length).toBeLessThanOrEqual(2000);
        }
      });

      it('keeps every array item when minSize is larger than maxSize', async () => {
        const doc = MDocument.fromJSON(JSON.stringify({ items: ['one', 'two', 'three', 'four', 'five'] }));

        await doc.chunk({ strategy: 'json', maxSize: 30, minSize: 1000 });

        expect(doc.getText().flatMap(text => JSON.parse(text).items)).toEqual(['one', 'two', 'three', 'four', 'five']);
      });

      it('keys a split array object by its index in the source array', async () => {
        const doc = MDocument.fromJSON(
          JSON.stringify({ items: ['a', 'b', { first: 'x'.repeat(20), second: 'y'.repeat(20) }] }),
        );

        await doc.chunk({ strategy: 'json', maxSize: 50 });

        const chunks = doc.getText().map(text => JSON.parse(text).items);
        expect(chunks[0]).toEqual(['a', 'b']);
        const splitFields = chunks.slice(1).reduce((acc, curr) => ({ ...acc, ...curr['2'] }), {});
        expect(splitFields).toEqual({ first: 'x'.repeat(20), second: 'y'.repeat(20) });
        expect(chunks.slice(1).every(chunk => Object.keys(chunk).join() === '2')).toBe(true);
      });
    });
  });

  describe('chunkToken', () => {
    it('should handle different encodings', async () => {
      const text = 'This is a test text for different encodings.';
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        encodingName: 'cl100k_base',
        maxSize: 10,
        overlap: 2,
      });

      const chunks = doc.getText();

      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.join(' ').trim()).toBe(text);
    });

    it('should handle special tokens correctly', async () => {
      const text = 'Test text <|endoftext|> more text';

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        encodingName: 'gpt2',
        maxSize: 10,
        disallowedSpecial: new Set(),
        allowedSpecial: new Set(['<|endoftext|>']),
        overlap: 2,
      });

      const chunks = doc.getText();

      expect(chunks.join(' ').includes('<|endoftext|>')).toBe(true);
    });

    it('should strip whitespace when configured', async () => {
      const text = '  This has whitespace   ';

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        encodingName: 'gpt2',
        maxSize: 10,
        disallowedSpecial: new Set(),
        allowedSpecial: new Set(['<|endoftext|>']),
        overlap: 2,
      });

      const chunks = doc.getText();

      chunks.forEach(chunk => {
        expect(chunk).not.toMatch(/^\s+|\s+$/);
      });
    });

    it('should keep leading and trailing whitespace when stripWhitespace is false', async () => {
      const text = '  hello world  ';
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        maxSize: 100,
        overlap: 0,
        stripWhitespace: false,
      });

      const chunks = doc.getText();

      expect(chunks).toEqual([text]);
    });

    it('should rejoin to the original text with stripWhitespace: false and no overlap', async () => {
      const text = '  alpha beta\n\tgamma delta  ';
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        maxSize: 2,
        overlap: 0,
        stripWhitespace: false,
      });

      const chunks = doc.getText();

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(text);
    });

    it('should strip whitespace by default', async () => {
      const text = '  alpha beta\n\tgamma delta  ';
      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'token',
        maxSize: 2,
        overlap: 0,
      });

      const chunks = doc.getText();

      expect(chunks.every(chunk => chunk === chunk.trim())).toBe(true);
      expect(chunks.join('')).not.toBe(text);
    });

    describe('Unicode boundaries (#31721)', () => {
      const unicodeSamples: Array<[string, string]> = [
        ['Chinese', '检索增强生成需要保留原始文本。中文分块不应该损坏字符。'],
        ['Hindi', 'पुनर्प्राप्ति संवर्धित जनरेशन मूल पाठ को सुरक्षित रखता है।'],
        ['Japanese', '検索拡張生成では元の文字列を保持する必要があります。'],
        ['emoji', 'Hello 👋🏽 world 🌍! Mastra 🚀 Unicode 🧪. '],
      ];

      it.each(unicodeSamples)(
        'rejoins %s text with no overlap and without replacement characters',
        async (_name, text) => {
          const doc = MDocument.fromText(text, { meta: 'data' });

          await doc.chunk({
            strategy: 'token',
            encodingName: 'cl100k_base',
            maxSize: 7,
            overlap: 0,
            stripWhitespace: false,
          });

          const chunks = doc.getText();

          expect(chunks.length).toBeGreaterThan(1);
          expect(chunks.filter(chunk => chunk.includes('\uFFFD'))).toEqual([]);
          expect(chunks.join('')).toBe(text);
        },
      );

      it.each(unicodeSamples)('keeps overlapping %s chunks free of replacement characters', async (_name, text) => {
        const doc = MDocument.fromText(text, { meta: 'data' });

        await doc.chunk({
          strategy: 'token',
          encodingName: 'cl100k_base',
          maxSize: 7,
          overlap: 2,
          stripWhitespace: false,
        });

        const chunks = doc.getText();

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.filter(chunk => chunk.includes('\uFFFD'))).toEqual([]);
        for (const chunk of chunks) {
          expect(text).toContain(chunk);
        }
      });

      it.each([true, false])(
        'preserves literal replacement characters next to emoji with stripWhitespace: %s',
        async stripWhitespace => {
          const text = 'before\uFFFDafter👋🏽'.repeat(12);
          const doc = MDocument.fromText(text, { meta: 'data' });

          await doc.chunk({
            strategy: 'token',
            encodingName: 'cl100k_base',
            maxSize: 7,
            overlap: 0,
            stripWhitespace,
          });

          const chunks = doc.getText();

          expect(chunks.length).toBeGreaterThan(1);
          expect(chunks.some(chunk => chunk.includes('\uFFFD'))).toBe(true);
          for (const chunk of chunks) {
            expect(text).toContain(chunk);
          }
        },
      );
    });

    describe('Error cases', () => {
      it('should throw error for invalid chunk maxSize and overlap', async () => {
        const text = '  This has whitespace   ';
        const doc = MDocument.fromText(text, { meta: 'data' });

        await expect(
          doc.chunk({
            strategy: 'token',
            maxSize: 100,
            overlap: 150, // overlap larger than chunk maxSize
          }),
        ).rejects.toThrow();
      });

      it('should handle invalid encoding name', async () => {
        const text = '  This has whitespace   ';
        const doc = MDocument.fromText(text, { meta: 'data' });

        await expect(
          doc.chunk({
            strategy: 'token',
            encodingName: 'invalid-encoding' as any,
            maxSize: 100,
            overlap: 150, // overlap larger than chunk maxSize
          }),
        ).rejects.toThrow();
      });
    });
  });

  describe('chunkMarkdown', () => {
    it('should split markdown text correctly', async () => {
      const text = `# Header 1

        This is some text under header 1.

        ## Header 2

        This is some text under header 2.

        ### Header 3

        - List item 1
        - List item 2`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        maxSize: 100,
        overlap: 10,
      });

      const chunks = doc.getText();
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]).toContain('# Header 1');
    });

    it('should handle code blocks', async () => {
      const text = `# Code Example

        \`\`\`javascript
        function hello() {
          console.log('Hello, World!');
        }
        \`\`\`

        Regular text after code block.`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        maxSize: 100,
        overlap: 10,
      });

      const chunks = doc.getText();
      expect(chunks.some(chunk => chunk.includes('```javascript'))).toBe(true);
    });
  });

  describe('chunkLaTeX', () => {
    it('should split LaTeX text correctly based on sections', async () => {
      const text = `\\section{Introduction}
      
      This is the introduction section.
      
      \\subsection{Background}
      
      Some background information.
      
      \\subsubsection{Details}
      
      Even more detailed explanation.
      
      \\section{Conclusion}
      
      Final thoughts here.`;

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'latex',
        maxSize: 100,
        overlap: 10,
        separatorPosition: 'start',
      });

      const chunks = doc.getText();
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]).toContain('\\section{Introduction}');
    });

    it('should handle environments like equations or itemize', async () => {
      const text = `\\section{Math Section}
  
      Here is an equation:
      
      \\[
      E = mc^2
      \\]
      
      \\begin{itemize}
        \\item First item
        \\item Second item
      \\end{itemize}
      
      End of the section.`;

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'latex',
        maxSize: 100,
        overlap: 10,
        separatorPosition: 'start',
      });

      const chunks = doc.getText();
      expect(chunks.some(chunk => chunk.includes('\\begin{itemize}'))).toBe(true);
      expect(chunks.some(chunk => chunk.includes('E = mc^2'))).toBe(true);
    });

    it('should split with separatorPosition at end', async () => {
      const text = `Intro text here.
        \\section{First}
        Content A.

        \\section{Second}
        Content B.`;

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'latex',
        maxSize: 50,
        overlap: 0,
        separatorPosition: 'end',
      });

      const chunks = doc.getText();
      expect(chunks.length).toBe(3);
      expect(chunks[0].trimEnd().includes('\\section{')).toBe(true);
      expect(chunks[1].trimEnd().includes('\\section{')).toBe(true);
    });

    it('should strip whitespace correctly', async () => {
      const text = `\\section{Whitespace}
      
        Content with leading and trailing whitespace.  
      `;

      const doc = MDocument.fromText(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'latex',
        maxSize: 100,
        overlap: 0,
        stripWhitespace: true,
      });

      const chunks = doc.getText();
      expect(chunks.every(chunk => chunk === chunk.trim())).toBe(true);
    });
  });

  describe('MarkdownHeader', () => {
    const timeOffAndExpenses = `# Time Off

## Vacation
Full-time employees accrue paid vacation.

## Sick Leave
Employees get eight paid sick days.

# Expenses

## Travel
Book flights through the travel portal.`;

    it.each([false, true])('keeps chunks in their own section with stripHeaders=%s (#32990)', async stripHeaders => {
      const chunks = await MDocument.fromMarkdown(timeOffAndExpenses).chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'h1'],
          ['##', 'h2'],
          ['###', 'h3'],
        ],
        stripHeaders,
        maxSize: 1000,
        overlap: 0,
      });

      const expected = [
        { text: 'Full-time employees accrue paid vacation.', h1: 'Time Off', h2: 'Vacation' },
        { text: 'Employees get eight paid sick days.', h1: 'Time Off', h2: 'Sick Leave' },
        { text: 'Book flights through the travel portal.', h1: 'Expenses', h2: 'Travel' },
      ];
      expect(chunks.map(({ metadata }) => ({ h1: metadata.h1, h2: metadata.h2 }))).toEqual(
        expected.map(({ h1, h2 }) => ({ h1, h2 })),
      );

      if (stripHeaders) {
        expect(chunks.map(chunk => chunk.text.trim())).toEqual(expected.map(({ text }) => text));
      } else {
        expected.forEach(({ text }, index) => expect(chunks[index]?.text).toContain(text));
        expect(chunks[2]?.text).toContain('# Expenses');
        expect(chunks[2]?.text).toContain('## Travel');
      }
    });

    it('keeps top-level prose with its heading but without subsection metadata (#32990)', async () => {
      const text = timeOffAndExpenses.replace('# Expenses', '# Expenses\n\nKeep all receipts.');
      const chunks = await MDocument.fromMarkdown(text).chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'h1'],
          ['##', 'h2'],
        ],
        stripHeaders: false,
      });

      const expenses = chunks.find(chunk => chunk.text.includes('Keep all receipts.'));
      expect(expenses?.text).toContain('# Expenses');
      expect(expenses?.metadata.h1).toBe('Expenses');
      expect(expenses?.metadata).not.toHaveProperty('h2');
    });

    it('should split on headers and preserve metadata', async () => {
      const text = `# Main Title

        Some content here.

        ## Section 1

        Section 1 content.

        ### Subsection 1.1

        Subsection content.

        ## Section 2

        Final content.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'Header 1'],
          ['##', 'Header 2'],
          ['###', 'Header 3'],
        ],
      });

      const docs = doc.getDocs();

      expect(docs.length).toBeGreaterThan(1);
      expect(docs?.[0]?.metadata?.['Header 1']).toBe('Main Title');

      const section1 = docs.find(doc => doc?.metadata?.['Header 2'] === 'Section 1');
      expect(section1).toBeDefined();
      expect(section1?.text).toContain('Section 1 content');
    });

    it('should handle nested headers correctly', async () => {
      const text = `# Top Level

        ## Section A
        Content A

        ### Subsection A1
        Content A1

        ## Section B
        Content B`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'Header 1'],
          ['##', 'Header 2'],
          ['###', 'Header 3'],
        ],
      });

      const subsectionDoc = doc.getDocs().find(doc => doc?.metadata?.['Header 3'] === 'Subsection A1');
      expect(subsectionDoc).toBeDefined();
      expect(subsectionDoc?.metadata?.['Header 1']).toBe('Top Level');
      expect(subsectionDoc?.metadata?.['Header 2']).toBe('Section A');
    });

    it('should handle code blocks without splitting them', async () => {
      const text = `# Code Section

        \`\`\`python
        def hello():
            print("Hello World")
        \`\`\`

        ## Next Section`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'Header 1'],
          ['##', 'Header 2'],
          ['###', 'Header 3'],
        ],
      });

      const codeDoc = doc.getDocs().find(doc => doc?.text?.includes('```python'));
      expect(codeDoc?.text).toContain('print("Hello World")');
    });

    it('should respect returnEachLine option', async () => {
      const text = `# Title

        Line 1
        Line 2
        Line 3`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        headers: [['#', 'Header 1']],
        returnEachLine: true,
        stripHeaders: false,
      });

      expect(doc.getDocs().length).toBe(4); // Title + 3 lines
      doc
        .getDocs()
        .slice(1)
        .forEach(doc => {
          expect(doc.metadata?.['Header 1']).toBe('Title');
        });
    });

    describe('returnEachLine with buffered blocks', () => {
      const text = [
        '# Pricing',
        '',
        '| Plan | Price |',
        '| --- | --- |',
        '| Pro | $10 |',
        '',
        'Billed monthly.',
        '',
        '~~~bash',
        '# not a heading | still code',
        'npm install',
        '~~~',
        '',
        '# Notes',
        '',
        'Use A | B wisely.',
        'Next line.',
      ].join('\n');

      const pricingLines = [
        '| Plan | Price |',
        '| --- | --- |',
        '| Pro | $10 |',
        'Billed monthly.',
        '~~~bash',
        '# not a heading | still code',
        'npm install',
        '~~~',
      ];
      const notesLines = ['Use A | B wisely.', 'Next line.'];

      const chunkLines = async (stripHeaders: boolean) => {
        const doc = MDocument.fromMarkdown(text);
        await doc.chunk({
          strategy: 'markdown',
          headers: [['#', 'Header 1']],
          returnEachLine: true,
          stripHeaders,
        });
        return doc.getDocs().map(d => ({ text: d.text, section: d.metadata['Header 1'] }));
      };

      it('keeps every table row, fenced code line, and prose pipe line when stripping headers', async () => {
        expect(await chunkLines(true)).toEqual([
          ...pricingLines.map(line => ({ text: line, section: 'Pricing' })),
          ...notesLines.map(line => ({ text: line, section: 'Notes' })),
        ]);
      });

      it('keeps every table row, fenced code line, and prose pipe line when keeping headers', async () => {
        expect(await chunkLines(false)).toEqual([
          { text: '# Pricing', section: 'Pricing' },
          ...pricingLines.map(line => ({ text: line, section: 'Pricing' })),
          { text: '# Notes', section: 'Notes' },
          ...notesLines.map(line => ({ text: line, section: 'Notes' })),
        ]);
      });
    });

    it('should handle stripHeaders option', async () => {
      const text = `# Title

        Content`;

      const doc = MDocument.fromMarkdown(text, { meta: 'data' });

      await doc.chunk({
        strategy: 'markdown',
        headers: [['#', 'Header 1']],
        returnEachLine: false,
        stripHeaders: false,
      });

      const docs = doc.getDocs();
      expect(docs?.[0]?.text).toContain('# Title');
    });

    it('should remove headers when stripHeaders: true is set in markdown chunker', async () => {
      const markdown = [
        '# H1 Title',
        'Some intro text.',
        '## H2 Subtitle',
        'More details.',
        '### H3 Section',
        'Final content.',
      ].join('\n');

      const doc = MDocument.fromMarkdown(markdown);
      const chunks = await doc.chunk({
        strategy: 'markdown',
        maxSize: 500,
        overlap: 0,
        headers: [
          ['#', 'h1'],
          ['##', 'h2'],
          ['###', 'h3'],
        ],
        stripHeaders: true,
      });
      // None of the chunk texts should start with the header patterns
      const headerPatterns = [/^#\s/, /^##\s/, /^###\s/];
      for (const chunk of chunks) {
        for (const pattern of headerPatterns) {
          expect(pattern.test(chunk.text)).toBe(false);
        }
      }
    });

    it('should support custom header prefixes', async () => {
      const text = `!!! Important\nThis is important.\n--- Section\nSection content.`;
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['!!!', 'important'],
          ['---', 'section'],
        ],
        stripHeaders: true,
      });
      const texts = doc.getText();
      expect(texts.some(t => t.startsWith('!!!'))).toBe(false);
      expect(texts.some(t => t.startsWith('---'))).toBe(false);
    });

    it('should attach correct metadata for nested headers', async () => {
      const text = `# H1\n## H2\n### H3\nContent`;
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'h1'],
          ['##', 'h2'],
          ['###', 'h3'],
        ],
        stripHeaders: true,
      });
      const chunk = doc.getDocs().find(c => c.text.includes('Content'));
      expect(chunk?.metadata?.h1).toBe('H1');
      expect(chunk?.metadata?.h2).toBe('H2');
      expect(chunk?.metadata?.h3).toBe('H3');
    });

    it('should include header lines as chunks if stripHeaders is false', async () => {
      const text = `# H1\nContent`;
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [['#', 'h1']],
        stripHeaders: false,
      });
      const texts = doc.getText();
      expect(texts.some(t => t.startsWith('# H1'))).toBe(true);
    });

    it('should handle multiple adjacent headers correctly', async () => {
      const text = `# H1\n## H2\n### H3\nContent`;
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [
          ['#', 'h1'],
          ['##', 'h2'],
          ['###', 'h3'],
        ],
        stripHeaders: true,
      });
      const texts = doc.getText();
      expect(texts.some(t => t === 'Content')).toBe(true);
      expect(texts.some(t => t === '')).toBe(false);
    });

    it('should handle content before any header', async () => {
      const text = `Intro before header\n# H1\nContent`;
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [['#', 'h1']],
        stripHeaders: true,
      });
      const preHeaderChunk = doc.getDocs().find(c => c.text.includes('Intro before header'));
      expect(preHeaderChunk?.metadata?.h1).toBeUndefined();
    });

    it('should not treat headers inside code blocks as headers', async () => {
      const text = ['# Real Header', '```', '# Not a header', '```', 'Content'].join('\n');
      const doc = MDocument.fromMarkdown(text);
      await doc.chunk({
        strategy: 'markdown',
        headers: [['#', 'h1']],
        stripHeaders: true,
      });
      const texts = doc.getText();
      expect(texts.some(t => t.includes('# Not a header'))).toBe(true);
      expect(texts.some(t => t.startsWith('# Real Header'))).toBe(false);
    });
  });

  describe('metadata extraction', () => {
    it('should extract metadata with default settings', async () => {
      const doc = MDocument.fromMarkdown(
        '# AI and Machine Learning\n\nThis is a test document about artificial intelligence and machine learning.',
      );

      const chunks = await doc.chunk({
        strategy: 'markdown',
        extract: {
          title: { llm: mockLanguageModel },
          summary: { llm: mockLanguageModel },
          keywords: { llm: mockLanguageModel },
        },
      });

      const metadata = chunks[0].metadata;
      expect(metadata).toBeDefined();
      expect(metadata.documentTitle).toBeDefined();
      expect(metadata.sectionSummary).toBeDefined();
      expect(metadata.excerptKeywords).toBeDefined();
    });

    it('should extract metadata with custom settings', async () => {
      const doc = MDocument.fromMarkdown(
        '# AI and Machine Learning\n\nThis is a test document about artificial intelligence and machine learning.',
      );

      const chunks = await doc.chunk({
        strategy: 'markdown',
        extract: {
          title: {
            llm: mockLanguageModel,
            nodes: 2,
            nodeTemplate: 'Generate a title for this: {context}',
            combineTemplate: 'Combine these titles: {context}',
          },
          summary: {
            llm: mockLanguageModel,
            summaries: ['self'],
            promptTemplate: 'Summarize this: {context}',
          },
          questions: {
            llm: mockLanguageModel,
            questions: 2,
            promptTemplate: 'Generate {numQuestions} questions about: {context}',
          },
          keywords: {
            llm: mockLanguageModel,
            keywords: 3,
            promptTemplate: 'Extract {maxKeywords} key terms from: {context}',
          },
        },
      });

      const metadata = chunks[0].metadata;
      expect(metadata).toBeDefined();
      expect(metadata.documentTitle).toBeDefined();
      expect(metadata.sectionSummary).toBeDefined();
      expect(metadata.questionsThisExcerptCanAnswer).toBeDefined();
      expect(metadata.excerptKeywords).toBeDefined();
    });

    it('should handle invalid summary types', async () => {
      const doc = MDocument.fromText('Test document');

      await expect(
        doc.chunk({
          extract: {
            summary: {
              summaries: ['invalid'],
            },
          },
        }),
      ).rejects.toThrow("Summaries must be one of 'self', 'prev', 'next'");
    }, 15000);
  });

  describe('metadata preservation', () => {
    const baseText = 'This is a test document for metadata extraction.';
    const baseMetadata = { source: 'unit-test', customField: 123 };

    it('preserves metadata with KeywordExtractor', async () => {
      const doc = MDocument.fromText(baseText, { ...baseMetadata });
      const chunks = await doc.chunk({ extract: { keywords: { llm: mockLanguageModel } } });
      const metadata = chunks[0].metadata;

      expect(metadata.source).toBe('unit-test');
      expect(metadata.customField).toBe(123);
      expect(metadata.excerptKeywords).toBeDefined();
      expect(typeof metadata.excerptKeywords).toBe('string');
      expect(metadata.excerptKeywords.length).toBeGreaterThan(0);
    });

    it('preserves metadata with SummaryExtractor', async () => {
      const doc = MDocument.fromText(baseText, { ...baseMetadata });
      const chunks = await doc.chunk({ extract: { summary: { llm: mockLanguageModel } } });
      const metadata = chunks[0].metadata;
      expect(metadata.source).toBe('unit-test');
      expect(metadata.customField).toBe(123);
      expect(metadata.sectionSummary).toBeDefined();
    });

    it('preserves metadata with QuestionsAnsweredExtractor', async () => {
      const doc = MDocument.fromText(baseText, { ...baseMetadata });
      const chunks = await doc.chunk({ extract: { questions: { llm: mockLanguageModel } } });
      const metadata = chunks[0].metadata;
      expect(metadata.source).toBe('unit-test');
      expect(metadata.customField).toBe(123);
      expect(metadata.questionsThisExcerptCanAnswer).toBeDefined();
    });

    it('preserves metadata with TitleExtractor', async () => {
      const doc = MDocument.fromText(baseText, { ...baseMetadata });
      const chunks = await doc.chunk({ extract: { title: { llm: mockLanguageModel } } });
      const metadata = chunks[0].metadata;
      expect(metadata.source).toBe('unit-test');
      expect(metadata.customField).toBe(123);
      expect(metadata.documentTitle).toBeDefined();
    });

    it('preserves metadata with multiple extractors', async () => {
      const doc = MDocument.fromText(baseText, { ...baseMetadata });
      const chunks = await doc.chunk({
        extract: {
          keywords: { llm: mockLanguageModel },
          summary: { llm: mockLanguageModel },
          questions: { llm: mockLanguageModel },
          title: { llm: mockLanguageModel },
        },
      });
      const metadata = chunks[0].metadata;

      expect(metadata.source).toBe('unit-test');
      expect(metadata.customField).toBe(123);
      expect(metadata.excerptKeywords).toBeDefined();
      expect(metadata.sectionSummary).toBeDefined();
      expect(metadata.questionsThisExcerptCanAnswer).toBeDefined();
      expect(metadata.documentTitle).toBeDefined();

      // Verify each extractor produces distinct output
      expect(metadata.excerptKeywords).not.toBe(metadata.sectionSummary);
      expect(metadata.sectionSummary).not.toBe(metadata.questionsThisExcerptCanAnswer);
    });
    it('preserves metadata on all chunks when multiple are created', async () => {
      const text = 'Chunk one.\n\nChunk two.\n\nChunk three.';
      const doc = MDocument.fromText(text, { source: 'multi-chunk', customField: 42 });
      const chunks = await doc.chunk({
        strategy: 'character',
        separator: '\n\n',
        maxSize: 20,
        overlap: 0,
        extract: { keywords: { llm: mockLanguageModel } },
      });
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        const metadata = chunk.metadata;
        expect(metadata.source).toBe('multi-chunk');
        expect(metadata.customField).toBe(42);
        expect(metadata.excerptKeywords).toBeDefined();
      }
    });

    it('overwrites only the matching metadata field with extractor output', async () => {
      const doc = MDocument.fromText('Test for overwrite', {
        excerptKeywords: 'original,keywords',
        unrelatedField: 'should stay',
        source: 'unit-test',
      });
      const chunks = await doc.chunk({ extract: { keywords: { llm: mockLanguageModel } } });
      const metadata = chunks[0].metadata;
      expect(metadata.source).toBe('unit-test');
      expect(metadata.unrelatedField).toBe('should stay');
      expect(metadata.excerptKeywords).not.toBe('original,keywords'); // Should be new keywords
    });
  });
  describe('MDocument TitleExtractor document grouping integration', () => {
    it('groups chunks by docId for title extraction (integration)', async () => {
      const doc = new MDocument({
        docs: [
          { text: 'Alpha chunk 1', metadata: { docId: 'docA' } },
          { text: 'Alpha chunk 2', metadata: { docId: 'docA' } },
          { text: 'Beta chunk 1', metadata: { docId: 'docB' } },
        ],
        type: 'text',
      });

      await doc.extractMetadata({ title: { llm: mockLanguageModel } });
      const chunks = doc.getDocs();

      const titleA1 = chunks[0].metadata.documentTitle;
      const titleA2 = chunks[1].metadata.documentTitle;
      const titleB = chunks[2].metadata.documentTitle;

      expect(titleA1).toBeDefined();
      expect(titleA2).toBeDefined();
      expect(titleB).toBeDefined();

      // Chunks with same docId should get same title (grouped)
      expect(titleA1).toBe(titleA2);

      // Chunks with different docId should get different titles
      expect(titleA1).not.toBe(titleB);
    });
  });

  describe('chunkSentence', () => {
    it('should preserve sentence structure and avoid mid-sentence breaks', async () => {
      const text =
        'A dynamic concert scene captures an energetic, vibrant atmosphere, with a densely packed crowd silhouetted against bright stage lights. The image features beams of white light radiating from multiple projectors, creating dramatic patterns across a darkened room. The audience, comprised of numerous people with raised hands, exudes excitement and engagement, enhancing the lively mood. The setting suggests a large indoor venue, possibly a music or worship event, with text visible on a screen in the background, adding to an immersive experience. The overall composition emphasizes a sense of community and shared enthusiasm, ideal for promoting entertainment events, live concerts, or communal gatherings. The high-contrast lighting and slight haze effect imbue the scene with a modern, electrifying quality.';

      const doc = MDocument.fromText(text);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        minSize: 50,
        maxSize: 450,
        overlap: 0,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThan(1);

      chunks.forEach(chunk => {
        expect(chunk.text.length).toBeGreaterThanOrEqual(50);
        expect(chunk.text.length).toBeLessThanOrEqual(450);

        expect(chunk.text.startsWith('.')).toBe(false);
        expect(chunk.text.startsWith(' .')).toBe(false);

        expect(chunk.text.endsWith('.')).toBe(true);
      });
    });

    it('should require maxSize parameter', async () => {
      const doc = MDocument.fromText('Short text.');

      await expect(
        doc.chunk({
          strategy: 'sentence',
          minSize: 50,
        } as any),
      ).rejects.toThrow(
        'Invalid parameters for sentence strategy: maxSize: Invalid input: expected number, received undefined',
      );
    });

    it('should handle custom sentence enders', async () => {
      const text =
        'First sentence with more content to make it longer. Second sentence with additional content! Third sentence with even more text? Fourth sentence with final content.';

      const doc = MDocument.fromText(text);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 100,
        sentenceEnders: ['.', '!', '?'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThan(1);

      chunks.forEach(chunk => {
        const endsWithValidSeparator = chunk.text.endsWith('.') || chunk.text.endsWith('!') || chunk.text.endsWith('?');
        expect(endsWithValidSeparator).toBe(true);
      });
    });

    it('should handle overlap with complete sentences', async () => {
      const text =
        'First sentence with some content that makes it quite long. Second sentence with different content that also makes it lengthy. Third sentence with more content to ensure multiple chunks. Fourth sentence with final content to complete the test.';

      const doc = MDocument.fromText(text);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 120,
        overlap: 50,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThan(1);

      // Check that overlapping chunks share some content
      if (chunks.length > 1) {
        for (let i = 1; i < chunks.length; i++) {
          const currentChunk = chunks[i].text;

          // With overlap, current chunk should start with some content from previous chunk
          // Just verify that overlap is being applied (chunk 2 starts with overlap from chunk 1)
          expect(currentChunk.length).toBeGreaterThan(50); // Should include overlap content
        }
      }
    });

    it('should fallback to word splitting for oversized sentences', async () => {
      const longSentence =
        'This is an extremely long sentence that ' +
        'word '.repeat(50) +
        'and should be split into smaller chunks when it exceeds the maximum size limit.';

      const doc = MDocument.fromText(longSentence);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 100,
        fallbackToWords: true,
      });

      expect(chunks.length).toBeGreaterThan(1);

      chunks.forEach(chunk => {
        expect(chunk.text.length).toBeLessThanOrEqual(100);
      });
    });

    it('should handle short text appropriately', async () => {
      const text = 'Short sentence.';

      const doc = MDocument.fromText(text);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        minSize: 5,
        maxSize: 100,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBe(1);
      expect(chunks[0].text).toBe(text);
    });

    it('should group multiple sentences when they fit within target size', async () => {
      const text = 'Short one. Another short. Third short. Fourth sentence. Fifth one.';

      const doc = MDocument.fromText(text);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        minSize: 10,
        maxSize: 100,
        targetSize: 40,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      // Should group multiple short sentences together
      expect(chunks.length).toBeLessThan(5); // Less than the number of sentences

      chunks.forEach(chunk => {
        // Each chunk should contain multiple sentences when possible
        expect(chunk.text.length).toBeLessThanOrEqual(100);
      });
    });

    it('should preserve metadata across chunks', async () => {
      const text =
        'First sentence with enough content to make it longer than fifty characters. Second sentence with additional content to ensure multiple chunks. Third sentence with final content.';
      const metadata = { source: 'test', author: 'jest' };

      const doc = MDocument.fromText(text, metadata);

      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 100,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThan(1);

      chunks.forEach(chunk => {
        expect(chunk.metadata.source).toBe('test');
        expect(chunk.metadata.author).toBe('jest');
      });
    });

    it('should handle abbreviations without false sentence breaks', async () => {
      const text =
        'Dr. Smith went to the U.S.A. at 3:30 a.m. on Monday. He met with Prof. Johnson at the U.N. headquarters.';

      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 200,
        sentenceEnders: ['.'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThanOrEqual(1);
      expect(chunks.length).toBeLessThanOrEqual(2);

      const allText = chunks.map(c => c.text).join(' ');
      expect(allText).toContain('Dr. Smith'); // Should keep Dr. together
      expect(allText).toContain('U.S.A.'); // Should keep U.S.A. together
      expect(allText).toContain('a.m.'); // Should keep a.m. together
      expect(allText).toContain('Prof. Johnson'); // Should keep Prof. together
      expect(allText).toContain('U.N.'); // Should keep U.N. together

      expect(allText).not.toContain('Dr '); // No broken Dr.
      expect(allText).not.toContain('Prof '); // No broken Prof.
    });

    it('should respect fallbackToCharacters setting', async () => {
      const oversizedWord = 'supercalifragilisticexpialidocious'.repeat(5);
      const text = `Short sentence. ${oversizedWord}.`;

      const doc1 = MDocument.fromText(text);
      const chunksWithFallback = await doc1.chunk({
        strategy: 'sentence',
        maxSize: 50,
        fallbackToWords: true,
        fallbackToCharacters: true,
      });

      // Should split the oversized word
      expect(chunksWithFallback.length).toBeGreaterThan(2);

      const doc2 = MDocument.fromText(text);
      const chunksWithoutFallback = await doc2.chunk({
        strategy: 'sentence',
        maxSize: 50,
        fallbackToWords: true,
        fallbackToCharacters: false,
      });

      // Should have fewer chunks (oversized word kept intact)
      expect(chunksWithoutFallback.length).toBeLessThan(chunksWithFallback.length);

      // Verify fallback disabled keeps oversized content
      const oversizedChunk = chunksWithoutFallback.find(chunk => chunk.text.length > 50);
      expect(oversizedChunk).toBeDefined();
    });

    it('should handle complex punctuation and edge cases', async () => {
      const text =
        'Version 2.0 was released. The score was 3.14159. Mr. & Mrs. Smith arrived at 12:30 p.m. What happened next?';

      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 200,
        sentenceEnders: ['.', '?'],
        separatorPosition: 'start',
      });

      expect(chunks.length).toBeGreaterThanOrEqual(1);
      expect(chunks.length).toBeLessThanOrEqual(4);

      const allText = chunks.map(c => c.text).join(' ');
      expect(allText).toContain('2.0'); // Should keep version numbers intact
      expect(allText).toContain('3.14159'); // Should keep decimals intact
      expect(allText).toContain('p.m.'); // Should keep time abbreviations intact
      expect(allText).toContain('What happened next?'); // Should end with question

      // Should not break on decimals or version numbers
      expect(allText).not.toContain('2 '); // No broken version number
      expect(allText).not.toContain('3 '); // No broken decimal
    });

    it.each([
      {
        name: 'an ordinary ASCII pair',
        text: 'The project is complete. It shipped on time.',
        expected: ['The project is complete.', 'It shipped on time.'],
      },
      {
        name: 'an integer year',
        text: 'It was built in 2020. Then it grew.',
        expected: ['It was built in 2020.', 'Then it grew.'],
      },
      {
        name: 'a number followed by a question mark',
        text: 'Do you need 5? Yes, I do.',
        expected: ['Do you need 5?', 'Yes, I do.'],
      },
      {
        name: 'an initial followed by a question mark',
        text: 'What about vitamin C? It helps.',
        expected: ['What about vitamin C?', 'It helps.'],
      },
      {
        name: 'an accented uppercase next start',
        text: 'Le projet est fini. Été arrive bientôt.',
        expected: ['Le projet est fini.', 'Été arrive bientôt.'],
      },
      {
        name: 'a Cyrillic uppercase next start',
        text: 'Компания была основана давно. Она привлекла деньги позже.',
        expected: ['Компания была основана давно.', 'Она привлекла деньги позже.'],
      },
      {
        name: 'a custom Hindi ender',
        text: 'कंपनी की स्थापना हुई थी। बाद में उसने पैसा जुटाया।',
        sentenceEnders: ['।'],
        expected: ['कंपनी की स्थापना हुई थी।', 'बाद में उसने पैसा जुटाया।'],
      },
      {
        name: 'a no-space CJK ender',
        text: '第一句话。第二句话。',
        sentenceEnders: ['。'],
        expected: ['第一句话。', '第二句话。'],
      },
    ])('should split $name through the public MDocument API', async ({ text, sentenceEnders, expected }) => {
      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 200,
        minSize: 1,
        targetSize: 1,
        overlap: 0,
        ...(sentenceEnders ? { sentenceEnders } : {}),
      });

      expect(chunks.map(chunk => chunk.text)).toEqual(expected);
    });

    it('should keep sentence boundaries instead of falling back to word splits for numeric sentences', async () => {
      const text = 'The company was founded in 2019. It raised money in 2021. It went public in 2024.';

      const doc = MDocument.fromText(text);
      const chunks = await doc.chunk({
        strategy: 'sentence',
        maxSize: 60,
        minSize: 1,
        overlap: 0,
      });

      expect(chunks.map(chunk => chunk.text)).toEqual([
        'The company was founded in 2019. It raised money in 2021.',
        'It went public in 2024.',
      ]);
    });
  });

  describe('chunkSemanticMarkdown', () => {
    it('should merge small sections based on token threshold', async () => {
      const text = `# Introduction
Brief intro paragraph.

## Setup Guide  
Short setup instructions.

### Prerequisites
Very short list.

### Installation Steps
Very detailed installation process with code examples and explanations that would normally be quite long but in this test we'll keep it moderate length for testing purposes.

## Advanced Configuration
Another section with moderate content for testing the merging algorithm.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 200,
      });

      const chunks = doc.getText();
      const docs = doc.getDocs();

      expect(chunks.length).toBeLessThan(6);

      expect(docs[0]?.metadata?.tokenCount).toBeDefined();
      expect(typeof docs[0]?.metadata?.tokenCount).toBe('number');
      expect(docs[0]?.metadata?.tokenCount).toBeGreaterThan(0);
    });

    it('should respect sibling/parent relationships in merging', async () => {
      const text = `# Main Document

## Section A
Content for section A that is moderately long to ensure we have enough tokens for testing the semantic merging algorithm properly.

### Subsection A1  
This subsection has more content than the previous version to test the hierarchical merging behavior.

### Subsection A2
Another subsection with substantial content to verify proper semantic boundary handling.

## Section B
Content for section B that is also moderately sized with meaningful text to test cross-section merging behavior.

### Subsection B1
This final subsection contains enough content to test the bottom-up merging algorithm effectively.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 100, // Threshold that allows some merging but not everything
      });

      const chunks = doc.getText();
      const docs = doc.getDocs();

      // Should create fewer chunks than original sections due to merging
      expect(chunks.length).toBeLessThan(7);
      expect(chunks.length).toBeGreaterThanOrEqual(1);

      // Verify sections maintain semantic coherence
      const hasSection = chunks.some(chunk => chunk.includes('Section A') || chunk.includes('Subsection A1'));
      expect(hasSection).toBe(true);

      expect(docs[0]?.metadata?.tokenCount).toBeDefined();
      expect(docs[0]?.metadata?.tokenCount).toBeGreaterThan(0);
    });

    it('should correctly chunk a controlled test document', async () => {
      const controlledTestMarkdown = `# My Test Document

This is a short preamble to test how content before the first header is handled. It should be merged with the first section if that section is small enough.

## Chapter 1: The Small Sections

This is the introduction to Chapter 1. It contains several small subsections that are perfect candidates for merging.

### Section 1.1: A Tiny Topic

Just a few words here.

### Section 1.2: Another Tiny Topic

A few more words to make up a small paragraph.

## Chapter 2: The Big Section

This chapter has a very large section that should NOT be merged with its sibling because it is over the token limit all by itself.

\`\`\`python
# This is a large block of Python code.
# It is designed to have a high token count to test the merging threshold.
import os
import sys

class DataProcessor:
    def __init__(self, data):
        self.data = data
        self.length = len(data)

    def process(self):
        """
        This is a long docstring to add even more tokens to the count.
        We will iterate through the data and perform some kind of mock processing.
        The goal is to exceed the joinThreshold of 250 tokens easily.
        Let's add more lines to be sure.
        Line 1
        Line 2
        Line 3
        Line 4
        Line 5
        ...and so on.
        """
        results = []
        for i, item in enumerate(self.data):
            # A mock calculation
            processed_item = (item * i) + self.length
            results.append(processed_item)
        return results

# Let's make sure this section is large enough.
# More comments and code will help.
def another_function_to_add_tokens():
    """Another long docstring for good measure."""
    x = 1
    y = 2
    z = x + y
    print(f"The result is {z}")
    # End of function
\`\`\`

## Chapter 3: The Mixed Bag

This chapter contains a mix of small and medium sections.

### Section 3.1: A Medium Section

This section is moderately sized. It's not huge, but it has enough content to be a meaningful chunk on its own. We'll aim for about 150 tokens here so it can potentially merge with a small sibling.

### Section 3.2: A Final Small Section

This final section is very small and should definitely be merged into its predecessor, Section 3.1, because their combined total will be under the threshold.
`;

      const doc = MDocument.fromMarkdown(controlledTestMarkdown);
      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 250,
        modelName: 'gpt-3.5-turbo',
      });

      const chunks = doc.getText();
      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toContain('# My Test Document');
      expect(chunks[0]).toContain('### Section 1.2: Another Tiny Topic');
      expect(chunks[1]).toContain('## Chapter 2: The Big Section');
      expect(chunks[2]).toContain('## Chapter 3: The Mixed Bag');
      expect(chunks[2]).toContain('### Section 3.2: A Final Small Section');
    });

    it('should preserve code blocks during merging', async () => {
      const text = `# Code Example

## Installation
Install the package:

\`\`\`bash
npm install example-package
\`\`\`

## Usage
Here's how to use it:

\`\`\`javascript
const example = require('example-package');
example.doSomething();
\`\`\`

## Configuration
Set up your config file.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 300,
      });

      const chunks = doc.getText();

      // Code blocks should be preserved intact
      expect(chunks.some(chunk => chunk.includes('```bash'))).toBe(true);
      expect(chunks.some(chunk => chunk.includes('```javascript'))).toBe(true);

      // Should not split within code blocks
      const bashChunk = chunks.find(chunk => chunk.includes('npm install'));
      expect(bashChunk).toBeDefined();
      expect(bashChunk).toContain('```bash');
    });

    it('should work with different tiktoken models', async () => {
      const text = `# Test Document

## Section 1
Some content for testing different tiktoken models and their token counting accuracy.

## Section 2  
More content to verify the token counting works correctly across different model encodings.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 100,
        modelName: 'gpt-4',
      });

      const chunks = doc.getText();
      const docs = doc.getDocs();

      expect(chunks.length).toBeGreaterThan(0);
      expect(docs[0]?.metadata?.tokenCount).toBeDefined();
      expect(typeof docs[0]?.metadata?.tokenCount).toBe('number');
    });

    it('should handle documents with no headers', async () => {
      const text = `This is a document with no markdown headers.
    
Just regular paragraphs of text that should be processed as a single semantic unit since there are no headers to split on.

More paragraphs here to test the behavior.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 200,
      });

      const chunks = doc.getText();

      // Should return single chunk since no headers to split on
      expect(chunks.length).toBe(1);
      expect(chunks[0]).toContain('This is a document with no markdown headers');
    });

    it('should handle empty sections correctly', async () => {
      const text = `# Document

## Empty Section

## Another Section
Some content here.

## Final Empty Section

`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 100,
      });

      const chunks = doc.getText();

      // Should handle empty sections gracefully
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.some(chunk => chunk.includes('Some content here'))).toBe(true);
    });

    it('should maintain bottom-up merging order (deepest first)', async () => {
      const text = `# Root

## Level 2A
Content 2A

### Level 3A  
Short content 3A

#### Level 4A
Short content 4A

### Level 3B
Short content 3B

## Level 2B
Content 2B`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 200,
      });

      const chunks = doc.getText();

      // The algorithm should merge from deepest level first
      // Level 4 should merge with Level 3, then Level 3s might merge with Level 2
      expect(chunks.length).toBeLessThan(7); // Less than original 7 sections

      // Verify deep nesting is preserved in merged content
      const deepChunk = chunks.find(chunk => chunk.includes('Level 4A') && chunk.includes('Level 3A'));
      expect(deepChunk).toBeDefined();
    });

    it('should compare token accuracy vs character-based sizing', async () => {
      // Use text with unicode and varying token densities
      const text = `# Test Document

## Unicode Section
This section contains unicode characters: café, naïve, résumé, 中文, العربية

## Code Section
\`\`\`python
def function_with_long_name_and_parameters(param1, param2, param3):
    return param1 + param2 + param3
\`\`\`

## Regular Section
Regular English text without special characters.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 150, // Token-based threshold
      });

      const docs = doc.getDocs();

      // Verify token counts are provided in metadata
      docs.forEach(doc => {
        expect(doc.metadata.tokenCount).toBeDefined();
        expect(typeof doc.metadata.tokenCount).toBe('number');
        expect(doc.metadata.tokenCount).toBeGreaterThan(0);
      });

      // Token count should be different from character count for unicode text
      const unicodeDoc = docs.find(doc => doc.text.includes('café'));
      if (unicodeDoc) {
        const charCount = unicodeDoc.text.length;
        const tokenCount = unicodeDoc.metadata.tokenCount;

        // For text with unicode, token count is often different from char count
        expect(tokenCount).toBeDefined();
        expect(tokenCount).not.toBe(charCount);
      }
    });

    it('should handle documents with only deep headers (no top-level sections)', async () => {
      const text = `### Deep Section 1
Short content for deep section 1.

#### Very Deep Section 1.1
Even shorter content.

#### Very Deep Section 1.2
Another short subsection.

### Deep Section 2
Short content for deep section 2.

#### Very Deep Section 2.1
Final short content.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 200,
      });

      const chunks = doc.getText();
      const docs = doc.getDocs();

      // Should merge the small deep sections together
      expect(chunks.length).toBeLessThan(5);
      expect(chunks.length).toBeGreaterThan(0);

      // Verify deep headers are preserved in merged content
      const deepChunk = chunks.find(
        chunk => chunk.includes('### Deep Section 1') && chunk.includes('#### Very Deep Section'),
      );
      expect(deepChunk).toBeDefined();

      expect(docs[0]?.metadata?.tokenCount).toBeDefined();
    });

    it('should leave very large individual sections intact (exceeding joinThreshold)', async () => {
      const largeContent = 'This is a very long section. '.repeat(50); // ~1500 tokens
      const text = `# Document Title

## Small Section
Small content here.

## Oversized Section
${largeContent}

\`\`\`javascript
// Adding code to make it even larger
function processData(data) {
  const results = [];
  for (let i = 0; i < data.length; i++) {
    const processed = data[i] * 2 + Math.random();
    results.push(processed);
    console.log(\`Processed item \${i}: \${processed}\`);
  }
  return results;
}

// More code to ensure we exceed the threshold
class DataManager {
  constructor(initialData) {
    this.data = initialData;
    this.processedCount = 0;
  }
  
  process() {
    this.data.forEach((item, index) => {
      // Process each item
      this.processedCount++;
    });
  }
}
\`\`\`

## Another Small Section
More small content.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 300, // Much smaller than the oversized section
      });

      const chunks = doc.getText();
      const docs = doc.getDocs();

      expect(chunks.length).toBeGreaterThan(1);

      // The oversized section should be left as its own chunk
      const oversizedChunk = chunks.find(chunk => chunk.includes('Oversized Section'));
      expect(oversizedChunk).toBeDefined();
      expect(oversizedChunk).toContain('This is a very long section.');

      // Verify the oversized chunk exceeds the threshold
      const oversizedDoc = docs.find(doc => doc.text.includes('Oversized Section'));
      expect(oversizedDoc?.metadata?.tokenCount).toBeGreaterThan(300);

      // Small sections should still be merged where possible
      const smallChunk = chunks.find(chunk => chunk.includes('Small Section') && !chunk.includes('Oversized'));
      expect(smallChunk).toBeDefined();
    });

    it('should handle mixed header levels with gaps (skipping levels)', async () => {
      const text = `# Top Level

#### Deep Level A (skipped H2 and H3)
Content for deep level A that is moderately sized with enough text to make it substantial. This section needs to have sufficient content to test the merging behavior properly when header levels are skipped. Let's add more content to ensure we have enough tokens to work with.

## Middle Level
Content for middle level section that also needs to be substantial enough to test the algorithm. This section should have enough content to be meaningful when testing the semantic markdown chunking with mixed header levels.

##### Very Deep Level (skipped H3 and H4)
Short content for very deep level that should still be substantial enough for testing. Even though this is marked as short, we need enough content to make the test meaningful.

# Another Top Level

This second top-level section should definitely create a boundary that prevents everything from merging into a single chunk. We need substantial content here to ensure proper separation.

### Medium Deep Level (skipped H2)
Final content for testing header level gaps. This section also needs substantial content to ensure we're testing the algorithm properly with realistic content sizes.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 150, // Smaller threshold to encourage more chunks
      });

      const chunks = doc.getText();

      // Should handle the gaps gracefully - expect at least 2 chunks due to the second top-level section
      expect(chunks.length).toBeGreaterThanOrEqual(1);

      // Verify headers with gaps are preserved
      expect(chunks.some(chunk => chunk.includes('#### Deep Level A'))).toBe(true);
      expect(chunks.some(chunk => chunk.includes('##### Very Deep Level'))).toBe(true);
      expect(chunks.some(chunk => chunk.includes('### Medium Deep Level'))).toBe(true);

      // Verify both top-level sections are present
      expect(chunks.some(chunk => chunk.includes('# Top Level'))).toBe(true);
      expect(chunks.some(chunk => chunk.includes('# Another Top Level'))).toBe(true);
    });

    it('should handle large documents efficiently (performance test)', async () => {
      const sections: string[] = [];
      for (let i = 1; i <= 100; i++) {
        sections.push(`## Section ${i}`);
        sections.push(`This is content for section ${i}. `.repeat(10)); // ~100 tokens each

        for (let j = 1; j <= 3; j++) {
          sections.push(`### Subsection ${i}.${j}`);
          sections.push(`This is subsection content ${i}.${j}. `.repeat(5)); // ~50 tokens each
        }
      }

      const largeText = `# Large Test Document\n\n${sections.join('\n\n')}`;

      const doc = MDocument.fromMarkdown(largeText);

      const startTime = Date.now();

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 300,
      });

      const duration = Date.now() - startTime;
      const chunks = doc.getText();
      const docs = doc.getDocs();

      expect(duration).toBeLessThan(5000);

      expect(chunks.length).toBeGreaterThan(10);
      expect(chunks.length).toBeLessThan(400);

      docs.forEach(doc => {
        expect(doc.metadata.tokenCount).toBeDefined();
        expect(doc.metadata.tokenCount).toBeGreaterThan(0);
      });
    }, 10000);

    it('should maintain semantic coherence with very small joinThreshold', async () => {
      const text = `# Document

This is a substantial preamble section that should have enough content to be meaningful in token counting. We need sufficient content here to test the algorithm properly.

## Section A
Brief content for section A that needs to be expanded to ensure we have meaningful token counts for testing the semantic markdown chunking algorithm with a very small threshold.

### Sub A1
More substantial content here for subsection A1. This content needs to be long enough to have a reasonable token count that will affect the merging decisions in our semantic chunking algorithm.

### Sub A2
Even more substantial content for subsection A2. Again, we need enough tokens here to make the test meaningful and to properly exercise the algorithm's decision-making process.

## Section B
Another section with substantial content for section B. This section should also have enough content to be meaningful in our token-based chunking strategy testing.

### Sub B1
Final substantial content for subsection B1. This content should complete our test document with enough tokens to properly test the small threshold behavior.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 30, // Even smaller threshold to force separation
      });

      const chunks = doc.getText();

      // With a very small threshold, we should get at least some separation
      expect(chunks.length).toBeGreaterThanOrEqual(1);

      // Verify all chunks have meaningful content
      chunks.forEach(chunk => {
        expect(chunk.trim().length).toBeGreaterThan(0);
        expect(chunk.trim().length).toBeGreaterThan(10);
      });

      // Verify we have the main document structure preserved
      const allText = chunks.join(' ');
      expect(allText).toContain('# Document');
      expect(allText).toContain('## Section A');
      expect(allText).toContain('## Section B');
    });

    it('should not treat headers inside code blocks as headers for splitting', async () => {
      const text = `# Real Header

Some introductory text explaining code examples.

\`\`\`markdown
# This is not a real header
It is inside a code block and should be ignored for chunking.

## This is also not a real header  
It should be treated as plain text content, not a section boundary.

### Even deeper fake headers
Should also be ignored completely.
\`\`\`

## A Real Second Header
This content comes after the code block.

### A Real Subsection
With some additional content to test the hierarchy.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 25, // Low threshold to force separation into 2 or more chunks
      });

      const chunks = doc.getText();

      // With a low threshold, we should get exactly 2 chunks:
      // 1. "# Real Header" section (with the code block as content)
      // 2. "## A Real Second Header" section (with its subsection)
      // If fake headers were processed, we'd get more than 2 chunks
      expect(chunks.length).toBe(2);

      const firstChunk = chunks[0];
      const secondChunk = chunks[1];

      expect(firstChunk).toContain('# Real Header');
      expect(firstChunk).toContain('Some introductory text explaining code examples');
      expect(firstChunk).toContain('```markdown');
      expect(firstChunk).toContain('# This is not a real header');
      expect(firstChunk).toContain('## This is also not a real header');
      expect(firstChunk).toContain('### Even deeper fake headers');
      expect(firstChunk).not.toContain('## A Real Second Header');

      expect(secondChunk).toContain('## A Real Second Header');
      expect(secondChunk).toContain('### A Real Subsection');
      expect(secondChunk).not.toContain('# Real Header');
      expect(secondChunk).not.toContain('# This is not a real header');
    });

    // Regression coverage for code-fence state tracking in the semantic
    // strategy: the opening fence's character and length must be respected so
    // that headers inside nested, longer-opening, indented or line-leading
    // inline code fences are not treated as section boundaries.
    it('should not treat a header inside nested mixed-character code fences as a header', async () => {
      const text = `# Intro

Introductory text before the example.

~~~markdown
\`\`\`bash
# not a heading
npm install mastra
\`\`\`
~~~

## Usage
Usage content after the example.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 1, // No merging: one chunk per real section boundary
      });

      const chunks = doc.getText();

      expect(chunks.length).toBe(2);

      const introChunk = chunks[0];
      const usageChunk = chunks[1];

      expect(introChunk).toContain('# Intro');
      expect(introChunk).toContain('~~~markdown');
      expect(introChunk).toContain('```bash');
      expect(introChunk).toContain('# not a heading');
      expect(introChunk).not.toContain('## Usage');

      expect(usageChunk).toContain('## Usage');
      expect(usageChunk).not.toContain('# not a heading');
    });

    it('should not close an outer fence when an inner fence uses fewer markers', async () => {
      const text = `# Intro

Introductory text before the example.

\`\`\`\`markdown
\`\`\`bash
# not a heading
npm install mastra
\`\`\`

Some more text inside the outer block.
\`\`\`\`

## Usage
Usage content after the example.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 1,
      });

      const chunks = doc.getText();

      expect(chunks.length).toBe(2);

      const introChunk = chunks[0];
      const usageChunk = chunks[1];

      expect(introChunk).toContain('````markdown');
      expect(introChunk).toContain('# not a heading');
      expect(introChunk).toContain('Some more text inside the outer block');
      expect(introChunk).not.toContain('## Usage');

      expect(usageChunk).toContain('## Usage');
      expect(usageChunk).not.toContain('# not a heading');
    });

    it.each([0, 1, 2, 3])(
      'should recognize a code fence indented by %i spaces and not split on a header inside it',
      async indent => {
        const pad = ' '.repeat(indent);

        // Only the fences are indented; the fake header stays at the start of
        // its line, so a fence-state bug turns it into a real section.
        const text = `# Intro

Introductory text before the example.

${pad}\`\`\`markdown
# not a heading
npm install mastra
${pad}\`\`\`

## Usage
Usage content after the example.`;

        const doc = MDocument.fromMarkdown(text);

        await doc.chunk({
          strategy: 'semantic-markdown',
          joinThreshold: 1,
        });

        const chunks = doc.getText();

        expect(chunks.length).toBe(2);

        const introChunk = chunks[0];
        const usageChunk = chunks[1];

        expect(introChunk).toContain('# Intro');
        expect(introChunk).toContain('# not a heading');
        expect(introChunk).not.toContain('## Usage');

        expect(usageChunk).toContain('## Usage');
        expect(usageChunk).not.toContain('# not a heading');
      },
    );

    it('should not treat a line-leading inline code span as a fence opening', async () => {
      const text = `# Intro

Run the following command:

\`\`\`npm install mastra\`\`\`

## Usage
Usage content after the example.

## Config
Config content after the example.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 1,
      });

      const chunks = doc.getText();

      expect(chunks.length).toBe(3);

      const introChunk = chunks[0];
      const usageChunk = chunks[1];
      const configChunk = chunks[2];

      expect(introChunk).toContain('# Intro');
      expect(introChunk).toContain('```npm install mastra```');
      expect(introChunk).not.toContain('## Usage');

      expect(usageChunk).toContain('## Usage');
      expect(usageChunk).not.toContain('## Config');

      expect(configChunk).toContain('## Config');
    });

    it('should keep nested code block content intact when sections are merged at the default threshold', async () => {
      const text = `# Intro

Introductory text before the example.

~~~markdown
\`\`\`bash
# not a heading
npm install mastra
\`\`\`
~~~

## Usage
Usage content after the example.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({ strategy: 'semantic-markdown' });

      const chunks = doc.getText();

      // The whole document fits in a single merged chunk.
      expect(chunks.length).toBe(1);

      const chunk = chunks[0];

      // The fake header must stay part of the code block, with no blank line
      // inserted before it by semantic merging.
      expect(chunk).toContain('```bash\n# not a heading');
      expect(chunk).not.toContain('```bash\n\n# not a heading');
      expect(chunk).toContain('npm install mastra');
      // The real section is still merged in after the block.
      expect(chunk).toContain('## Usage');
    });

    it('should preserve a heading-only final section at EOF', async () => {
      const text = `# Doc
Body

## Empty final section
`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 500,
      });

      // The final heading has no body; it must still be retained. Do not assert
      // an exact chunk count or heading-marker serialization because merging may
      // legitimately combine the retained title with a neighbouring chunk.
      expect(doc.getText().join('\n')).toContain('Empty final section');
    });

    it('should preserve a final section with a body at EOF', async () => {
      const text = `# Doc
Body

## Final section
Final body.`;

      const doc = MDocument.fromMarkdown(text);

      await doc.chunk({
        strategy: 'semantic-markdown',
        joinThreshold: 500,
      });

      const output = doc.getText().join('\n');
      expect(output).toContain('Final section');
      expect(output).toContain('Final body.');
    });
  });
});

// Helper function to find the longest common substring between two strings
function findCommonSubstring(str1: string, str2: string): string {
  let longest = '';

  // Check for substrings of str1 in str2
  for (let i = 0; i < str1.length; i++) {
    for (let j = i + 1; j <= str1.length; j++) {
      const substring = str1.substring(i, j);
      if (substring.length > longest.length && str2.includes(substring)) {
        longest = substring;
      }
    }
  }

  return longest;
}

describe('MDocument.chunk tracing', () => {
  it('records chunkSize and chunkOverlap on the chunk span', async () => {
    const spans: any[] = [];
    const span: any = {
      createChildSpan: (opts: any) => {
        spans.push(opts);
        return span;
      },
      end: vi.fn(),
      error: vi.fn(),
      update: vi.fn(),
    };
    const doc = MDocument.fromText('Hello world. '.repeat(20));

    await doc.chunk(
      { strategy: 'recursive', maxSize: 50, overlap: 10 },
      { observabilityContext: { tracingContext: { currentSpan: span } } as any },
    );

    expect(spans[0].attributes).toMatchObject({
      action: 'chunk',
      strategy: 'recursive',
      chunkSize: 50,
      chunkOverlap: 10,
    });
  });
});

describe('regex separators with capture groups', () => {
  const text = ', alpha; beta,; gamma;';

  // Separators attach to the preceding piece for 'end' and the following piece for 'start'.
  // The character strategy keeps each split; the recursive strategy merges splits up to maxSize.
  const expectedChunks = {
    character: {
      start: [', alpha', '; beta', ',', '; gamma', ';'],
      end: [', ', 'alpha; ', 'beta,', '; ', 'gamma;'],
    },
    recursive: {
      start: [', alpha', '; beta,', '; gamma;'],
      end: [', alpha; ', 'beta,; ', 'gamma;'],
    },
  } as const;

  async function chunkText(input: string, options: Parameters<MDocument['chunk']>[0]) {
    const doc = MDocument.fromText(input);
    await doc.chunk(options);
    return doc.getText();
  }

  for (const strategy of ['character', 'recursive'] as const) {
    for (const separatorPosition of ['start', 'end'] as const) {
      it(`preserves text for ${strategy} strategy with separatorPosition '${separatorPosition}'`, async () => {
        const separatorOptions = strategy === 'character' ? { separator: '(,|;)\\s*' } : { separators: ['(,|;)\\s*'] };
        const chunks = await chunkText(text, {
          strategy,
          ...separatorOptions,
          isSeparatorRegex: true,
          separatorPosition,
          maxSize: 12,
          overlap: 0,
          stripWhitespace: false,
        } as Parameters<MDocument['chunk']>[0]);

        expect(chunks).toEqual(expectedChunks[strategy][separatorPosition]);
        expect(chunks.join('')).toBe(text);
        expect(chunks.every(chunk => chunk.length > 0)).toBe(true);
      });
    }
  }

  it('preserves numbered backreferences in the separator pattern', async () => {
    const chunks = await chunkText('a,,b;;c,d', {
      strategy: 'character',
      separator: '(,|;)\\1',
      isSeparatorRegex: true,
      separatorPosition: 'end',
      maxSize: 100,
      overlap: 0,
      stripWhitespace: false,
    });

    expect(chunks).toEqual(['a,,', 'b;;', 'c,d']);
  });

  it('does not throw on unmatched optional captures with the character strategy', async () => {
    const chunks = await chunkText('alpha, beta; gamma', {
      strategy: 'character',
      separator: '(,)?;?\\s+',
      isSeparatorRegex: true,
      maxSize: 100,
      overlap: 0,
    });

    expect(chunks).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('does not throw on unmatched optional captures with the recursive strategy', async () => {
    const chunks = await chunkText('alpha, beta; gamma', {
      strategy: 'recursive',
      separators: ['(,)?;?\\s+'],
      isSeparatorRegex: true,
      maxSize: 8,
      overlap: 0,
    });

    expect(chunks).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('keeps zero-width separators splitting at match positions', async () => {
    const options = {
      strategy: 'character',
      separator: '(?=#)',
      isSeparatorRegex: true,
      maxSize: 100,
      overlap: 0,
      stripWhitespace: false,
    } as const;

    expect(await chunkText('#a#b#c', { ...options, separatorPosition: 'start' })).toEqual(['#a', '#b', '#c']);
    expect(await chunkText('#a#b#c', { ...options, separatorPosition: 'end' })).toEqual(['#a', '#b', '#c']);
    expect(await chunkText('#a#b#c', options)).toEqual(['#a', '#b', '#c']);
  });
});
