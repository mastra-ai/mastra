---
'@mastra/core': patch
---

Fixed file attachments in AI SDK v4 message conversion, used by `generateLegacy()`, `streamLegacy()`, `MessageList.get.all.core()`, `convertMessages(...).to('AIV4.Core')` and `MessageList.serializeForSpan()` ([#33148](https://github.com/mastra-ai/mastra/issues/33148)):

- Files with `gs:`, `s3:` or app-defined URLs no longer throw `Unsupported URL protocol`. The URL is passed to the model unchanged, as `generate()` and `stream()` already do.
- Each file is sent to the model once instead of twice.
