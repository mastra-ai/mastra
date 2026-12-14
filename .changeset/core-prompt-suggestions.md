---
'@mastra/core': minor
---

Added prompt suggestions. An agent can now predict the message the user is likely to send next, so a chat composer can offer it as a one-key shortcut, like the suggested prompts in coding assistants. The prompt suggestions API is experimental and may change in a minor release.

Set `promptSuggestions` on an agent that has memory, then ask for a suggestion on the runs that need one:

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You help customers with their orders.',
  model: 'anthropic/claude-sonnet-5-5',
  memory: new Memory(),
  promptSuggestions: true,
});

const result = await agent.stream('Where is my order?', {
  memory: {
    thread: threadId,
    resource: resourceId,
    onPromptSuggestion: ({ text, afterMessageId }) => console.log(text),
  },
  promptSuggestion: true,
});
```

Once the run ends, the agent writes the suggestion in the background without delaying `finish`. It saves it on the thread as `thread.metadata.mastra.promptSuggestion` (read it with `getThreadPromptSuggestion(thread.metadata)` from `@mastra/core/memory`), pushes a `data-prompt-suggestion` chunk to `subscribeToThread()` subscribers, and calls `memory.onPromptSuggestion`. A run without `promptSuggestion`, or an aborted run, makes no model call. To ask on every run, set `defaultOptions: { promptSuggestion: true }`. Agent controller sessions ask on every run and emit a `prompt_suggestion` event.

**Model choice**

By default a low-cost model from the agent's own provider writes the suggestion, with thinking turned down as far as the provider allows, for example `anthropic/claude-haiku-5-5` for an Anthropic agent and `openai/gpt-6-luna` for an OpenAI agent. A reasoning model would add seconds before the suggestion shows, for a one-line prediction. For other providers, the agent's own model is used. To choose, pass `promptSuggestions: { model, instructions, providerOptions, maxMessages, maxLength }`.
