---
'@mastra/server': minor
'@mastra/client-js': minor
---

The agent stream and generate routes accept `promptSuggestion: true`, so a client can ask a run to predict the user's next message. The suggestion arrives on the thread subscription as a `data-prompt-suggestion` chunk and is saved on the thread. Agent details now report `promptSuggestions`, and agent controller clients receive the `prompt_suggestion` session event.

The prompt suggestions API is experimental and may change in a minor release.
