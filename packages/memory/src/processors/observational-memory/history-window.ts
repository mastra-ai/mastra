import type { MastraDBMessage } from '@mastra/core/agent';
import type { MemoryStorage } from '@mastra/core/storage';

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
  /** Messages OM never observes; they are dropped and not counted. */
  skip: (message: MastraDBMessage) => boolean;
}

/**
 * Read pages newest-first until the kept messages reach `windowTokens`, and return them
 * oldest-first. The message that crosses the budget is kept, so a window that reaches the
 * observation threshold is observed on the same turn. Offset pages can repeat a row when
 * timestamps tie or rows arrive during the read, so rows are deduplicated by ID.
 */
export async function readNewestWindow(
  options: HistoryWindowOptions,
  fetchPage: (page: number, perPage: number) => Promise<MastraDBMessage[]>,
): Promise<MastraDBMessage[]> {
  const seen = new Set<string>();
  const window: MastraDBMessage[] = [];
  let tokens = 0;
  for (let page = 0; ; page++) {
    const rows = await fetchPage(page, WINDOW_PAGE_SIZE);
    for (const row of [...rows].sort((a, b) => compareMessageTuples(b, a))) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (options.skip(row) || isMarkerOnly(row)) continue;
      window.push(row);
      tokens += options.tokenCounter.countMessage(row);
      if (tokens >= options.windowTokens) return window.reverse();
    }
    if (rows.length < WINDOW_PAGE_SIZE) return window.reverse();
  }
}

/** Newest messages of one thread, read backwards until they reach the window budget. */
export function readThreadWindow(
  storage: MemoryStorage,
  threadId: string,
  resourceId: string | undefined,
  options: HistoryWindowOptions,
): Promise<MastraDBMessage[]> {
  return readNewestWindow(options, async (page, perPage) => {
    const result = await storage.listMessages({
      threadId,
      ...(resourceId ? { resourceId } : {}),
      page,
      perPage,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });
    return result.messages;
  });
}

/** Keep the newest messages of an oldest-first list until they reach the window budget. */
export function trimToNewestWindow(messages: MastraDBMessage[], options: HistoryWindowOptions): MastraDBMessage[] {
  const kept = messages.filter(message => !options.skip(message) && !isMarkerOnly(message));
  let tokens = 0;
  for (let index = kept.length - 1; index >= 0; index--) {
    tokens += options.tokenCounter.countMessage(kept[index]!);
    if (tokens >= options.windowTokens) return kept.slice(index);
  }
  return kept;
}
