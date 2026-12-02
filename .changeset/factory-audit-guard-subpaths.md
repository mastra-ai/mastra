---
'@mastra/client-js': minor
'@mastra/react': minor
'@mastra/factory': patch
---

Added Factory activity reads. In `@mastra/client-js`, `Factory.auditEvents()` pages a project's audit events and refuses a page with a malformed shape, and `Factory.sessionActivity()` reads which sessions are running or parked. In `@mastra/react`, `useRecentAuditEvents`, `useSessionActivityQuery` and `useCardSessions` wrap them.

`@mastra/factory/model-packs` and `@mastra/factory/session/session-row-query` resolve again, and `@mastra/factory/rules/validation` exports `IDENTIFIER_RE`, `BOARD_IDENTIFIER_RE` and `MAX_BOARD_IDENTIFIER_LENGTH` again.
