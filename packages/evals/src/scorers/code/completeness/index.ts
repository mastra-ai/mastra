import { createScorer } from '@mastra/core/evals';
import nlp from 'compromise';
import {
  getAssistantMessageFromRunOutput,
  getTextContentFromMastraDBMessage,
  getUserMessageFromRunInput,
} from '../../utils';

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

  // Exact matching for short words (3 chars or less), substring matching for longer words
  const covered = original.filter(element =>
    simplified.some(s => {
      const elem = normalizeString(element);
      const simp = normalizeString(s);

      // For short words (3 chars or less), require exact match
      if (elem.length <= 3) {
        return elem === simp;
      }

      // For longer words, require substantial overlap (more than 60% of the longer word)
      const longer = elem.length > simp.length ? elem : simp;
      const shorter = elem.length > simp.length ? simp : elem;

      if (longer.includes(shorter)) {
        return shorter.length / longer.length > 0.6;
      }

      return false;
    }),
  );
  return covered.length / original.length;
}

// A workflow step can use any input and output shape, so fall back to the text of every value in it
function textOfValues(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value && typeof value === 'object') return Object.values(value).map(textOfValues).join(' ');
  return '';
}

export function createCompletenessScorer() {
  return createScorer({
    id: 'completeness-scorer',
    name: 'Completeness Scorer',
    description:
      'Leverage the nlp method from "compromise" to extract elements from the input and output and calculate the coverage.',
    type: 'agent',
  })
    .preprocess(async ({ run }) => {
      if (run.input == null || run.output == null) {
        throw new Error('Inputs cannot be null or undefined');
      }

      // An agent run carries message arrays; a workflow step hands over its own input and output values
      const isAgentRun = Array.isArray(run.input.inputMessages) && Array.isArray(run.output);
      const input = isAgentRun
        ? run.input.inputMessages.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getUserMessageFromRunInput(run.input) || textOfValues(run.input);
      const output = isAgentRun
        ? run.output.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getAssistantMessageFromRunOutput(run.output) || textOfValues(run.output);

      const inputDoc = nlp(input.trim());
      const outputDoc = nlp(output.trim());

      // Extract and log elements
      const inputElements = extractElements(inputDoc);
      const outputElements = extractElements(outputDoc);

      return {
        inputElements,
        outputElements,
        missingElements: inputElements.filter(e => !outputElements.includes(e)),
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
