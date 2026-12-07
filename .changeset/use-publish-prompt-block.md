---
'@mastra/react': minor
---

Added `usePublishPromptBlock` to `@mastra/react/hooks/prompt-blocks`. It saves a prompt block's edits and publishes them as its new version in one call, then refreshes the prompt block, its versions and the prompt block list. Publishing an earlier version with `useActivatePromptBlockVersion` now also refreshes the list, so it shows the right published state.

Added `usePromptBlockWritePending`, which tells whether a save or a publish of a prompt block is on its way, whichever component started it. Use it to hold off a second write until the first one lands, even after the page shows another version.

```tsx
import { usePromptBlockWritePending, usePublishPromptBlock } from '@mastra/react/hooks/prompt-blocks';

const publish = usePublishPromptBlock({ blockId });
const writing = usePromptBlockWritePending({ blockId });

<Button disabled={writing} onClick={() => publish.mutateAsync({ name, content })}>
  Publish
</Button>;
```
