import { MockLanguageModelV1 } from '@internal/ai-sdk-v4/test';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { NodeRelationship, ObjectType, TextNode } from '../schema';
import { TitleExtractor } from './title';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

describe('TitleExtractor', () => {
  let model: any;

  beforeAll(() => {
    model = new MockLanguageModelV1({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 20 },
        text: 'Mocked Document Title',
      }),
      doStream: async () => {
        throw new Error('Streaming not implemented for mock');
      },
    });
  });

  it.each([
    ['can use a custom model from the test suite', 'A title test using a custom model.'],
    ['extracts title', 'This is a test document.'],
  ] as const)('%s', async (_title, text) => {
    const extractor = new TitleExtractor({ llm: model });
    const node = new TextNode({ text });
    const titles = await extractor.extract([node]);
    expect(Array.isArray(titles)).toBe(true);
    expect(titles[0]).toHaveProperty('documentTitle');
    expect(typeof titles[0].documentTitle).toBe('string');
    expect(titles[0].documentTitle.length).toBeGreaterThan(0);
  });

  it('handles empty input gracefully', async () => {
    const extractor = new TitleExtractor({ llm: model });
    const node = new TextNode({ text: '' });
    const titles = await extractor.extract([node]);
    expect(titles[0].documentTitle).toBe('');
  });

  it('supports prompt customization', async () => {
    const extractor = new TitleExtractor({ llm: model, nodeTemplate: 'Title for: {context}' });
    const node = new TextNode({ text: 'Test document for prompt customization.' });
    const titles = await extractor.extract([node]);
    expect(titles[0]).toHaveProperty('documentTitle');
    expect(typeof titles[0].documentTitle).toBe('string');
    expect(titles[0].documentTitle.length).toBeGreaterThan(0);
  });

  it('handles very long input', { retry: 2 }, async () => {
    const extractor = new TitleExtractor({ llm: model });
    const longText = 'A'.repeat(1000);
    const node = new TextNode({ text: longText });
    const titles = await extractor.extract([node]);
    expect(titles[0]).toHaveProperty('documentTitle');
    expect(typeof titles[0].documentTitle).toBe('string');
    expect(titles[0].documentTitle.length).toBeGreaterThan(0);
  });

  it('handles whitespace only input', async () => {
    const extractor = new TitleExtractor({ llm: model });
    const node = new TextNode({ text: '    ' });
    const titles = await extractor.extract([node]);
    expect(titles[0].documentTitle).toBe('');
  });

  it.each([
    ['handles special characters and emojis', '🚀✨🔥'],
    ['handles numbers only', '1234567890'],
    ['handles HTML tags', '<h1>Test</h1>'],
    ['handles non-English text', '这是一个测试文档。'],
    ['handles duplicate/repeated text', 'repeat repeat repeat'],
    ['handles only punctuation', '!!!???...'],
  ] as const)('%s', async (_title, text) => {
    const extractor = new TitleExtractor({ llm: model });
    const node = new TextNode({ text });
    const titles = await extractor.extract([node]);
    expect(titles[0]).toHaveProperty('documentTitle');
    expect(typeof titles[0].documentTitle).toBe('string');
    expect(titles[0].documentTitle.length).toBeGreaterThan(0);
  });
});

