---
'@mastra/inngest': patch
---

Fixed `retryCount` always being `0` in steps that run on Inngest. Each retry now receives its attempt number, so steps that change behavior on retry, such as switching to a fallback model, work as expected.

Traces now also count an error on every attempt when a step throws the same `Error` object more than once.
