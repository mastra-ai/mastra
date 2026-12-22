import { estimateTokenCount, sliceByTokens } from 'tokenx';
import { MAX_KNOWLEDGE_PAGE_LIST_LIMIT, knowledgeScopeReadable } from '../storage/domains/knowledge';
import type { KnowledgeListedPin, KnowledgePage } from '../storage/domains/knowledge';
import { knowledgePinTarget, knowledgeScopeAddress } from './declarations';
import type { CompiledKnowledgeScopes, KnowledgePinnedList } from './declarations';
import { knowledgePageRefs } from './page-refs';
import { listKnowledgeTree } from './page-tools';
import type { KnowledgeRun } from './run';

export const PINNED_KNOWLEDGE_STATE_ID = 'knowledge';

export const PINNED_SNAPSHOT_TAG = 'pinned-knowledge';
export const PINNED_DELTA_TAG = 'pinned-knowledge-update';

export const DEFAULT_MAX_PINS = 20;
export const DEFAULT_PINNED_MAX_TOKENS = 500;
export const MIN_PIN_EXCERPT_TOKENS = 50;

export const PIN_TRUNCATION_MARKER = '[truncated — knowledge_read for the rest]';
/** The marker for runs without `knowledge_read`, which can't open the rest. */
export const PIN_EXCERPT_MARKER = '[truncated]';
/** Entry id of the line listing stored pins that didn't fit the budget. */
export const PIN_OVERFLOW_ID = 'overflow';
/** Most stored pins the overflow line names; the rest are counted. */
export const OVERFLOW_NAMES = 10;

export interface PinEntry {
  id: string;
  /** What the model reads; the only field in the prompt and the cache key. */
  text: string;
  /** The page's name, for display. Left off the overflow entry. */
  name?: string;
  /** The address of the page's home scope, e.g. `policy:acme`, for display. Left off the overflow entry. */
  scope?: string;
}

export interface PinBudget {
  maxPins: number;
  maxTokens: number;
}

/** A config pin with `$params` bound from the held principal: scope address, key path, and depth for a listing. */
interface BoundPin {
  address: string;
  path: string[];
  depth?: number;
}

function bindConfigPin(entry: string | KnowledgePinnedList, params: Record<string, string>): BoundPin | null {
  const parsed = knowledgePinTarget(entry);
  if (!parsed) return null;
  try {
    return { ...parsed, address: knowledgeScopeAddress(parsed.scope, params) };
  } catch {
    return null;
  }
}

/** Prefix of a pinned listing's entry id; the rest is the listed page's id. */
export const PIN_LIST_ID_PREFIX = 'list:';

/** A pinned listing, resolved for this run. */
interface PinnedListing {
  origin: KnowledgePage;
  depth: number;
  /** `- <ref> — <name> (<n> children)` per entry, indented by depth, in tree order. */
  lines: Array<{ text: string; depth: number }>;
  /** Entries the walk left out, beyond the lines fetched. */
  more: boolean;
}

/** Fewest tokens a listing line costs (`- a#b — B`): how many entries a token budget could hold. */
const LISTING_LINE_MIN_TOKENS = 5;
/** Most entries one listing walk fetches, however large the budget, to bound store calls per turn. */
const LISTING_MAX_ENTRIES = 1_000;

/** Walks the tree for as many entries as `maxTokens` could hold; rendering then fills it level by level. */
async function resolveListing(
  run: KnowledgeRun,
  origin: KnowledgePage,
  depth: number,
  maxTokens: number,
): Promise<PinnedListing> {
  const limit = Math.min(Math.max(Math.ceil(maxTokens / LISTING_LINE_MIN_TOKENS), 1), LISTING_MAX_ENTRIES);
  const listing = await listKnowledgeTree(run, { origin, depth, limit });
  const lines = listing.entries.map(entry => ({
    depth: entry.depth,
    text: `${'  '.repeat(entry.depth - 1)}- ${entry.ref} — ${entry.name}${entry.children ? ` (${entry.children} ${entry.children === 1 ? 'child' : 'children'})` : ''}`,
  }));
  return { origin, depth, lines, more: Boolean(listing.nextCursor) || listing.truncated };
}

