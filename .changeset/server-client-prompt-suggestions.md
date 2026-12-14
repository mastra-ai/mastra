---
'@mastra/server': minor
'@mastra/client-js': minor
---

Agent runs over HTTP can now predict the user's next message. Each suggestion is a paid model call, so the server decides: set `suggestNextPrompt` in the agent's `defaultOptions`. The agent routes drop `suggestNextPrompt` and `onPromptSuggestion` sent by a client, and leave `suggestNextPrompt` out of the agent details they serve. The suggestion arrives on the thread subscription as a `data-prompt-suggestion` chunk and is saved on the thread. Agent controller clients receive the `prompt_suggestion` session event.

The prompt suggestions API is experimental and may change in a minor release.
