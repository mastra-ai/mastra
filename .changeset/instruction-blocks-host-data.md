---
'@mastra/playground-ui': minor
---

`AgentCMSBlocks` no longer loads shared prompts itself. Your app draws each shared prompt and the prompt picker, and creates prompt blocks:

- `renderRefBlock` (required) draws each shared prompt. Load the prompt block, then render `AgentCMSRefBlock` with it, or `AgentCMSRefBlockSkeleton`, `AgentCMSRefBlockError` or `AgentCMSRefBlockMissing` while it loads, fails or isn't found.
- `renderPromptBlockPicker` draws the picker. Render `PromptBlockPickerDialog` with a page of prompt blocks, or `PromptBlockPickerDialogSkeleton` and `PromptBlockPickerDialogError`. Without it, **Shared prompt** is not offered.
- `onCreatePromptBlock` replaces `canSaveAsPromptBlock`: pass it to offer **Save as prompt block**. The dialog stays open with the error when creating fails.

`AgentCMSRefBlock` takes the loaded `promptBlock`, who uses it as `usedBy`, and `onSaveContent` for edits. `PromptBlockPickerDialog` takes `blocks`, `page`, `hasMore` and `onPageChange`.

```tsx
// Before
<AgentCMSBlocks items={items} onChange={setItems} canSaveAsPromptBlock />;

// After
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

function SharedPrompt(ref: AgentCMSRefBlockSlotProps) {
  const { data: promptBlock, isPending } = useStoredPromptBlock({ blockId: ref.block.promptBlockId });
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: ref.block.promptBlockId });

  if (isPending) return <AgentCMSRefBlockSkeleton {...ref} />;
  if (!promptBlock) return <AgentCMSRefBlockMissing {...ref} />;

  return (
    <AgentCMSRefBlock
      {...ref}
      promptBlock={promptBlock}
      onSaveContent={content => updateStoredPromptBlock.mutate({ content })}
    />
  );
}

const { createStoredPromptBlock } = useStoredPromptBlockMutations();

<AgentCMSBlocks
  items={items}
  onChange={setItems}
  renderRefBlock={ref => <SharedPrompt {...ref} />}
  onCreatePromptBlock={createStoredPromptBlock.mutateAsync}
/>;
```
