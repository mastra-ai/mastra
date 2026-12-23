import { describe, expect, it } from 'vitest';
import {
  createCompletenessScorer,
  createContentSimilarityScorer,
  createKeywordCoverageScorer,
  createTextualDifferenceScorer,
  createToneScorer,
  equals,
  excludes,
  includes,
  matches,
  similarity,
} from './index';

const reply = 'Great news, your order is on its way!';

// A workflow step hands its scorers its own input and output values, not agent messages
const stepRun = {
  input: { question: 'Where is my order?' },
  output: { reply },
} as any;

describe('code scorers on a workflow step', () => {
  it.each([
    ['includes', includes('order'), 1],
    ['excludes', excludes('refund'), 1],
    ['equals', equals(reply), 1],
    ['matches', matches(/on its way/), 1],
    ['similarity', similarity(reply), 1],
    ['keyword coverage', createKeywordCoverageScorer(), 1],
    ['tone', createToneScorer({ referenceTone: reply }), 1],
  ])('%s scores the step text', async (_name, scorer, expected) => {
    const result = await scorer.run(stepRun);

    expect(result.score).toBe(expected);
  });

  it.each([
    ['content similarity', createContentSimilarityScorer()],
    ['textual difference', createTextualDifferenceScorer()],
  ])('%s compares the step input with the step output', async (_name, scorer) => {
    const related = await scorer.run(stepRun);
    const unrelated = await scorer.run({ ...stepRun, output: { reply: 'Pasta needs salted water.' } });

    expect(related.score).toBeGreaterThan(unrelated.score);
  });

  it.each([
    {
      language: 'Japanese',
      question: '緑茶の健康効果は何ですか？',
      relatedReply: '緑茶には抗酸化物質などの健康効果があります。',
      unrelatedReply: '昨日、株式市場が急落しました。',
      expectedRelatedScore: 0.625,
    },
    {
      language: 'Chinese',
      question: '绿茶对健康有什么好处？',
      relatedReply: '绿茶对健康有很多好处，比如抗氧化。',
      unrelatedReply: '昨天股市大幅下跌。',
      expectedRelatedScore: 5 / 6,
    },
  ])(
    'scores a related $language workflow-step answer above an unrelated answer',
    async ({ question, relatedReply, unrelatedReply, expectedRelatedScore }) => {
      const scorer = createKeywordCoverageScorer();
      const related = await scorer.run({
        input: { question },
        output: { reply: relatedReply },
      } as any);
      const unrelated = await scorer.run({
        input: { question },
        output: { reply: unrelatedReply },
      } as any);

      expect(related.score).toBe(expectedRelatedScore);
      expect(unrelated.score).toBe(0);
      expect(unrelated.analyzeStepResult?.matchedKeywordsLength).toBe(0);
      expect(related.score).toBeGreaterThan(unrelated.score);
    },
  );

  it('scores a step whose input has an inputMessages field that is not a list of chat messages', async () => {
    const result = await createCompletenessScorer().run({
      input: { inputMessages: [null, 'Brooklyn'] },
      output: { reply: 'Brooklyn' },
    } as any);

    expect(result.score).toBe(1);
  });

  it('scores a step output list whose items have a role and content but are not chat messages', async () => {
    const result = await includes('Ada').run({
      input: { question: 'Who owns the billing project?' },
      output: [{ role: 'admin', content: 'Billing', name: 'Ada Lovelace' }],
    } as any);

    expect(result.score).toBe(1);
  });
});
