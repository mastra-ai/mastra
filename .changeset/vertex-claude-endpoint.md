---
'@mastra/code-sdk': patch
---

Fixed Claude models failing on the Google Vertex AI provider. Requests for Claude now go to Vertex's Anthropic endpoint instead of the Gemini one.
