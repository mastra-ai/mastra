---
'@mastra/core': patch
---

Fixed tool-result images being silently dropped when their MIME type was not lowercase (for example `IMAGE/PNG` or `Image/Png` forwarded from an HTTP `Content-Type` header). These parts were sent to AI SDK v6 providers as files instead of images, so Anthropic received an empty tool result and OpenAI Responses received `input_file` instead of `input_image`. Image MIME types are now matched case-insensitively and the original MIME string is preserved.
