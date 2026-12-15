---
'@mastra/server': patch
---

Fixed Studio saves of model lists dropping custom gateway IDs. Reordering, toggling, or editing a model list no longer rewrites custom gateway entries to their underlying provider, so they keep resolving through your gateway instead of models.dev. Agent detail and list responses now report these entries as the gateway with the provider/model ID, matching the top-level model. Fixes [#32210](https://github.com/mastra-ai/mastra/issues/32210).
