---
'@mastra/factory': patch
'@mastra/code-sdk': patch
---

Fixed the error a Factory chat shows when nobody has set a model. A web or Slack chat with no default model and no usable provider named a built-in model the user never picked, such as `openai/gpt-6.3-astra`. It now says that no model is set and points to Settings → Models.
