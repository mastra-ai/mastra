---
'@mastra/core': patch
---

Fixed `abort(reason, { retry: true })` in `processOutputStream` ending the run instead of retrying. When `maxProcessorRetries` allows another attempt, the model is now called again with the reason as feedback, the same as in `processOutputStep`. Text streamed before the abort has already reached the client. Once the retries are used up, the run ends with a `tripwire` chunk as before.
