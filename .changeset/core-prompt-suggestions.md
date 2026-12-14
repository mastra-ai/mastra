---
'@mastra/core': minor
---

Added prompt suggestions. An agent can now predict the message the user is likely to send next, so a chat composer can offer it as a one-key shortcut, like the suggested prompts in coding assistants. The prompt suggestions API is experimental and may change in a minor release.

Set `suggestNextPrompt` on a run, or in `defaultOptions` to suggest after every run. The agent needs memory:

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You help customers with their orders.',
  model: 'anthropic/claude-sonnet-5-5',
  memory: new Memory(),
  defaultOptions: { suggestNextPrompt: true },
});

const result = await agent.stream('Where is my order?', {
  memory: { thread: threadId, resource: resourceId },
  onPromptSuggestion: ({ text, afterMessageId }) => console.log(text),
});
```

Once the run ends, the agent writes the suggestion in the background without delaying `finish`. It saves it on the thread as `thread.metadata.mastra.promptSuggestion` (read it with `getThreadPromptSuggestion(thread.metadata)` from `@mastra/core/memory`), pushes a `data-prompt-suggestion` chunk to `subscribeToThread()` subscribers, and calls the run's `onPromptSuggestion`. Suggestions are off when `suggestNextPrompt` is unset. A run's `true` keeps the default's settings, `false` turns it off, and an object replaces them. Agent controller sessions emit each suggestion as a `prompt_suggestion` event.

**Model choice**

By default a low-cost model from the agent's own provider writes the suggestion, with thinking turned down as far as the provider allows, for example `anthropic/claude-haiku-5-5` for an Anthropic agent and `openai/gpt-6-luna` for an OpenAI agent. For other providers, the agent's own model is used. To choose, pass `suggestNextPrompt: { model, instructions, providerOptions, maxMessages, maxLength }`.
