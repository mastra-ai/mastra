// OpenCode reverts (@opencode/plugin 2.5.1):
// - A commit deletes every row whose `seq` is at or after the boundary row's, which can be any row
//   type; by the time `session.revert.committed` arrives they are gone
//   (packages/core/src/session/projector.ts, packages/core/src/session/revert.ts).
// - Id order misses a prompt queued before the boundary and delivered after it
//   (packages/core/src/session/inbox.ts) and caller-supplied ids (packages/core/src/session/session.ts).
//   The id-order fallback keeps such rows in the mirror.

export {};
