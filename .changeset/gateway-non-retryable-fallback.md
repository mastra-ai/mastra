---
'@mastra/core': patch
---

Fixed model fallback waiting on retries for errors that say they should not be retried. AI Gateway errors such as an invalid API key (401) now fall back to the next model right away instead of retrying the failing model first. Errors that are marked retryable are still retried as before. Fixes [#31759](https://github.com/mastra-ai/mastra/issues/31759).
