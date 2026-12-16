/**
 * When a project's cards were created and completed since an instant: what the draft page's
 * activity band plots, so the page never downloads the board to count them.
 */

import type { z } from 'zod';

import type { BoardRegistry } from '../boards/index.js';
import { boardForWorkItem, closingPhases } from '../boards/index.js';
import type { Card } from '../storage/domains/work-items/base.js';
import type { workItemActivityResponseSchema } from './contracts.js';

export type WorkItemActivity = z.infer<typeof workItemActivityResponseSchema>;

/** When the card last entered its board's completed phase, if it sits there now. */
function doneAt(card: Card, boards: BoardRegistry): string | undefined {
  const board = boards.get(boardForWorkItem(card));
  const completed = board ? closingPhases(board).completed : undefined;
  if (completed === undefined || !card.stages.includes(completed)) return undefined;
  return card.stageHistory.findLast(entry => entry.stage === completed)?.enteredAt;
}

type Bucket = NonNullable<WorkItemActivity['buckets']>[number];

function countActivity(buckets: Bucket[], time: number, kind: 'cameIn' | 'shipped') {
  const first = buckets[0];
  if (!first || time < first.start) return;
  const bucket = buckets.findLast(bucket => bucket.start <= time);
  if (bucket) bucket[kind] += 1;
}

export function workItemActivity(
  cards: readonly Card[],
  boards: BoardRegistry,
  since: number,
  starts?: readonly number[],
  runs?: number[] | null,
): WorkItemActivity {
  if (starts && runs !== undefined) {
    const buckets = starts.map((start, index) => ({ start, cameIn: 0, shipped: 0, ran: runs?.[index] ?? null }));
    for (const card of cards) {
      countActivity(buckets, card.createdAt.getTime(), 'cameIn');
      const done = doneAt(card, boards);
      if (done !== undefined) countActivity(buckets, Date.parse(done), 'shipped');
    }
    return { total: cards.length, createdAt: [], doneAt: [], buckets };
  }

  const activity: WorkItemActivity = { total: cards.length, createdAt: [], doneAt: [] };
  for (const card of cards) {
    if (card.createdAt.getTime() >= since) activity.createdAt.push(card.createdAt.toISOString());
    const done = doneAt(card, boards);
    if (done !== undefined && Date.parse(done) >= since) activity.doneAt.push(done);
  }
  return activity;
}
