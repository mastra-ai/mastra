// Ordering of OpenCode message ids, at @opencode/plugin 2.5.1.
//
// A new row id is `msg_` plus `Identifier.ascending()`: twelve hex digits of the creation time in
// ms times 4096 plus a per-millisecond counter, then random characters
// (packages/schema/src/identifier.ts, `create`; packages/schema/src/session-message.ts, `ID`).
// Ids created by one server therefore sort by creation when compared as strings.
//
// A fork copies the parent's rows under `<fork event id as msg_...>_<seq>`
// (packages/core/src/session/projector.ts, `forkedID`). Those share one prefix and differ only in
// the decimal `seq`, which does not sort as a string (`_10` before `_9`), so two ids with the same
// prefix compare by that number.

const FORKED = /^(.*)_(\d+)$/;

/** Orders two OpenCode message ids by creation. Negative when `a` was created first. */
export function compareMessageIds(a: string, b: string): number {
  const forkA = FORKED.exec(a);
  const forkB = FORKED.exec(b);
  if (forkA && forkB && forkA[1] === forkB[1]) return Number(forkA[2]) - Number(forkB[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}
