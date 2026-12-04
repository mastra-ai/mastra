/**
 * Ranked text search shared by every command palette and list filter.
 *
 * A row matches when every typed term appears in its text. Matches rank by where each term lands:
 * the whole text, the start of the text, a whole word, the start of a word, then anywhere inside a
 * word. So `ship` ranks `Shipyard` above `Mothership`. Keywords match like the text, but a row whose
 * own text answers any typed word ranks above every row found only through keywords (an alias, an id),
 * which still show, last: ranked among themselves by how well their keywords match, with equal matches
 * keeping their given order.
 */

/** Tier scores: each tier stays above the next even after the tie-break penalties below. */
const EXACT = 1;
const TEXT_PREFIX = 0.9;
const WORD = 0.85;
const WORD_PREFIX = 0.8;
const INSIDE_WORD = 0.6;
/** Keyword matches rank below any match in the row's own text. */
const KEYWORD_WEIGHT = 0.5;
/** Rows whose own text matches score in the upper half; rows found only through keywords, the lower. */
const OWN_TEXT_TIER = 0.5;
/** Ties break on how early the first term lands and how short the text is; never across tiers. */
const POSITION_PENALTY = 0.03;
const LENGTH_PENALTY = 0.01;

type PreparedText = {
  /** Lower-cased, accents removed: what terms are looked up in. */
  folded: string;
  /** The same characters before lower-casing, so `agentNetwork` still reads as two words. */
  cased: string;
};

function prepare(text: string): PreparedText {
  const cased = text.normalize('NFD').replace(/[̀-ͯ]/g, '');
  return { cased, folded: cased.toLowerCase() };
}

const isAlphanumeric = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isUpper = (char: string | undefined) => char !== undefined && char !== char.toLowerCase();
const isDigit = (char: string | undefined) => char !== undefined && /\p{N}/u.test(char);

/** Whether a word starts at `index`: after a separator, at a camelCase hump, or where letters meet digits. */
function isWordStart({ cased }: PreparedText, index: number): boolean {
  if (index === 0) return true;
  const previous = cased[index - 1];
  const current = cased[index];
  if (!isAlphanumeric(previous)) return true;
  if (isUpper(current) && !isUpper(previous)) return true;
  return isDigit(current) !== isDigit(previous);
}

/** Whether a word ends at `end`: at the end of the text, before a separator, or where a new word starts. */
function isWordEnd(text: PreparedText, end: number): boolean {
  return end >= text.cased.length || !isAlphanumeric(text.cased[end]) || isWordStart(text, end);
}

type TermMatch = { score: number; index: number };

/** The best place one term lands in a text, or `undefined` when it is not there. */
function matchTerm(text: PreparedText, term: string): TermMatch | undefined {
  if (text.folded === term) return { score: EXACT, index: 0 };

  let best: TermMatch | undefined;
  let index = text.folded.indexOf(term);
  while (index !== -1) {
    let score = INSIDE_WORD;
    if (isWordStart(text, index)) {
      const wholeWord = isWordEnd(text, index + term.length);
      if (index === 0) score = wholeWord ? TEXT_PREFIX + 0.05 : TEXT_PREFIX;
      else score = wholeWord ? WORD : WORD_PREFIX;
    }
    if (!best || score > best.score) best = { score, index };
    if (score >= TEXT_PREFIX) break;
    index = text.folded.indexOf(term, index + 1);
  }
  return best;
}

/** The typed words, folded the way texts are: lower-cased, accents removed. */
export function searchTerms(query: string): string[] {
  return prepare(query).folded.split(/\s+/).filter(Boolean);
}

/**
 * How well `text` answers `query`, from 0 (no match) to 1 (the text is the query).
 *
 * Every term must appear in the text or in a keyword. An empty query matches everything at 1.
 * The signature matches cmdk's `filter`, so it ranks a `Command` list as it is.
 */
export function scoreSearch(text: string, query: string, keywords: readonly string[] = []): number {
  const terms = searchTerms(query);
  if (terms.length === 0) return 1;

  const prepared = prepare(text);
  const preparedKeywords = keywords.map(prepare);
  let total = 0;
  let firstIndex = Number.POSITIVE_INFINITY;

  for (const term of terms) {
    const own = matchTerm(prepared, term);
    let score = own?.score ?? 0;
    if (own) firstIndex = Math.min(firstIndex, own.index);

    for (const keyword of preparedKeywords) {
      const match = matchTerm(keyword, term);
      if (match) score = Math.max(score, match.score * KEYWORD_WEIGHT);
    }

    if (score === 0) return 0;
    total += score;
  }

  const average = total / terms.length;
  // Found only through keywords: the lower tier, with no tie-break, so equal matches keep their order.
  if (!Number.isFinite(firstIndex)) return (1 - OWN_TEXT_TIER) * average;
  const position = firstIndex / (firstIndex + 20);
  const length = prepared.folded.length / (prepared.folded.length + 100);
  const ranked = average - POSITION_PENALTY * position - LENGTH_PENALTY * length;
  return OWN_TEXT_TIER + (1 - OWN_TEXT_TIER) * ranked;
}

/**
 * The items that answer `query`, in the order given: the same matching as {@link rankBySearch}, for a
 * list the user sorts (by name, by date) where the best match must not move ahead of that order.
 */
export function filterBySearch<T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string,
  toKeywords?: (item: T) => readonly string[],
): T[] {
  if (searchTerms(query).length === 0) return [...items];
  return items.filter(item => scoreSearch(toText(item), query, toKeywords?.(item)) > 0);
}

/**
 * The items that answer `query`, best match first. Items that score the same keep their order,
 * so a list sorted by name or date stays that way among equal matches.
 */
export function rankBySearch<T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string,
  toKeywords?: (item: T) => readonly string[],
): T[] {
  if (searchTerms(query).length === 0) return [...items];

  return items
    .map((item, order) => ({ item, order, score: scoreSearch(toText(item), query, toKeywords?.(item)) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map(entry => entry.item);
}
