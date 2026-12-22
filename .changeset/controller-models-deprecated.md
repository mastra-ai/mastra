---
'@mastra/server': patch
'@mastra/client-js': patch
---

Added `deprecated` to the models returned by the agent controller's list models endpoint, so clients can avoid offering models that are due to be retired.

```ts
const models = await client.getAgentController('code').listModels();
const selectable = models.filter(model => !model.deprecated);
```
