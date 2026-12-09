---
'@mastra/core': patch
---

Fixed TS2411 errors from the bundled `@ai-sdk/google` declarations when a project type-checks with `strict` and without `skipLibCheck` (the TypeScript 7 default). Importing `Agent` from `@mastra/core/agent` no longer fails type-checking, whichever model provider you use. Fixes #32513.
