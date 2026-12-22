import { createScorer } from '@mastra/core/evals';
import keyword_extractor from 'keyword-extractor';
import { getTextContentFromMastraDBMessage } from '../../utils';
import { getInputText, getStepOutputText, isAgentRun } from '../step-text';

const cjkPattern = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const cjkPunctuationPattern = /[。、？！，]/u;
const latinLetterPattern = /\p{Script=Latin}/u;
const decimalOnlyPattern = /^\p{Nd}+$/u;
// Fixed locale, so that scores don't depend on the machine's default locale
const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

// Text without spaces between words can't be split by the keyword extractor, so
// it goes through Unicode word segmentation instead. Text that contains Latin
// letters keeps the extractor's language handling even when it carries CJK
// punctuation, so its stop-word filtering is unchanged.
function usesUnicodeSegmentation(text: string): boolean {
  if (cjkPattern.test(text)) {
    return true;
  }

  return !latinLetterPattern.test(text) && cjkPunctuationPattern.test(text);
}

function extractKeywords(text: string): string[] {
  if (!usesUnicodeSegmentation(text)) {
    return keyword_extractor.extract(text, {
      language: 'english',
      remove_digits: true,
      return_changed_case: true,
      remove_duplicates: true,
    });
  }

  const normalizedText = text.toLowerCase().normalize('NFC');
  const keywords = Array.from(wordSegmenter.segment(normalizedText))
    .filter(part => part.isWordLike)
    .map(part => part.segment)
    .filter(segment => !decimalOnlyPattern.test(segment));

  return [...new Set(keywords)];
}

export function createKeywordCoverageScorer() {
  return createScorer({
    id: 'keyword-coverage-scorer',
    name: 'Keyword Coverage Scorer',
    description:
      'Extract keywords from input and output using keyword extraction and Unicode word segmentation, then calculate keyword coverage.',
    type: 'agent',
  })
    .preprocess(async ({ run }) => {
      const agentRun = isAgentRun(run);
      const input = getInputText(run.input);
      const output = agentRun
        ? run.output.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getStepOutputText(run.output);

      if (!input && !output) {
        return {
          result: {
            referenceKeywords: new Set<string>(),
            responseKeywords: new Set<string>(),
          },
        };
      }

      const referenceKeywords = new Set(extractKeywords(input));
      const responseKeywords = new Set(extractKeywords(output));
      return {
        referenceKeywords,
        responseKeywords,
      };
    })
    .analyze(async ({ results }) => {
      if (
        !results.preprocessStepResult?.referenceKeywords?.size &&
        !results.preprocessStepResult?.responseKeywords?.size
      ) {
        return {
          totalKeywordsLength: 0,
          matchedKeywordsLength: 0,
        };
      }

      const matchedKeywords = [...results.preprocessStepResult?.referenceKeywords].filter(k =>
        results.preprocessStepResult?.responseKeywords?.has(k),
      );

      return {
        totalKeywordsLength: Array.from(results.preprocessStepResult?.referenceKeywords).length ?? 0,
        matchedKeywordsLength: matchedKeywords.length ?? 0,
      };
    })
    .generateScore(({ results }) => {
      if (!results.analyzeStepResult?.totalKeywordsLength) {
        return 1;
      }

      const totalKeywords = results.analyzeStepResult?.totalKeywordsLength!;
      const matchedKeywords = results.analyzeStepResult?.matchedKeywordsLength!;
      return totalKeywords > 0 ? matchedKeywords / totalKeywords : 0;
    });
}
