---
'@mastra/playground-ui': minor
---

The prompt block parts in `@mastra/playground-ui/domains/prompt-blocks` no longer load or save anything themselves. Your app loads the data with the hooks in `@mastra/react/hooks/prompt-blocks` and `@mastra/react/hooks/agents`, then passes it in with the callbacks that save it. Each button stays busy until your callback settles and shows its error if the callback fails.

- `PromptBlockEditContent` takes the loaded `block`, the picked `version` and `latestVersionId`, along with `onSaveDraft`, `onPublish` and `onPublishVersion`. It drops `blockId`, `selectedVersionId`, `hasDraft` and `activeVersionId`.
- `PromptBlockEditSidebar` takes `onPublish` and `onSaveDraft` as functions that return a promise, instead of `isSubmitting` and `isSavingDraft`. Pass the "Used by" list as `usedBySlot` instead of `blockId`.
- `PromptBlockCreateContent` takes `onCreate`, which creates the prompt block and resolves with it.
- `DeletePromptBlockAction` takes `onDelete` instead of `blockId`.
- `PromptBlockVersionCombobox` takes the loaded `versions` instead of `blockId`.
- `PromptsList` drops `isLoading`: render `PromptsListSkeleton` while the list loads.

New parts cover loading and failures: `PromptBlockEditContentSkeleton`, `PromptBlockEditContentError`, `PromptBlockVersionComboboxSkeleton`, `PromptBlockVersionComboboxError`, `PromptBlockUsedBy` with `PromptBlockUsedBySkeleton` and `PromptBlockUsedByError`, and `PromptsListSkeleton`. `agentsUsingPromptBlock` and `promptBlockHasDraft` work out who uses a prompt block and whether it has unpublished edits.

```tsx
// Before
<DeletePromptBlockAction blockId={blockId} blockName={block.name} />;

// After
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

const { deleteStoredPromptBlock } = useStoredPromptBlockMutations({ blockId });

<DeletePromptBlockAction
  blockName={block.name}
  onDelete={async () => {
    await deleteStoredPromptBlock.mutateAsync();
  }}
/>;
```
