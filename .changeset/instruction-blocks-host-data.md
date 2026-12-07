---
'@mastra/playground-ui': minor
---

`AgentCMSBlocks` no longer loads shared prompts itself. Your app passes the components that load them, as slots:

- `refBlockSlot` (required) is drawn for each shared prompt. Read which one with `useAgentCMSRefBlockContext()`, load it, then render `AgentCMSRefBlock` with it, or `AgentCMSRefBlockSkeleton`, `AgentCMSRefBlockError` or `AgentCMSRefBlockMissing` while it loads, fails or isn't found. These parts take the block's position, rules and actions from `AgentCMSBlocks`.
- `promptBlockPickerSlot` is the prompt picker. Render `PromptBlockPickerDialog` with a page of prompt blocks, or `PromptBlockPickerDialogSkeleton` and `PromptBlockPickerDialogError`. `AgentCMSBlocks` opens and closes it. Without it, **Shared prompt** is not offered.
- `onCreatePromptBlock` replaces `canSaveAsPromptBlock`: pass it to offer **Save as prompt block**. The dialog stays open with the error when creating fails.

`AgentCMSRefBlock` takes the loaded `promptBlock`, who uses it as `usedBy`, and `onSaveContent` for edits. `PromptBlockPickerDialog` takes `blocks`, `page`, `hasMore` and `onPageChange`.

```tsx
// Before
<AgentCMSBlocks items={items} onChange={setItems} canSaveAsPromptBlock />;

// After
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

function SharedPrompt() {
  const { block } = useAgentCMSRefBlockContext();
  const { data: promptBlock, isPending } = useStoredPromptBlock({ blockId: block.promptBlockId });
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.promptBlockId });

  if (isPending) return <AgentCMSRefBlockSkeleton />;
  if (!promptBlock) return <AgentCMSRefBlockMissing />;

  return (
    <AgentCMSRefBlock
      promptBlock={promptBlock}
      onSaveContent={content => updateStoredPromptBlock.mutate({ content })}
    />
  );
}

const { createStoredPromptBlock } = useStoredPromptBlockMutations();

<AgentCMSBlocks
  items={items}
  onChange={setItems}
  refBlockSlot={<SharedPrompt />}
  onCreatePromptBlock={createStoredPromptBlock.mutateAsync}
/>;
```
