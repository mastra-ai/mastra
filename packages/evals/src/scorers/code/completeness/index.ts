import { createScorer } from '@mastra/core/evals';
import nlp from 'compromise';
import { getTextContentFromMastraDBMessage } from '../../utils';
import type { ScorerIdentityOptions } from '../../utils';
import { getInputText, getStepOutputText, isAgentRun } from '../step-text';

function normalizeString(str: string): string {
  // Remove diacritics and convert to lowercase
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function extractElements(doc: any): string[] {
  // Get more specific elements and ensure they're arrays
  const nouns = doc.nouns().out('array') || [];
  const verbs = doc.verbs().toInfinitive().out('array') || [];
  const topics = doc.topics().out('array') || [];
  const terms = doc.terms().out('array') || [];

  // Fixed locale, so that scores don't depend on the machine's default locale
  const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

  // Helper function to clean and split terms
  const cleanAndSplitTerm = (term: string): string[] => {
    // First normalize the string, then recompose it, because Japanese only splits correctly in its composed form
    const normalized = normalizeString(term).normalize('NFC');

    const runs =
      normalized
        .replace(/([a-z])([A-Z])/g, '$1 $2') // Split camelCase
        // Latin words, or letters and numerals of another script with their marks, or digits of another script
        .match(/[a-z0-9]+|(?:(?![\p{scx=Latin}\p{scx=Common}])[\p{L}\p{Nl}\p{No}]\p{M}*)+|\p{Nd}+/gu) ?? [];

    // Split on word boundaries, also in scripts without spaces such as Japanese, Chinese, and Thai
    return runs.flatMap(run => Array.from(wordSegmenter.segment(run), part => part.segment));
  };

  // Process all elements
  const processedTerms = [
    ...nouns.flatMap(cleanAndSplitTerm),
    ...verbs.flatMap(cleanAndSplitTerm),
    ...topics.flatMap(cleanAndSplitTerm),
    ...terms.flatMap(cleanAndSplitTerm),
  ];

  // Remove duplicates
  return [...new Set(processedTerms)];
}

function calculateCoverage({ original, simplified }: { original: string[]; simplified: string[] }): number {
  if (original.length === 0) {
    return simplified.length === 0 ? 1 : 0;
  }

  // Normalize each term once, not once per pair
  const simplifiedTerms = simplified.map(normalizeString);
  const simplifiedSet = new Set(simplifiedTerms);

  // Exact matching for short words (3 chars or less), substring matching for longer words
  const covered = original.filter(element => {
    const elem = normalizeString(element);

    if (simplifiedSet.has(elem)) {
      return true;
    }

    // For short words (3 chars or less), require exact match
    if (elem.length <= 3) {
      return false;
    }

    // For longer words, require substantial overlap (more than 60% of the longer word).
    // Two different words of the same length can never contain each other, so skip them.
    return simplifiedTerms.some(simp => {
      if (simp.length === elem.length) {
        return false;
      }

      const longer = elem.length > simp.length ? elem : simp;
      const shorter = elem.length > simp.length ? simp : elem;

      return shorter.length / longer.length > 0.6 && longer.includes(shorter);
    });
  });
  return covered.length / original.length;
}

export function createCompletenessScorer(options: ScorerIdentityOptions = {}) {
  return createScorer({
    id: options.id ?? 'completeness-scorer',
    name: options.name ?? 'Completeness Scorer',
    description:
      'Leverage the nlp method from "compromise" to extract elements from the input and output and calculate the coverage.',
    type: 'agent',
  })
    .preprocess(async ({ run }) => {
      if (run.input == null || run.output == null) {
        throw new Error('Inputs cannot be null or undefined');
      }

      const agentRun = isAgentRun(run);
      const input = getInputText(run.input);
      const output = agentRun
        ? run.output.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getStepOutputText(run.output);

      const inputDoc = nlp(input.trim());
      const outputDoc = nlp(output.trim());

      // Extract and log elements
      const inputElements = extractElements(inputDoc);
      const outputElements = extractElements(outputDoc);

      const outputSet = new Set(outputElements);

      return {
        inputElements,
        outputElements,
        missingElements: inputElements.filter(e => !outputSet.has(e)),
        elementCounts: {
          input: inputElements.length,
          output: outputElements.length,
        },
      };
    })
    .generateScore(({ results }) => {
      const inputElements = results.preprocessStepResult?.inputElements;
      const outputElements = results.preprocessStepResult?.outputElements;

      return calculateCoverage({
        original: inputElements,
        simplified: outputElements,
      });
    });
}
