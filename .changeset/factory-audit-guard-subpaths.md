---
'@mastra/client-js': patch
'@mastra/factory': patch
---

Factory audit pages with a malformed shape are now rejected instead of returned, `@mastra/factory/model-packs` and `@mastra/factory/session/session-row-query` resolve again, and `@mastra/factory/rules/validation` exports `IDENTIFIER_RE`, `BOARD_IDENTIFIER_RE` and `MAX_BOARD_IDENTIFIER_LENGTH` again.
