---
'@mastra/react': minor
---

Added `usePublishPromptBlock` to `@mastra/react/hooks/prompt-blocks`. It saves a prompt block's edits and publishes them as its new version in one call, then refreshes the prompt block, its versions and the prompt block list. Publishing an earlier version with `useActivatePromptBlockVersion` now also refreshes the list, so it shows the right published state.

```tsx
import { usePublishPromptBlock } from '@mastra/react/hooks/prompt-blocks';

const publish = usePublishPromptBlock({ blockId });

await publish.mutateAsync({ name, content });
```
