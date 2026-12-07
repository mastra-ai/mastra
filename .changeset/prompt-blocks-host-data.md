---
'@mastra/playground-ui': minor
---

The prompt block editor in `@mastra/playground-ui/domains/prompt-blocks` is now a compound component, `PromptBlockEdit`, that never loads or saves anything itself. Your app loads the prompt block with the hooks in `@mastra/react/hooks/prompt-blocks`, places the parts in a `PromptBlockEditLayout`, and passes the callbacks that save. Each action stays busy until its callback settles, and shows a toast if it fails.

**Why:** the editor can now run in any app, each slot loads on its own, and nothing is passed down through several components.

- `PromptBlockEdit` holds the form, filled from `source`: the prompt block or the version to edit. A refetch of the same one refreshes the fields nobody changed and keeps what was typed. The variables and the display conditions are kept or refreshed whole, never merged with the refetched ones. Leave `source` out to create a prompt block.
- `Details`, `Variables` and `Content` edit the form. `UsedBy` lists the agents that use the prompt block.
- `SaveActions` (`onSaveDraft`, `onPublish`), `CreateAction` (`onCreate`) and `PreviousVersionNotice` (`onViewLatest`, `onPublish`) send it. Pass the prompt block's own `hasDraft` to `SaveActions`, so Publish is offered with nothing changed.
- `DetailsSkeleton`, `VariablesSkeleton`, `ContentSkeleton`, `SaveActionsSkeleton`, `UsedBySkeleton`, `UsedByError` and `VersionError` cover loading and failures.
- Removed `PromptBlockEditContent` (and `PromptBlockEditContentProps`), `PromptBlockCreateContent`, `PromptBlockEditSidebar`, `PromptBlockEditMain`, `PromptBlockVariablesEditor` and `usePromptBlockEditForm`: compose `PromptBlockEdit` instead.
- `DeletePromptBlockAction` takes `onDelete` instead of `blockId`.
- `PromptBlockVersionCombobox` takes the loaded `versions` instead of `blockId`. Render `PromptBlockVersionComboboxSkeleton` or `PromptBlockVersionComboboxError` while they load or if they fail.
- `PromptsList` drops `isLoading`: render `PromptsListSkeleton` while the list loads.

`agentsUsingPromptBlock` works out which agents use a prompt block.

To edit a prompt block:

```tsx
// Before
<PromptBlockEditContent
  block={block}
  blockId={blockId}
  selectedVersionId={versionId}
  hasDraft={hasDraft}
  latestVersionId={latestVersionId}
  activeVersionId={block.activeVersionId}
  onClearVersion={clearVersion}
/>;

// After
import { PromptBlockEdit, PromptBlockEditLayout } from '@mastra/playground-ui/domains/prompt-blocks';
import { usePublishPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId });
const publish = usePublishPromptBlock({ blockId });

<PromptBlockEdit key={`${blockId}:${version?.id ?? 'latest'}`} source={version ?? block}>
  <PromptBlockEditLayout
    sidebar={
      <>
        <PromptBlockEdit.Details />
        <PromptBlockEdit.Variables />
      </>
    }
    actions={
      <PromptBlockEdit.SaveActions
        hasDraft={block.hasDraft}
        onSaveDraft={async params => {
          await updateStoredPromptBlock.mutateAsync(params);
        }}
        onPublish={async params => {
          await publish.mutateAsync(params);
        }}
      />
    }
    content={<PromptBlockEdit.Content />}
  />
</PromptBlockEdit>;
```

To create one:

```tsx
// Before
<PromptBlockCreateContent onSuccess={block => navigate(`/prompt-blocks/${block.id}`)} />;

// After
import { PromptBlockEdit, PromptBlockEditLayout } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';

const { createStoredPromptBlock } = useStoredPromptBlockMutations();

<PromptBlockEdit>
  <PromptBlockEditLayout
    sidebar={
      <>
        <PromptBlockEdit.Details />
        <PromptBlockEdit.Variables />
      </>
    }
    actions={
      <PromptBlockEdit.CreateAction
        onCreate={async params => {
          const block = await createStoredPromptBlock.mutateAsync(params);
          navigate(`/prompt-blocks/${block.id}`);
        }}
      />
    }
    content={<PromptBlockEdit.Content />}
  />
</PromptBlockEdit>;
```
