---
'@mastra/core': minor
---

Added prompt suggestions. An agent can now predict the message the user is likely to send next, so a chat composer can offer it as a one-key shortcut, like the suggested prompts in coding assistants.

Set `promptSuggestions` on an agent that has memory, then ask for a suggestion once a reply ends:

```ts
const agent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  instructions: 'You help customers with their orders.',
  model: 'anthropic/claude-sonnet-5-5',
  memory: new Memory(),
  promptSuggestions: true,
});

const suggestion = await agent.suggestNextPrompt({ threadId, resourceId });
// { text: 'Can I return it without the receipt?', afterMessageId: '...' }, or null
```

**Model choice**

By default a low-cost model from the agent's own provider writes the suggestion, with thinking turned down as far as the provider allows, for example `anthropic/claude-haiku-5-5` for an Anthropic agent and `openai/gpt-6-luna` for an OpenAI agent. A reasoning model would add seconds before the suggestion shows, for a one-line prediction. For other providers, the agent's own model is used. To choose, pass `promptSuggestions: { model, instructions, providerOptions, maxMessages, maxLength }`.

**Behavior**

- Every client that asks after the same reply shares one model call, and the call stops only once every caller has aborted.
- The method returns `null` instead of throwing, for example when the thread is still waiting on a reply or the model call fails.

Agent controller sessions offer the same with `session.suggestNextPrompt({ abortSignal })`, which reads the session's current thread.
