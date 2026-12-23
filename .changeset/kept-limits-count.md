---
'@mastra/core': patch
---

Fixed `TokenLimiterProcessor` on durable agents starting its count from zero when another process ran the run's next step, which could stream text past the limit. The limiter now keeps its count in `durableState`, so every step's text counts against the limit.
