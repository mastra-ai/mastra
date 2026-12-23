---
'@mastra/voice-google-gemini-live': patch
---

Keep Gemini Live tool parameters in OpenAPI format when converting Zod schemas for WebSocket setup and session updates. String literals use `enum`, and nullable fields use `nullable: true`, including inside array items. Minimum string lengths appear in the parameter description alongside any existing guidance. Object intersections keep their fields and required names, and references keep their field descriptions.
