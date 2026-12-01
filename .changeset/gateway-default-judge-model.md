---
'mastra': minor
---

New LLM judge scorers and the Review queue's Analyze dialog in Studio now start on a Mastra Gateway model (`mastra/openai/gpt-5-mini`), so they run without provider keys. An admin's default model still wins, and a model you pick is never replaced. When the Gateway isn't set up, a notice under the model says how to set it up.