describe('TitleExtractor nodes option', () => {
  const response = (text: string) => ({
    rawCall: { rawPrompt: null, rawSettings: {} },
    finishReason: 'stop',
    usage: { promptTokens: 10, completionTokens: 20 },
    text,
  });

  const makeModel = (respond: (prompt: string) => string) => {
    const doGenerate = vi.fn(async ({ prompt }: { prompt: unknown }) => response(respond(JSON.stringify(prompt))));
    const model = new MockLanguageModelV1({
      doGenerate,
      doStream: async () => {
        throw new Error('Streaming not implemented for mock');
      },
    });
    return { model, doGenerate };
  };

  // Every chunk in a document shares one SOURCE relationship, so separateNodesByDocument()
  // groups them as one document. Without this each node is treated as its own document.
  const makeChunks = (count: number, documentId: string) =>
    Array.from(
      { length: count },
      (_, index) =>
        new TextNode({
          text: `${documentId}-chunk-${index}`,
          relationships: {
            [NodeRelationship.SOURCE]: {
              nodeId: documentId,
              nodeType: ObjectType.DOCUMENT,
              metadata: {},
            },
          },
        }),
    );

  it.each([
    [2, 3],
    [1, 2],
    [undefined, 6],
    [12, 13],
  ] as const)(
    'sends only the first `nodes` chunks of a document to the model (nodes: %s => %i calls)',
    async (nodes, expectedCalls) => {
      const { model, doGenerate } = makeModel(() => 'Mocked Title');
      const chunks = makeChunks(12, 'doc-a');

      const titles = await new TitleExtractor({ llm: model, nodes }).extract(chunks);

      expect(doGenerate).toHaveBeenCalledTimes(expectedCalls);
      expect(titles).toHaveLength(12);
      titles.forEach(title => expect(title.documentTitle).toBe('Mocked Title'));
    },
  );

  it('caps candidates per source document and applies each document title to every chunk', async () => {
    const { model, doGenerate } = makeModel(prompt => {
      if (/doc-a-chunk-\d/.test(prompt)) return 'A candidate';
      if (/doc-b-chunk-\d/.test(prompt)) return 'B candidate';
      if (prompt.includes('A candidate')) return 'Title A';
      if (prompt.includes('B candidate')) return 'Title B';
      throw new Error(`Unexpected prompt: ${prompt}`);
    });

    const chunks = [...makeChunks(7, 'doc-a'), ...makeChunks(3, 'doc-b')];
    const nodes = await new TitleExtractor({ llm: model, nodes: 2 }).processNodes(chunks);

    // 2 candidates + 1 combine per document.
    expect(doGenerate).toHaveBeenCalledTimes(6);

    const prompts = doGenerate.mock.calls.map(([options]) => JSON.stringify(options.prompt));
    const candidatePrompts = prompts.filter(prompt => /-chunk-\d/.test(prompt));

    const expectedTokens = ['doc-a-chunk-0', 'doc-a-chunk-1', 'doc-b-chunk-0', 'doc-b-chunk-1'];
    const excludedTokens = [
      'doc-a-chunk-2',
      'doc-a-chunk-3',
      'doc-a-chunk-4',
      'doc-a-chunk-5',
      'doc-a-chunk-6',
      'doc-b-chunk-2',
    ];
    const tokenFromPrompt = (prompt: string) =>
      [...expectedTokens, ...excludedTokens].find(token => new RegExp(`${token}(?!\\d)`).test(prompt));

    // Only the first two chunks of each document reach the candidate prompts, in order.
    expect(candidatePrompts.map(tokenFromPrompt)).toEqual(expectedTokens);

    // No chunk past the cap appears anywhere, including the combine prompts.
    const allPrompts = prompts.join('\n');
    excludedTokens.forEach(token => {
      expect(new RegExp(`${token}(?!\\d)`).test(allPrompts)).toBe(false);
    });

    const expectedTexts = [
      ...Array.from({ length: 7 }, (_, index) => `doc-a-chunk-${index}`),
      ...Array.from({ length: 3 }, (_, index) => `doc-b-chunk-${index}`),
    ];
    expect(nodes.map(node => node.text)).toEqual(expectedTexts);

    nodes.slice(0, 7).forEach(node => expect(node.metadata.documentTitle).toBe('Title A'));
    nodes.slice(7).forEach(node => expect(node.metadata.documentTitle).toBe('Title B'));
    expect(nodes[0]!.metadata.documentTitle).not.toBe(nodes[7]!.metadata.documentTitle);
  });
});