/**
 * Fills `maxTokens` a level at a time: every depth-1 line that fits, then depth 2, and so on, stopping
 * at the first line that doesn't fit. Lines print in tree order, so each child
 * still sits under its parent; a cut ends with a pointer to knowledge_list when the run has it.
 */
function renderListing(listing: PinnedListing, ref: string, maxTokens: number, read: boolean): string {
  const head = `Pages under ${listing.origin.name} (${ref}, depth ${listing.depth}):`;
  if (listing.lines.length === 0) return `${head} none.`;
  const tail = (left: number) =>
    `…${left > 0 && !listing.more ? `and ${left} more` : 'and more'}${read ? `; knowledge_list from: "${ref}"` : ''}`;
  const all = [head, ...listing.lines.map(line => line.text), ...(listing.more ? [tail(0)] : [])].join('\n');
  if (estimateTokenCount(all) <= maxTokens) return all;
  // Tree order filtered to one depth is that level's order, so a stable sort by depth is breadth-first.
  const levelOrder = listing.lines.map((line, index) => ({ ...line, index })).sort((a, b) => a.depth - b.depth);
  const shown = new Set<number>();
  let used = estimateTokenCount(head) + estimateTokenCount(tail(listing.lines.length)) + 2;
  for (const line of levelOrder) {
    const cost = estimateTokenCount(line.text) + 1;
    if (used + cost > maxTokens) break;
    shown.add(line.index);
    used += cost;
  }
  const kept = listing.lines.filter((_, index) => shown.has(index)).map(line => line.text);
  const pointer = tail(listing.lines.length - kept.length);
  if (!kept.length && estimateTokenCount(`${head}\n${pointer}`) > maxTokens) return pointer;
  return [head, ...kept, pointer].join('\n');
}

/** What a pinned entry says about its page besides the body: where to read it, and how many notes it has. */
interface PinLabel {
  /** `<scope>#<key path>` when every page on the way up has a key, else the page id. */
  ref: string;
  /** Undefined when the adapter can't count notes; the entry then goes out without a count. */
  notes?: number;
}

function render(page: KnowledgePage, label: PinLabel, maxTokens: number, read: boolean): string {
  const notes =
    label.notes === undefined
      ? ''
      : label.notes === 0
        ? ', no notes'
        : label.notes === 1
          ? ', 1 note'
          : `, ${label.notes} notes`;
  const header = `${page.name} (${label.ref}, v${page.version}${notes}): `;
  const text = header + page.body!.trim();
  if (estimateTokenCount(text) <= maxTokens) return text;
  const marker = read ? PIN_TRUNCATION_MARKER : PIN_EXCERPT_MARKER;
  const room = Math.max(maxTokens - estimateTokenCount(marker) - 1, 1);
  // A long name or key path must not turn the excerpt into a label with no body.
  const ref = estimateTokenCount(`(${label.ref}): `) + 8 <= room ? label.ref : page.id;
  const suffix = estimateTokenCount(`(${ref}): `) + 8 <= room ? `(${ref}): ` : '';
  const nameRoom = Math.max(0, Math.min(Math.floor(room / 3), room - estimateTokenCount(suffix) - 9));
  const excerpt =
    estimateTokenCount(header) + 8 <= room
      ? text
      : `${sliceByTokens(page.name, 0, nameRoom)} ${suffix}${page.body!.trim()}`;
  return `${sliceByTokens(excerpt, 0, room).trimEnd()} ${marker}`;
}

/** The run's principals grouped by `pinnedContextPriority`, highest first. */
function priorityTiers(compiled: CompiledKnowledgeScopes, principals: string[]): string[][] {
  const tiers = new Map<number, string[]>();
  for (const address of principals) {
    const match = compiled.match(address);
    if (!match) continue;
    const priority = match.concrete?.pinnedContextPriority ?? match.compiled.declaration.pinnedContextPriority ?? 0;
    tiers.set(priority, [...(tiers.get(priority) ?? []), address]);
  }
  return [...tiers.entries()].sort(([a], [b]) => b - a).map(([, addresses]) => addresses);
}

