---
'@mastra/code-sdk': patch
---

Fixed Mastra Code thread titles ignoring the conversation language. Titles are now generated in the same language as the user's messages, so a Portuguese conversation gets a Portuguese title. Fixes [#24688](https://github.com/mastra-ai/mastra/issues/24688).
