---
'@mastra/core': patch
---

Added `alignStoredAgentModelList` to `@mastra/core/storage`. It keeps a stored agent's `model` and the first entry of its `modelList` naming the same model, so the server and the editor save them the same way.

```ts
import { alignStoredAgentModelList } from '@mastra/core/storage';

const { model, modelList } = alignStoredAgentModelList(update, saved);
```
