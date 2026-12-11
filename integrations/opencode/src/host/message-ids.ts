// Ordering of OpenCode message ids, at @opencode/plugin 2.5.1.
//
// A new row id is `msg_` plus `Identifier.ascending()`: twelve hex digits of the creation time in
// ms times 4096 plus a per-millisecond counter, then fourteen random characters from
// [0-9A-Za-z] (packages/schema/src/identifier.ts, `create`; packages/schema/src/session-message.ts,
// `ID`). Ids created by one server therefore sort by creation when compared as strings.
//
// A fork copies the parent's rows under `forkedID(seq)`, which is the fork event id with `evt_`
// replaced by `msg_`, then `_` and the row's decimal `seq`
// (packages/core/src/session/projector.ts lines 220-256; event ids are `evt_` plus
// `ascending()`, packages/schema/src/event.ts). Copies of one fork share that prefix and differ
// only in `seq`, which does not sort as a string (`_10` before `_9`), so two ids with the same
// prefix compare by the number.
//
// The order is creation order, which is not always history order: a queued prompt keeps the id it
// got when queued (packages/core/src/session/inbox.ts line 133), and a caller may supply its own id
// (packages/core/src/session/session.ts lines 239 and 275).

/** A fork copy: an ascending id followed by `_<seq>`. Ordinary ids contain no second underscore. */
const FORKED = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;

/** Orders two OpenCode message ids by creation. Negative when `a` was created first. */
export function compareMessageIds(a: string, b: string): number {
  const forkA = FORKED.exec(a);
  const forkB = FORKED.exec(b);
  if (forkA && forkB && forkA[1] === forkB[1]) return Number(forkA[2]) - Number(forkB[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}
