---
'@mastra/core': patch
---

Fixed TS2411 errors when importing from `@mastra/core` in strict TypeScript projects without `skipLibCheck`. Google provider options types now come from `@ai-sdk/google` v4, whose declarations pass strict type checking. Fixes #32513.
