---
'mastra': minor
---

Every model picker in Studio is now the one the chat uses: one field for provider and model, the Mastra Gateway listed first as recommended, and a notice when the picked model can't run yet, with a guide to set it up. That covers new experiments, LLM judge scorers, the Review queue's Analyze dialog, an agent's model and its observational memory models in the agent editor, and the model list on an agent's page.

New LLM judge scorers and the Analyze dialog start on a Mastra Gateway model, so they run without provider keys: `mastra/openai/gpt-5-mini`, or `mastra/openai/gpt-6-luna` when the Gateway doesn't list it. An admin's default model still wins, and a model you pick is never replaced.
