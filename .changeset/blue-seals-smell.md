---
'@mastra/playground-ui': minor
---

Added `useChatModelFallback` so every host of the Factory chat shows the model a run actually fell back to and clears it after a saved reselect. Call it in the provider that builds the chat models value, inside `ChatRuntimeContext`:

```tsx
import { useChatModelFallback } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModelFallback';

const { fallbackModelId, select } = useChatModelFallback({
  selectedPack,
  activeModelId,
  pending: pendingSelection !== undefined,
  select: saveSessionModel,
});
```

`fallbackModelId` is set only when the fallback belongs to the selected pack and no change is pending; `select` saves through your callback and then discards the fallback.
