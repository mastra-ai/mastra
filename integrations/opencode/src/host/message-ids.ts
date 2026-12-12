// Message ids at @opencode/plugin 2.5.1: `msg_` + 12 hex digits of time and counter + 14 random
// characters, so they sort by creation as strings (schema/src/identifier.ts).
// Fork copies are `<fork event id as msg_>_<seq>`; same-prefix copies compare by `seq`
// (core/src/session/projector.ts:220-256).
// Known limit: creation order is not history order for queued prompts, which keep their queue-time
// id (core/src/session/inbox.ts:133), or caller-supplied ids (core/src/session/session.ts:239,275).

const FORKED = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;

/** Negative when `a` was created first. */
export function compareMessageIds(a: string, b: string): number {
  const forkA = FORKED.exec(a);
  const forkB = FORKED.exec(b);
  if (forkA && forkB && forkA[1] === forkB[1]) return Number(forkA[2]) - Number(forkB[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}
