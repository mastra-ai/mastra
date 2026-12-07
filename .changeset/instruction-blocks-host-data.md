---
'@mastra/playground-ui': minor
---

`AgentCMSBlocks` is now a compound component that never loads shared prompts itself. Your app places its parts in an `AgentCMSBlocksLayout`, draws each block, and loads what a shared prompt or the prompt picker needs in components of its own.

**Why:** each shared prompt loads on its own, any app can host the blocks, and nothing is passed down through several components.

- `AgentCMSBlocks` takes `items`, `onChange`, `schema` and `readOnly`, and its parts read them. Read-only blocks offer nothing that changes them, so compose the same parts either way.
- `AgentCMSBlocks.List` holds the blocks and reorders them by dragging. Draw a text block with `AgentCMSBlocks.Text`. Pass `onCreatePromptBlock` to offer **Save as prompt block**; the dialog stays open with the error when creating fails.
- Draw a shared prompt with `AgentCMSBlocks.Ref` once it has loaded, or with `RefSkeleton`, `RefError` or `RefMissing` while it loads, fails or isn't found. A shared prompt that no longer exists can now be removed from the instructions.
- `AgentCMSBlocks.AddMenu` adds a block at the end, and shows nothing when the blocks are read-only. Pass your picker as `picker` to offer **Shared prompt**: render `AgentCMSBlocks.Picker`, `PickerSkeleton` or `PickerError` in it. The picker opens on the first page with no search every time, even after a page failed to load.
- `AgentCMSRefBlock` and `PromptBlockPickerDialog` are now `AgentCMSBlocks.Ref` and `AgentCMSBlocks.Picker`. Removed `AgentCMSBlock` and `canSaveAsPromptBlock`.

```tsx
// Before
<AgentCMSBlocks items={items} onChange={setItems} canSaveAsPromptBlock />;

// After
import { AgentCMSBlocks, AgentCMSBlocksLayout } from '@mastra/playground-ui/domains/instruction-blocks';
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

function SharedPrompt({ block }) {
  const { data: promptBlock, isPending } = useStoredPromptBlock({ blockId: block.promptBlockId });
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.promptBlockId });

  if (isPending) return <AgentCMSBlocks.RefSkeleton block={block} />;
  if (!promptBlock) return <AgentCMSBlocks.RefMissing block={block} />;

  return (
    <AgentCMSBlocks.Ref
      block={block}
      promptBlock={promptBlock}
      onSaveContent={content => updateStoredPromptBlock.mutate({ content })}
    />
  );
}

const { createStoredPromptBlock } = useStoredPromptBlockMutations();

<AgentCMSBlocks items={items} onChange={setItems}>
  <AgentCMSBlocksLayout
    list={
      <AgentCMSBlocks.List>
        {items.map(block =>
          block.type === 'prompt_block_ref' ? (
            <SharedPrompt key={block.id} block={block} />
          ) : (
            <AgentCMSBlocks.Text
              key={block.id}
              block={block}
              onCreatePromptBlock={createStoredPromptBlock.mutateAsync}
            />
          ),
        )}
      </AgentCMSBlocks.List>
    }
    addMenu={<AgentCMSBlocks.AddMenu />}
  />
</AgentCMSBlocks>;
```
