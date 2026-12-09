/**
 * What one board view shows: for each phase of the board, the cards a reader lists and how many
 * match. The phases route answers with it, and the browser's tests run it in place of the server,
 * so it reads plain values only.
 */

import {
  BOARD_PERSON_FIELDS,
  hasEveryLabel,
  matchesPeople,
  matchesSourceFilters,
  matchesYesNo,
} from '@internal/factory-contract';
import { boardForWorkItem } from '../boards/semantics.js';
import type { BoardPhasesQuery, BoardPhasesResponse } from '../routes/contracts.js';
import type { Card } from '../storage/domains/work-items/base.js';
import { cardFacts } from './card-facts.js';
import { closingLinksIn } from './closing-pull-requests.js';
import { relatedCardsIn } from './list-related-cards.js';
import { matchesSearch, searchTerms } from './search-terms.js';

/** The board whose phases are read: its id and its phases in declaration order. */
export interface PhasesBoard {
  id: string;
  phases: readonly string[];
}

/** The view, as the phases route parses it. `cards` is the route's own: bodies are not computed here. */
export type BoardPhasesView = Omit<BoardPhasesQuery, 'cards'>;

export interface BoardPhases {
  /** The answer, without what only the route knows: session states and card bodies. */
  body: Pick<BoardPhasesResponse, 'phases' | 'item' | 'related' | 'relatedTotal' | 'boardTotal' | 'matchingTotal'>;
  /** Every card `body` names: the listed ones, the asked one, then the related ones. */
  named: Card[];
}

/** A card in one phase. */
interface Placed {
  card: Card;
  /** When the card last entered the phase; when it was created, for a card the phase holds without an entry. */
  at: string;
  /** Who made that entry. */
  by: string | undefined;
}

interface PhaseCards {
  phase: string;
  /** Latest entry first. */
  recent: Placed[];
  newest?: Placed[];
  oldest?: Placed[];
}

interface BoardIndex {
  /** The board's cards, each once. */
  cards: Card[];
  phases: PhaseCards[];
  /** A card once for each phase it is listed under beyond its first. */
  repeats: Card[];
}

// One index per list version and board: `listShared` returns the same array until a card changes.
const boardsByList = new WeakMap<readonly Card[], Map<string, BoardIndex>>();

/** The phases that list the card: each of the board's phases it is in, or the first one when it is in none. */
function cardPhases(card: Card, phases: readonly string[]): readonly string[] {
  const held = phases.filter(phase => card.stages.includes(phase));
  return held.length > 0 ? held : phases.slice(0, 1);
}

function placed(card: Card, phase: string): Placed {
  let latest: Card['stageHistory'][number] | undefined;
  for (const entry of card.stageHistory) {
    if (entry.stage === phase && (!latest || entry.enteredAt > latest.enteredAt)) latest = entry;
  }
  return { card, at: latest?.enteredAt ?? card.createdAt.toISOString(), by: latest?.by };
}

function descending(left: string, right: string): number {
  return left < right ? 1 : left > right ? -1 : 0;
}

// Cards that entered at the same instant keep one order on every read.
function byRecent(left: Placed, right: Placed): number {
  return descending(left.at, right.at) || descending(left.card.id, right.card.id);
}

function byCreation(direction: 1 | -1): (left: Placed, right: Placed) => number {
  return (left, right) =>
    direction * (left.card.createdAt.getTime() - right.card.createdAt.getTime()) ||
    descending(left.card.id, right.card.id);
}

function boardIndex(list: readonly Card[], board: PhasesBoard): BoardIndex {
  let boards = boardsByList.get(list);
  if (!boards) boardsByList.set(list, (boards = new Map()));
  // The phases are part of the key: an edited board keeps its id.
  const key = [board.id, ...board.phases].join('\n');
  let index = boards.get(key);
  if (index) return index;

  const byPhase = new Map(board.phases.map((phase): [string, Placed[]] => [phase, []]));
  const cards: Card[] = [];
  const repeats: Card[] = [];
  for (const card of list) {
    if (boardForWorkItem(card) !== board.id) continue;
    cards.push(card);
    cardPhases(card, board.phases).forEach((phase, nth) => {
      byPhase.get(phase)?.push(placed(card, phase));
      if (nth > 0) repeats.push(card);
    });
  }
  index = {
    cards,
    phases: [...byPhase].map(([phase, entries]) => ({ phase, recent: entries.sort(byRecent) })),
    repeats,
  };
  boards.set(key, index);
  return index;
}

function ordered(held: PhaseCards, sort: BoardPhasesView['sort']): readonly Placed[] {
  if (sort === 'created-newest') return (held.newest ??= held.recent.toSorted(byCreation(-1)));
  if (sort === 'created-oldest') return (held.oldest ??= held.recent.toSorted(byCreation(1)));
  return held.recent;
}

