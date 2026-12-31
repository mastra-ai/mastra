import { describe, it, expect } from 'vitest';

import { createAgentTestRun, createTestMessage } from '../../utils';
import { createKeywordCoverageScorer } from './index';

describe('KeywordCoverageMetric', () => {
  const scorer = createKeywordCoverageScorer();

  it('should return perfect coverage for identical text', async () => {
    const inputMessages = [
      createTestMessage({ content: 'The quick brown fox jumps over the lazy dog', role: 'user', id: 'test-input' }),
    ];
    const output = [
      createTestMessage({
        content: 'The quick brown fox jumps over the lazy dog',
        role: 'assistant',
        id: 'test-output',
      }),
    ];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(1);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(6);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBe(6);
  });

  it('should handle partial keyword coverage', async () => {
    const inputMessages = [
      createTestMessage({ content: 'The quick brown fox jumps over the lazy dog', role: 'user', id: 'test-input' }),
    ];
    const output = [
      createTestMessage({
        content: 'A quick brown fox runs past a sleeping cat',
        role: 'assistant',
        id: 'test-output',
      }),
    ];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBeGreaterThan(0.3);
    expect(result.score).toBeLessThan(0.7);
    const matched = result.analyzeStepResult?.matchedKeywordsLength;
    const total = result.analyzeStepResult?.totalKeywordsLength!;
    expect(matched).toBeLessThan(total);
  });

  it('should ignore common words and stop words', async () => {
    const inputMessages = [createTestMessage({ content: 'The quick brown fox', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: 'A quick brown fox', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(1); // "the" and "a" should be ignored
    const matched = result.analyzeStepResult?.matchedKeywordsLength;
    const total = result.analyzeStepResult?.totalKeywordsLength;
    expect(matched).toBe(total);
  });

  it('should handle case differences', async () => {
    const inputMessages = [createTestMessage({ content: 'The Quick Brown Fox', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: 'the quick brown fox', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(1);
    const matched = result.analyzeStepResult?.matchedKeywordsLength;
    const total = result.analyzeStepResult?.totalKeywordsLength;
    expect(matched).toBe(total);
  });

  it('should handle empty strings', async () => {
    const inputMessages = [createTestMessage({ content: '', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: '', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(1);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBe(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(0);
  });

  it('should handle one empty string', async () => {
    const inputMessages = [createTestMessage({ content: 'The quick brown fox', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: '', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(0);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBeGreaterThan(0);
  });

  it('should ignore numbers by default', async () => {
    const inputMessages = [
      createTestMessage({ content: 'The 123 quick 456 brown fox', role: 'user', id: 'test-input' }),
    ];
    const output = [createTestMessage({ content: 'The quick brown fox', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(1);
  });

  it('should handle special characters', async () => {
    const inputMessages = [createTestMessage({ content: 'The quick-brown fox!', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: 'The quick brown fox', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    // Hyphenated words are treated as separate keywords
    expect(result.score).toBeGreaterThanOrEqual(0.5);
    expect(result.score).toBeLessThan(1);
  });

  it('should handle completely different content', async () => {
    const inputMessages = [
      createTestMessage({ content: 'The quick brown fox jumps over the lazy dog', role: 'user', id: 'test-input' }),
    ];
    const output = [createTestMessage({ content: 'Lorem ipsum dolor sit amet', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.score).toBe(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(0);
  });

  it('should include coverage details in result', async () => {
    const inputMessages = [createTestMessage({ content: 'quick brown fox', role: 'user', id: 'test-input' })];
    const output = [createTestMessage({ content: 'quick brown fox', role: 'assistant', id: 'test-output' })];

    const result = await scorer.run(createAgentTestRun({ inputMessages, output }));
    expect(result.analyzeStepResult).toMatchObject({
      totalKeywordsLength: 3,
      matchedKeywordsLength: 3,
    });
  });

  it('reads the first turn of a multi-turn run the same when it is a list of messages', async () => {
    const question = 'What is the capital of France and its population?';
    const output = [createTestMessage({ content: 'Paris is the capital of France.', role: 'assistant', id: 'o1' })];

    const asText = await scorer.run({ input: question, output } as any);
    const asMessages = await scorer.run({ input: [{ role: 'user', content: question }], output } as any);

    expect(asMessages.analyzeStepResult).toEqual(asText.analyzeStepResult);
  });
});

describe('Japanese and Chinese keyword coverage', () => {
  const scorer = createKeywordCoverageScorer();
  const cases = [
    {
      language: 'Japanese',
      input: '緑茶の健康効果は何ですか？',
      relatedOutput: '緑茶には抗酸化物質などの健康効果があります。',
      unrelatedOutput: '昨日、株式市場が急落しました。',
      expectedRelatedScore: 0.625,
    },
    {
      language: 'Chinese',
      input: '绿茶对健康有什么好处？',
      relatedOutput: '绿茶对健康有很多好处，比如抗氧化。',
      unrelatedOutput: '昨天股市大幅下跌。',
      expectedRelatedScore: 5 / 6,
    },
  ];

  const runScorer = (input: string, output: string, id: string) =>
    scorer.run(
      createAgentTestRun({
        inputMessages: [createTestMessage({ content: input, role: 'user', id: `${id}-input` })],
        output: [createTestMessage({ content: output, role: 'assistant', id: `${id}-output` })],
      }),
    );

  it.each(cases)('scores a related $language answer above an unrelated answer', async testCase => {
    const related = await runScorer(testCase.input, testCase.relatedOutput, `${testCase.language}-related`);
    const unrelated = await runScorer(testCase.input, testCase.unrelatedOutput, `${testCase.language}-unrelated`);

    expect(related.score).toBe(testCase.expectedRelatedScore);
    expect(unrelated.score).toBe(0);
    expect(unrelated.analyzeStepResult?.matchedKeywordsLength).toBe(0);
    expect(related.score).toBeGreaterThan(unrelated.score);
  });

  it.each(cases)('returns perfect coverage for identical $language text', async testCase => {
    const result = await runScorer(testCase.input, testCase.input, `${testCase.language}-identical`);

    expect(result.score).toBe(1);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBeGreaterThan(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(result.analyzeStepResult?.totalKeywordsLength);
  });

  it.each([
    { language: 'Japanese', input: '？？？', output: '。。。' },
    { language: 'Chinese', input: '。。。', output: '？？？' },
  ])('preserves the zero-keyword rule for punctuation-only $language text', async testCase => {
    const result = await runScorer(testCase.input, testCase.output, `${testCase.language}-punctuation`);

    expect(result.score).toBe(1);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBe(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(0);
  });

  it('scores a Japanese answer with keywords but only punctuation above zero-keyword coverage', async () => {
    const result = await runScorer(cases[0].input, '。。。', 'japanese-punctuation-output');

    expect(result.score).toBe(0);
    expect(result.analyzeStepResult?.totalKeywordsLength).toBeGreaterThan(0);
    expect(result.analyzeStepResult?.matchedKeywordsLength).toBe(0);
  });

  it('ignores decimal-only tokens when extracting Japanese keywords', async () => {
    const result = await runScorer('緑茶 123 健康', '緑茶 健康', 'japanese-decimals');

    expect(result.score).toBe(1);
  });
});

describe('Latin text that contains CJK punctuation', () => {
  const scorer = createKeywordCoverageScorer();

  const runScorer = (input: string, output: string, id: string) =>
    scorer.run(
      createAgentTestRun({
        inputMessages: [createTestMessage({ content: input, role: 'user', id: `${id}-input` })],
        output: [createTestMessage({ content: output, role: 'assistant', id: `${id}-output` })],
      }),
    );

  it('keeps English stop-word filtering when the text carries CJK punctuation', async () => {
    const plain = await runScorer(
      'The quick brown fox jumps over the lazy dog',
      'The quick brown fox jumps over the lazy dog',
      'latin-cjk-plain',
    );
    const punctuated = await runScorer(
      'The quick brown fox jumps over the lazy dog。',
      'The quick brown fox jumps over the lazy dog。',
      'latin-cjk-punctuated',
    );

    expect(punctuated.score).toBe(1);
    expect(punctuated.analyzeStepResult?.totalKeywordsLength).toBe(6);
    expect(punctuated.analyzeStepResult?.matchedKeywordsLength).toBe(6);
    expect(punctuated.analyzeStepResult).toEqual(plain.analyzeStepResult);
  });
});
