---
'@mastra/core': minor
---

Added optional Knowledge withdrawal records for pages, notes and sequence items. Guarded reads omit withdrawn content, and guarded imports reject withdrawn sources without changing ordinary deletion.

Hosts can import `withWithdrawalChecks` and `withdrawalResolver` from `@mastra/core/storage` to guard each opened store. The guarded view reports atomic index commits, explicit resets, pin kinds, and dated or oldest-first activity reads as unsupported.

Guarded stores and transactions report atomic scope placement as unsupported because they refuse child scopes and page templates.

Pass a trusted importer name and stable account in `withdrawalResolver`'s `binding` option to isolate providers and accounts under one namespace key across reconnects.

Guarded importers can use the store clock for leases and save validated property schemas.

Rotate a bound namespace with `rotateResolver` by supplying all source identities and `additionalBindings`, including profiles without sources. The new key retains prior withdrawal records.

Guarded importers verify the original run binding and source withdrawal state before replaying a flush receipt.

Importers can replay a verified receipt after an unrelated withdrawal without opening public run or receipt reads.

Guarded leased importers can replay verified receipts and repair visible links without exposing run history. Moves and removals that need unchecked subtree, binding or dependent-link reads remain unsupported.

Guarded stores verify storage limits at startup and count only verified, visible scope pages in scope declarations.
Guarded leased imports still record refusals without allowing public refusal reads or writes.

Guarded importers can finish a committed run and release its lease after unrelated withdrawals without exposing binding state or receipt history.

Guarded importers resolve the named page schema within the verified flush transaction so strict replay does not wait on its own lock.
