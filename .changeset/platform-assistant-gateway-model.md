---
'@mastra/platform': patch
---

The Workstation assistant sends its Gateway the `provider/model` id (for example `openai/gpt-5-mini`) even when `MASTRA_GATEWAY_API_KEY` is set in the environment; before, that variable made it send `gpt-5-mini`.
