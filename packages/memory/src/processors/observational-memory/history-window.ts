import type { MastraDBMessage } from '@mastra/core/agent';
import type { MemoryStorage, ObservationalMemoryRecord } from '@mastra/core/storage';

import { compareMessageTuples } from '../../branching/lineage';
import type { TokenCounter } from './token-counter';

const WINDOW_PAGE_SIZE = 50;

/** A message whose parts are all OM lifecycle markers carries nothing to observe. */
function isMarkerOnly(message: MastraDBMessage): boolean {
  const parts = message.content?.parts ?? [];
  return parts.length > 0 && parts.every(part => String((part as { type?: string }).type ?? '').startsWith('data-om-'));
}

export interface HistoryWindowOptions {
  tokenCounter: TokenCounter;
  /** Stop once the kept messages reach this many tokens. */
  windowTokens: number;
  /**
   * When Observational Memory started on the thread. Messages saved from then on belong to the
   * live conversation: they are kept and not counted, so only older history is bounded.
   */
  liveSince?: Date;
  /** Messages OM never observes; they are dropped and not counted. */
  skip: (message: MastraDBMessage) => boolean;
}

// The opening message can predate the record. It must not consume the old-history budget on retries.
export function getLiveSince(record: ObservationalMemoryRecord): Date {
  const start = record.config?.liveSince;
  const createdAt = new Date(record.createdAt);
  return typeof start === 'number' && new Date(start) < createdAt ? new Date(start) : createdAt;
}

function countsTowardWindow(message: MastraDBMessage, options: HistoryWindowOptions): boolean {
  return !options.liveSince || new Date(message.createdAt) < new Date(options.liveSince);
}

export interface HistoryWindowPage {
  messages: MastraDBMessage[];
  hasMore?: boolean;
}

/**
 * Read pages newest-first until the kept messages reach about `windowTokens`, and return them
 * oldest-first. The budget is a soft target: the message that crosses it is kept, so a window
 * that reaches the observation threshold is observed on the same turn. Messages are counted
 * the same way the threshold counts them. Offset pages can repeat a row when timestamps tie
 * or rows arrive during the read, so rows are deduplicated by ID.
 */
export async function readNewestWindow(
  options: HistoryWindowOptions,
  fetchPage: (page: number, perPage: number) => Promise<HistoryWindowPage>,
): Promise<MastraDBMessage[]> {
  const seen = new Set<string>();
  const window: MastraDBMessage[] = [];
  let tokens = 0;
  for (let page = 0; ; page++) {
    const { messages: rows, hasMore } = await fetchPage(page, WINDOW_PAGE_SIZE);
    for (const row of [...rows].sort((a, b) => compareMessageTuples(b, a))) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (options.skip(row) || isMarkerOnly(row)) continue;
      window.push(row);
      if (!countsTowardWindow(row, options)) continue;
      tokens += await options.tokenCounter.countMessageAsync(row);
      if (tokens >= options.windowTokens) return window.reverse();
    }
    // A store can return a short page before the end (it drops system rows after the
    // LIMIT), so only its own end-of-results signal or an empty page stops the read.
    if (hasMore === false || rows.length === 0) return window.reverse();
  }
}

/** Newest messages of one thread, read backwards until they reach the window budget. */
export function readThreadWindow(
  storage: MemoryStorage,
  threadId: string,
  resourceId: string | undefined,
  options: HistoryWindowOptions,
): Promise<MastraDBMessage[]> {
  return readNewestWindow(options, (page, perPage) =>
    storage.listMessages({
      threadId,
      ...(resourceId ? { resourceId } : {}),
      page,
      perPage,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    }),
  );
}

/** Keep the newest messages of an oldest-first list until they reach the window budget. */
export async function trimToNewestWindow(
  messages: MastraDBMessage[],
  options: HistoryWindowOptions,
): Promise<MastraDBMessage[]> {
  const kept = messages.filter(message => !options.skip(message) && !isMarkerOnly(message));
  let tokens = 0;
  for (let index = kept.length - 1; index >= 0; index--) {
    if (!countsTowardWindow(kept[index]!, options)) continue;
    tokens += await options.tokenCounter.countMessageAsync(kept[index]!);
    if (tokens >= options.windowTokens) return kept.slice(index);
  }
  return kept;
}
