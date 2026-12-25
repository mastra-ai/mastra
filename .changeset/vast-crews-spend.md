---
'@mastra/playground-ui': minor
---

**Shared blocks in the agent instructions editor**

Renamed shared prompt blocks to "shared blocks". The add menu says **Shared block**, a text block offers **Save as shared block**, a referenced block opens with **Open block**, and the picker, loading, error and missing states use the same name.

The shared block picker can now create the first block. Pass `onCreate` and, while there are no shared blocks, the picker offers **New shared block**, which asks for a name and the instructions, creates the block and adds it to the agent:

```tsx
<AgentCMSBlocks.Picker
  blocks={blocks}
  page={page}
  hasMore={hasMore}
  onPageChange={setPage}
  onCreate={createStoredPromptBlock.mutateAsync}
/>
```

The picker's search now spans the dialog's full width.
