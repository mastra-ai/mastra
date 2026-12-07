import type { ExternalWorkItemSource, RuleFacts } from '@internal/factory-contract';
import type { StoredBoardScope } from '../storage/domains/boards/base.js';
import type { Card } from '../storage/domains/work-items/base.js';

/** The card intake files for an item: the source and metadata its own sync matches cards by. */
export interface IntakeItemFiling {
  /** The item's body, when the provider has one. */
  description: string | null;
  externalSource: ExternalWorkItemSource;
  metadata: Record<string, unknown>;
  /** Every source a card for this item may already be filed under; defaults to `externalSource`. */
  candidateSources?: readonly ExternalWorkItemSource[];
}

/** Whether one of the cards already tracks the item, by the provider's own identity rules. */
export type IntakeCardMatch = { status: 'tracked'; card: Card } | { status: 'conflict'; message: string };

/** What one provider's lookup found for a URL. */
export type IntakeLookupResult =
  /** Read once from the provider: the facts intake would test of it had it just arrived. */
  | {
      status: 'found';
      title: string;
      url: string;
      facts: RuleFacts;
      kind: 'issue' | 'pull-request';
      filing: IntakeItemFiling;
      /** For providers whose cards need more than a source match (an issue renamed, or another workspace's). */
      matchCard?(cards: readonly Card[], isTerminal: (card: Card) => boolean): IntakeCardMatch | undefined;
    }
  /** The URL is this provider's, but names a repository or team not linked to the project. Nothing was fetched. */
  | { status: 'not_linked' }
  /** The linked source has no such item, or it couldn't be read. */
  | { status: 'not_found' }
  /** The provider can't tell which item is meant, for example a key several workspaces hold. */
  | { status: 'refused'; message: string };

/**
 * Reads one issue or pull request by URL from a source linked to the project, with the project's
 * own credentials, for the intake tester and for linking a card filed by hand. Never writes, never
 * records anything.
 */
export interface IntakeItemLookup {
  /** Undefined when the URL isn't this provider's. */
  lookup(scope: StoredBoardScope, url: string): Promise<IntakeLookupResult | undefined>;
}

/** Asks each lookup in turn; `unsupported` when none knows the URL. */
export async function lookupIntakeItem(
  lookups: readonly IntakeItemLookup[],
  scope: StoredBoardScope,
  url: string,
): Promise<IntakeLookupResult | { status: 'unsupported' }> {
  for (const lookup of lookups) {
    const result = await lookup.lookup(scope, url);
    if (result) return result;
  }
  return { status: 'unsupported' };
}
