---
'@mastra/server': minor
'@mastra/client-js': minor
---

Agent runs over HTTP can now predict the user's next message. Each suggestion is a paid model call, so the server decides: set `promptSuggestion: true` in the agent's `defaultOptions`. The agent routes drop a `promptSuggestion` sent by a client. The suggestion arrives on the thread subscription as a `data-prompt-suggestion` chunk and is saved on the thread. Agent details now report `promptSuggestions`, and agent controller clients receive the `prompt_suggestion` session event.

The prompt suggestions API is experimental and may change in a minor release.
