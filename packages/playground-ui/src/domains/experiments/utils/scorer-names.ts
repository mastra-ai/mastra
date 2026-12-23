import type { ClientScoreRowData } from '@mastra/client-js';

export type ScorerOfScore = Pick<ClientScoreRowData, 'scorerId'> & Partial<Pick<ClientScoreRowData, 'scorer'>>;

/** What a score's scorer is called on screen: its name, else its id. */
export function scorerNameOf({ scorer, scorerId }: ScorerOfScore): string {
  return String(scorer?.name || scorerId);
}

/** The on-screen name of each scorer in the scores, by scorer id. */
export function scorerNamesById(scores: ScorerOfScore[]): Map<string, string> {
  return new Map(scores.map(score => [score.scorerId, scorerNameOf(score)]));
}
