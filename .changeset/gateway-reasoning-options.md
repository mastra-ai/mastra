---
'@mastra/core': patch
---

Reasoning settings now reach models served through the Mastra gateway. Previously `providerOptions` such as `openai.reasoningEffort`, `anthropic.thinking.budgetTokens` or `google.thinkingConfig.thinkingBudget` were silently ignored for gateway models like `zai/glm-5.4`; they are now forwarded as the gateway's reasoning setting.

```ts
await agent.stream('Prove there are infinitely many primes', {
  providerOptions: { openai: { reasoningEffort: 'high' } },
});
```