async function configPins(
  run: KnowledgeRun,
  maxTokens: number,
): Promise<{ pages: KnowledgePage[]; listings: PinnedListing[] }> {
  const bound: BoundPin[] = [];
  for (const principal of run.principals) {
    const match = run.runtime.compiled.match(principal);
    if (!match) continue;
    for (const entry of [
      ...(match.compiled.declaration.pinnedContext ?? []),
      ...(match.concrete?.pinnedContext ?? []),
    ]) {
      const pin = bindConfigPin(entry, match.params);
      if (pin) bound.push(pin);
    }
  }
  if (bound.length === 0) return { pages: [], listings: [] };
  const scopes = await run.storage.getScopesByAddress([...new Set(bound.map(pin => pin.address))]);
  const scopeOf = new Map(scopes.map(scope => [scope.address, scope]));
  // Resolved by path every run: a path with no page (not created yet, moved, deleted) delivers nothing.
  const lookups = bound.flatMap(pin => {
    const scope = scopeOf.get(pin.address);
    return scope && pin.path.length > 0 ? [{ scopeId: scope.id, path: pin.path }] : [];
  });
  const found =
    lookups.length === 0
      ? []
      : run.storage.getPagesAtPaths
        ? await run.storage.getPagesAtPaths({ lookups, read: run.read })
        : await Promise.all(lookups.map(lookup => run.storage.getPageByPath({ ...lookup, read: run.read })));
  let next = 0;
  const pages = new Map<string, KnowledgePage>();
  const listings = new Map<string, PinnedListing>();
  for (const pin of bound) {
    const scope = scopeOf.get(pin.address);
    if (!scope) continue;
    const page = pin.path.length === 0 ? (knowledgeScopeReadable(scope, run.read) ? scope : null) : found[next++];
    if (!page || page.deletedAt) continue;
    if (pin.depth === undefined) pages.set(page.id, page);
    else if ((listings.get(page.id)?.depth ?? 0) < pin.depth) {
      listings.set(page.id, await resolveListing(run, page, pin.depth, maxTokens));
    }
  }
  return { pages: [...pages.values()], listings: [...listings.values()] };
}

/**
 * Stored pins in delivery order, at most `want`: the run's principals tier by tier from the highest
 * `pinnedContextPriority` (a pin ranks by its best audience entry), newest first within a tier. Also returns how
 * many stored pins the run could receive in all.
 */