/** Whether the view's search and filters keep a card; undefined when the view has none. */
function viewMatcher(view: BoardPhasesView, list: readonly Card[]): ((card: Card) => boolean) | undefined {
  const terms = searchTerms(view.q ?? '');
  const bySource = view.source.size > 0 || view.linearProject.size > 0;
  const byLabel = view.label.size > 0;
  const byPeople = BOARD_PERSON_FIELDS.some(field => view[field].size > 0);
  const byPullRequest = view.pullRequest.size > 0 || view.trust.size > 0;
  const byRepository = view.repository.size > 0;
  if (terms.length === 0 && !bySource && !byLabel && !byPeople && !byPullRequest && !byRepository) return undefined;
  const closing = closingLinksIn(list);
  return card => {
    const facts = cardFacts(card);
    return (
      matchesSearch(closing.search(card), terms) &&
      (!bySource || matchesSourceFilters({ ...facts, hasPullRequest: closing.hasPullRequest(card) }, view)) &&
      (!byLabel || hasEveryLabel(facts.labels, view.label)) &&
      (!byPeople || matchesPeople(facts.relations, view)) &&
      matchesYesNo(view.pullRequest, 'with', 'without', closing.hasPullRequest(card)) &&
      matchesYesNo(view.trust, 'trusted', 'untrusted', facts.trusted) &&
      (!byRepository || [...closing.pullRequestRepositoryIds(card)].some(id => view.repository.has(id)))
    );
  };
}

const EVERY_CARD: ReadonlyArray<(entry: Placed) => boolean> = [() => true];

/**
 * The phases of `board` as `view` shows them to `userId`, read from the project's whole `list`.
 * A window for a phase the board does not have deepens nothing: a reader may still hold a
 * phase deeper after the board lost that phase, and keeps its board. `version` names the body the
 * caller sends for a card: the caller knows that body, this module does not.
 */
export function boardPhases(
  list: readonly Card[],
  board: PhasesBoard,
  view: BoardPhasesView,
  userId: string,
  version: (card: Card) => string,
): BoardPhases {
  const stamp = (card: Card) => ({ id: card.id, version: version(card) });
  const index = boardIndex(list, board);
  const matches = viewMatcher(view, list);
  // `recent-mine` is `recent` read twice: the cards the reader last moved here, then the others.
  const passes =
    view.sort === 'recent-mine'
      ? [(entry: Placed) => entry.by === userId, (entry: Placed) => entry.by !== userId]
      : EVERY_CARD;
  const item = view.item === undefined ? undefined : index.cards.find(card => card.id === view.item);
  const shown = item && (!matches || matches(item)) ? cardPhases(item, board.phases) : [];
  const places: Array<{ phase: string; position: number }> = [];

  const listed = new Set<Card>();
  let matchingTotal = 0;
  const phases = index.phases.map(held => {
    const all = ordered(held, view.sort);
    const size = view.window.get(held.phase) ?? view.limit;
    // The asked card is found, not listed down to: the answer is no larger for a card that lies deep.
    let sought = shown.includes(held.phase) ? item : undefined;
    const cards: Card[] = [];
    let total = 0;
    scan: for (const pass of passes) {
      for (const entry of all) {
        if (!pass(entry) || (matches && !matches(entry.card))) continue;
        if (entry.card === sought) {
          places.push({ phase: held.phase, position: total });
          sought = undefined;
        }
        total += 1;
        if (cards.length < size) {
          cards.push(entry.card);
          listed.add(entry.card);
        } else if (!matches && !sought) {
          // Nothing is filtered out, so the rest need not be read to count them.
          break scan;
        }
      }
    }
    if (!matches) total = all.length;
    matchingTotal += total;
    return { phase: held.phase, total, cards: cards.map(stamp) };
  });
  for (const card of index.repeats) {
    if (!matches || matches(card)) matchingTotal -= 1;
  }
  // Its body is the reader's to show whether or not a phase lists it.
  if (item) listed.add(item);

  const relatedTo = relatedCardsIn(list);
  const related = new Set<Card>();
  const everyRelated = new Set<Card>();
  for (const card of listed) {
    // One card may be the parent of thousands: each names its first `limit`, and the total counts the rest.
    let named = 0;
    for (const other of relatedTo(card)) {
      if (listed.has(other)) continue;
      everyRelated.add(other);
      if (named < view.limit) {
        related.add(other);
        named += 1;
      }
    }
  }
  return {
    body: {
      phases,
      ...(item ? { item: { ...stamp(item), places } } : {}),
      related: [...related].map(stamp),
      relatedTotal: everyRelated.size,
      boardTotal: index.cards.length,
      matchingTotal,
    },
    named: [...listed, ...related],
  };
}
