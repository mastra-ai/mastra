---
'@mastra/playground-ui': minor
---

The chat's "Save to dataset" dialog no longer fetches data. Your app lists the datasets, saves the item and loads the thread's messages, and passes them in. This lets any app feed the dialog from its own transport.

`DatasetSaveProvider` now takes `renderDialog` and `loadMessages` instead of `enabled`, `threadId`, `agentId` and `requestContext`. Render the provider only where saving is on. `renderDialog` receives `open`, `onOpenChange`, `initialInput` and `initialGroundTruth` and returns the new `DatasetSaveDialog` compound. The component that loads the datasets picks the part: `DatasetSaveDialog.Skeleton` while they load, `DatasetSaveDialog.Error` (with `onRetry`) when they failed, `DatasetSaveDialog.Empty` when there are none, then `DatasetSaveDialog.Form` with the `datasets` and an `onSave` callback. The dialog stays open while the part changes.

```tsx
// Before
<DatasetSaveProvider enabled threadId={threadId} agentId={agentId} requestContext={requestContext}>
  <AgentChat />
</DatasetSaveProvider>;

// After
<DatasetSaveProvider
  loadMessages={() => client.listThreadMessages(threadId, { agentId }).then(({ messages }) => messages)}
  renderDialog={props => <MyDatasetSaveDialog {...props} />}
>
  <AgentChat />
</DatasetSaveProvider>;

function MyDatasetSaveDialog({ open, onOpenChange, initialInput, initialGroundTruth }: DatasetSaveDialogSlotProps) {
  const { addItem } = useDatasetMutations();
  return (
    <DatasetSaveDialog open={open} onOpenChange={onOpenChange} pending={addItem.isPending}>
      <DatasetsPart
        initialInput={initialInput}
        initialGroundTruth={initialGroundTruth}
        onSave={item => addItem.mutateAsync({ ...item, requestContext })}
      />
    </DatasetSaveDialog>
  );
}

function DatasetsPart(props: Omit<DatasetSaveDialogFormProps, 'datasets'>) {
  const { data, isPending, error, refetch } = useDatasets();
  if (isPending) return <DatasetSaveDialog.Skeleton />;
  if (error && !data) return <DatasetSaveDialog.Error onRetry={() => refetch()} />;
  if (!data || data.datasets.length === 0) return <DatasetSaveDialog.Empty />;
  return <DatasetSaveDialog.Form datasets={data.datasets} {...props} />;
}
```
