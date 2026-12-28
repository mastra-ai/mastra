---
'@mastra/core': minor
---

Added `requestCredentialTool`, which lets an agent ask the signed-in user for an API key or login while it works. The run pauses, the user's answer is saved to Vault, and the agent continues with a reference instead of the value.

```ts
import { Agent } from '@mastra/core/agent';
import { requestCredentialTool } from '@mastra/core/vault/ee';

const agent = new Agent({
  id: 'billing',
  name: 'Billing',
  instructions: 'If a service needs a key, ask for it with request_credential.',
  model: 'openai/gpt-5-mini',
  tools: { request_credential: requestCredentialTool },
});
```

Each request expires after 10 minutes, can be answered once, and only by the user who was asked. If a service rejects a credential saved this way, asking again replaces it for that user and agent, as long as the new request covers all of its hosts. Credentials added another way, such as a `static` grant, are never replaced; the new answer is refused instead. Requires `vault` and `storage` on `Mastra`.
