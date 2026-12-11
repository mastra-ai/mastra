// How OpenCode commits a revert, at @opencode/plugin 2.5.1.
//
// `session.revert.committed` names the boundary row `to`, staged earlier by `SessionRevert.stage`
// (packages/core/src/session/revert.ts). The projector deletes every row of the session whose
// `seq` is at or after the boundary's (packages/core/src/session/projector.ts lines 1192-1230).
// The boundary can be any row: a compaction, a model, agent or location switch, an idle marker or
// an empty user row, none of which become a unit in the hook list. Once the event arrives the rows
// are gone, so their `seq` can no longer be read.
//
// The plugin keeps no `seq`. The revert handler resolves the boundary to the first unit at or
// after it while the rows still exist, on `session.revert.staged`, and passes that unit to
// `Mirror.removeFrom`. When it only knows a row that is not a unit, the mirror falls back to id
// order (src/host/message-ids.ts). That order misses two kinds of rows the revert deletes:
//
// - a prompt queued before the boundary row and delivered after it. It keeps the id it got when
//   queued (packages/core/src/session/inbox.ts line 133), so its id sorts before the boundary
//   while its `seq` is after it;
// - a row whose id the caller supplied (packages/core/src/session/session.ts lines 239 and 275),
//   which can sort anywhere.
//
// OpenCode deletes both, and the mirror keeps them.

export {};
