import { createScorer } from '@mastra/core/evals';
import { getTextContentFromMastraDBMessage } from '../../utils';
import type { ScorerIdentityOptions } from '../../utils';
import { getInputText, getStepOutputText, isAgentRun } from '../step-text';

/**
 * Calculates similarity ratio similar to SequenceMatcher.ratio()
 * Uses longest common subsequence (LCS) approach
 * Ratio = 2.0 * matches / total
 */
function calculateRatio(input: string, output: string): number {
  if (input === output) {
    return 1.0;
  }
  if (input.length === 0 || output.length === 0) {
    return 0.0;
  }

  // Use character-level LCS for more accurate matching (similar to SequenceMatcher)
  const matches = longestCommonSubsequence(input.split(''), output.split(''));
  const total = input.length + output.length;

  return total > 0 ? (2.0 * matches) / total : 0.0;
}

/**
 * Finds the length of the longest common subsequence between two lists of characters or words
 * Only the previous row of the DP table is needed, so memory stays linear
 */
function longestCommonSubsequence(first: string[], second: string[]): number {
  // Equal items at the start and end are always part of an LCS, so only the middle needs the table
  let start = 0;
  while (start < first.length && start < second.length && first[start] === second[start]) {
    start++;
  }
  let end = 0;
  while (
    end < first.length - start &&
    end < second.length - start &&
    first[first.length - 1 - end] === second[second.length - 1 - end]
  ) {
    end++;
  }

  // Each distinct item gets a number, because numbers compare faster than strings
  const codes = new Map<string, number>();
  // Reads only the middle in place, so no copy of the input is made
  const encode = (items: string[]) => {
    const encoded = new Uint32Array(items.length - start - end);
    for (let k = 0; k < encoded.length; k++) {
      const item = items[start + k]!;
      const code = codes.get(item) ?? codes.size;
      codes.set(item, code);
      encoded[k] = code;
    }
    return encoded;
  };
  const firstCodes = encode(first);
  const secondCodes = encode(second);

  let previous = new Uint32Array(secondCodes.length + 1);
  let current = new Uint32Array(secondCodes.length + 1);

  for (let i = 1; i <= firstCodes.length; i++) {
    const code = firstCodes[i - 1];
    for (let j = 1; j <= secondCodes.length; j++) {
      current[j] = code === secondCodes[j - 1] ? previous[j - 1]! + 1 : Math.max(previous[j]!, current[j - 1]!);
    }
    [previous, current] = [current, previous];
  }

  return start + end + previous[secondCodes.length]!;
}

/**
 * Counts the number of differences between two strings
 * Uses opcodes-like approach: counts insertions, deletions, and replacements
 * For whitespace differences, preserves the original strings before word splitting
 */
function countChanges(input: string, output: string): number {
  // Normalize whitespace for comparison but preserve original for change detection
  const inputNormalized = input.replace(/\s+/g, ' ').trim();
  const outputNormalized = output.replace(/\s+/g, ' ').trim();

  // If normalized strings are identical, check if there are whitespace differences
  if (inputNormalized === outputNormalized) {
    // If original strings differ only in whitespace, count that as a change
    if (input !== output) {
      // Count whitespace differences
      const inputWords = input.split(/\s+/).filter(w => w.length > 0);
      const outputWords = output.split(/\s+/).filter(w => w.length > 0);
      return Math.abs(inputWords.length - outputWords.length) || 1;
    }
    return 0;
  }

  const inputWords = inputNormalized.split(/\s+/).filter(w => w.length > 0);
  const outputWords = outputNormalized.split(/\s+/).filter(w => w.length > 0);

  if (inputWords.length === 0 && outputWords.length === 0) {
    return 0;
  }
  if (inputWords.length === 0) {
    return outputWords.length;
  }
  if (outputWords.length === 0) {
    return inputWords.length;
  }

  // Use LCS approach: changes = total - 2 * matches
  // But for word-level, we want to count replacements as single changes
  const matchingWords = longestCommonSubsequence(inputWords, outputWords);
  const maxLength = Math.max(inputWords.length, outputWords.length);
  const changes = maxLength - matchingWords;

  return changes;
}

export function createTextualDifferenceScorer(options: ScorerIdentityOptions = {}) {
  return createScorer({
    id: options.id ?? 'textual-difference-scorer',
    name: options.name ?? 'Textual Difference Scorer',
    description: 'Calculate textual difference between input and output using sequence matching algorithms.',
    type: 'agent',
  })
    .preprocess(async ({ run }) => {
      const agentRun = isAgentRun(run);
      const input = getInputText(run.input);
      const output = agentRun
        ? run.output.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getStepOutputText(run.output);

      // Calculate similarity ratio using LCS approach (similar to SequenceMatcher.ratio())
      const ratio = calculateRatio(input, output);

      // Count changes by comparing words
      const changes = countChanges(input, output);

      // Calculate confidence based on text length difference
      const maxLength = Math.max(input.length, output.length);
      const lengthDiff = maxLength > 0 ? Math.abs(input.length - output.length) / maxLength : 0;
      const confidence = 1 - lengthDiff;

      return {
        ratio,
        confidence,
        changes,
        lengthDiff,
      };
    })
    .generateScore(({ results }) => {
      return results.preprocessStepResult?.ratio;
    });
}
