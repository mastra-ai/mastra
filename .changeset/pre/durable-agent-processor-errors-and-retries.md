---
'@mastra/core': patch
---

Fixed `DurableAgent` behaving differently from `Agent` in two failure cases:

- A failing output processor now fails the turn instead of being logged and returning the unchecked answer. A failed message history save is still retried.
- A model error marked non-retryable (for example a 401) now moves straight to the next fallback model instead of being retried `maxRetries` times.