async function rankedStoredPins(
  run: KnowledgeRun,
  excludePageIds: string[],
  want: number,
): Promise<{ pins: KnowledgeListedPin[]; total: number }> {
  const tiers = priorityTiers(run.runtime.compiled, run.principals);
  const base = { read: run.read, withBody: true, excludePageIds } as const;
  if (tiers.length === 0) return { pins: [], total: 0 };
  if (run.storage.listPinsByTier && want <= MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    const ranked = await run.storage.listPinsByTier({ ...base, tiers, limit: want, count: true });
    // A store that lists without a total still gets one, from a count over every principal.
    const total =
      ranked.total ??
      (await run.storage.listPins({ ...base, audience: run.principals, limit: 1, count: true })).total ??
      0;
    return { pins: ranked.pins, total };
  }
  const pins: KnowledgeListedPin[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  for (const audience of tiers) {
    let cursor: string | undefined;
    do {
      const result = await run.storage.listPins({
        ...base,
        audience,
        cursor,
        limit: want - pins.length,
        count: tiers.length === 1 && cursor === undefined,
      });
      if (result.total !== undefined) total = result.total;
      for (const pin of result.pins) {
        if (seen.has(pin.id)) continue;
        seen.add(pin.id);
        pins.push(pin);
      }
      cursor = result.nextCursor;
    } while (cursor && pins.length < want);
    if (pins.length >= want) break;
  }
  if (total === undefined) {
    total = (await run.storage.listPins({ ...base, audience: run.principals, limit: 1, count: true })).total ?? 0;
  }
  return { pins, total };
}

function overflowLine(names: string[], more: number, read: boolean): string {
  const listed = names.join(', ');
  const rest = more > 0 ? `${listed ? `${listed}, ` : ''}…and ${more} more` : listed;
  return `Also pinned${read ? ' (open with knowledge_read)' : ''}: ${rest}`;
}

/**
 * The pinned pages a run receives, rendered: config pins first (always delivered), then
 * stored pins by `pinnedContextPriority` and recency while the
 * pin and token budgets last, then one line naming up to ten stored pins that didn't fit and counting
 * the rest. The line counts against the token budget. Only pages the run can read and that have a body
 * are delivered. A run costs a fixed handful of store calls however many pins exist.
 */
/** `read` is whether the run has `knowledge_read` and `knowledge_list`; without them no entry names either. */
export async function knowledgeDeliveredPins(run: KnowledgeRun, budget: PinBudget, read: boolean): Promise<PinEntry[]> {
  // Store calls per turn: one listPinsByTier with its count (plus one listPins count if the store returns no
  // total; on stores without it, or above 100 wanted pins, one listPins per pinnedContextPriority tier the run
  // holds plus one count), one getPages for pin pages, one countNotes, and one
  // getPages per page-tree level above the pinned pages, plus the config-pin lookups (one getScopesByAddress and
  // one getPagesAtPaths, or one getPageByPath per path without it) and one tree walk per pinned listing; never
  // one per page pin.
  const configPinned = await configPins(run, budget.maxTokens);
  const configured = configPinned.pages.filter(page => page.body?.trim());
  const listings = configPinned.listings;

  const slots = Math.max(budget.maxPins - configured.length - listings.length, 0);
  const ranked = await rankedStoredPins(
    run,
    configured.map(page => page.id),
    slots + OVERFLOW_NAMES,
  );
  // A stored listing of a page config already lists is delivered once, as the config listing.
  const configListed = new Set(listings.map(listing => listing.origin.id));
  const pins = ranked.pins.filter(pin => !(pin.kind === 'list' && configListed.has(pin.pageId)));
  const total = ranked.total - (ranked.pins.length - pins.length);
  const slotPins = pins.slice(0, slots);
  const pages = new Map(
    (await run.storage.getPages({ ids: [...new Set(slotPins.map(pin => pin.pageId))], read: run.read })).map(page => [
      page.id,
      page,
    ]),
  );
  // One tree walk per stored listing, as for config listings.
  const storedListings = new Map<string, PinnedListing>();
  for (const pin of slotPins) {
    const page = pages.get(pin.pageId);
    if (pin.kind === 'list' && page)
      storedListings.set(pin.id, await resolveListing(run, page, pin.depth ?? 1, budget.maxTokens));
  }
  const pinnedPages = slotPins.flatMap(pin => {
    // A store from before pin kinds returns no kind: those are page pins.
    const page = pin.kind !== 'list' ? pages.get(pin.pageId) : undefined;
    return page ? [page] : [];
  });
  const { labels, scopes } = await pinLabels(run, [...configured, ...pinnedPages]);
  const labelOf = (page: KnowledgePage) => labels.get(page.id)!;
  const allListings = [...listings, ...storedListings.values()];
  const listingRefs = allListings.length
    ? (
        await knowledgePageRefs(
          run.storage,
          run.read,
          allListings.map(listing => listing.origin),
        )
      ).refs
    : new Map<string, string>();
  for (const listing of allListings) {
    if (!listing.origin.isScope) continue;
    const scope = listing.origin.address;
    if (scope) listingRefs.set(listing.origin.id, scope);
  }
  const listingRef = (listing: PinnedListing) => listingRefs.get(listing.origin.id) ?? listing.origin.id;

  const pagePin = (page: KnowledgePage) => ({
    id: page.id,
    render: (room: number) => render(page, labelOf(page), room, read),
  });
  const listPin = (listing: PinnedListing) => ({
    id: `${PIN_LIST_ID_PREFIX}${listing.origin.id}`,
    render: (room: number) => renderListing(listing, listingRef(listing), room, read),
  });
  const candidates = [...configured.map(pagePin), ...listings.map(listPin)];
  const selected: KnowledgeListedPin[] = [];
  for (const pin of slotPins) {
    const page = pages.get(pin.pageId);
    const listing = storedListings.get(pin.id);
    if (!page || (pin.kind === 'list' && !listing)) continue;
    selected.push(pin);
    candidates.push(listing ? listPin(listing) : pagePin(page));
  }

  // Admit a ranked prefix at excerpt size. Reserve the count first, then name as many
  // omitted pins as fit. A summary must never evict the last useful excerpt.
  const sizes = candidates.map(pin => estimateTokenCount(pin.render(Infinity)));
  // Use the same useful excerpt size as the config overcommit warning.
  const minimum = (size: number) => Math.min(size, MIN_PIN_EXCERPT_TOKENS);
  const configCount = configured.length + listings.length;
  const configSize = sizes.slice(0, configCount).reduce((sum, size) => sum + size, 0);
  // Admit stored pins against spare room only when the configured instructions fit.
  const keepConfig = configSize <= budget.maxTokens;
  const reservation = (size: number, index: number) => (keepConfig && index < configCount ? size : minimum(size));
  let reserved = sizes.reduce((sum, size, index) => sum + reservation(size, index), 0);
  const omitted = () => total - selected.length;
  // When listings rank ahead of all page pins, keep room for the first body too.
  const firstBody = selected.find(pin => pin.kind !== 'list');
  while (
    selected.length > (keepConfig && configured.length ? 0 : 1) &&
    reserved + (omitted() ? estimateTokenCount(overflowLine([], omitted(), read)) : 0) > budget.maxTokens
  ) {
    const index = selected.length - (selected.length > 1 && selected.at(-1) === firstBody ? 2 : 1);
    const offset = candidates.length - selected.length + index;
    reserved -= minimum(sizes.splice(offset, 1)[0]!);
    candidates.splice(offset, 1);
    selected.splice(index, 1);
  }
  let remaining = Math.max(0, budget.maxTokens);
  let overflow = '';
  if (omitted()) {
    const delivered = new Set(selected);
    const names = pins
      .filter(pin => !delivered.has(pin))
      .slice(0, OVERFLOW_NAMES)
      .map(pin => (pin.kind === 'list' ? `${pin.pageName} (listing)` : pin.pageName));
    do {
      const line = overflowLine(names, omitted() - names.length, read);
      if (estimateTokenCount(line) <= remaining - reserved) {
        overflow = line;
        remaining -= estimateTokenCount(line);
        break;
      }
    } while (names.pop() !== undefined);
    if (!overflow) {
      const count = `${omitted()} more pinned`;
      const cost = estimateTokenCount(count);
      if (remaining >= cost) {
        overflow = count;
        remaining -= cost;
      }
    }
  }

  // Give spare space to higher-ranked pins. Only split evenly if even the
  // minimum reservations exceed the budget, e.g. too many configured pins.
  const entries: PinEntry[] = [];
  for (const [i, pin] of candidates.entries()) {
    const overcommitted = reserved > remaining;
    reserved -= reservation(sizes[i]!, i);
    const room = overcommitted ? Math.floor(remaining / (candidates.length - i)) : remaining - reserved;
    let text = pin.render(room);
    // Even a single listing line can exceed its share. Recheck token estimates after slicing.
    for (let cap = room; estimateTokenCount(text) > room; cap--) text = sliceByTokens(text, 0, cap);
    entries[i] = { id: pin.id, text };
    remaining -= estimateTokenCount(text);
  }
  const byId = new Map([...configured, ...pinnedPages].map(page => [page.id, page]));
  for (const listing of allListings) byId.set(`${PIN_LIST_ID_PREFIX}${listing.origin.id}`, listing.origin);
  for (const entry of entries) {
    const page = byId.get(entry.id)!;
    entry.name = page.name;
    const scope = scopes.get(page.scopeId);
    if (scope) entry.scope = scope;
  }
  if (overflow) entries.push({ id: PIN_OVERFLOW_ID, text: overflow });
  return entries;
}

/**
 * Each page's ref and visible note count, plus the address of every home scope reached. Walks the page
 * tree up one level per store call for all the pages together, so the cost is the tree depth, not the
 * pin count.
 */
async function pinLabels(
  run: KnowledgeRun,
  pages: KnowledgePage[],
): Promise<{ labels: Map<string, PinLabel>; scopes: Map<string, string> }> {
  const labels = new Map<string, PinLabel>();
  if (pages.length === 0) return { labels, scopes: new Map() };
  // An adapter older than countNotes (or a failing count) must not cost the pins themselves.
  const counts = run.storage
    .countNotes({ pageIds: pages.map(page => page.id), read: run.read })
    .catch((): Record<string, number> | undefined => undefined);
  const [noteCounts, { refs, scopes }] = await Promise.all([counts, knowledgePageRefs(run.storage, run.read, pages)]);
  for (const page of pages) {
    labels.set(page.id, { ref: refs.get(page.id)!, notes: noteCounts ? (noteCounts[page.id] ?? 0) : undefined });
  }
  return { labels, scopes };
}
