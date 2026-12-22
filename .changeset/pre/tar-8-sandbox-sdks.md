---
'@mastra/e2b': patch
'@mastra/e2b-desktop': patch
'@mastra/platform-workspace': patch
'@mastra/daytona': patch
---

Updated `e2b` to 2.68 and `@daytona/sdk` to 0.234.3. `e2b` 2.68 requires `tar` 8, which fixes the open `tar` security advisories. `@daytona/sdk` 0.234.3 accepts `tar` 7 or 8; if your install still resolves `tar` 7 under it, add an override to `tar` `^8.1.4`.
