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
