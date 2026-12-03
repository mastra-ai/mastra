---
'@mastra/playground-ui': minor
---

The chat's "Save to dataset" and "Save full conversation to dataset" actions no longer fetch. `DatasetSaveProvider` takes what your app loads and does instead of `enabled`, `threadId` and `agentId`: render it only where saving is offered.

- `renderPicker(pick)`: the dataset field of one save dialog, for its pick (`datasetId`, `onDatasetIdChange`): `SaveAsDatasetItemDialog.DatasetPicker` over the datasets you loaded, or `DatasetPickerSkeleton` / `DatasetPickerError` (with `onRetry`) meanwhile. Each dialog keeps its own pick and starts without one, so canceling one save leaves no destination picked in another.
- `isListedDataset(datasetId)`: whether your list still has the dataset. Saving waits for a listed pick.
- `onSaveItem(datasetId, { input, groundTruth })`: adds the item. The dialog shows the progress, closes once it resolves and toasts a rejection.
- `onLoadConversation()`: returns the thread's messages for "Save full conversation to dataset". Leave it out to hide that button.

```tsx
const datasets = useAllDatasets();

function DatasetField({ datasetId, onDatasetIdChange }: DatasetSavePick) {
  const datasets = useAllDatasets();
  if (datasets.isPending) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
  if (!datasets.data) return <SaveAsDatasetItemDialog.DatasetPickerError onRetry={() => void datasets.refetch()} />;
  return (
    <SaveAsDatasetItemDialog.DatasetPicker
      datasets={datasets.data}
      value={datasetId}
      onValueChange={onDatasetIdChange}
    />
  );
}

<DatasetSaveProvider
  renderPicker={pick => <DatasetField {...pick} />}
  isListedDataset={datasetId => Boolean(datasets.data?.some(dataset => dataset.id === datasetId))}
  onSaveItem={async (datasetId, item) => {
    await addItem.mutateAsync({ datasetId, ...item, requestContext });
  }}
  onLoadConversation={async () => (await client.listThreadMessages(threadId, { agentId })).messages}
>
  <Thread />
</DatasetSaveProvider>;
```
