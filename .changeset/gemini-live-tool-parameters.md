---
'@mastra/voice-google-gemini-live': patch
---

Keep Gemini Live tool parameters in OpenAPI format when converting Zod schemas for WebSocket setup and session updates. String literals use `enum`, and nullable fields use `nullable: true`, including inside array items.
