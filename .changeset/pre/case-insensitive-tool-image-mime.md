---
'@mastra/core': patch
---

Fixed tool-result images being silently dropped when their MIME type was not lowercase (for example `IMAGE/PNG` or `Image/Png` forwarded from an HTTP `Content-Type` header). Anthropic received an empty tool result and OpenAI Responses received `input_file` instead of `input_image`, on both AI SDK v6 and v7 providers. Tool-result media types now have their type/subtype lowercased (parameters such as `charset` are kept) before conversion, so images are classified correctly and providers receive a canonical media type.
