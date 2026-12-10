---
'@mastra/server': minor
'@mastra/client-js': minor
---

Added routes and client methods to ask an agent for the message the user is likely to send next, so any app can offer it in its composer.

```ts
const controller = new AbortController();

// Agent memory thread
const { suggestion } = await client.getAgent('support-agent').suggestNextPrompt({
  threadId,
  resourceId,
  abortSignal: controller.signal, // abort when the user starts typing
});

// Agent controller session
const next = await client.getAgentController('code').session(sessionId).suggestNextPrompt();
```

Each resolves to `null` when the agent has prompt suggestions turned off or no next message is likely. Agent details now report `promptSuggestions`, so a client can skip the request for other agents. The routes are `POST /agents/:agentId/threads/:threadId/prompt-suggestion` (Agent execution permission and memory read access to the thread) and `POST /agent-controller/:controllerId/sessions/:sessionId/prompt-suggestion`. A server whose `@mastra/core` predates prompt suggestions answers with HTTP 501.
